/**
 * P1-2C: ownerDevice = создавшее устройство для всех сессий (вариант C).
 *
 * Проверяем новый `lib/owner-rules.mjs` на temp DSH и temp зеркале (живой
 * `~/.dsh` не трогаем):
 * - `normalizePathKey` — Windows: нижний регистр, `/`→`\`, без хвостового `\`;
 *   POSIX: регистр сохраняется;
 * - `mirrorSidecarsById` — sidecar'ы зеркала по id, битые/конфликтные копии
 *   пропускаются, лимит соблюдается;
 * - `planOwnerRules` — локальная сессия со sidecar на локальном пути получает
 *   владельца, локальная без sidecar тоже, импортированная с чужого пути (J:)
 *   пропускается, уже с владельцем не трогается, protect ставится;
 * - `migrateOwnerRules` — dry-run ничего не пишет, apply делает бэкап, сливает
 *   правила (не затирая другие поля), пишет копию профиля в зеркало, повторный
 *   apply идемпотентен;
 * - `autoAssignOwners` — новая локальная сессия получает владельца, импорт нет,
 *   `rules.autoOwner=false` выключает;
 * - CLI `dsh-sync rules owners [--apply] [--json]` — dry-run ничего не пишет;
 * - host-маршрут `POST /api/dsh-sync/rules/owners` — без confirm план, с confirm
 *   применяет.
 *
 * Запуск: node --import ./test/setup.mjs --test test/owner-rules.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defaultConfig, loadConfig, saveConfig } from '../lib/config.mjs'
import { projectKey } from '../lib/format.mjs'
import { emptyRules, writeSessionRules } from '../lib/session-rules.mjs'
import {
  autoAssignOwners,
  firstSeenProjects,
  migrateOwnerRules,
  mirrorSidecarsById,
  normalizePathKey,
  planOwnerRules,
  releaseLegacyAutoOwners,
} from '../lib/owner-rules.mjs'

const HOME_PATH = 'E:\\DeepSeek Harness'
const JOB_PATH = 'J:\\Harness'
const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url))

// --- общие помощники --------------------------------------------------------

/** Temp-окружение: home DSH, зеркало, конфиг «домашней» машины. */
async function makeEnv({ deviceId = 'device-home', autoOwner = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-owner-rules-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  await mkdir(home, { recursive: true })
  await mkdir(join(mirror, 'sessions'), { recursive: true })
  const config = defaultConfig(home)
  config.deviceId = deviceId
  config.repoDir = mirror
  config.projects = { harness: { path: HOME_PATH, title: 'Harness' } }
  config.rules = { autoOwner }
  await saveConfig(home, config)
  return {
    root,
    home,
    mirror,
    config,
    rulesPath: join(home, 'dsh-sync', 'session-rules.json'),
    profilePath: join(mirror, 'profile', 'session-rules.json'),
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

/** Sidecar зеркала: sessions/<project>/<id>/session.json. */
async function writeSidecar(mirror, project, id, payload) {
  const dir = join(mirror, 'sessions', project, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.json'), typeof payload === 'string' ? payload : `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

/** Локальная папка сессии (без чтения лога: CLI видит id по каталогу). */
async function writeLocalSession(home, projectPath, id) {
  const dir = join(home, 'sessions', projectKey(projectPath), id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.from([1, 2, 3]))
  return id
}

/** Прочитать правила с диска. */
async function rulesOnDisk(env) {
  return JSON.parse(await readFile(env.rulesPath, 'utf8'))
}

/** Список файлов бэкапа правил (пути). */
async function backupFiles(env) {
  const dir = join(env.home, 'dsh-sync', 'backups')
  if (!existsSync(dir)) return []
  const stamps = await readdir(dir)
  return stamps.map((stamp) => join(dir, stamp, 'session-rules.before-owner.json'))
}

/** Инициализировать git-репозиторий зеркала и закоммитить текущее состояние. */
function gitInit(mirror) {
  const run = (args) => spawnSync('git', ['-C', mirror, ...args], { encoding: 'utf8', windowsHide: true })
  if (run(['init']).status !== 0) return false
  return true
}

function gitCommit(mirror, message) {
  const run = (args) => spawnSync('git', ['-C', mirror, ...args], { encoding: 'utf8', windowsHide: true })
  if (run(['add', '-A']).status !== 0) return false
  return run(['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', message]).status === 0
}

// --- 1. normalizePathKey ----------------------------------------------------

test('normalizePathKey: Windows — нижний регистр, / → \\, без хвостового слэша', () => {
  assert.equal(normalizePathKey('E:/DeepSeek Harness/'), 'e:\\deepseek harness')
  assert.equal(normalizePathKey('  E:\\DeepSeek Harness  '), 'e:\\deepseek harness')
  assert.equal(normalizePathKey('J:\\Harness\\'), 'j:\\harness')
  assert.equal(normalizePathKey(''), '')
  assert.equal(normalizePathKey(undefined), '')
  // Один и тот же путь в разной записи даёт один ключ.
  assert.equal(normalizePathKey('E:\\DeepSeek Harness\\'), normalizePathKey('e:/deepseek harness'))
})

test('normalizePathKey: POSIX — регистр сохраняется, хвостовой / убирается', () => {
  assert.equal(normalizePathKey('/Home/Work/'), '/Home/Work')
  assert.equal(normalizePathKey('/home/work'), '/home/work')
})

// --- 2. mirrorSidecarsById --------------------------------------------------

test('mirrorSidecarsById: sidecar по id, битые и конфликтные копии пропускаются', async () => {
  const env = await makeEnv()
  try {
    await writeSidecar(env.mirror, 'harness', 'local-a', { id: 'local-a', project: 'harness', path: HOME_PATH })
    await writeSidecar(env.mirror, 'harness', 'imported-b', { id: 'imported-b', project: 'harness', path: JOB_PATH })
    await writeSidecar(env.mirror, 'harness', 'broken-c', '{ это не json')
    // Конфликтующая копия облака — не сессия.
    await writeSidecar(env.mirror, 'harness', 'Конфликтующая копия local-a', { id: 'local-a', path: JOB_PATH })
    const map = await mirrorSidecarsById(env.mirror)
    assert.equal(map.size, 2, 'две живые сессии, битая и конфликтная пропущены')
    const a = map.get('session-local-a')
    assert.ok(Array.isArray(a) && a.length === 1, 'sidecar сгруппирован по id')
    assert.equal(a[0].project, 'harness')
    assert.equal(a[0].path, HOME_PATH)
    assert.equal(map.get('session-imported-b')[0].path, JOB_PATH)
    assert.equal(map.has('session-broken-c'), false)
  } finally {
    await env.cleanup()
  }
})

test('mirrorSidecarsById: нет зеркала и лимит — не падает', async () => {
  const env = await makeEnv()
  try {
    assert.equal((await mirrorSidecarsById(join(env.root, 'нет-зеркала'))).size, 0)
    assert.equal((await mirrorSidecarsById('')).size, 0)
    for (const id of ['a', 'b', 'c']) {
      await writeSidecar(env.mirror, 'harness', id, { id, path: HOME_PATH })
    }
    const limited = await mirrorSidecarsById(env.mirror, { limit: 2 })
    assert.ok(limited.size <= 2, 'лимит sidecar соблюдается')
  } finally {
    await env.cleanup()
  }
})

// --- 3. planOwnerRules ------------------------------------------------------

test('planOwnerRules: локальные получают владельца, импорт без истории — ambiguous', async () => {
  const env = await makeEnv()
  try {
    await writeSidecar(env.mirror, 'harness', 'local-a', { id: 'local-a', project: 'harness', path: HOME_PATH })
    // Та же сессия во втором проекте с тем же локальным путём — всё ещё «своя».
    await writeSidecar(env.mirror, 'harness-copy', 'local-a', { id: 'local-a', project: 'harness-copy', path: HOME_PATH })
    await writeSidecar(env.mirror, 'harness', 'imported-b', { id: 'imported-b', project: 'harness', path: JOB_PATH })
    await writeSidecar(env.mirror, 'harness', 'owned-c', { id: 'owned-c', project: 'harness', path: JOB_PATH })
    await writeSessionRules(env.home, {
      ...emptyRules(),
      sessions: {
        'session-owned-c': { ownerDevice: 'device-home', protect: true, updatedAt: '2026-11-25T00:00:00.000Z' },
      },
    })

    const plan = await planOwnerRules({
      home: env.home,
      config: env.config,
      localSessions: ['local-a', 'local-new', 'imported-b', 'owned-c'],
    })

    assert.equal(plan.deviceId, 'device-home')
    assert.equal(plan.total, 4, 'все локальные сессии посчитаны')
    assert.equal(plan.firstSeenUnavailable, true, 'истории git нет — план это видит')
    assert.equal(plan.skippedForeign, 0)
    assert.equal(plan.skippedAmbiguous, 1, 'импорт без истории — неоднозначно, не назначаем')
    assert.equal(plan.alreadyOwned, 1, 'сессия с владельцем не трогается')
    assert.equal(plan.entries.length, 2, 'к назначению две локальные сессии')

    const byId = new Map(plan.entries.map((entry) => [entry.id, entry]))
    const localA = byId.get('session-local-a')
    assert.equal(localA.ownerDevice, 'device-home')
    assert.equal(localA.protect, true)
    assert.equal(localA.reason, 'local-sidecar')
    assert.ok(localA.evidence.some((item) => item.path === HOME_PATH), 'в evidence — локальный путь')

    const localNew = byId.get('session-local-new')
    assert.equal(localNew.reason, 'local-new', 'сессия без sidecar — новая локальная')
    assert.equal(localNew.ownerDevice, 'device-home')
    assert.equal(byId.has('session-imported-b'), false, 'импортированной владельца не назначаем')
    assert.equal(byId.has('session-owned-c'), false, 'существующий ownerDevice не перезаписывается')
    assert.equal(plan.ambiguous[0].id, 'session-imported-b')
    assert.equal(plan.ambiguous[0].reason, 'ambiguous-sidecar')
  } finally {
    await env.cleanup()
  }
})

test('planOwnerRules: protect не перезаписывается, если задан явно', async () => {
  const env = await makeEnv()
  try {
    await writeSidecar(env.mirror, 'harness', 'local-a', { id: 'local-a', path: HOME_PATH })
    await writeSessionRules(env.home, {
      ...emptyRules(),
      sessions: { 'session-local-a': { protect: false, maxMb: 5, updatedAt: '2026-11-25T00:00:00.000Z' } },
    })
    const plan = await planOwnerRules({ home: env.home, config: env.config, localSessions: ['local-a'] })
    assert.equal(plan.entries.length, 1)
    assert.equal(plan.entries[0].protect, false, 'явный protect:false сохраняется')
    assert.equal(plan.entries[0].ownerDevice, 'device-home')
    assert.equal(plan.firstSeenUnavailable, true)
  } finally {
    await env.cleanup()
  }
})

// --- 4. migrateOwnerRules ---------------------------------------------------

test('migrateOwnerRules: dry-run ничего не пишет', async () => {
  const env = await makeEnv()
  try {
    await writeLocalSession(env.home, HOME_PATH, 'local-a')
    await writeLocalSession(env.home, HOME_PATH, 'imported-b')
    await writeSidecar(env.mirror, 'harness', 'local-a', { id: 'local-a', path: HOME_PATH })
    await writeSidecar(env.mirror, 'harness', 'imported-b', { id: 'imported-b', path: JOB_PATH })
    const before = { ...emptyRules(), sessions: { 'session-keep': { protect: true, updatedAt: '2026-11-25T00:00:00.000Z' } } }
    await writeSessionRules(env.home, before)
    const rulesBefore = await readFile(env.rulesPath, 'utf8')

    const result = await migrateOwnerRules({ home: env.home, config: env.config, apply: false })
    assert.equal(result.applied, false)
    assert.equal(result.planned, 1, 'в план попала одна локальная сессия')
    assert.equal(result.skippedAmbiguous, 1, 'импорт без истории — ambiguous')
    assert.equal(result.firstSeenUnavailable, true)
    assert.equal(result.assigned, 0)
    assert.equal(result.backup, null)
    assert.equal(await readFile(env.rulesPath, 'utf8'), rulesBefore, 'файл правил не изменился')
    assert.equal(existsSync(env.profilePath), false, 'копия в зеркало не пишется')
    assert.equal((await backupFiles(env)).length, 0, 'бэкап не создаётся')
  } finally {
    await env.cleanup()
  }
})

test('migrateOwnerRules: apply делает бэкап, пишет правила и профиль в зеркало', async () => {
  const env = await makeEnv()
  try {
    await writeLocalSession(env.home, HOME_PATH, 'local-a')
    await writeLocalSession(env.home, HOME_PATH, 'imported-b')
    await writeSidecar(env.mirror, 'harness', 'local-a', { id: 'local-a', path: HOME_PATH })
    await writeSidecar(env.mirror, 'harness', 'imported-b', { id: 'imported-b', path: JOB_PATH })
    await writeSessionRules(env.home, {
      ...emptyRules(),
      sessions: {
        'session-keep': { preset: 'keep', protect: true, maxMb: 5, ownerDevice: 'device-home', updatedAt: '2026-11-25T00:00:00.000Z' },
      },
      matches: [{ workspaceId: 'alpha', preset: 'control', updatedAt: '2026-11-25T00:00:00.000Z' }],
    })

    const result = await migrateOwnerRules({ home: env.home, config: env.config, apply: true })
    assert.equal(result.applied, true)
    assert.equal(result.assigned, 1)
    assert.equal(result.skippedAmbiguous, 1, 'импорт без истории — ambiguous')
    assert.equal(result.firstSeenUnavailable, true)
    assert.ok(result.backup !== null && existsSync(result.backup), 'бэкап создан')
    const backup = JSON.parse(await readFile(result.backup, 'utf8'))
    assert.equal(backup.sessions['session-keep'].ownerDevice, 'device-home', 'бэкап — прежние правила')

    const saved = await rulesOnDisk(env)
    assert.equal(saved.sessions['session-local-a'].ownerDevice, 'device-home')
    assert.equal(saved.sessions['session-local-a'].protect, true)
    assert.ok(typeof saved.sessions['session-local-a'].updatedAt === 'string' && saved.sessions['session-local-a'].updatedAt !== '')
    // Другие поля/записи не затёрты.
    assert.equal(saved.sessions['session-keep'].preset, 'keep')
    assert.equal(saved.sessions['session-keep'].maxMb, 5)
    assert.equal(saved.sessions['session-keep'].updatedAt, '2026-11-25T00:00:00.000Z')
    assert.equal(saved.matches[0].workspaceId, 'alpha')
    assert.equal(saved.sessions['session-imported-b'], undefined, 'импорт не получил владельца')

    assert.equal(result.profileWritten, true)
    const profile = JSON.parse(await readFile(env.profilePath, 'utf8'))
    assert.equal(profile.sessions['session-local-a'].ownerDevice, 'device-home', 'правило уехало в профиль зеркала')
    assert.equal(saved.sessions['session-local-a'].autoOwner, false, 'ручная миграция не помечается как авто')
    const released = await releaseLegacyAutoOwners({ home: env.home })
    assert.equal(released.released, 0, 'ручной владелец не снимается')
    const afterRelease = await rulesOnDisk(env)
    assert.equal(afterRelease.sessions['session-local-a'].ownerDevice, 'device-home', 'владелец сохранён после cleanup')
  } finally {
    await env.cleanup()
  }
})

test('migrateOwnerRules: повторный apply идемпотентен', async () => {
  const env = await makeEnv()
  try {
    await writeLocalSession(env.home, HOME_PATH, 'local-a')
    await writeSidecar(env.mirror, 'harness', 'local-a', { id: 'local-a', path: HOME_PATH })
    const first = await migrateOwnerRules({ home: env.home, config: env.config, apply: true })
    assert.equal(first.assigned, 1)
    const rulesAfterFirst = await readFile(env.rulesPath, 'utf8')
    const backupsAfterFirst = (await backupFiles(env)).length

    const second = await migrateOwnerRules({ home: env.home, config: env.config, apply: true })
    assert.equal(second.planned, 0, 'назначать больше нечего')
    assert.equal(second.assigned, 0)
    assert.equal(second.backup, null, 'лишний бэкап не создаётся')
    assert.equal(await readFile(env.rulesPath, 'utf8'), rulesAfterFirst, 'файл не переписан')
    assert.equal((await backupFiles(env)).length, backupsAfterFirst)
  } finally {
    await env.cleanup()
  }
})

test('migrateOwnerRules: битый sidecar не роняет миграцию', async () => {
  const env = await makeEnv()
  try {
    await writeLocalSession(env.home, HOME_PATH, 'local-a')
    await writeLocalSession(env.home, HOME_PATH, 'broken')
    await writeSidecar(env.mirror, 'harness', 'broken', '{ nope')
    await writeSidecar(env.mirror, 'harness', 'local-a', { id: 'local-a', path: HOME_PATH })
    const result = await migrateOwnerRules({ home: env.home, config: env.config, apply: true })
    assert.equal(result.assigned, 1, 'здоровая сессия назначена, битая пропущена')
    assert.equal((await rulesOnDisk(env)).sessions['session-broken'], undefined)
  } finally {
    await env.cleanup()
  }
})

// --- 5. autoAssignOwners ----------------------------------------------------

test('autoAssignOwners: новая локальная сессия получает владельца, импорт — нет', async () => {
  const env = await makeEnv()
  try {
    await writeSidecar(env.mirror, 'harness', 'imported-b', { id: 'imported-b', path: JOB_PATH })
    await writeSidecar(env.mirror, 'harness', 'local-with-sidecar', { id: 'local-with-sidecar', path: HOME_PATH })

    const result = await autoAssignOwners({
      home: env.home,
      config: env.config,
      localSessions: ['local-new', 'imported-b', 'local-with-sidecar'],
    })
    assert.equal(result.assigned, 1, 'автоназначение — только новой локальной без sidecar')
    assert.equal(result.entries[0].id, 'session-local-new')
    assert.equal(result.entries[0].reason, 'local-new')
    const saved = await rulesOnDisk(env)
    assert.equal(saved.sessions['session-local-new'].ownerDevice, 'device-home')
    assert.equal(saved.sessions['session-imported-b'], undefined, 'импортированной владельца не назначаем')
    assert.equal(saved.sessions['session-local-with-sidecar'], undefined, 'у сессии со своим sidecar авто не срабатывает')
  } finally {
    await env.cleanup()
  }
})

test('autoAssignOwners: rules.autoOwner=false выключает автоназначение', async () => {
  const env = await makeEnv({ autoOwner: false })
  try {
    const result = await autoAssignOwners({ home: env.home, config: env.config, localSessions: ['local-new'] })
    assert.equal(result.assigned, 0)
    assert.equal(result.disabled, true)
    assert.equal(existsSync(env.rulesPath), false, 'правила не создаются')
  } finally {
    await env.cleanup()
  }
})

test('config: rules.autoOwner по умолчанию false, старый true мигрирует', async () => {
  const env = await makeEnv()
  try {
    assert.equal(defaultConfig(env.home).rules.autoOwner, false, 'defaultConfig: выключено')
    // Старый конфиг без блока rules получает выключенное значение.
    const legacy = JSON.parse(await readFile(join(env.home, 'dsh-sync.json'), 'utf8'))
    delete legacy.rules
    await writeFile(join(env.home, 'dsh-sync.json'), JSON.stringify(legacy, null, 2), 'utf8')
    assert.equal((await loadConfig(env.home)).rules.autoOwner, false, 'старый конфиг без rules: выключено')

    // Старая версия записывала autoOwner:true как умолчание — мигрируем на false.
    const disabled = JSON.parse(await readFile(join(env.home, 'dsh-sync.json'), 'utf8'))
    disabled.rules = { autoOwner: true }
    await writeFile(join(env.home, 'dsh-sync.json'), JSON.stringify(disabled, null, 2), 'utf8')
    const migrated = await loadConfig(env.home)
    assert.equal(migrated.rules.autoOwner, false, 'унаследованный true выключается')
    assert.equal(migrated.rules.ownerBlockingMigration, 2)
    await saveConfig(env.home, migrated)
    const saved = JSON.parse(await readFile(join(env.home, 'dsh-sync.json'), 'utf8'))
    assert.equal(saved.rules.autoOwner, false, 'после сохранения конфига миграция на диске')
  } finally {
    await env.cleanup()
  }
})

test('releaseLegacyAutoOwners: авто-правило удаляется целиком, явное и ручное правила остаются', async () => {
  const env = await makeEnv({ autoOwner: true })
  try {
    const rules = emptyRules()
    const at = new Date().toISOString()
    rules.sessions['session-auto'] = { protect: true, ownerDevice: 'device-home', updatedAt: at }
    rules.sessions['session-auto-marked'] = { protect: true, ownerDevice: 'device-home', autoOwner: true, updatedAt: at }
    rules.sessions['session-auto-remnant'] = { protect: true, updatedAt: at }
    rules.sessions['session-explicit'] = { protect: true, ownerDevice: 'device-home', syncMode: 'local', updatedAt: at }
    rules.sessions['session-manual'] = { protect: true, ownerDevice: 'device-home', autoOwner: false, updatedAt: at }
    await writeSessionRules(env.home, rules)
    const result = await releaseLegacyAutoOwners({ home: env.home, now: '2026-12-15T08:30:00.000Z' })
    assert.equal(result.released, 3)
    const after = JSON.parse(await readFile(env.rulesPath, 'utf8'))
    assert.equal(after.sessions['session-auto'], undefined, 'унаследованное авто-правило удалено целиком')
    assert.equal(after.sessions['session-auto-marked'], undefined, 'помеченное авто-правило удалено')
    assert.equal(after.sessions['session-auto-remnant'], undefined, 'protect-only остаток авто-правила удалён')
    assert.equal(after.sessions['session-explicit'].ownerDevice, 'device-home', 'явное правило не тронуто')
    assert.equal(after.sessions['session-manual'].ownerDevice, 'device-home', 'ручное правило не тронуто')
    assert.equal(existsSync(env.profilePath), false, 'очистка не пишет в зеркало в обход лока')
  } finally {
    await env.cleanup()
  }
})

// --- 6. CLI -----------------------------------------------------------------

test('CLI rules owners: dry-run показывает план и ничего не пишет', async () => {
  const env = await makeEnv()
  try {
    await writeLocalSession(env.home, HOME_PATH, 'local-a')
    await writeLocalSession(env.home, HOME_PATH, 'local-new')
    await writeLocalSession(env.home, HOME_PATH, 'imported-b')
    await writeSidecar(env.mirror, 'harness', 'local-a', { id: 'local-a', path: HOME_PATH })
    await writeSidecar(env.mirror, 'harness', 'imported-b', { id: 'imported-b', path: JOB_PATH })

    const run = spawnSync(process.execPath, [CLI, 'rules', 'owners', '--home', env.home], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: env.home },
    })
    assert.equal(run.status, 0, `CLI dry-run без ошибок: ${run.stderr}`)
    assert.match(run.stdout, /история git зеркала недоступна/)
    assert.match(run.stdout, /к назначению:\s+2/)
    assert.match(run.stdout, /пропущено чужих.*:\s+0/)
    assert.match(run.stdout, /неоднозначных.*:\s+1/, 'импорт без истории — ambiguous')
    assert.match(run.stdout, /уже с владельцем:\s+0/)
    assert.match(run.stdout, /--apply/)
    assert.equal(existsSync(env.rulesPath), false, 'dry-run не создал файл правил')
    assert.equal((await backupFiles(env)).length, 0, 'dry-run не создал бэкап')
  } finally {
    await env.cleanup()
  }
})

test('CLI rules owners --apply: пишет правила и бэкап; --json отдаёт сводку', async () => {
  const env = await makeEnv()
  try {
    await writeLocalSession(env.home, HOME_PATH, 'own-home')
    await writeLocalSession(env.home, HOME_PATH, 'foreign-work')
    if (!gitInit(env.mirror)) return
    // История: own-home впервые появилась с локальным путём E:, foreign-work — с J:.
    await writeSidecar(env.mirror, 'deepseek-harness', 'own-home', { id: 'own-home', project: 'deepseek-harness', path: HOME_PATH })
    await writeSidecar(env.mirror, 'harness', 'foreign-work', { id: 'foreign-work', project: 'harness', path: JOB_PATH })
    assert.equal(gitCommit(env.mirror, 'history'), true)
    // Файл правил уже есть (как на живой машине) — тогда apply обязан сделать бэкап.
    await writeSessionRules(env.home, emptyRules())

    const applied = spawnSync(process.execPath, [CLI, 'rules', 'owners', '--apply', '--home', env.home], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: env.home },
    })
    assert.equal(applied.status, 0, `CLI --apply без ошибок: ${applied.stderr}`)
    assert.match(applied.stdout, /назначено владельцев: 1/)
    assert.match(applied.stdout, /пропущено чужих \(импорт\):\s+1/)
    const saved = await rulesOnDisk(env)
    assert.equal(saved.sessions['session-own-home'].ownerDevice, 'device-home')
    assert.equal(saved.sessions['session-foreign-work'], undefined)
    assert.equal((await backupFiles(env)).length, 1, 'apply создал бэкап')
    assert.equal(existsSync(env.profilePath), true, 'копия правил в зеркале')

    const json = spawnSync(process.execPath, [CLI, 'rules', 'owners', '--json', '--home', env.home], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: env.home },
    })
    assert.equal(json.status, 0, `CLI --json без ошибок: ${json.stderr}`)
    const parsed = JSON.parse(json.stdout.trim())
    assert.equal(parsed.applied, false)
    assert.equal(parsed.firstSeenUnavailable, false, 'история git прочитана')
    assert.equal(parsed.skippedForeign, 1)
    assert.equal(parsed.planned, 0, 'повторный план пуст: владелец уже назначен')
  } finally {
    await env.cleanup()
  }
})

