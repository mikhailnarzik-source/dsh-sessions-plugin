/**
 * Задача 45: понятные числа и причины в «Проверить / Отправить / Принять».
 *
 * Пользователь видел «к отправке 10» и «отправлено 0» и думал, что данные
 * потерялись, хотя 10 — субагенты проекта «только приём» (pull-only). Сервер
 * теперь отдаёт не только числа, но и причины по id:
 * - `byProject` — по проекту «к отправке N» и «только приём — не отправляется M»;
 * - `skipReasons` — счётчики и id причин (pull-only родитель, локальная по
 *   режиму, ждёт родителя, пустая, совпадает);
 * - `skippedDetails` — плоский список `{ id, projectId, reason }`.
 *
 * Тест проверяет серверную половину: план «Проверить», сводку push, ответ
 * дочернего процесса (его читает панель) и страховку старого плана.
 * Клиентская половина (U1–U4) — в test/client-render.test.mjs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { randomUUID } from 'node:crypto'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir, LOG_NAME } from '../lib/store.mjs'
import { push } from '../lib/sync.mjs'
import { buildPlan, ensurePlanPushFields } from '../lib/plan.mjs'
import { ACTIONABLE_SKIP_REASONS } from '../lib/skip-reasons.mjs'
import { setSessionMode, MODE_LOCAL } from '../lib/session-modes.mjs'

// --- helpers ---------------------------------------------------------------

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

function headerFor(cwd, id, parent) {
  const header = { type: 'session', version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: parent === undefined ? 0 : 1 }
  if (parent !== undefined) header.parentSession = parent
  return header
}

/** Лог с уникальным событием: две разные сессии не должны считаться копиями. */
function baseLog(cwd, id, parent) {
  return Buffer.concat([
    frame(headerFor(cwd, id, parent)),
    frame({ type: 'user/message', seq: 0, time: Date.now(), data: { content: [{ type: 'text', text: `сессия ${id}` }] } }),
  ])
}

const blankLog = (cwd, id) => frame(headerFor(cwd, id))

async function writeSession(home, cwd, id, bytes = baseLog(cwd, id)) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

const PATH_A = process.platform === 'win32' ? 'E:\\Work\\Harness' : '/work/harness'
const PATH_B = process.platform === 'win32' ? 'J:\\Harness' : '/home/user/harness'

const mirrorDir = (config, projectId, id) => join(config.repoDir, 'sessions', projectId, id)

async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-clarity-'))
  const home = join(root, 'home')
  const shared = join(root, 'shared')
  await mkdir(home, { recursive: true })
  await mkdir(shared, { recursive: true })
  const config = { ...defaultConfig(home), backend: 'folder', deviceId: 'device-a', repoDir: shared }
  return { root, home, shared, config }
}

const uniqueId = () => `session-${randomUUID()}`

const countOf = (skipReasons, code) => Number(skipReasons?.counts?.[code] ?? 0) || 0

// --- план: разбивка по проектам и причины ----------------------------------

