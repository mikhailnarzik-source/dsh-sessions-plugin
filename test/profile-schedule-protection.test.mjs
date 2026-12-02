/**
 * P1-5: защита активных задач планировщика при применении профиля.
 *
 * Инцидент 30.11: после pull+apply профиля локально осталось 32 задачи/0
 * активных вместо 37/5 — старый план профиля затёр `storages/schedule.json`.
 * Проверяется: снимок до/после, восстановление потерянных активных задач по id,
 * бэкап `schedule.json.before-apply-<время>`, предупреждения в summary, строка
 * статуса «задачи: до N (активных A) → после M (активных B)», no-op без потерь,
 * dry-run и битый schedule.json.
 *
 * Потерю задач моделирует объявленный файл профиля с merge=replace: плагин
 * объявляет `storages/schedule.json` в `dsh.profile.files`, и приём замещает
 * локальный стор устаревшей копией из зеркала.
 *
 * Запуск: node --test test/profile-schedule-protection.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { defaultConfig } from '../lib/config.mjs'
import { createNeutralizer } from '../lib/neutralize.mjs'
import {
  SCHEDULE_PROTECTION_BACKUP_SUFFIX,
  applyPendingProfile,
  countScheduleTasks,
  formatScheduleProtection,
  protectScheduleTasks,
  readProfileApplyRecord,
  readProfileStatus,
  readScheduleSnapshot,
  pullProfile,
  pushProfile,
} from '../lib/profile.mjs'

/** Объявление файла задач: замещение целиком — так старый план и терял задачи. */
const SCHEDULE_DECLARATION = [{ path: 'storages/schedule.json', merge: 'replace', limit: 100 }]

function scheduleManifest() {
  return { name: 'dsh-schedule-pro', version: '1.0.0', dsh: { profile: { files: SCHEDULE_DECLARATION } } }
}