// --- 7. клиент: кнопка «Назначить владельцев» в карточке «Правила» ----------

test('клиент: маршрут владельцев и кнопка «Назначить владельцев» есть в собранном client.js', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const source = await readFile(join(root, 'src', 'client', 'rules.mjs'), 'utf8')
  assert.match(source, /Назначить владельцев/, 'кнопка в исходнике карточки «Правила»')
  assert.match(source, /OWNER_RULES_PATH/, 'клиент использует маршрут владельцев')
  const artifact = await readFile(join(root, 'client.js'), 'utf8')
  assert.equal(artifact.includes('/api/dsh-sync/rules/owners'), true, 'маршрут попал в артефакт сборки')
  assert.equal(artifact.includes('Назначить владельцев'), true, 'кнопка попала в артефакт сборки')
  const constants = await readFile(join(root, 'src', 'client', 'constants.mjs'), 'utf8')
  assert.match(constants, /OWNER_RULES_PATH = '\/api\/dsh-sync\/rules\/owners'/)
})

// --- 8. host-маршрут --------------------------------------------------------
/** Поднять host-часть с поддельным ctx и сохранить маршруты в Map. */
async function bootPlugin(env, snapshots) {
  const previousHome = process.env.DSH_HOME
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = env.home
  globalThis.fetch = async () => ({ ok: false, status: 404, text: async () => '', json: async () => ({}) })
  const module = await import('../index.js')
  const routes = new Map()
  const cleanups = []
  const ctx = {
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    tools: { register: () => {} },
    get: (name) => (name === 'sessionPersistence' ? { list: async () => snapshots } : undefined),
  }
  module.apply(ctx)
  module.invalidateSessionStates()
  return {
    routes,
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
      globalThis.fetch = previousFetch
    },
  }
}

