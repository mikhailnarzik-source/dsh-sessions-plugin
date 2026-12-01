/**
 * Баг 1.1.13: план «Проверить» суммировал pull-only-проекты как «к отправке».
 *
 * pull-only-алиас смотрит на тот же локальный путь, что writable-проект, но
 * push в него ничего не отправляет. Поэтому общие корзины плана (`counts`)
 * включают pull-only, а `pushCounts` — только writable-проекты и только то, что
 * push реально напишет («только локально» + «локально новее»).
 *
 * Проверяем:
 * - buildPlan: counts.onlyLocal — все проекты, pushCounts.onlyLocal — только
 *   writable, pullOnlyCounts/pullOnlyProjects — вклад pull-only;
 * - push действительно отправляет ровно сумму pushCounts;
 * - CLI `push --dry-run` печатает «к отправке: N (pull-only пропущено: M)»,
 *   а обычный `plan` — общие корзины и строку «в pull-only не отправляется: M»;
 * - ensurePlanPushFields: поля не теряются у старого ответа и при
 *   decoratePlanTitles (оба пути /plan: child и host).
 *
 * Один путь на два проекта: writable `harness` и pull-only `home-alias`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { randomUUID } from 'node:crypto'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir } from '../lib/store.mjs'
import { push } from '../lib/sync.mjs'
import { buildPlan, ensurePlanPushFields, PLAN_BUCKETS } from '../lib/plan.mjs'

// --- helpers ---------------------------------------------------------------

function makeLog(header, events = []) {
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))]
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(frames)
}

function appendEvent(bytes, event) {
  return Buffer.concat([bytes, zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`))])
}

function headerFor(cwd, id = `session-${randomUUID()}`) {
  return { type: 'session', version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 }
}

async function writeSession(home, cwd, id, bytes) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), bytes)
  return dir
}

const PROJECT_PATH = process.platform === 'win32' ? 'E:\\Work\\Harness' : '/work/harness'
const mirrorLog = (config, projectId, id) => join(config.repoDir, 'sessions', projectId, id, 'session.v4.jsonl.zstd')

function runCli(args) {
  const cliPath = fileURLToPath(new URL('../cli.mjs', import.meta.url))
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { windowsHide: true, env: process.env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

/**
 * Writable `harness` + pull-only `home-alias` на одном пути, и в pull-only
 * «много только локально»: у его зеркала нет двух локальных сессий, которые у
 * writable уже есть? Наоборот — writable-зеркало синхронно, а pull-only-зеркало
 * сильно отстало, поэтому в общих корзинах счётчики удваиваются.
 */
async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-plan-counts-'))
  const home = join(root, 'home')
  const shared = join(root, 'shared')
  await mkdir(home, { recursive: true })
  await mkdir(shared, { recursive: true })
  const config = { ...defaultConfig(home), backend: 'folder', deviceId: 'device-a', repoDir: shared }
  config.projects = {
    harness: { path: PROJECT_PATH, title: 'harness' },
    'home-alias': { path: PROJECT_PATH, title: 'home-alias', pullOnly: true },
  }
  await saveConfig(home, config)
  return { root, home, shared, config }
}

// Событие с уникальным текстом без префикса `session-`: ядро нормализует id
// сессий DSH (`session-<uuid>`) при расчёте contentHash, и одинаковые по смыслу
// логи двух разных сессий могли бы попасть в корзину «дубли» (план считает её
// по содержимому). UUID без префикса остаётся уникальным содержимым.
const uniqueText = (id) => `сессия ${id.slice('session-'.length)}`
const base = (id) => makeLog(headerFor(PROJECT_PATH, id), [{ type: 'text', seq: 0, text: uniqueText(id) }])

/**
 * Довести окружение до сценария:
 * - 3 сессии отправлены push-ем в writable-зеркало (same);
 * - зеркало pull-only-алиаса — копии тех же логов (второе зеркало того же пути);
 * - 2 новые сессии только локально (в обоих проектах «только локально»);
 * - 2 сессии локально новее (в обоих проектах «локально новее»).
 */
async function prepareCounts(env) {
  const ids = {
    same: `session-${randomUUID()}`,
    ahead: [`session-${randomUUID()}`, `session-${randomUUID()}`],
    onlyLocal: [`session-${randomUUID()}`, `session-${randomUUID()}`],
  }
  const pushedIds = [ids.same, ...ids.ahead]
  for (const id of pushedIds) await writeSession(env.home, PROJECT_PATH, id, base(id))
  const firstPush = await push({ home: env.home, config: env.config })
  assert.equal(firstPush.pushed, pushedIds.length, 'базовые сессии уехали в writable-зеркало')

  // Второе зеркало того же пути: pull-only-алиас видит те же 3 сессии.
  for (const id of pushedIds) {
    const dir = join(env.config.repoDir, 'sessions', 'home-alias', id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), await readFile(mirrorLog(env.config, 'harness', id)))
  }
  // «Локально новее» — дописанное событие: push допишет зеркало.
  for (const id of ids.ahead) {
    await writeSession(env.home, PROJECT_PATH, id, appendEvent(base(id), { type: 'text', seq: 1, from: 'local' }))
  }
  // «Только локально» — появились после push: зеркало о них не знает.
  for (const id of ids.onlyLocal) await writeSession(env.home, PROJECT_PATH, id, base(id))
  return ids
}

