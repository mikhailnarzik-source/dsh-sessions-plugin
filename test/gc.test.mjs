/**
 * P2-GC: безопасная уборка старых бэкапов и карантина (dsh-sessions 1.1.21).
 *
 * Что проверяем:
 * - lib/gc.mjs: нормализация сроков (30/30, 0=off, карантин не моложе 30 дней),
 *   разбор stamp, планирование по возрасту, защита самого свежего бэкапа,
 *   пропуск симлинков/чужих имён/файлов, только два каталога (sessions, repo и
 *   важные json не трогаются), отсутствие записи в dry-run;
 * - apply: манифест dsh-sync/gc/gc-<stamp>.json, удаление по одному, ошибка
 *   элемента не роняет остальные, неудачная запись манифеста = ничего не
 *   удалено, повторный apply → 0;
 * - config.mjs: старый конфиг получает безопасный блок gc в памяти;
 * - CLI: `dsh-sync gc` (dry-run), `--apply`, `--json`;
 * - host-часть: POST /api/dsh-sync/gc (без confirm — план, с confirm — уборка),
 *   поле gc в /state; клиент: маршрут и кнопка в собранном client.js.
 *
 * Запуск: node --import ./test/setup.mjs --test test/gc.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  GC_DIR,
  GC_QUARANTINE_MIN_DAYS,
  applyGc,
  gcSettings,
  normalizeGcDays,
  normalizeGcQuarantineDays,
  parseStamp,
  planGc,
  readGcStatus,
} from '../lib/gc.mjs'
import { defaultConfig, loadConfig, saveConfig } from '../lib/config.mjs'
import { QUARANTINE_DAYS } from '../lib/tombstones.mjs'

const NOW = Date.parse('2026-12-02T09:00:00.000Z')
const DAY = 24 * 60 * 60_000
const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Имя каталога-stamp для момента времени (формат dsh-sync). */
function stamp(time) {
  return new Date(time).toISOString().replace(/[:.]/g, '-')
}

async function makeHome() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-gc-test-'))
  const home = join(root, 'home')
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  return { root, home, cleanup: () => rm(root, { recursive: true, force: true }) }
}

/** Старый/свежий каталог-stamp с одним файлом заданного размера. */
async function agedDir({ home, root, ageDays, bytes = 100, offsetMs = 0 }) {
  const dir = join(home, 'dsh-sync', root, stamp(NOW - ageDays * DAY + offsetMs))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'payload.bin'), Buffer.alloc(bytes))
  return dir
}

// --- 1. настройки и stamp ---------------------------------------------------

test('gcSettings: 30/30 по умолчанию, 0 — выключить, карантин не моложе 30 дней', () => {
  assert.deepEqual(gcSettings({}), { enabled: true, backupDays: 30, quarantineDays: 30 })
  assert.equal(gcSettings({ gc: { enabled: false } }).enabled, false, 'enabled:false сохраняется')
  assert.equal(gcSettings({ gc: { enabled: 'нет' } }).enabled, true, 'выключение только явным false')
  assert.equal(gcSettings({ gc: { backupDays: 0 } }).backupDays, 0, '0 — не трогать бэкапы')
  assert.equal(gcSettings({ gc: { quarantineDays: 0 } }).quarantineDays, 0, '0 — не трогать карантин')
  assert.equal(gcSettings({ gc: { quarantineDays: 7 } }).quarantineDays, GC_QUARANTINE_MIN_DAYS, 'не меньше правила хранения карантина')
  assert.equal(gcSettings({ gc: { backupDays: 3651 } }).backupDays, 3650, 'верхняя граница')
  assert.equal(gcSettings({ gc: { backupDays: 12.9 } }).backupDays, 12, 'дробное усекается')
  assert.equal(gcSettings({ gc: { backupDays: -5 } }).backupDays, 0, 'отрицательное — 0')
  assert.equal(normalizeGcDays('abc', 30), 30, 'нечисловое — fallback')
  assert.equal(normalizeGcDays('', 7), 7, 'пустое — fallback')
  assert.equal(normalizeGcQuarantineDays(0), 0)
  assert.equal(normalizeGcQuarantineDays(200), 200)
  assert.equal(GC_QUARANTINE_MIN_DAYS, QUARANTINE_DAYS, 'минимум карантина = tombstones.QUARANTINE_DAYS')
})