async function callRoute(routes, path, { method = 'POST', payload } = {}) {
  const route = routes.get(path)
  assert.ok(route, `маршрут ${path} зарегистрирован`)
  const init = { method, headers: { 'content-type': 'application/json' } }
  if (method !== 'GET') init.body = JSON.stringify(payload ?? {})
  const response = await route.fetch(new Request(`http://local${path}`, init))
  return { status: response.status, body: await response.json() }
}

test('POST /api/dsh-sync/rules/owners: без confirm — план, с confirm — применяет', async () => {
  const env = await makeEnv()
  let boot
  try {
    await writeLocalSession(env.home, HOME_PATH, 'own-home')
    await writeLocalSession(env.home, HOME_PATH, 'foreign-work')
    if (!gitInit(env.mirror)) return
    await writeSidecar(env.mirror, 'deepseek-harness', 'own-home', { id: 'own-home', project: 'deepseek-harness', path: HOME_PATH })
    await writeSidecar(env.mirror, 'harness', 'foreign-work', { id: 'foreign-work', project: 'harness', path: JOB_PATH })
    assert.equal(gitCommit(env.mirror, 'history'), true)
    const snapshots = [
      { header: { id: 'own-home', cwd: HOME_PATH }, location: { path: join(env.home, 'a.zstd') }, title: 'A' },
      { header: { id: 'foreign-work', cwd: HOME_PATH }, location: { path: join(env.home, 'b.zstd') }, title: 'B' },
    ]
    boot = await bootPlugin(env, snapshots)
    assert.ok(boot.routes.has('/api/dsh-sync/rules/owners'), 'маршрут зарегистрирован')
    await writeSessionRules(env.home, emptyRules())
    const rulesBefore = await readFile(env.rulesPath, 'utf8')

    const dry = await callRoute(boot.routes, '/api/dsh-sync/rules/owners', { payload: {} })
    assert.equal(dry.status, 200)
    assert.equal(dry.body.ok, true)
    assert.equal(dry.body.applied, false)
    assert.equal(dry.body.firstSeenUnavailable, false, 'маршрут читает историю git')
    assert.equal(dry.body.planned, 1, 'план: одна локальная сессия')
    assert.equal(dry.body.skippedForeign, 1, 'импорт подтверждён историей — first-foreign')
    assert.equal(await readFile(env.rulesPath, 'utf8'), rulesBefore, 'без confirm правила не пишутся')
    assert.equal((await backupFiles(env)).length, 0, 'без confirm бэкапа нет')

    const applied = await callRoute(boot.routes, '/api/dsh-sync/rules/owners', { payload: { confirm: true } })
    assert.equal(applied.status, 200)
    assert.equal(applied.body.ok, true)
    assert.equal(applied.body.applied, true)
    assert.equal(applied.body.assigned, 1)
    assert.ok(applied.body.backup !== null && existsSync(applied.body.backup))
    assert.equal((await rulesOnDisk(env)).sessions['session-own-home'].ownerDevice, 'device-home')
    assert.equal((await rulesOnDisk(env)).sessions['session-foreign-work'], undefined)
  } finally {
    boot?.dispose()
    await env.cleanup()
  }
})