async function makeEnv(prefix, { autoApply = false, schedule } = {}) {
  const root = await mkdtemp(join(tmpdir(), `dsh-schedule-protect-${prefix}-`))
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'desktop')
  const mirror = join(root, 'mirror')
  await mkdir(profileDir, { recursive: true })
  await mkdir(mirror, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '')
  await writeFile(join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-desktop',
    dependencies: { 'dsh-schedule-pro': '^1.0.0' },
    dsh: { profile: { bundles: [] } },
  }, null, 2)}\n`, 'utf8')
  const pluginDir = join(profileDir, 'node_modules', 'dsh-schedule-pro')
  await mkdir(pluginDir, { recursive: true })
  await writeFile(join(pluginDir, 'package.json'), `${JSON.stringify(scheduleManifest(), null, 2)}\n`, 'utf8')
  if (schedule !== undefined) await writeSchedule(home, schedule)
  const config = { ...defaultConfig(home), backend: 'folder', deviceId: `device-${prefix}`, repoDir: mirror }
  config.profile = { enabled: true, autoApply }
  return { root, home, profileDir, mirror, config }
}

function neutralizerFor(env) {
  return createNeutralizer({ home: homedir(), dshHome: env.home })
}

async function cleanup(...envs) {
  for (const env of envs) await rm(env.root, { recursive: true, force: true })
}

/** Запись задачи в формате стора DSH: статус active/ended сверху записи. */
function scheduleTask(id, { status = 'active', updatedAt = '2026-11-23T10:00:00.000Z' } = {}) {
  return {
    record: {
      id,
      kind: 'rrule',
      title: `Задача ${id}`,
      prompt: `Продолжи работу: ${id}`,
      rrule: 'DTSTART:20261123T090000Z\nRRULE:FREQ=DAILY;COUNT=1',
      scheduledAt: '2026-11-23T09:00:00.000Z',
    },
    involvedSessionIds: [],
    status,
    createdAt: '2026-11-22T09:00:00.000Z',
    updatedAt,
    target: { kind: 'session', sessionId: `session-${id}` },
  }
}

async function writeSchedule(home, tasks, { raw } = {}) {
  await mkdir(join(home, 'storages'), { recursive: true })
  const text = raw !== undefined
    ? raw
    : `${JSON.stringify({ unit: { name: 'schedule', version: 2 }, global: null, tables: { tasks } }, null, 2)}\n`
  await writeFile(join(home, 'storages', 'schedule.json'), text, 'utf8')
}

async function readSchedule(home) {
  return JSON.parse(await readFile(join(home, 'storages', 'schedule.json'), 'utf8'))
}

async function scheduleBackups(home) {
  const names = await readdir(join(home, 'storages'))
  return names.filter(name => name.includes(SCHEDULE_PROTECTION_BACKUP_SUFFIX))
}

/** Пять задач на устройстве B: две активные и три завершённые. */
function localFiveTasks() {
  return {
    'a-1': scheduleTask('a-1'),
    'a-2': scheduleTask('a-2', { updatedAt: '2026-11-23T11:00:00.000Z' }),
    'e-1': scheduleTask('e-1', { status: 'ended' }),
    'e-2': scheduleTask('e-2', { status: 'ended' }),
    'e-3': scheduleTask('e-3', { status: 'ended' }),
  }
}

test('применение профиля теряет 2 активные задачи — они восстановлены, бэкап и предупреждение', async () => {
  const stale = {
    'e-1': scheduleTask('e-1', { status: 'ended' }),
    'e-2': scheduleTask('e-2', { status: 'ended' }),
    'e-3': scheduleTask('e-3', { status: 'ended' }),
  }
  const envA = await makeEnv('loss-a', { schedule: stale })
  const envB = await makeEnv('loss-b', { schedule: localFiveTasks() })
  try {
    const localBefore = await readFile(join(envB.home, 'storages', 'schedule.json'), 'utf8')
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config = { ...envB.config, repoDir: envA.mirror }

    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.pendingPlan, true, 'ручной режим: сначала план')
    assert.equal(pulled.scheduleProtection, undefined, 'при приёме задачи ещё не терялись')

    const applied = await applyPendingProfile({ home: envB.home, config: envB.config, neutralizer: neutralizerFor(envB) })
    assert.equal(applied.ok, true)

    const protection = applied.scheduleProtection
    assert.ok(protection !== undefined, 'в итоге применения есть scheduleProtection')
    assert.deepEqual(protection.before, { total: 5, active: 2 }, 'снимок до применения: 5 задач, 2 активных')
    assert.deepEqual(protection.after, { total: 5, active: 2 }, 'после защиты: активные вернулись')
    assert.equal(protection.lostActive, 2, 'потеряны 2 активные задачи')
    assert.equal(protection.restored, 2, 'обе восстановлены из снимка')
    assert.equal(protection.lostTotal, 2)
    assert.ok(Number(applied.applied) >= 1, 'замещение файла применено')

    // Стор: восстановленные активные задачи на месте, лишних записей нет.
    const store = await readSchedule(envB.home)
    assert.equal(store.tables.tasks['a-1'].record.id, 'a-1')
    assert.equal(store.tables.tasks['a-1'].status, 'active')
    assert.equal(store.tables.tasks['a-2'].record.id, 'a-2')
    assert.equal(countScheduleTasks(store.tables.tasks).active, 2)
    assert.equal(countScheduleTasks(store.tables.tasks).total, 5, 'активные вернулись к завершённым из зеркала')

    // Бэкап «до применения» содержит исходный стор с потерянными задачами.
    const backups = await scheduleBackups(envB.home)
    assert.equal(backups.length, 1, 'ровно один бэкап перед восстановлением')
    assert.match(backups[0], new RegExp(`^schedule\\.json${SCHEDULE_PROTECTION_BACKUP_SUFFIX.replace(/\./g, '\\.')}\\d`))
    const backupStore = JSON.parse(await readFile(join(envB.home, 'storages', backups[0]), 'utf8'))
    assert.equal(backupStore.tables.tasks['a-1'].record.id, 'a-1', 'в бэкапе есть активная задача a-1')
    assert.equal(backupStore.tables.tasks['a-2'].record.id, 'a-2', 'в бэкапе есть активная задача a-2')
    assert.equal(await readFile(join(envB.home, 'storages', backups[0]), 'utf8'), localBefore, 'бэкап побайтно равен состоянию до применения')

    // Предупреждение в summary, а не молчание.
    const warningText = applied.warnings.join(' ')
    assert.match(warningText, /потеряно активных задач: 2/)
    assert.match(warningText, /восстановлено из снимка/)

    // Итог применения записан для карточки профиля, строка статуса собирается.
    const record = await readProfileApplyRecord(envB.home)
    assert.equal(record.scheduleProtection?.lostActive, 2)
    assert.equal(record.scheduleProtection?.restored, 2)
    const status = await readProfileStatus({ home: envB.home, config: envB.config })
    assert.equal(status.lastApply.scheduleProtection?.lostActive, 2, 'статус профиля видит защиту задач')
    assert.equal(
      formatScheduleProtection(status.lastApply.scheduleProtection),
      'задачи: до 5 (активных 2) → после 5 (активных 2); потеряно активных 2, восстановлено 2',
    )
  } finally {
    await cleanup(envA, envB)
  }
})

test('завершённые не восстанавливаются', async () => {
  // Завершённые задачи в сторе не меняются: защита их не трогает.
  const snapshotOf = async home => {
    const snapshot = await readScheduleSnapshot({ home })
    await writeSchedule(home, { 'e-9': scheduleTask('e-9', { status: 'ended' }) })
    return snapshot
  }
  const env = await makeEnv('ended', {
    schedule: { 'a-1': scheduleTask('a-1'), 'e-1': scheduleTask('e-1', { status: 'ended' }) },
  })
  try {
    const snapshot = await snapshotOf(env.home)
    const protection = await protectScheduleTasks({ home: env.home, snapshot })
    assert.equal(protection.lostActive, 1)
    assert.equal(protection.restored, 1)
    assert.equal(protection.lostTotal, 2, 'одна активная и одна завершённая потеряны по id')
    // Вернулась только активная; завершённая e-1 (потерянная вместе с файлом)
    // не восстанавливается — спецификация защищает только активные.
    const store = await readSchedule(env.home)
    assert.equal(store.tables.tasks['a-1'].status, 'active')
    assert.equal(store.tables.tasks['e-1'], undefined)
    const warningText = protection.warnings.join(' ')
    assert.match(warningText, /восстановлено из снимка/)
    assert.match(warningText, /ended не восстанавливаются/)
  } finally {
    await cleanup(env)
  }
})

test('меняется только состав без потери активных — ничего не восстанавливается и нет бэкапа', async () => {
  const stale = {
    'a-1': scheduleTask('a-1'),
    'a-2': scheduleTask('a-2', { updatedAt: '2026-11-23T11:00:00.000Z' }),
    'e-1': scheduleTask('e-1', { status: 'ended' }),
    'e-2': scheduleTask('e-2', { status: 'ended' }),
  }
  const envA = await makeEnv('keep-a', { schedule: stale })
  const envB = await makeEnv('keep-b', { schedule: localFiveTasks() })
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config = { ...envB.config, repoDir: envA.mirror }
    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.pendingPlan, true)

    const applied = await applyPendingProfile({ home: envB.home, config: envB.config, neutralizer: neutralizerFor(envB) })
    assert.equal(applied.ok, true)
    const protection = applied.scheduleProtection
    assert.ok(protection !== undefined)
    assert.equal(protection.lostActive, 0, 'активные задачи не потеряны')
    assert.equal(protection.restored, 0, 'восстанавливать нечего')
    assert.equal(protection.lostTotal, 1, 'потеряна одна завершённая задача')
    assert.deepEqual(protection.before, { total: 5, active: 2 })
    assert.deepEqual(protection.after, { total: 4, active: 2 })
    assert.equal(await scheduleBackups(envB.home).then(names => names.length), 0, 'бэкапа .before-apply- нет')
    const store = await readSchedule(envB.home)
    assert.equal(store.tables.tasks['a-1'].record.id, 'a-1')
    assert.equal(store.tables.tasks['a-2'].record.id, 'a-2')
    assert.match(applied.warnings.join(' '), /задач автоматизации стало меньше/)
  } finally {
    await cleanup(envA, envB)
  }
})

test('авто-применение при приёме: потерянные активные задачи тоже восстанавливаются', async () => {
  const envA = await makeEnv('auto-a', { schedule: { 'e-1': scheduleTask('e-1', { status: 'ended' }) } })
  const envB = await makeEnv('auto-b', { autoApply: true, schedule: localFiveTasks() })
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config = { ...envB.config, repoDir: envA.mirror }
    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.mode, 'auto')
    assert.ok(pulled.applied >= 1)
    const protection = pulled.scheduleProtection
    assert.equal(protection?.lostActive, 2, 'авто-применение тоже считает потери')
    assert.equal(protection?.restored, 2, 'и восстанавливает их')
    const store = await readSchedule(envB.home)
    assert.equal(countScheduleTasks(store.tables.tasks).active, 2)
    const record = await readProfileApplyRecord(envB.home)
    assert.equal(record.mode, 'auto')
    assert.equal(record.scheduleProtection?.restored, 2)
  } finally {
    await cleanup(envA, envB)
  }
})

test('dry-run и отсутствие плана — no-op: стор задач не меняется, бэкапов нет', async () => {
  const envA = await makeEnv('noop-a', { schedule: { 'e-1': scheduleTask('e-1', { status: 'ended' }) } })
  const envB = await makeEnv('noop-b', { schedule: localFiveTasks() })
  try {
    const before = await readFile(join(envB.home, 'storages', 'schedule.json'), 'utf8')
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config = { ...envB.config, repoDir: envA.mirror }

    const dry = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB), dryRun: true })
    assert.equal(dry.skipped, false)
    assert.equal(dry.applied, 0, 'dry-run ничего не применяет')
    assert.equal(dry.mode, 'plan')
    assert.equal(dry.scheduleProtection, undefined, 'защиты задач без применения нет')
    assert.equal(await readFile(join(envB.home, 'storages', 'schedule.json'), 'utf8'), before, 'стор не изменён')
    assert.equal((await scheduleBackups(envB.home)).length, 0, 'бэкапов защиты нет')

    const applied = await applyPendingProfile({ home: envB.home, config: envB.config, neutralizer: neutralizerFor(envB) })
    assert.equal(applied.ok, false, 'плана нет — применять нечего')
    assert.equal(applied.code, 'no-plan')
    assert.equal(await readFile(join(envB.home, 'storages', 'schedule.json'), 'utf8'), before)
    assert.equal((await scheduleBackups(envB.home)).length, 0)
  } finally {
    await cleanup(envA, envB)
  }
})

test('битый schedule.json: применение не падает и ничего не перезаписывает', async () => {
  const envA = await makeEnv('broken-a', { schedule: { 'e-1': scheduleTask('e-1', { status: 'ended' }) } })
  const envB = await makeEnv('broken-b')
  try {
    const brokenText = '{ "tables": { "tasks": ' // обрыв JSON — как после сбоя записи
    await writeSchedule(envB.home, undefined, { raw: brokenText })
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config = { ...envB.config, repoDir: envA.mirror }

    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    // Локальный файл не разобран — в план на применение он не попадает.
    assert.equal(pulled.applied, 0)
    const applied = await applyPendingProfile({ home: envB.home, config: envB.config, neutralizer: neutralizerFor(envB) })
    assert.equal(applied.ok, false, 'битый стор не роняет приём профиля')
    assert.equal(applied.code, 'no-plan')

    const snapshot = await readScheduleSnapshot({ home: envB.home })
    assert.equal(snapshot.found, true)
    assert.equal(snapshot.present, false, 'битый JSON не считается снимком')
    assert.match(snapshot.warnings.join(' '), /не проверены/)
    const protection = await protectScheduleTasks({ home: envB.home, snapshot })
    assert.equal(protection?.unknown, true, 'неизвестное состояние помечено: строку «до/после» показывать нельзя')
    assert.equal(formatScheduleProtection(protection), '', 'для неразобранного стора строки статуса нет')
    assert.equal(protection?.lostActive, 0)
    assert.equal(protection?.restored, 0)
    assert.equal((await scheduleBackups(envB.home)).length, 0, 'восстанавливать и бэкапить нечего')
    // Битый файл остался как был: защита не пишет поверх неразобранного файла.
    assert.equal(await readFile(join(envB.home, 'storages', 'schedule.json'), 'utf8'), brokenText)
  } finally {
    await cleanup(envA, envB)
  }
})

async function writeTaskLedger(home, deleted) {
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  await writeFile(join(home, 'dsh-sync', 'task-deletions.json'), `${JSON.stringify({
    version: 1,
    known: {},
    deleted,
    updatedAt: new Date().toISOString(),
  }, null, 2)}\n`, 'utf8')
}

test('намеренно удалённая задача не воскресает, а необъяснимая потеря — восстанавливается', async () => {
  const env = await makeEnv('intent-mixed', { schedule: localFiveTasks() })
  try {
    const snapshot = await readScheduleSnapshot({ home: env.home })
    const rest = {
      'e-1': scheduleTask('e-1', { status: 'ended' }),
      'e-2': scheduleTask('e-2', { status: 'ended' }),
      'e-3': scheduleTask('e-3', { status: 'ended' }),
    }
    // Применение профиля убрало обе активные задачи, но a-2 пользователь удалил намеренно.
    await writeSchedule(env.home, rest)
    await writeTaskLedger(env.home, { 'a-2': '2026-12-02T10:00:00.000Z' })

    const protection = await protectScheduleTasks({ home: env.home, snapshot })
    assert.equal(protection.lostActive, 1, 'необъяснимая потеря только a-1')
    assert.equal(protection.intentionalDeletions, 1, 'a-2 помечена как намеренное удаление')
    assert.equal(protection.restored, 1, 'восстановлена только a-1')
    const store = await readSchedule(env.home)
    assert.equal(store.tables.tasks['a-1']?.record?.id, 'a-1', 'a-1 вернулась')
    assert.equal(store.tables.tasks['a-2'], undefined, 'a-2 не воскресла')
    const warnings = protection.warnings.join(' ')
    assert.match(warnings, /удалено намеренно/)
    assert.match(warnings, /потеряно активных задач: 1/)
  } finally {
    await cleanup(env)
  }
})

test('все потерянные задачи удалены намеренно — ничего не восстанавливаем и не пугаем потерей', async () => {
  const env = await makeEnv('intent-all', { schedule: localFiveTasks() })
  try {
    const snapshot = await readScheduleSnapshot({ home: env.home })
    const rest = {
      'e-1': scheduleTask('e-1', { status: 'ended' }),
      'e-2': scheduleTask('e-2', { status: 'ended' }),
      'e-3': scheduleTask('e-3', { status: 'ended' }),
    }
    await writeSchedule(env.home, rest)
    await writeTaskLedger(env.home, {
      'a-1': '2026-12-02T10:00:00.000Z',
      'a-2': '2026-12-02T10:00:00.000Z',
    })

    const protection = await protectScheduleTasks({ home: env.home, snapshot })
    assert.equal(protection.lostActive, 0, 'потерянных «необъяснимых» активных нет')
    assert.equal(protection.intentionalDeletions, 2)
    assert.equal(protection.restored, 0)
    const store = await readSchedule(env.home)
    assert.equal(store.tables.tasks['a-1'], undefined, 'a-1 не восстановлена')
    assert.equal(store.tables.tasks['a-2'], undefined, 'a-2 не восстановлена')
    assert.match(protection.warnings.join(' '), /удалено намеренно: 2/)
    assert.equal((await scheduleBackups(env.home)).length, 0, 'бэкап не нужен: восстанавливать нечего')
  } finally {
    await cleanup(env)
  }
})