test('план: byProject и skipReasons объясняют «к отправке» и «только приём»', async () => {
  const env = await makeEnvironment()
  try {
    const config = env.config
    // Writable и pull-only на одном локальном пути: pull-only-алиас второго
    // зеркала почти пуст, поэтому его «только локально» — отдельная причина.
    config.projects = {
      harness: { path: PATH_A, title: 'harness' },
      'home-alias': { path: PATH_A, title: 'home-alias', pullOnly: true },
    }
    await saveConfig(env.home, config)

    const ids = {
      same: [uniqueId(), uniqueId()],
      onlyLocal: [uniqueId(), uniqueId(), uniqueId()],
      ahead: uniqueId(),
      localMode: uniqueId(),
      blank: uniqueId(),
    }
    const aheadBytes = baseLog(PATH_A, ids.ahead)
    for (const id of ids.same) await writeSession(env.home, PATH_A, id)
    await writeSession(env.home, PATH_A, ids.ahead, aheadBytes)
    await push({ home: env.home, config })
    // pull-only-зеркало знает только старые копии — его зеркало отстало.
    for (const id of [...ids.same, ids.ahead]) {
      await mkdir(mirrorDir(config, 'home-alias', id), { recursive: true })
      await writeFile(join(mirrorDir(config, 'home-alias', id), LOG_NAME), await readFile(join(mirrorDir(config, 'harness', id), LOG_NAME)))
    }
    // Новые локальные: их нет ни в одном зеркале.
    for (const id of ids.onlyLocal) await writeSession(env.home, PATH_A, id)
    // «Локально новее»: дописано событие, push отправит хвост.
    await writeSession(env.home, PATH_A, ids.ahead, Buffer.concat([
      aheadBytes,
      frame({ type: 'user/message', seq: 1, time: Date.now(), data: { content: [{ type: 'text', text: 'новее' }] } }),
    ]))
    // Локальная по режиму и пустая: в обмен не входят.
    await writeSession(env.home, PATH_A, ids.localMode)
    await setSessionMode(env.home, [ids.localMode], MODE_LOCAL)
    await writeSession(env.home, PATH_A, ids.blank, blankLog(PATH_A, ids.blank))

    const plan = await buildPlan({ home: env.home, config })
    assert.equal(plan.ok, true)

    // «К отправке» — только writable: 3 новые + 1 локально новее.
    assert.deepEqual(
      { onlyLocal: plan.pushCounts.onlyLocal, localAhead: plan.pushCounts.localAhead },
      { onlyLocal: 3, localAhead: 1 },
      'к отправке считается по writable-проекту',
    )
    assert.equal(plan.pullOnlyCounts.onlyLocal, 3, 'pull-only-вклад — только локально')
    assert.equal(plan.pullOnlyCounts.localAhead, 1, 'pull-only-вклад — локально новее')

    // byProject: по каждому проекту «к отправке» и «только приём — не отправляется».
    const writable = plan.byProject.find(project => project.id === 'harness')
    const alias = plan.byProject.find(project => project.id === 'home-alias')
    assert.ok(writable && alias, 'оба проекта в byProject')
    assert.equal(writable.pullOnly, false)
    assert.equal(writable.toPush, 4)
    assert.equal(writable.pullOnlyLocal, 0)
    assert.equal(alias.pullOnly, true)
    assert.equal(alias.toPush, 0)
    assert.equal(alias.pullOnlyLocal, 4, 'pull-only: 3 только локально + 1 локально новее')
    assert.equal(alias.skipReasons.pullOnly, 4, 'у проекта причина pull-only')
    assert.equal(writable.skipReasons.pullOnly, 0)

    // Причины пропусков: pull-only родитель, локальная по режиму, пустая.
    assert.equal(countOf(plan.skipReasons, 'pullOnly'), 4, 'pull-only по id')
    assert.equal(countOf(plan.skipReasons, 'local'), 2, 'локальная по режиму — в двух проектах')
    assert.equal(countOf(plan.skipReasons, 'blank'), 2, 'пустая — в двух проектах')
    assert.equal(plan.skipReasons.actionableTotal, 8, 'объяснимые пропуски')
    assert.equal(plan.skipReasons.total, 8 + countOf(plan.skipReasons, 'same'))

    // skippedDetails — плоский список с причиной, без совпавших копий.
    assert.ok(Array.isArray(plan.skippedDetails) && plan.skippedDetails.length > 0)
    assert.ok(plan.skippedDetails.every(item => ACTIONABLE_SKIP_REASONS.includes(item.reason)), 'в details только объяснимые причины')
    assert.ok(plan.skippedDetails.some(item => item.reason === 'pullOnly' && item.projectId === 'home-alias'))
    assert.ok(plan.skippedDetails.some(item => item.reason === 'local' && item.id === ids.localMode))
    assert.deepEqual(
      plan.skipReasons.ids.pullOnly.slice().sort(),
      [...ids.onlyLocal, ids.ahead].sort(),
      'id pull-only причин — ровно те сессии',
    )

    // Общий итог плана не пугает суммой: pull-only-часть названа отдельно.
    assert.match(plan.message, /Только приём — не отправляется: 4/)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- push: «отправлено X из N» и причины пропущенного ----------------------

test('push: 10 субагентов pull-only — «пропущено 10: pull-only родитель», 0 отправлено', async () => {
  const env = await makeEnvironment()
  try {
    const config = env.config
    // Writable-проект и «только приём» — разные пути: сессии второго в первом
    // зеркале не появятся, и push честно объясняет, почему.
    config.projects = {
      work: { path: PATH_A, title: 'work' },
      home: { path: PATH_B, title: 'home', pullOnly: true },
    }
    await saveConfig(env.home, config)

    // Родитель + 9 субагентов — 10 сессий, как в отчёте пользователя.
    const parent = uniqueId()
    await writeSession(env.home, PATH_B, parent)
    const children = []
    for (let index = 0; index < 9; index += 1) {
      const child = uniqueId()
      children.push(child)
      await writeSession(env.home, PATH_B, child, baseLog(PATH_B, child, parent))
    }

    const summary = await push({ home: env.home, config })
    assert.equal(summary.pushed, 0, 'в pull-only-проект push ничего не отправил')
    assert.equal(summary.unsent, 10, 'пропущено 10 сессий')
    assert.equal(summary.considered, 10, 'N = отправлено + объяснимые пропуски')
    assert.equal(countOf(summary.skipReasons, 'pullOnly'), 10, 'причина — pull-only родитель')
    assert.deepEqual(summary.skipReasons.ids.pullOnly.slice().sort(), [parent, ...children].sort())
    assert.equal(summary.skippedDetails.length, 10)
    assert.ok(summary.skippedDetails.every(item => item.reason === 'pullOnly' && item.projectId === 'home'))
    const project = summary.byProject.find(item => item.id === 'home')
    assert.ok(project && project.pullOnly === true)
    assert.equal(project.pushed, 0)
    assert.equal(project.unsent, 10)
    assert.equal(project.considered, 10)
    assert.equal(project.skipReasons.pullOnly, 10)
    // В pull-only-зеркало ничего не записано.
    assert.equal(existsSync(join(config.repoDir, 'sessions', 'home')), false)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('push: локальная по режиму и пустая — причины, а совпавшее — «уже на месте»', async () => {
  const env = await makeEnvironment()
  try {
    const config = env.config
    config.projects = { harness: { path: PATH_A, title: 'harness' } }
    await saveConfig(env.home, config)

    const same = [uniqueId(), uniqueId()]
    for (const id of same) await writeSession(env.home, PATH_A, id)
    await push({ home: env.home, config }) // обе копии уже в зеркале

    const localIds = [uniqueId(), uniqueId(), uniqueId()]
    for (const id of localIds) {
      await writeSession(env.home, PATH_A, id)
      await setSessionMode(env.home, [id], MODE_LOCAL)
    }
    const blankId = uniqueId()
    await writeSession(env.home, PATH_A, blankId, blankLog(PATH_A, blankId))
    // Родитель локальный, ребёнок облачный: ребёнок не едет без родителя.
    const parent = uniqueId()
    const child = uniqueId()
    await writeSession(env.home, PATH_A, parent)
    await writeSession(env.home, PATH_A, child, baseLog(PATH_A, child, parent))
    await setSessionMode(env.home, [parent], MODE_LOCAL)

    const summary = await push({ home: env.home, config })
    assert.equal(summary.pushed, 0, 'новых данных для зеркала нет')
    assert.equal(countOf(summary.skipReasons, 'local'), 4, '3 локальные + локальный родитель')
    assert.equal(countOf(summary.skipReasons, 'parentMissing'), 1, 'ребёнок ждёт родителя')
    assert.equal(countOf(summary.skipReasons, 'blank'), 1, 'пустая в зеркало не идёт')
    assert.equal(countOf(summary.skipReasons, 'same'), 2, 'одинаковые копии — «уже на месте»')
    assert.equal(summary.unsent, 6, 'локальные + ждёт родителя + пустая')
    assert.equal(summary.considered, 6, 'совпавшие копии в N не входят')
    assert.equal(summary.skipReasons.actionableTotal, 6)
    assert.equal(summary.skipReasons.total, 8)
    // Каждая причина видна у сессии; push при этом успешен.
    assert.ok(summary.skippedDetails.some(item => item.reason === 'parentMissing' && item.id === child))
    assert.ok(summary.skippedDetails.some(item => item.reason === 'blank' && item.id === blankId))
    const project = summary.byProject.find(item => item.id === 'harness')
    assert.equal(project.pushed, 0)
    assert.equal(project.unsent, 6)
    assert.equal(project.considered, 6)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- дочерний процесс: поля доезжают до панели -----------------------------

test('sync-child push: skipReasons/byProject/unsent попадают в last-run', async () => {
  const env = await makeEnvironment()
  try {
    const config = env.config
    config.projects = {
      work: { path: PATH_A, title: 'work' },
      home: { path: PATH_B, title: 'home', pullOnly: true },
    }
    await saveConfig(env.home, config)
    for (let index = 0; index < 3; index += 1) await writeSession(env.home, PATH_B, uniqueId())

    const script = fileURLToPath(new URL('../lib/sync-child.mjs', import.meta.url))
    const child = spawnSync(process.execPath, [script, 'push'], {
      env: { ...process.env, DSH_HOME: env.home },
      encoding: 'utf8',
      timeout: 120_000,
    })
    assert.equal(child.status, 0, child.stderr)
    const result = JSON.parse(child.stdout.trim().split('\n').pop())
    assert.equal(result.ok, true)
    assert.equal(countOf(result.skipReasons, 'pullOnly'), 3, 'причина видна в ответе процесса')
    assert.equal(result.push.skipReasons.counts.pullOnly, 3, 'и в блоке push для панели')
    assert.equal(result.push.unsent, 3)
    assert.equal(result.push.considered, 3)
    assert.ok(Array.isArray(result.push.byProject) && result.push.byProject.length > 0)
    assert.match(result.message, /pull-only не отправляется: 3/)

    const lastRun = JSON.parse(await readFile(join(env.home, 'dsh-sync', 'last-run.json'), 'utf8'))
    assert.equal(lastRun.push.skipReasons.counts.pullOnly, 3, 'last-run хранит причины')
    assert.equal(lastRun.push.unsent, 3)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- страховка на стыке версий --------------------------------------------

test('ensurePlanPushFields: старый план получает byProject и skipReasons, свежий — тот же объект', async () => {
  const env = await makeEnvironment()
  try {
    const config = env.config
    config.projects = {
      harness: { path: PATH_A, title: 'harness' },
      'home-alias': { path: PATH_A, title: 'home-alias', pullOnly: true },
    }
    await saveConfig(env.home, config)
    await writeSession(env.home, PATH_A, uniqueId())
    await writeSession(env.home, PATH_A, uniqueId())
    const localId = uniqueId()
    await writeSession(env.home, PATH_A, localId)
    await setSessionMode(env.home, [localId], MODE_LOCAL)

    const plan = await buildPlan({ home: env.home, config })
    assert.equal(ensurePlanPushFields(plan, config), plan, 'свежий план не копируется')

    // Ответ старого дочернего процесса: полей задачи 45 нет.
    const legacy = JSON.parse(JSON.stringify(plan))
    delete legacy.byProject
    delete legacy.skipReasons
    delete legacy.skippedDetails
    delete legacy.pushCounts
    delete legacy.pushSizes
    delete legacy.pullOnlyCounts
    delete legacy.pullOnlyProjects
    for (const project of legacy.projects) {
      delete project.localSkippedIds
      delete project.localModeCount
      delete project.parentMissingCount
      delete project.skipReasons
    }
    const filled = ensurePlanPushFields(legacy, config)
    assert.deepEqual(filled.pushCounts, plan.pushCounts)
    assert.deepEqual(filled.pullOnlyCounts, plan.pullOnlyCounts)
    assert.ok(Array.isArray(filled.byProject) && filled.byProject.length === 2, 'byProject выведен из projects')
    assert.equal(countOf(filled.skipReasons, 'pullOnly'), 2, 'pull-only причина выведена из корзин')
    assert.equal(filled.skipReasons.counts.local, 2, 'локальные — из localSkipped проектов')
    assert.ok(Array.isArray(filled.skippedDetails))
    assert.equal(filled.byProject[0].counts.onlyLocal, plan.byProject[0].counts.onlyLocal)

    // Не-план helper не трогает.
    const failure = { ok: false, message: 'занято' }
    assert.equal(ensurePlanPushFields(failure, config), failure)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