test('parseStamp: понимает только точный формат dsh-sync, мусор и невалидные даты отклоняет', () => {
  assert.equal(parseStamp('2026-12-02T09-00-00-000Z'), Date.parse('2026-12-02T09:00:00.000Z'))
  assert.equal(parseStamp('2026-02-31T00-00-00-000Z'), undefined, '31 февраля — не stamp')
  assert.equal(parseStamp('backup-2026'), undefined)
  assert.equal(parseStamp('2026-12-02T09:00:00.000Z'), undefined, 'двоеточия — не имя dsh-sync')
  assert.equal(parseStamp(''), undefined)
})

// --- 2. план ----------------------------------------------------------------

test('planGc: считает только старые каталоги двух корней; свежие, файлы и чужие имена не трогает', async () => {
  const env = await makeHome()
  try {
    const oldBackupA = await agedDir({ home: env.home, root: 'backups', ageDays: 40, bytes: 100 })
    const oldBackupB = await agedDir({ home: env.home, root: 'backups', ageDays: 50, bytes: 200, offsetMs: 1000 })
    const youngBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 5, bytes: 400 })
    const oldQuarantine = await agedDir({ home: env.home, root: 'deleted', ageDays: 45, bytes: 300 })
    const youngQuarantine = await agedDir({ home: env.home, root: 'deleted', ageDays: 3, bytes: 500 })
    // Чужие имена и файлы в корнях не должны стать кандидатами.
    await mkdir(join(env.home, 'dsh-sync', 'backups', 'manual-copy'), { recursive: true })
    await writeFile(join(env.home, 'dsh-sync', 'backups', 'notes.json'), '{}')
    // Сессии, зеркало и важные json — вне области уборки.
    await mkdir(join(env.home, 'sessions', 'p', 's'), { recursive: true })
    await mkdir(join(env.home, 'dsh-sync', 'repo'), { recursive: true })
    await writeFile(join(env.home, 'dsh-sync', 'history.jsonl'), '{}')
    await writeFile(join(env.home, 'dsh-sync', 'last-run.json'), '{}')
    await writeFile(join(env.home, 'dsh-sync', 'alerts.json'), '{}')

    const plan = await planGc({ home: env.home, now: NOW })
    assert.equal(plan.dryRun, true)
    assert.equal(plan.planned, 3, 'два старых бэкапа и старый карантин')
    assert.equal(plan.removed, 0)
    assert.equal(plan.freedBytes, 0)
    assert.deepEqual(plan.errors, [])
    assert.equal(plan.backupManifest, null)
    assert.equal(plan.files, 3)
    assert.equal(plan.bytes, 100 + 200 + 300)
    assert.equal(plan.oldest, new Date(NOW - 50 * DAY + 1000).toISOString(), 'самый старый — 50-дневный бэкап')
    assert.equal(plan.groups.backups.candidates, 2)
    assert.equal(plan.groups.deleted.candidates, 1)
    assert.equal(plan.groups.backups.off, false)
    const names = plan.items.map(item => item.name)
    assert.ok(!names.includes(youngBackup.split(sep).pop()), 'свежий бэкап не кандидат')
    assert.ok(!names.includes(youngQuarantine.split(sep).pop()), 'свежий карантин не кандидат')
    assert.ok(plan.skipped.some(item => item.reason === 'unknown-stamp'), 'manual-copy пропущен')
    assert.ok(plan.skipped.some(item => item.reason === 'not-directory'), 'notes.json пропущен')
    // Dry-run ничего не удалил и не создал каталог манифестов.
    for (const dir of [oldBackupA, oldBackupB, oldQuarantine, youngBackup, youngQuarantine]) assert.equal(existsSync(dir), true)
    assert.equal(existsSync(join(env.home, 'dsh-sync', GC_DIR)), false, 'план не пишет манифест')
    // readGcStatus даёт те же цифры для /state.
    const status = await readGcStatus({ home: env.home, now: NOW })
    assert.equal(status.candidates, 3)
    assert.equal(status.bytes, 600)
    assert.equal(status.oldest, plan.oldest)
  } finally {
    await env.cleanup()
  }
})

