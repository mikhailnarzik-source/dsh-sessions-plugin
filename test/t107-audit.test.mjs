/**
 * Аудит 1.1.40 (P1/P2) вне зоны идентичности/удаления: проверки исправлений
 * task-107.
 *
 * - D1: zstd-「бомба」 не раздувает память — заголовок/кадр ограничены
 *   maxOutputLength, превышение — ошибка формата;
 * - D2: safeRel/localPath/walkFiles не выпускают путь за пределы кеша,
 *   обход ограничен глубиной и числом записей;
 * - D3: API-коды: неизвестный action и битый JSON — 400, действие не стартует;
 * - D5: обновление ставится по проверенному sha, при сбое — откат;
 * - D6: чужой git-каталог с незакоммиченными изменениями не трогаем;
 * - D7: быстрый путь плана не перечитывает неизменённые логи;
 * - E: ротация log.jsonl.
 *
 * Запуск: node --import ./test/setup.mjs --test test/t107-audit.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir, resetStoreStats, splitLog, storeStats } from '../lib/store.mjs'
import {
  decompressZstd,
  LogFormatError,
  MAX_FRAME_DECOMPRESSED_BYTES,
  MAX_HEADER_DECOMPRESSED_BYTES,
  readHeader,
} from '../lib/format.mjs'
import { decodeFrame, frameLength } from '../lib/frames.mjs'
import { titleOfLogBytes } from '../lib/titles.mjs'
import {
  assertSafeRepoDir,
  ensureRepo,
  MIRROR_MARKER_FILE,
  readMirrorMarker,
  UnsafeRepoDirError,
} from '../lib/git.mjs'
import {
  localPath,
  safeRel,
  UnsafePathError,
  walkFiles,
} from '../lib/yandex-webdav.mjs'
import { applyUpdateRun, pinnedSpec } from '../lib/update.js'
import { buildPlan, planFastPathStats, resetPlanFastPath } from '../lib/plan.mjs'
import { push } from '../lib/sync.mjs'
import { appendLog, LOG_ROTATE_BYTES } from '../index.js'

// --- helpers ---------------------------------------------------------------

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

function makeLog(header, events = []) {
  return Buffer.concat([frame(header), ...events.map(frame)])
}

const headerFor = (cwd, id) => ({ type: 'session', version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 })

async function makeHome() {
  return mkdtemp(join(tmpdir(), 'dsh-t107-'))
}

// --- D1: zstd bomb ----------------------------------------------------------

test('D1: кадр-бомба не распаковывается больше лимита — ошибка формата', () => {
  // 12 МиБ нулей сжимаются в сотни раз: без maxOutputLength это «бомба»
  // (предел кадра — 8 МиБ).
  const bomb = zstdCompressSync(Buffer.alloc(12 * 1024 * 1024))
  assert.throws(
    () => decompressZstd(bomb, MAX_FRAME_DECOMPRESSED_BYTES, 'кадр события'),
    (thrown) => {
      assert.ok(thrown instanceof LogFormatError, 'ошибка формата с понятным классом')
      assert.equal(thrown.code, 'format/too-large')
      assert.match(thrown.message, /предела/)
      return true
    },
  )
  // В пределах лимита — распаковывается нормально.
  const small = zstdCompressSync(Buffer.from('ok'))
  assert.equal(decompressZstd(small, MAX_FRAME_DECOMPRESSED_BYTES).toString('utf8'), 'ok')
  assert.equal(MAX_HEADER_DECOMPRESSED_BYTES, 1 << 20, 'заголовок — 1 МиБ')
  assert.equal(MAX_FRAME_DECOMPRESSED_BYTES, 8 << 20, 'кадр — 8 МиБ')
})

test('D1: decodeFrame и splitLog отвергают бомбу, чтение головы не падает', () => {
  const bomb = zstdCompressSync(Buffer.alloc(12 * 1024 * 1024))
  assert.equal(frameLength(bomb, 0) > 0, true, 'структура кадра валидна')
  assert.throws(() => decodeFrame(bomb, 0, bomb.length), /предела/)
  // Лог, где первый фрейм — бомба: заголовок не разбирается, splitLog бросает
  // ошибку формата (а не пытается развернуть мегабайты в память).
  assert.equal(readHeader(bomb), undefined, 'бомба-заголовок не считается заголовком')
  assert.throws(() => splitLog(bomb), /заголовок/)
  // Название сессии из такого лога — пусто, без падения и без раздувания.
  assert.equal(titleOfLogBytes(bomb), '')
})

// --- D2: safeRel / traversal / лимиты обхода --------------------------------

test('D2: safeRel отвергает «..», диски, NUL и слишком глубокие пути', () => {
  assert.equal(safeRel('sessions/p/x'), 'sessions/p/x')
  assert.equal(safeRel('/sessions/p/x/'), 'sessions/p/x')
  assert.equal(safeRel('sessions\\p\\x'), 'sessions/p/x')
  for (const bad of ['../evil', 'sessions/../../evil', 'C:/Windows', 'C:\\Windows', 'a/C:x', 'a\0b']) {
    assert.throws(() => safeRel(bad), UnsafePathError, `отвергнут путь ${JSON.stringify(bad)}`)
  }
  assert.throws(() => safeRel(Array(70).fill('d').join('/')), /глубокий/, 'лимит вложенности')
})

test('D2: localPath не выводит файл за пределы кеша', async () => {
  const root = await makeHome()
  try {
    const cache = join(root, 'cache')
    await mkdir(cache, { recursive: true })
    assert.equal(localPath(cache, 'sessions/p/x'), join(cache, 'sessions', 'p', 'x'))
    for (const bad of ['../evil', '../../etc/passwd']) {
      assert.throws(() => localPath(cache, bad), UnsafePathError, `не выходим из кеша: ${bad}`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('D2: walkFiles ограничен глубиной и числом записей', async () => {
  const root = await makeHome()
  try {
    const base = join(root, 'tree')
    let current = base
    for (let depth = 0; depth < 6; depth += 1) {
      current = join(current, `d${depth}`)
      await mkdir(current, { recursive: true })
      await writeFile(join(current, 'f'), 'x')
    }
    const shallow = []
    await assert.rejects(
      () => walkFiles(base, base, shallow, { maxDepth: 3 }),
      /вложенность/,
      'глубина ограничена',
    )
    const limited = []
    await assert.rejects(
      () => walkFiles(base, base, limited, { maxEntries: 3 }),
      /больше 3 записей/,
      'число посещённых записей ограничено',
    )
    const all = []
    await walkFiles(base, base, all)
    assert.equal(all.length, 6, 'обычный обход работает и лимиты не мешают')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- D3: коды API -----------------------------------------------------------

async function bootPlugin({ home, credentials, config } = {}) {
  if (config) await saveConfig(home, config)
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const { apply } = await import('../index.js')
  const routes = new Map()
  const cleanups = []
  apply({
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    tools: { register: () => {} },
    get: (name) => {
      if (name === 'sessionPersistence') return { list: async () => [] }
      if (name === 'credentials') return credentials
      return undefined
    },
  })
  return {
    call: async (path, payload, { rawBody } = {}) => {
      const route = routes.get(path)
      assert.notEqual(route, undefined, `маршрут ${path} зарегистрирован`)
      const response = await route.fetch(new Request(`http://local${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: rawBody ?? JSON.stringify(payload ?? {}),
      }))
      return { status: response.status, body: await response.json() }
    },
    dispose: () => {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch {
          // таймеры уже сняты
        }
      }
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    },
  }
}

async function makeEnv() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-t107-api-'))
  const home = join(root, 'home')
  const repoDir = join(root, 'mirror')
  const projectPath = join(root, 'work', 'alpha')
  await mkdir(home, { recursive: true })
  await mkdir(repoDir, { recursive: true })
  await mkdir(projectPath, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    repoDir,
    deviceId: 'device-t107',
    profile: { enabled: false, autoApply: false },
    workspace: { enabled: false },
    autoSync: { ...defaultConfig(home).autoSync, enabled: false },
  }
  config.projects = { alpha: { path: projectPath, title: 'alpha' } }
  await saveConfig(home, config)
  return { root, home, repoDir, projectPath, config }
}

test('D3: неизвестный action в /run — 400 и синхронизация не запускается', async () => {
  const env = await makeEnv()
  const boot = await bootPlugin({ home: env.home })
  try {
    const answer = await boot.call('/api/dsh-sync/run', { action: 'drop-tables' })
    assert.equal(answer.status, 400, 'неизвестный action — ошибка вызова')
    assert.equal(answer.body.ok, false)
    assert.equal(answer.body.code, 'request/invalid')
    assert.match(answer.body.message, /drop-tables/)
    // Синхронизация не начиналась: ни запуска, ни записи last-run.
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'last-run.json')), false, 'прогона не было')
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('D3: битый JSON — 400, действие не выполняется', async () => {
  const env = await makeEnv()
  const boot = await bootPlugin({ home: env.home })
  try {
    const answer = await boot.call('/api/dsh-sync/run', null, { rawBody: '{не json' })
    assert.equal(answer.status, 400, 'битый JSON — ошибка вызова')
    assert.equal(answer.body.code, 'request/invalid-json')
    assert.match(answer.body.message, /не JSON/)
    const prune = await boot.call('/api/dsh-sync/prune', null, { rawBody: '{{{' })
    assert.equal(prune.status, 400, 'битый JSON не превращается в «ничего не удалено» с кодом 200')
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'last-run.json')), false)
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- D5: обновление по sha и откат -----------------------------------------

test('D5: pinnedSpec принимает только 40-hex sha', () => {
  const sha = 'a'.repeat(40)
  assert.equal(pinnedSpec(sha), `github:mikhailnarzik-source/dsh-sessions-plugin#${sha}`)
  assert.equal(pinnedSpec(sha.toUpperCase()), `github:mikhailnarzik-source/dsh-sessions-plugin#${sha}`)
  assert.equal(pinnedSpec('main'), undefined)
  assert.equal(pinnedSpec('abc123'), undefined)
  assert.equal(pinnedSpec(undefined), undefined)
})

test('D5: успешная установка — по закреплённому sha, статус current', async () => {
  const installed = []
  const manager = {
    removeBundle: async (name) => { installed.push(`remove:${name}`) },
    installBundle: async (spec) => { installed.push(spec) },
  }
  const target = 'b'.repeat(40)
  const result = await applyUpdateRun({}, { manager, spec: pinnedSpec(target), previous: 'c'.repeat(40) })
  assert.equal(result.ok, true)
  assert.deepEqual(installed, ['remove:dsh-sessions', `github:mikhailnarzik-source/dsh-sessions-plugin#${target}`])
  assert.equal(result.spec, pinnedSpec(target))
  assert.equal(typeof result.at, 'string')
})

test('D5: сбой установки — откат на прежний коммит и статус ошибки', async () => {
  const calls = []
  let installs = 0
  const manager = {
    removeBundle: async () => { calls.push('remove') },
    installBundle: async (spec) => {
      calls.push(spec)
      installs += 1
      if (installs === 1) throw new Error('boom network')
    },
  }
  const previous = 'd'.repeat(40)
  const result = await applyUpdateRun({}, {
    manager,
    spec: `github:mikhailnarzik-source/dsh-sessions-plugin#${'e'.repeat(40)}`,
    previous,
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /boom network/)
  assert.equal(result.rollback, pinnedSpec(previous), 'откат на проверенный прежний коммит')
  assert.equal(result.rollbackOk, true)
  assert.equal(calls.length, 3, 'remove + неудачная установка + откат')
  assert.equal(calls[2], pinnedSpec(previous))
})

// --- D6: repoDir safety -----------------------------------------------------

test('D6: чужой git-каталог с незакоммиченными изменениями не инициализируется', async () => {
  const root = await makeHome()
  try {
    const foreign = join(root, 'foreign-code')
    await mkdir(foreign, { recursive: true })
    // Настоящий git-репозиторий с файлом проекта.
    const { execFileSync } = await import('node:child_process')
    execFileSync('git', ['init', '-q', '-b', 'main', foreign], { stdio: 'ignore' })
    await writeFile(join(foreign, 'main.js'), 'console.log(1)\n', 'utf8')
    await assert.rejects(
      () => assertSafeRepoDir(foreign),
      (error) => {
        assert.ok(error instanceof UnsafeRepoDirError)
        assert.equal(error.code, 'repo/unsafe')
        assert.match(error.message, /чужой git-репозиторий/)
        assert.match(error.message, /незакоммиченные изменения/)
        return true
      },
      'чужой репозиторий не трогаем',
    )
    assert.equal(existsSync(join(foreign, MIRROR_MARKER_FILE)), false, 'маркер в чужой каталог не записан')
    assert.equal(existsSync(join(foreign, 'main.js')), true, 'файл пользователя цел')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('D6: свой каталог зеркала помечается, старое зеркало без маркера — принимается', async () => {
  const root = await makeHome()
  try {
    // Пустой каталог — создаём и помечаем.
    const fresh = join(root, 'fresh')
    const created = await ensureRepo({ repoDir: fresh, branch: 'main' })
    assert.equal(created.ok, true)
    assert.equal(readMirrorMarker(fresh)?.kind, 'dsh-sync-mirror', 'маркер записан')
    assert.equal(existsSync(join(fresh, '.git')), true, 'git init выполнен')

    // Старое зеркало (есть sessions/) без маркера — присваиваем, не ломая.
    const legacy = join(root, 'legacy')
    await mkdir(join(legacy, 'sessions', 'alpha'), { recursive: true })
    await mkdir(join(legacy, '.git'), { recursive: true })
    await ensureRepo({ repoDir: legacy, branch: 'main' })
    assert.equal(readMirrorMarker(legacy)?.kind, 'dsh-sync-mirror', 'старое зеркало принято')

    // Чужой непустой каталог без git — отказ с понятным текстом.
    const foreign = join(root, 'photos')
    await mkdir(foreign, { recursive: true })
    await writeFile(join(foreign, 'IMG_0001.jpg'), 'x')
    await assert.rejects(() => ensureRepo({ repoDir: foreign }), /непустой каталог/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- D7: быстрый путь плана -------------------------------------------------

test('D7: повторный план не перечитывает неизменённые логи (storeStats)', async () => {
  const root = await makeHome()
  try {
    const home = join(root, 'home')
    const mirror = join(root, 'mirror')
    const projectPath = join(root, 'work', 'alpha')
    await mkdir(home, { recursive: true })
    await mkdir(mirror, { recursive: true })
    await mkdir(projectPath, { recursive: true })
    const config = { ...defaultConfig(home), backend: 'folder', deviceId: 'device-t107', repoDir: mirror }
    config.projects = { alpha: { path: projectPath, title: 'alpha' } }
    await saveConfig(home, config)

    const id = `session-${randomUUID()}`
    const bytes = makeLog(headerFor(projectPath, id), [{ type: 'text', seq: 0 }])
    const dir = localSessionDir(home, projectPath, id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), bytes)
    await push({ home, config })

    resetPlanFastPath()
    resetStoreStats()
    const first = await buildPlan({ home, config })
    const firstStats = storeStats()
    assert.equal(first.counts.same, 1, 'пара одинаковых логов')
    assert.ok(firstStats.sessionBytesReads > 0, 'первый план читает логи')
    const readsAfterFirst = planFastPathStats().logReads

    resetStoreStats()
    const second = await buildPlan({ home, config })
    const secondStats = storeStats()
    assert.equal(second.counts.same, 1, 'результат тот же')
    assert.equal(secondStats.sessionBytesReads, 0, 'второй план не читает байты логов — кэш по size+mtime+logHash')
    assert.equal(planFastPathStats().logReads, readsAfterFirst, 'новых чтений логов нет')
    assert.ok(planFastPathStats().hashHits + planFastPathStats().frameHits > 0, 'кэш использован')
    // Формат поля fastPath — аддитивный, для диагностики.
    assert.equal(typeof second.fastPath.logReads, 'number')
    assert.equal(second.fastPath.budget, 400)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- E: ротация журнала -----------------------------------------------------

test('E: log.jsonl ротируется при превышении предела', async () => {
  const root = await makeHome()
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const logDir = join(root, 'dsh-sessions')
    await mkdir(logDir, { recursive: true })
    await writeFile(join(logDir, 'log.jsonl'), 'x'.repeat(LOG_ROTATE_BYTES + 10), 'utf8')
    await appendLog('test', true, 'после ротации')
    const rotated = await stat(join(logDir, 'log.jsonl.1'))
    assert.ok(rotated.size > LOG_ROTATE_BYTES, 'старый журнал — в .1')
    const fresh = await readFile(join(logDir, 'log.jsonl'), 'utf8')
    assert.match(fresh, /после ротации/)
    assert.ok(fresh.length < 1000, 'новый журнал начинается заново')
    // Список файлов: ровно журнал и одна ротация, без мусора.
    assert.deepEqual((await readdir(logDir)).sort(), ['log.jsonl', 'log.jsonl.1'])
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(root, { recursive: true, force: true })
  }
})

// --- C2: секреты в /state и проверка доступа из сейфа -----------------------

test('C2: /state не отдаёт секреты, а проверки читают их из хранилища', async () => {
  const root = await makeHome()
  const home = join(root, 'home')
  const repoDir = join(root, 'mirror')
  const projectPath = join(root, 'work', 'alpha')
  await mkdir(home, { recursive: true })
  await mkdir(repoDir, { recursive: true })
  await mkdir(projectPath, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'webdav',
    repoDir,
    deviceId: 'device-secrets',
    webdavLogin: 'narzik',
    webdavPath: 'dsh-sync',
    webdavPasswordStored: true,
    profile: { enabled: false },
    workspace: { enabled: false },
    autoSync: { ...defaultConfig(home).autoSync, enabled: false },
  }
  config.projects = { alpha: { path: projectPath, title: 'alpha' } }
  await saveConfig(home, config)
  const stored = new Map([['DSH_SYNC_WEBDAV_PASSWORD', 'webdav-secret-pass'], ['DSH_SYNC_YANDEX_TOKEN', 'yandex-secret-token']])
  const credentials = {
    set: async (key, value) => { stored.set(key, value) },
    resolve: async (key) => (stored.has(key) ? { value: stored.get(key) } : undefined),
  }
  const boot = await bootPlugin({ home, credentials })
  try {
    const state = await boot.call('/api/dsh-sync/state', {})
    assert.equal(state.status, 200)
    const text = JSON.stringify(state.body)
    assert.equal(text.includes('webdav-secret-pass'), false, 'пароль WebDAV не попал в /state')
    assert.equal(text.includes('yandex-secret-token'), false, 'OAuth-токен не попал в /state')
    assert.equal(state.body.config.webdavPasswordStored, true, 'флаг «пароль сохранён»')
    const remote = state.body.checks.find(check => check.id === 'remote')
    assert.equal(remote.ok, true, 'проверка WebDAV видит пароль из сейфа, а не «не задан»')
    assert.match(remote.detail, /папка \/dsh-sync/)
    // Секреты не отдаёт и онбординг (только «есть/нет»).
    const onboarding = await boot.call('/api/dsh-sync/onboarding', {})
    const onboardingText = JSON.stringify(onboarding.body)
    assert.equal(onboardingText.includes('webdav-secret-pass'), false, 'онбординг без значения секрета')
    assert.equal(onboardingText.includes('yandex-secret-token'), false)
  } finally {
    boot.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('C2: yandex-check берёт OAuth-токен из хранилища секретов', async () => {
  const root = await makeHome()
  const home = join(root, 'home')
  const repoDir = join(root, 'cache')
  const projectPath = join(root, 'work', 'alpha')
  await mkdir(home, { recursive: true })
  await mkdir(repoDir, { recursive: true })
  await mkdir(projectPath, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'yandex',
    repoDir,
    deviceId: 'device-yandex',
    yandexPath: 'dsh-sync',
    yandexTokenStored: true,
    profile: { enabled: false },
    workspace: { enabled: false },
    autoSync: { ...defaultConfig(home).autoSync, enabled: false },
  }
  config.projects = { alpha: { path: projectPath, title: 'alpha' } }
  await saveConfig(home, config)
  const credentials = { resolve: async (key) => (key === 'DSH_SYNC_YANDEX_TOKEN' ? { value: 'vault-yandex-token' } : undefined) }
  const boot = await bootPlugin({ home, credentials })
  const calls = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), auth: init.headers?.authorization ?? '' })
    return { ok: true, status: 200, json: async () => ({ _embedded: { items: [] } }), text: async () => '' }
  }
  try {
    const answer = await boot.call('/api/dsh-sync/yandex-check', {})
    assert.equal(answer.status, 200)
    assert.equal(answer.body.ok, true, `проверка доступа прошла: ${answer.body.message}`)
    assert.ok(calls.length > 0, 'запрос к API Яндекс.Диска был')
    assert.match(calls[0].auth, /OAuth vault-yandex-token/, 'токен взят из сейфа')
  } finally {
    globalThis.fetch = previousFetch
    boot.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('C2: сохранение без поля backend не переключает webdav на git', async () => {
  const env = await makeEnv()
  const config = {
    ...env.config,
    backend: 'webdav',
    webdavLogin: 'user',
    webdavPath: 'dsh-sync',
    webdavPasswordStored: true,
  }
  await saveConfig(env.home, config)
  const boot = await bootPlugin({ home: env.home })
  try {
    const saved = await boot.call('/api/dsh-sync/config', {
      webdavLogin: 'user',
      webdavPath: 'dsh-sync',
      projectId: 'alpha',
      projectPath: env.projectPath,
    })
    assert.equal(saved.status, 200, `настройки сохранены: ${saved.body?.message ?? ''}`)
    const onDisk = JSON.parse(await readFile(join(env.home, 'dsh-sync.json'), 'utf8'))
    assert.equal(onDisk.backend, 'webdav', 'бэкенд не сброшен в git')
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- D4: CLI repair атомарно и с бэкапом ------------------------------------

test('D4: CLI repair пишет атомарно с бэкапом, --dry-run не меняет файл', async () => {
  const root = await makeHome()
  const home = join(root, 'home')
  try {
    const projectPath = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
    const id = `session-${randomUUID()}`
    const dir = localSessionDir(home, projectPath, id)
    await mkdir(dir, { recursive: true })
    const header = headerFor(projectPath, id)
    // Событие ссылается на чужой sessionId — repair должен поправить.
    const broken = Buffer.concat([
      frame(header),
      frame({ type: 'custom', seq: 5, data: { sessionId: 'session-other' } }),
    ])
    const logPath = join(dir, 'session.v4.jsonl.zstd')
    await writeFile(logPath, broken)

    const { spawn } = await import('node:child_process')
    const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
    const run = (args) => new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, ...args, '--home', home], { windowsHide: true })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('close', code => resolve({ code, stdout, stderr }))
    })

    // Сухой прогон: файл не меняется и бэкапа нет.
    const dry = await run(['repair', '--dry-run'])
    assert.equal(dry.code, 0, `dry-run код 0: ${dry.stderr}`)
    assert.match(dry.stdout, /сухой прогон/)
    assert.deepEqual(await readFile(logPath), broken, 'dry-run не изменил лог')
    assert.equal(existsSync(`${logPath}.bak-last`), false, 'dry-run не создал бэкап')

    // Настоящий прогон: атомарная запись + бэкап прежней версии.
    const fixed = await run(['repair'])
    assert.equal(fixed.code, 0, `repair код 0: ${fixed.stderr}`)
    assert.match(fixed.stdout, /исправлено событий 1/)
    assert.deepEqual(await readFile(`${logPath}.bak-last`), broken, 'бэкап содержит прежнюю версию')
    const repaired = await readFile(logPath)
    const decoded = decodeFrame(repaired, 0, repaired.length)
    assert.match(decoded, new RegExp(id), 'ссылка исправлена на id заголовка')
    assert.equal(decoded.includes('session-other'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