// --- firstSeen: создатель определяется по первому появлению в зеркале --------

/** Конфиг второй машины: локальный путь проекта J:. */
function workConfigOf(env) {
  return { ...env.config, deviceId: 'device-work', projects: { harness: { path: JOB_PATH } } }
}

test('firstSeenProjects: первый проект появления; строковая и объектная форма', async () => {
  const env = await makeEnv()
  try {
    if (!gitInit(env.mirror)) return
    const id = 'session-first-seen'
    await writeSidecar(env.mirror, 'deepseek-harness', id, { id, project: 'deepseek-harness', path: HOME_PATH })
    assert.equal(gitCommit(env.mirror, 'home first'), true)
    await writeSidecar(env.mirror, 'harness', id, { id, project: 'harness', path: JOB_PATH })
    assert.equal(gitCommit(env.mirror, 'work import'), true)

    const first = firstSeenProjects(env.mirror)
    assert.equal(first.get(id)?.project, 'deepseek-harness', 'первым был домашний проект')
    assert.ok(typeof first.get(id)?.commit === 'string' && first.get(id).commit.length >= 7, 'commit сохранён')
    assert.ok(Number.isFinite(first.get(id)?.at), 'время сохранено')
    assert.equal(firstSeenProjects({ repoDir: env.mirror }).get(id)?.project, 'deepseek-harness', 'объектная форма {repoDir}')
    assert.equal(firstSeenProjects(join(env.root, 'нет-репо')).size, 0, 'не git — пустая Map, без падения')
    assert.equal(firstSeenProjects('').size, 0)
  } finally {
    await env.cleanup()
  }
})

