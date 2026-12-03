/**
 * API host-части: лимиты тела/ids и валидация projectId из зеркала (P1 аудита).
 *
 * - тело запроса больше 1 МБ — 413 request/body-too-large, действие не запускается;
 * - массив ids обрезается до 500 без дублей (нормализатор в index.js);
 * - projectId из надгробий другого устройства с `..\..` не уводит пути за
 *   пределы зеркала: восстановление сессии не переименовывает файлы снаружи.
 *
 * Запуск: node --import ./test/setup.mjs --test test/api-limits.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { rm } from 'node:fs/promises'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import {
  MAX_REQUEST_BODY_BYTES,
  MAX_REQUEST_IDS,
  normalizeIdList,
  safeProjectId,
  syncChildEnv,
} from '../index.js'

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

function makeLog(header, events = []) {
  return Buffer.concat([frame(header), ...events.map(frame)])
}

/** Ответ host-маршрута через Request — как его зовёт connection.fetch. */
async function bootPlugin({ home, credentials }) {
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
      const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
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

async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-api-limits-'))
  const home = join(root, 'home')
  const repoDir = join(root, 'mirror')
  const projectPath = join(root, 'work', 'alpha')
  await mkdir(home, { recursive: true })
  await mkdir(repoDir, { recursive: true })
  await mkdir(projectPath, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    deviceId: 'device-api-limits',
    repoDir,
    profile: { enabled: false },
    workspace: { enabled: false },
    autoSync: { enabled: false, version: 2 },
    sync: { autoPrune: false },
  }
  config.projects = { alpha: { path: projectPath, title: 'alpha' } }
  await saveConfig(home, config)
  return { root, home, repoDir, projectPath }
}

// --- нормализация ids и projectId ------------------------------------------

test('ids: массив обрезается до 500, дубли и не-строки отбрасываются', () => {
  assert.equal(MAX_REQUEST_IDS, 500)
  const ids = Array.from({ length: 10_000 }, (_, index) => `session-${index}`)
  ids.push(null, 42, '')
  const normalized = normalizeIdList(ids)
  assert.equal(normalized.length, 500, 'не больше 500 ids за запрос')
  assert.equal(normalized[0], 'session-0')
  assert.equal(normalized[499], 'session-499')
  assert.equal(normalizeIdList(['session-a', 'session-a', ' session-b ']).length, 2, 'дубли убраны')
  assert.deepEqual(normalizeIdList('session-one'), ['session-one'], 'одиночный id принимается')
  assert.deepEqual(normalizeIdList(undefined), [])
  assert.deepEqual(normalizeIdList(42), [], 'не-строка не превращается в id')
  const many = Array.from({ length: 900 }, (_, index) => `session-${index}`)
  assert.equal(normalizeIdList(many, 10).length, 10, 'явный лимит уважается')
})

test('projectId из зеркала: `..\\..` нормализуется и не остаётся путём', () => {
  assert.equal(safeProjectId('alpha'), 'alpha', 'обычный id не меняется (регистр сохранён)')
  assert.equal(safeProjectId('..\\..\\evil'), '..-..-evil', 'разделители пути убраны')
  assert.equal(safeProjectId('../../evil'), '..-..-evil')
  assert.equal(safeProjectId('..'), '')
  assert.equal(safeProjectId('.'), '')
  assert.equal(safeProjectId(''), '')
  assert.equal(safeProjectId(undefined), '')
  for (const value of ['..\\..\\evil', '../../evil', 'C:\\Windows\\Temp', '\\\\server\\share']) {
    const safe = safeProjectId(value)
    assert.equal(safe.includes('/'), false, `в ${value} не осталось /`)
    assert.equal(safe.includes('\\'), false, `в ${value} не осталось \\`)
    assert.notEqual(safe, '.')
    assert.notEqual(safe, '..')
  }
})