test('planGc: самый свежий бэкап защищён даже старым; сроки 0 и enabled:false выключают уборку', async () => {
  const env = await makeHome()
  try {
    const onlyOldBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 90, bytes: 700 })
    const oldQuarantine = await agedDir({ home: env.home, root: 'deleted', ageDays: 90, bytes: 800, offsetMs: 1000 })

    const protectedPlan = await planGc({ home: env.home, now: NOW })
    assert.equal(protectedPlan.groups.backups.candidates, 0, 'единственный (и потому самый свежий) бэкап не удаляется')
    assert.ok(protectedPlan.skipped.some(item => item.reason === 'newest'))
    assert.equal(protectedPlan.candidates, 1, 'карантин того же возраста — кандидат')
    assert.equal(existsSync(onlyOldBackup), true)

    const offPlan = await planGc({ home: env.home, now: NOW, backupDays: 0, quarantineDays: 0 })
    assert.equal(offPlan.candidates, 0, '0 — не трогать')
    assert.equal(offPlan.groups.backups.off, true)
    assert.equal(offPlan.groups.deleted.off, true)
    assert.equal(existsSync(oldQuarantine), true)

    const disabledPlan = await planGc({ home: env.home, now: NOW, enabled: false })
    assert.equal(disabledPlan.candidates, 0)
    assert.equal(disabledPlan.enabled, false)
  } finally {
    await env.cleanup()
  }
})

test('planGc: нет dsh-sync — пустой план без ошибок и без создания каталогов', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-gc-missing-'))
  try {
    const home = join(root, 'empty-home')
    const plan = await planGc({ home, now: NOW })
    assert.equal(plan.candidates, 0)
    assert.equal(plan.files, 0)
    assert.equal(plan.bytes, 0)
    assert.equal(plan.oldest, null)
    assert.equal(existsSync(home), false, 'план не создаёт home')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- 3. apply и манифест ----------------------------------------------------

test('applyGc: удаляет только старое, пишет манифест, не трогает сессии/зеркало/важные json', async () => {
  const env = await makeHome()
  try {
    const oldBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 40, bytes: 100 })
    const youngBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 5, bytes: 200 })
    const oldQuarantine = await agedDir({ home: env.home, root: 'deleted', ageDays: 45, bytes: 300 })
    const sessionLog = join(env.home, 'sessions', 'p', 's1', 'session.v4.jsonl.zstd')
    await mkdir(join(env.home, 'sessions', 'p', 's1'), { recursive: true })
    await writeFile(sessionLog, 'session')
    const mirrorFile = join(env.home, 'dsh-sync', 'repo', 'sessions', 'p', 's1', 'session.json')
    await mkdir(join(env.home, 'dsh-sync', 'repo', 'sessions', 'p', 's1'), { recursive: true })
    await writeFile(mirrorFile, '{}')
    for (const name of ['history.jsonl', 'last-run.json', 'alerts.json']) {
      await writeFile(join(env.home, 'dsh-sync', name), '{"important":true}')
    }

    const result = await applyGc({ home: env.home, now: NOW })
    assert.equal(result.applied, true)
    assert.equal(result.planned, 2)
    assert.equal(result.removed, 2)
    assert.equal(result.freedBytes, 400)
    assert.deepEqual(result.errors, [])
    assert.ok(typeof result.backupManifest === 'string' && result.backupManifest !== '', 'манифест указан')

    assert.equal(existsSync(oldBackup), false, 'старый бэкап удалён')
    assert.equal(existsSync(oldQuarantine), false, 'старый карантин удалён')
    assert.equal(existsSync(youngBackup), true, 'свежий бэкап на месте')
    assert.equal(existsSync(sessionLog), true, 'сессии не тронуты')
    assert.equal(existsSync(mirrorFile), true, 'зеркало не тронуто')
    for (const name of ['history.jsonl', 'last-run.json', 'alerts.json']) {
      assert.equal(await readFile(join(env.home, 'dsh-sync', name), 'utf8'), '{"important":true}', `${name} не тронут`)
    }

    // Манифест: внутри dsh-sync/gc, JSON с планом, удалённым и итогами.
    const manifestPath = resolve(result.backupManifest)
    assert.ok(manifestPath.startsWith(`${join(resolve(env.home), 'dsh-sync', GC_DIR)}${sep}`), 'манифест в dsh-sync/gc')
    assert.match(manifestPath, /gc-.*\.json$/)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    assert.equal(manifest.version, 1)
    assert.equal(manifest.plannedTotals.candidates, 2)
    assert.equal(manifest.plannedTotals.files, 2)
    assert.equal(manifest.plannedTotals.bytes, 400)
    assert.equal(manifest.removed.length, 2)
    assert.equal(manifest.removedTotals.bytes, 400)
    assert.equal(manifest.settings.backupDays, 30)
    assert.equal(manifest.settings.quarantineDays, 30)
    assert.ok(manifest.finishedAt !== null, 'манифест закрыт временем завершения')
  } finally {
    await env.cleanup()
  }
})