test('firstSeen: E: первым — дом владеет, работа пропускает (даже со вторым sidecar)', async () => {
  const env = await makeEnv()
  try {
    if (!gitInit(env.mirror)) return
    const id = 'session-e-first'
    await writeLocalSession(env.home, HOME_PATH, id)
    await writeSidecar(env.mirror, 'deepseek-harness', id, { id, project: 'deepseek-harness', path: HOME_PATH })
    assert.equal(gitCommit(env.mirror, 'home first'), true)
    await writeSidecar(env.mirror, 'harness', id, { id, project: 'harness', path: JOB_PATH })
    assert.equal(gitCommit(env.mirror, 'work import'), true)

    const first = firstSeenProjects(env.mirror)
    const sidecars = await mirrorSidecarsById(env.mirror)
    const homePlan = await planOwnerRules({ home: env.home, config: env.config, sidecars, firstSeen: first, localSessions: [id] })
    assert.equal(homePlan.entries.length, 1, 'на доме сессия получает владельца дома')
    assert.equal(homePlan.entries[0].ownerDevice, 'device-home')
    assert.equal(homePlan.entries[0].reason, 'first-local')
    assert.equal(homePlan.firstSeenAvailable, true)
    assert.equal(homePlan.skippedForeign, 0)

    const workPlan = await planOwnerRules({
      home: env.home,
      config: workConfigOf(env),
      sidecars,
      firstSeen: first,
      localSessions: [id],
    })
    assert.equal(workPlan.entries.length, 0, 'на работе чужая (домашняя) сессия не назначается')
    assert.equal(workPlan.skippedForeign, 1)
    assert.equal(workPlan.foreign[0].reason, 'first-foreign')
    assert.equal(workPlan.foreign[0].evidence[0].path, HOME_PATH, 'в причине — путь первого проекта')
  } finally {
    await env.cleanup()
  }
})