test('секреты в child-env: только нужные ключи, config не мутируется', () => {
  const previousToken = process.env.GITHUB_TOKEN
  const previousPassword = process.env.DSH_SYNC_WEBDAV_PASSWORD
  const config = { backend: 'webdav', webdavPassword: 'app-password', secondary: { webdavPassword: 'app-password' } }
  const env = syncChildEnv(config, 'gh-token')
  assert.deepEqual(Object.keys(env).sort(), ['DSH_SYNC_WEBDAV_PASSWORD', 'GITHUB_TOKEN'])
  assert.equal(env.GITHUB_TOKEN, 'gh-token')
  assert.equal(env.DSH_SYNC_WEBDAV_PASSWORD, 'app-password')
  // Пустые секреты не попадают в env: лишних ключей нет.
  assert.deepEqual(syncChildEnv({ backend: 'git' }, ''), {})
  assert.deepEqual(syncChildEnv({ backend: 'git', secondary: { backend: 'webdav' } }, ''), {})
  // host process.env не тронут: значения остались прежними.
  assert.equal(process.env.GITHUB_TOKEN, previousToken)
  assert.equal(process.env.DSH_SYNC_WEBDAV_PASSWORD, previousPassword)
})

// --- HTTP: лимит тела -------------------------------------------------------

test('API: тело больше 1 МБ → 413, действие не запускается', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin({ home: env.home })
  try {
    const big = JSON.stringify({ action: 'sync', pad: 'x'.repeat(MAX_REQUEST_BODY_BYTES + 512) })
    const answer = await boot.call('/api/dsh-sync/run', {}, { rawBody: big })
    assert.equal(answer.status, 413, 'слишком большое тело — 413')
    assert.equal(answer.body.ok, false)
    assert.equal(answer.body.code, 'request/body-too-large')
    assert.match(answer.body.message, /больше 1000000 байт/)

    // Маленькое тело обрабатывается как обычно (маршрут без побочек).
    const small = await boot.call('/api/dsh-sync/notifications', { since: 0 })
    assert.equal(small.status, 200)
    assert.equal(small.body.ok, true)
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- HTTP: projectId из надгробий не уводит paths из зеркала ----------------

test('restore: projectId `..\\..` из надгробия не переименовывает файлы вне зеркала', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin({ home: env.home })
  try {
    const id = 'abc123'
    const canonical = `session-${id}`
    // «Живая» копия лежит НЕ в зеркале: ровно туда ведёт journey join(...,
    // 'sessions', '..\\..\\evil', ...). Без валидации restore переименовал бы её.
    const outside = join(env.root, 'evil', id)
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'session.v4.jsonl.zstd'), makeLog(
      { type: 'session', version: 4, id, createdAt: Date.now(), cwd: '/dsh-sync/projects/alpha', isSeeded: false, delegationDepth: 0 },
      [{ type: 'user/message', data: { content: [{ type: 'text', text: 'вне зеркала' }] } }],
    ))
    // Надгробие с враждебным projectId: так могло прийти с другого устройства.
    await writeFile(join(env.repoDir, 'tombstones.json'), `${JSON.stringify({
      version: 2,
      sessions: {
        [id]: {
          at: new Date().toISOString(),
          device: 'device-other',
          reason: 'manual',
          by: 'owner',
          projectId: '..\\..\\evil',
        },
      },
    }, null, 2)}\n`, 'utf8')

    const answer = await boot.call('/api/dsh-sync/restore', { id })
    assert.equal(answer.status, 200, `restore прошёл: ${answer.body?.message ?? ''}`)
    assert.equal(answer.body.ok, true)
    assert.deepEqual(answer.body.restoredIds, [canonical])

    // Главное: за пределами зеркала ничего не создано и не переименовано.
    assert.equal(existsSync(join(env.root, 'evil', canonical)), false, 'файл не создан вне зеркала')
    assert.equal(existsSync(join(env.root, 'evil', id)), true, 'исходная копия не переименована')
    assert.equal(existsSync(join(env.repoDir, 'sessions', '..-..-evil')), false, 'и внутри зеркала каталог-обманка не создан')
    // В журнале восстановления нет «успешного» id-фикса за пределами зеркала.
    assert.equal(Array.isArray(answer.body.idFixed), false, 'переименовывать было нечего')
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})