/**
 * Ожидаемые счётчики: в каждом из двух проектов — 1 «одинаковая», 2 «локально
 * новее» и 2 «только локально». push отправит лишь writable-часть: 2 + 2.
 */
const EXPECTED_TOTALS = { onlyLocal: 4, onlyCloud: 0, same: 2, localAhead: 4, cloudAhead: 0, conflicts: 0, duplicates: 0 }
const EXPECTED_PUSH = { onlyLocal: 2, onlyCloud: 0, same: 0, localAhead: 2, cloudAhead: 0, conflicts: 0, duplicates: 0 }
const EXPECTED_PULL_ONLY = { onlyLocal: 2, onlyCloud: 0, same: 1, localAhead: 2, cloudAhead: 0, conflicts: 0, duplicates: 0 }

// --- buildPlan --------------------------------------------------------------

test('план: общие корзины — все проекты, pushCounts — только writable', async () => {
  const env = await makeEnvironment()
  try {
    const ids = await prepareCounts(env)
    const plan = await buildPlan({ home: env.home, config: env.config })

    assert.equal(plan.ok, true)
    assert.equal(plan.readOnly, true)
    assert.deepEqual(plan.counts, EXPECTED_TOTALS, 'общие корзины считают и writable, и pull-only')
    assert.deepEqual(plan.pushCounts, EXPECTED_PUSH, 'к отправке — только writable и только то, что push напишет')
    assert.deepEqual(plan.pullOnlyCounts, EXPECTED_PULL_ONLY, 'вклад pull-only-проекта в локальные корзины')
    assert.deepEqual(plan.pullOnlyProjects, ['home-alias'], 'id pull-only-проектов')
    assert.deepEqual(Object.keys(plan.pushCounts), PLAN_BUCKETS, 'формат корзин pushCounts прежний')
    assert.deepEqual(Object.keys(plan.pushSizes), PLAN_BUCKETS)
    assert.deepEqual(Object.keys(plan.pullOnlyCounts), PLAN_BUCKETS)

    // Счётчики разошлись ровно там, где pull-only-проект добавил свои сессии.
    assert.equal(plan.counts.onlyLocal, plan.pushCounts.onlyLocal + plan.pullOnlyCounts.onlyLocal)
    assert.equal(plan.counts.localAhead, plan.pushCounts.localAhead + plan.pullOnlyCounts.localAhead)
    assert.equal(plan.counts.onlyCloud, plan.pushCounts.onlyCloud + plan.pullOnlyCounts.onlyCloud)

    // Размеры push — по writable-проекту, а не по обоим зеркалам.
    const writable = plan.projects.find(project => project.id === 'harness')
    const alias = plan.projects.find(project => project.id === 'home-alias')
    assert.ok(writable && alias, 'оба проекта в плане')
    assert.equal(plan.pushSizes.onlyLocal, writable.sizes.onlyLocal, 'pushSizes.onlyLocal — размеры writable')
    assert.equal(plan.pushSizes.localAhead, writable.sizes.localAhead)
    assert.ok(plan.pushSizes.onlyLocal > 0, 'размер «только локально» посчитан')
    assert.equal(plan.pushSizes.onlyCloud, 0, 'приём — не отправка')
    assert.equal(alias.counts.onlyLocal, 2)
    assert.equal(plan.sizes.onlyLocal, writable.sizes.onlyLocal + alias.sizes.onlyLocal, 'общие sizes — сумма по проектам')
    assert.equal(plan.pushSizes.onlyLocal, writable.sizes.onlyLocal, 'pushSizes не включает pull-only')

    // План по-прежнему только читает: журнала запусков нет.
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'last-run.json')), false)

    // И главное: push отправляет ровно сумму pushCounts (2 onlyLocal + 2 localAhead).
    const pushed = await push({ home: env.home, config: env.config })
    assert.equal(pushed.pushed, plan.pushCounts.onlyLocal + plan.pushCounts.localAhead, 'pushCounts совпал с реальной отправкой')
    assert.equal(pushed.pushed, 4)
    for (const id of ids.onlyLocal) {
      assert.equal(existsSync(mirrorLog(env.config, 'harness', id)), true, 'writable-зеркало получило новую сессию')
      assert.equal(existsSync(mirrorLog(env.config, 'home-alias', id)), false, 'pull-only-зеркало не тронуто')
    }

    // Повторный план: writable-часть пуста, pull-only-вклад остался.
    const after = await buildPlan({ home: env.home, config: env.config })
    assert.equal(after.pushCounts.onlyLocal, 0)
    assert.equal(after.pushCounts.localAhead, 0)
    assert.equal(after.counts.onlyLocal, after.pullOnlyCounts.onlyLocal, 'общий счётчик — только за счёт pull-only')
    assert.ok(after.pullOnlyCounts.onlyLocal > 0)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- ensurePlanPushFields: child/host и decoratePlanTitles -------------------