test('firstSeen: J: первым — работа владеет, дом пропускает', async () => {
  const env = await makeEnv()
  try {
    if (!gitInit(env.mirror)) return
    const id = 'session-j-first'
    await writeLocalSession(env.home, HOME_PATH, id)
    await writeSidecar(env.mirror, 'harness', id, { id, project: 'harness', path: JOB_PATH })
    assert.equal(gitCommit(env.mirror, 'work first'), true)
    await writeSidecar(env.mirror, 'deepseek-harness', id, { id, project: 'deepseek-harness', path: HOME_PATH })
    assert.equal(gitCommit(env.mirror, 'home import'), true)

    const first = firstSeenProjects(env.mirror)
    const sidecars = await mirrorSidecarsById(env.mirror)
    const workPlan = await planOwnerRules({ home: env.home, config: workConfigOf(env), sidecars, firstSeen: first, localSessions: [id] })
    assert.equal(workPlan.entries.length, 1, 'работа — создатель, назначает владельца')
    assert.equal(workPlan.entries[0].ownerDevice, 'device-work')
    assert.equal(workPlan.entries[0].reason, 'first-local')

    const homePlan = await planOwnerRules({ home: env.home, config: env.config, sidecars, firstSeen: first, localSessions: [id] })
    assert.equal(homePlan.entries.length, 0, 'дом не назначает чужую сессию, хотя у него есть локальная копия')
    assert.equal(homePlan.skippedForeign, 1)
    assert.equal(homePlan.foreign[0].reason, 'first-foreign')
  } finally {
    await env.cleanup()
  }
})