test('applyGc: повторный запуск — 0 к удалению, без манифеста', async () => {
  const env = await makeHome()
  try {
    await agedDir({ home: env.home, root: 'backups', ageDays: 40, bytes: 100 })
    await agedDir({ home: env.home, root: 'backups', ageDays: 5, bytes: 50 })
    const first = await applyGc({ home: env.home, now: NOW })
    assert.equal(first.removed, 1)
    const second = await applyGc({ home: env.home, now: NOW })
    assert.equal(second.candidates, 0)
    assert.equal(second.planned, 0)
    assert.equal(second.removed, 0)
    assert.equal(second.backupManifest, null, 'нечего удалять — манифест не нужен')
    assert.deepEqual(second.errors, [])
  } finally {
    await env.cleanup()
  }
})

test('applyGc: не удалось записать манифест — ничего не удалено', async () => {
  const env = await makeHome()
  try {
    const oldBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 40, bytes: 100 })
    const youngBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 5, bytes: 50 })
    // Путь манифестов занят файлом: mkdir/запись манифеста обязаны провалиться.
    await writeFile(join(env.home, 'dsh-sync', GC_DIR), 'not-a-directory')
    const result = await applyGc({ home: env.home, now: NOW })
    assert.equal(result.ok, false)
    assert.equal(result.applied, false)
    assert.equal(result.removed, 0, 'без манифеста не удалено ничего')
    assert.equal(result.backupManifest, null)
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0].kind, 'manifest')
    assert.equal(existsSync(oldBackup), true)
    assert.equal(existsSync(youngBackup), true)
  } finally {
    await env.cleanup()
  }
})

test('applyGc: ошибка на одном каталоге не мешает удалить остальные', async () => {
  const env = await makeHome()
  try {
    const oldBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 40, bytes: 100 })
    // Свежий бэкап снимает защиту «самого нового» со старого.
    await agedDir({ home: env.home, root: 'backups', ageDays: 5, bytes: 10 })
    const oldQuarantine = await agedDir({ home: env.home, root: 'deleted', ageDays: 45, bytes: 300 })
    const removedByUs = []
    const result = await applyGc({
      home: env.home,
      now: NOW,
      removeImpl: async (path, options) => {
        if (path === oldQuarantine) throw Object.assign(new Error('EPERM: simulated'), { code: 'EPERM' })
        removedByUs.push(path)
        return rm(path, options)
      },
    })
    assert.equal(result.ok, false, 'есть ошибки — ok:false, но процесс не упал')
    assert.equal(result.removed, 1, 'второй каталог удалён')
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0].kind, 'quarantine')
    assert.equal(result.errors[0].name, oldQuarantine.split(sep).pop())
    assert.equal(existsSync(oldQuarantine), true, 'проблемный каталог остался')
    assert.equal(existsSync(oldBackup), false, 'остальное удалено')
    assert.deepEqual(removedByUs, [oldBackup])
    const manifest = JSON.parse(await readFile(result.backupManifest, 'utf8'))
    assert.equal(manifest.removed.length, 1)
    assert.equal(manifest.errors.length, 1)
    assert.equal(manifest.errors[0].message, 'EPERM: simulated')
  } finally {
    await env.cleanup()
  }
})