test('ответ /plan не теряет pushCounts: старый ответ и decoratePlanTitles', async () => {
  const env = await makeEnvironment()
  try {
    await prepareCounts(env)
    const plan = await buildPlan({ home: env.home, config: env.config })

    // Свежий план уже с полями: helper возвращает его же.
    assert.equal(ensurePlanPushFields(plan, env.config), plan, 'готовый план не копируется')

    // Ответ от старого дочернего процесса (без новых полей) — helper доводит.
    const legacy = JSON.parse(JSON.stringify(plan))
    delete legacy.pushCounts
    delete legacy.pushSizes
    delete legacy.pullOnlyCounts
    delete legacy.pullOnlyProjects
    const filled = ensurePlanPushFields(legacy, env.config)
    assert.deepEqual(filled.pushCounts, plan.pushCounts)
    assert.deepEqual(filled.pushSizes, plan.pushSizes)
    assert.deepEqual(filled.pullOnlyCounts, plan.pullOnlyCounts)
    assert.deepEqual(filled.pullOnlyProjects, plan.pullOnlyProjects)
    assert.deepEqual(filled.counts, plan.counts, 'общие корзины не тронуты')

    // Не-план (ошибка/busy) helper не трогает.
    const failure = { ok: false, message: 'занято' }
    assert.equal(ensurePlanPushFields(failure, env.config), failure)

    // Оба пути runPlan зовут decoratePlanTitles перед ответом: поля обязаны
    // остаться на месте (названия подставляются в deletions/buckets).
    const { decoratePlanTitles } = await import('../index.js')
    const copy = JSON.parse(JSON.stringify(plan))
    const decorated = await decoratePlanTitles(copy, { home: env.home, config: env.config })
    assert.deepEqual(decorated.pushCounts, plan.pushCounts, 'decoratePlanTitles не потерял pushCounts')
    assert.deepEqual(decorated.pushSizes, plan.pushSizes)
    assert.deepEqual(decorated.pullOnlyCounts, plan.pullOnlyCounts)
    assert.deepEqual(decorated.pullOnlyProjects, plan.pullOnlyProjects)
    assert.equal(decorated, copy, 'decorate возвращает тот же объект')
    const kept = ensurePlanPushFields(decorated, env.config)
    assert.deepEqual(kept.pushCounts, plan.pushCounts)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- CLI: plan и push --dry-run --------------------------------------------

test('CLI: push --dry-run печатает «к отправке: N (pull-only пропущено: M)», plan — строку про pull-only', async () => {
  const env = await makeEnvironment()
  try {
    const ids = await prepareCounts(env)

    const dryRun = await runCli(['push', '--dry-run', '--home', env.home])
    assert.equal(dryRun.code, 0, dryRun.stderr)
    assert.match(dryRun.stdout, /^проверка: ничего не изменено — это план, а не действие$/m)
    assert.match(dryRun.stdout, /^к отправке: 4 \(pull-only пропущено: 4\)$/m, 'реальное число и пропущенное pull-only')
    assert.match(dryRun.stdout, /^только локально: 4( \([^)]*\))?$/m, 'общие корзины остались')
    assert.match(dryRun.stdout, /^локально новее: 4( \([^)]*\))?$/m)
    assert.doesNotMatch(dryRun.stdout, /^в pull-only не отправляется:/m, 'в dry-run одна строка, а не две')
    // Сухой прогон ничего не отправил: новых сессий в writable-зеркале нет.
    for (const id of ids.onlyLocal) {
      assert.equal(existsSync(mirrorLog(env.config, 'harness', id)), false, 'dry-run не отправил новую сессию')
    }

    const plain = await runCli(['plan', '--home', env.home])
    assert.equal(plain.code, 0, plain.stderr)
    assert.match(plain.stdout, /^только локально: 4( \([^)]*\))?$/m)
    assert.match(plain.stdout, /^локально новее: 4( \([^)]*\))?$/m)
    assert.match(plain.stdout, /^в pull-only не отправляется: 4$/m, 'пояснение к общим корзинам')
    assert.doesNotMatch(plain.stdout, /^к отправке:/m, 'обычный план не печатает «к отправке»')

    // После настоящего push writable-часть пуста: строка про pull-only осталась.
    const result = await push({ home: env.home, config: env.config })
    assert.equal(result.pushed, 4)
    const after = await buildPlan({ home: env.home, config: env.config })
    assert.equal(after.pushCounts.onlyLocal + after.pushCounts.localAhead, 0)
    const afterCli = await runCli(['push', '--dry-run', '--home', env.home])
    assert.equal(afterCli.code, 0, afterCli.stderr)
    assert.match(afterCli.stdout, /^к отправке: 0 \(pull-only пропущено: 4\)$/m)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