test('без истории git: смешанные копии — ambiguous, все свои — назначаем', async () => {
  const env = await makeEnv()
  try {
    const ambiguousId = 'session-ambiguous'
    await writeLocalSession(env.home, HOME_PATH, ambiguousId)
    await writeSidecar(env.mirror, 'deepseek-harness', ambiguousId, { id: ambiguousId, project: 'deepseek-harness', path: HOME_PATH })
    await writeSidecar(env.mirror, 'harness', ambiguousId, { id: ambiguousId, project: 'harness', path: JOB_PATH })
    const ownId = 'session-all-own'
    await writeLocalSession(env.home, HOME_PATH, ownId)
    await writeSidecar(env.mirror, 'deepseek-harness', ownId, { id: ownId, project: 'deepseek-harness', path: HOME_PATH })
    await writeSidecar(env.mirror, 'deepseek-harness-copy', ownId, { id: ownId, project: 'deepseek-harness-copy', path: HOME_PATH })

    const sidecars = await mirrorSidecarsById(env.mirror)
    const plan = await planOwnerRules({
      home: env.home,
      config: env.config,
      sidecars,
      firstSeen: new Map(),
      localSessions: [ambiguousId, ownId],
    })
    assert.equal(plan.firstSeenUnavailable, true)
    assert.equal(plan.entries.length, 1, 'все свои копии без истории — назначаем')
    assert.equal(plan.entries[0].id, ownId)
    assert.equal(plan.entries[0].reason, 'local-sidecar')
    assert.equal(plan.skippedAmbiguous, 1, 'смешанные копии без истории не назначаются')
    assert.equal(plan.ambiguous[0].id, ambiguousId)
    assert.equal(plan.ambiguous[0].reason, 'ambiguous-sidecar')
  } finally {
    await env.cleanup()
  }
})