test('applyGc: симлинк-каталог не удаляется и не уводит уборку за пределы home', async () => {
  const env = await makeHome()
  try {
    const outside = join(env.root, 'outside')
    await mkdir(join(outside, 'data'), { recursive: true })
    await writeFile(join(outside, 'data', 'payload.bin'), 'outside')
    // Корень бэкапов должен существовать до создания junction.
    await mkdir(join(env.home, 'dsh-sync', 'backups'), { recursive: true })
    const link = join(env.home, 'dsh-sync', 'backups', stamp(NOW - 60 * DAY))
    await symlink(outside, link, 'junction')
    const young = await agedDir({ home: env.home, root: 'backups', ageDays: 1, bytes: 10 })
    const plan = await planGc({ home: env.home, now: NOW })
    assert.equal(plan.candidates, 0, 'симлинк не кандидат')
    assert.ok(plan.skipped.some(item => item.reason === 'symlink'))
    const result = await applyGc({ home: env.home, now: NOW })
    assert.equal(result.removed, 0)
    assert.equal(existsSync(join(outside, 'data', 'payload.bin')), true, 'цель симлинка не тронута')
    assert.equal(existsSync(link), true, 'сам симлинк тоже остался')
    assert.equal(existsSync(young), true)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- 4. конфиг --------------------------------------------------------------

test('config.mjs: старый конфиг получает безопасный gc в памяти, файл не переписывается', async () => {
  const env = await makeHome()
  try {
    const raw = {
      version: 1,
      deviceId: 'device-test',
      backend: 'folder',
      repoDir: join(env.root, 'mirror'),
      autoSync: { enabled: false, version: 2 },
      projects: {},
      gc: { backupDays: 5, quarantineDays: 5 },
    }
    await writeFile(join(env.home, 'dsh-sync.json'), `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
    const config = await loadConfig(env.home)
    assert.equal(config.gc.backupDays, 5, 'явный срок сохранён')
    assert.equal(config.gc.quarantineDays, 30, 'карантин поднят до правила хранения')
    const onDisk = JSON.parse(await readFile(join(env.home, 'dsh-sync.json'), 'utf8'))
    assert.equal(onDisk.gc.quarantineDays, 5, 'loadConfig только нормализует в памяти')

    const fresh = await makeHome()
    try {
      const defaults = await loadConfig(fresh.home)
      assert.equal(defaults.gc.enabled, true)
      assert.equal(defaults.gc.backupDays, 30)
      assert.equal(defaults.gc.quarantineDays, 30)
      assert.equal(existsSync(join(fresh.home, 'dsh-sync.json')), true, 'дефолтный конфиг записан')
    } finally {
      await fresh.cleanup()
    }
  } finally {
    await env.cleanup()
  }
})

// --- 5. CLI -----------------------------------------------------------------

function runCli(args, home) {
  return spawnSync(process.execPath, [CLI, 'gc', ...args, '--home', home], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home },
    windowsHide: true,
  })
}

test('CLI gc: по умолчанию dry-run — ничего не удаляет, печатает цифры', async () => {
  const env = await makeHome()
  try {
    const oldBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 40, bytes: 1024 * 1024 })
    await agedDir({ home: env.home, root: 'backups', ageDays: 5, bytes: 100 })
    await agedDir({ home: env.home, root: 'deleted', ageDays: 45, bytes: 1024 })
    const run = runCli([], env.home)
    assert.equal(run.status, 0, `CLI dry-run без ошибок: ${run.stderr}`)
    assert.match(run.stdout, /план, ничего не удаляется/)
    assert.match(run.stdout, /к удалению 2/)
    assert.match(run.stdout, /старше 30 дней/)
    assert.match(run.stdout, /ничего не удалено\. применить: dsh-sync gc --apply/)
    assert.equal(existsSync(oldBackup), true, 'dry-run не удалил')
    assert.equal(existsSync(join(env.home, 'dsh-sync', GC_DIR)), false, 'dry-run не создал манифест')

    const json = runCli(['--json'], env.home)
    assert.equal(json.status, 0, `CLI --json без ошибок: ${json.stderr}`)
    const parsed = JSON.parse(json.stdout)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.dryRun, true)
    assert.equal(parsed.applied, false)
    assert.equal(parsed.candidates, 2)
    assert.equal(parsed.removed, 0)
    assert.equal(parsed.backupManifest, null)
  } finally {
    await env.cleanup()
  }
})

test('CLI gc --apply: удаляет по сроку, пишет манифест и печатает итог', async () => {
  const env = await makeHome()
  try {
    const oldBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 40, bytes: 1024 })
    const youngBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 5, bytes: 100 })
    const run = runCli(['--apply'], env.home)
    assert.equal(run.status, 0, `CLI --apply без ошибок: ${run.stderr}`)
    assert.match(run.stdout, /удалено каталогов: 1/)
    assert.match(run.stdout, /манифест: .*gc-.*\.json/)
    assert.equal(existsSync(oldBackup), false)
    assert.equal(existsSync(youngBackup), true)
    // Повторный apply — убирать нечего, манифест не печатается.
    const again = runCli(['--apply'], env.home)
    assert.equal(again.status, 0)
    assert.match(again.stdout, /удалено: 0 — убирать нечего/)
  } finally {
    await env.cleanup()
  }
})

// --- 6. host-часть: маршрут и /state ----------------------------------------

/** Ответ, как у fetch: обновление не должно ходить в сеть из тестов. */
function offlineFetch() {
  return async () => ({ ok: false, status: 404, text: async () => '', json: async () => ({}) })
}

/** Поднять host-часть с временным DSH_HOME: маршруты, инструменты, ctx-effect. */
async function bootHost({ home }) {
  const previousHome = process.env.DSH_HOME
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  globalThis.fetch = offlineFetch()
  const module = await import('../index.js')
  const routes = new Map()
  const tools = new Map()
  const cleanups = []
  const ctx = {
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    tools: { register: (definition) => tools.set(definition.name, definition) },
    get: () => undefined,
  }
  module.apply(ctx)
  module.invalidateSessionStates()
  const call = async (path, { method = 'POST', payload } = {}) => {
    const route = routes.get(path)
    assert.ok(route, `маршрут ${path} зарегистрирован`)
    const init = { method, headers: { 'content-type': 'application/json' } }
    if (method !== 'GET') init.body = JSON.stringify(payload ?? {})
    const response = await route.fetch(new Request(`http://local${path}`, init))
    return { status: response.status, body: await response.json() }
  }
  return {
    module,
    routes,
    tools,
    call,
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

async function makeHostEnv() {
  const env = await makeHome()
  const config = defaultConfig(env.home)
  config.backend = 'folder'
  config.repoDir = join(env.root, 'mirror')
  config.projects = {}
  config.profile = { enabled: false }
  config.workspace = { enabled: false }
  config.autoSync = { enabled: false, version: 2 }
  config.gc = { enabled: true, backupDays: 30, quarantineDays: 30 }
  await saveConfig(env.home, config)
  return env
}

test('POST /api/dsh-sync/gc: без confirm — план, с confirm:true — уборка и манифест', async () => {
  const env = await makeHostEnv()
  const host = await bootHost({ home: env.home })
  try {
    const oldBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 40, bytes: 100 })
    const youngBackup = await agedDir({ home: env.home, root: 'backups', ageDays: 5, bytes: 50 })

    const plan = await host.call('/api/dsh-sync/gc')
    assert.equal(plan.status, 200)
    assert.equal(plan.body.ok, true)
    assert.equal(plan.body.applied, false)
    assert.equal(plan.body.candidates, 1)
    assert.equal(existsSync(oldBackup), true, 'план не удаляет')
    assert.equal(existsSync(join(env.home, 'dsh-sync', GC_DIR)), false)

    const applied = await host.call('/api/dsh-sync/gc', { payload: { confirm: true } })
    assert.equal(applied.status, 200)
    assert.equal(applied.body.ok, true)
    assert.equal(applied.body.applied, true)
    assert.equal(applied.body.removed, 1)
    assert.ok(typeof applied.body.backupManifest === 'string')
    assert.equal(existsSync(oldBackup), false)
    assert.equal(existsSync(youngBackup), true)

    // /state после уборки: кандидатов нет (снапшот сброшен invalidateStateSnapshot).
    const state = await host.call('/api/dsh-sync/state')
    assert.equal(state.status, 200)
    assert.ok(state.body.gc, 'поле gc в /state')
    assert.equal(state.body.gc.candidates, 0)
    assert.equal(state.body.config.gc.backupDays, 30)
    assert.equal(state.body.config.gc.quarantineDays, 30)
  } finally {
    host.dispose()
    await env.cleanup()
  }
})

// --- 7. клиент --------------------------------------------------------------

test('клиент: маршрут /api/dsh-sync/gc и кнопка «Убрать старые бэкапы» в собранном client.js', async () => {
  const artifact = await readFile(join(ROOT, 'client.js'), 'utf8')
  assert.ok(artifact.includes('/api/dsh-sync/gc'), 'маршрут GC в артефакте')
  assert.ok(artifact.includes('Убрать старые бэкапы'), 'кнопка «Убрать старые бэкапы»')
  assert.ok(artifact.includes('dshs-gc-line'), 'строка статуса GC')
  assert.ok(artifact.includes('data-gc-count'), 'счётчик GC в data-атрибуте')
  assert.ok(artifact.includes('Старые бэкапы и кэши'), 'новая подпись блока без карантина')
})