test('migrateOwnerRules с историей: first-local назначается, first-foreign пропускается, идемпотентно', async () => {
  const env = await makeEnv()
  try {
    await writeLocalSession(env.home, HOME_PATH, 'own-home')
    await writeLocalSession(env.home, HOME_PATH, 'foreign-work')
    if (!gitInit(env.mirror)) return
    await writeSidecar(env.mirror, 'deepseek-harness', 'own-home', { id: 'own-home', project: 'deepseek-harness', path: HOME_PATH })
    await writeSidecar(env.mirror, 'harness', 'foreign-work', { id: 'foreign-work', project: 'harness', path: JOB_PATH })
    assert.equal(gitCommit(env.mirror, 'history'), true)
    await writeSessionRules(env.home, emptyRules())

    const first = await migrateOwnerRules({ home: env.home, config: env.config, apply: true })
    assert.equal(first.firstSeenAvailable, true, 'миграция сама читает историю git')
    assert.equal(first.assigned, 1)
    assert.equal(first.skippedForeign, 1)
    assert.equal(first.skippedAmbiguous, 0)
    assert.ok(first.backup !== null && existsSync(first.backup))
    const rulesAfter = await readFile(env.rulesPath, 'utf8')
    const saved = await rulesOnDisk(env)
    assert.equal(saved.sessions['session-own-home'].ownerDevice, 'device-home')
    assert.equal(saved.sessions['session-foreign-work'], undefined)
    assert.equal(saved.sessions['session-own-home'].protect, true)

    const second = await migrateOwnerRules({ home: env.home, config: env.config, apply: true })
    assert.equal(second.planned, 0, 'повторно назначать нечего')
    assert.equal(second.assigned, 0)
    assert.equal(second.backup, null, 'лишний бэкап не создаётся')
    assert.equal(await readFile(env.rulesPath, 'utf8'), rulesAfter, 'файл не переписан')
  } finally {
    await env.cleanup()
  }
})

test('DSH HOME/JOB: на двух конфигурациях ни один id не получает двух владельцев', async () => {
  const env = await makeEnv()
  try {
    await writeLocalSession(env.home, HOME_PATH, 'home-session')
    await writeLocalSession(env.home, HOME_PATH, 'work-session')
    if (!gitInit(env.mirror)) return
    // Дом создал home-session (E:), работа его импортировала (J:). Работа создала
    // work-session (J:), дом её импортировал (E:).
    await writeSidecar(env.mirror, 'deepseek-harness', 'home-session', { id: 'home-session', project: 'deepseek-harness', path: HOME_PATH })
    assert.equal(gitCommit(env.mirror, '1 home creates'), true)
    await writeSidecar(env.mirror, 'harness', 'home-session', { id: 'home-session', project: 'harness', path: JOB_PATH })
    assert.equal(gitCommit(env.mirror, '2 work imports home'), true)
    await writeSidecar(env.mirror, 'harness', 'work-session', { id: 'work-session', project: 'harness', path: JOB_PATH })
    assert.equal(gitCommit(env.mirror, '3 home creates work side'), true)
    await writeSidecar(env.mirror, 'deepseek-harness', 'work-session', { id: 'work-session', project: 'deepseek-harness', path: HOME_PATH })
    assert.equal(gitCommit(env.mirror, '4 work imports'), true)

    const first = firstSeenProjects(env.mirror)
    assert.equal(first.get('session-home-session')?.project, 'deepseek-harness')
    assert.equal(first.get('session-work-session')?.project, 'harness')
    const sidecars = await mirrorSidecarsById(env.mirror)
    const homePlan = await planOwnerRules({ home: env.home, config: env.config, sidecars, firstSeen: first, localSessions: ['home-session', 'work-session'] })
    const workPlan = await planOwnerRules({ home: env.home, config: workConfigOf(env), sidecars, firstSeen: first, localSessions: ['home-session', 'work-session'] })

    assert.deepEqual(homePlan.entries.map((entry) => entry.id), ['session-home-session'])
    assert.equal(homePlan.entries[0].ownerDevice, 'device-home')
    assert.equal(homePlan.skippedForeign, 1)
    assert.deepEqual(workPlan.entries.map((entry) => entry.id), ['session-work-session'])
    assert.equal(workPlan.entries[0].ownerDevice, 'device-work')
    assert.equal(workPlan.skippedForeign, 1)
    // Ни одна сессия не назначена обеими машинами.
    const homeOwned = new Set(homePlan.entries.map((entry) => entry.id))
    const workOwned = new Set(workPlan.entries.map((entry) => entry.id))
    for (const id of homeOwned) assert.equal(workOwned.has(id), false, `id ${id} не должен принадлежать обеим машинам`)
    assert.equal(homePlan.alreadyOwned, 0)
    assert.equal(workPlan.alreadyOwned, 0)
  } finally {
    await env.cleanup()
  }
})
