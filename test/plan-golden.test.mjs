/**
 * Golden-проверка плана «Проверить» и формата его вывода.
 *
 * Зачем: движок плана (lib/plan.mjs) и движок синхронизации (lib/sync.mjs)
 * делили общие хелперы на две копии (аудит 23, п. 6). Копии вынесены в
 * `lib/plan-utils.mjs`. Чтобы доказать, что поведение плана не изменилось, тест
 * сравнивает фактический план с эталоном `test/fixtures/plan-golden.json`:
 * эталон снят с кода ДО выноса хелперов (21 сценарий: локально/зеркало/новее/
 * конфликт/удаления по локальному удалению и по метке/группы/дубли/режимы/
 * формат и версия зеркала/неизвестный проект).
 *
 * Кроме эталона проверяются:
 * - формат плана (набор полей, корзины, поля удалений и дублей) — его читают
 *   CLI, host-маршрут /api/dsh-sync/plan и карточка «Проверить»;
 * - точные размеры (эталон намеренно хранит только метку `>0`, потому что
 *   размер сжатого zstd-лога зависит от сборки Node);
 * - CLI plan: код выхода и строки вывода;
 * - JSON-план дочернего процесса (lib/sync-child.mjs plan) — то, что host
 *   получает по маршруту /plan, — совпадает с buildPlan();
 * - общий модуль плана проверяется отдельно: test/plan-utils.test.mjs.
 *
 * Пересборка эталона (только осознанно, при намеренном изменении формата):
 *   node test/plan-golden.mjs --write
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PLAN_BUCKETS } from '../lib/plan.mjs'
import { SKIP_REASON_CODES } from '../lib/skip-reasons.mjs'
import { localSessionDir } from '../lib/store.mjs'
import {
  CLI_SCENARIOS,
  GOLDEN_FILE,
  PROJECT,
  PROJECT_PATH,
  prepareScenario,
  readGolden,
  scenarioNames,
} from './plan-golden.mjs'

const CLI_PATH = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const CHILD_PATH = fileURLToPath(new URL('../lib/sync-child.mjs', import.meta.url))

/** Подписи корзин в выводе CLI — те же, что печатает cli.mjs. */
const CLI_BUCKET_LABELS = {
  onlyLocal: 'только локально',
  onlyCloud: 'только в зеркале',
  same: 'одинаковые',
  localAhead: 'локально новее',
  cloudAhead: 'в зеркале новее',
  conflicts: 'расхождения',
  duplicates: 'дубли (лишние копии, останется каноническая)',
}

const MIRROR_LOG = 'session.v4.jsonl.zstd'

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function runNode(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      windowsHide: true,
      env: { ...process.env, ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

const localLogPath = (env, id) => join(localSessionDir(env.home, PROJECT_PATH, id), MIRROR_LOG)
const mirrorLogPath = (env, id) => join(env.config.repoDir, 'sessions', PROJECT, id, MIRROR_LOG)

// --- golden -----------------------------------------------------------------

test('golden: план совпадает с эталоном на 21 сценарии (до/после выноса хелперов)', async () => {
  const golden = await readGolden()
  assert.ok(golden, `нет эталона ${GOLDEN_FILE} — пересоберите: node test/plan-golden.mjs --write`)
  assert.deepEqual(
    Object.keys(golden).sort(),
    scenarioNames.slice().sort(),
    'набор сценариев в эталоне совпадает с набором теста',
  )

  for (const name of scenarioNames) {
    const prepared = await prepareScenario(name)
    try {
      assert.deepEqual(prepared.golden, golden[name], `сценарий «${name}»: план разошёлся с эталоном`)
    } finally {
      await prepared.cleanup()
    }
  }
})

// --- формат плана -----------------------------------------------------------

test('формат плана: поля, корзины и записи удалений — как читают CLI, host и карточка', async () => {
  const prepared = await prepareScenario('deletion-local')
  try {
    const { plan } = prepared
    assert.equal(plan.ok, true)
    assert.equal(plan.action, 'plan', 'action — то, на что смотрит host и карточка')
    assert.equal(plan.readOnly, true)
    assert.equal(plan.mode, 'read-only')
    assert.equal(typeof plan.at, 'string')
    assert.equal(Number.isNaN(Date.parse(plan.at)), false, 'at — ISO-время')
    assert.equal(typeof plan.durationMs, 'number')

    assert.deepEqual(Object.keys(plan).sort(), [
      'action', 'at', 'blank', 'buckets', 'byProject', 'counts', 'deletionCount',
      'deletionIds', 'deletions', 'duplicateCount', 'duplicates', 'durationMs', 'fastPath',
      'groups', 'hasChanges', 'known', 'localSkipped', 'message', 'mode', 'ok',
      'projects', 'pullOnlyCounts', 'pullOnlyProjects', 'pushCounts', 'pushSizes',
      'protectedByRule', 'readOnly', 'requireConfirmation', 'sizes', 'skipReasons', 'skippedDetails',
      'subagents', 'unknownProjects', 'warnings',
    ].sort(), 'состав полей плана не изменился (задача 45 добавила byProject/skipReasons/skippedDetails; P1 — fastPath)')

    assert.deepEqual(Object.keys(plan.buckets), PLAN_BUCKETS, 'корзины в порядке интерфейса')
    assert.deepEqual(Object.keys(plan.counts), PLAN_BUCKETS)
    assert.deepEqual(Object.keys(plan.sizes), PLAN_BUCKETS)
    // Разделение «что реально отправится» (только writable) и вклада pull-only.
    assert.deepEqual(Object.keys(plan.pushCounts), PLAN_BUCKETS, 'pushCounts — те же корзины')
    assert.deepEqual(Object.keys(plan.pushSizes), PLAN_BUCKETS, 'pushSizes — те же корзины')
    assert.deepEqual(Object.keys(plan.pullOnlyCounts), PLAN_BUCKETS, 'pullOnlyCounts — те же корзины')
    assert.ok(Array.isArray(plan.pullOnlyProjects), 'pullOnlyProjects — массив id')
    // Задача 45: причины пропусков и разбивка по проектам.
    assert.deepEqual(Object.keys(plan.skipReasons).sort(), ['actionableTotal', 'counts', 'details', 'ids', 'total'], 'форма сводки причин')
    assert.deepEqual(Object.keys(plan.skipReasons.counts).sort(), SKIP_REASON_CODES.slice().sort(), 'счётчики причин по кодам')
    assert.ok(Array.isArray(plan.skippedDetails), 'skippedDetails — плоский список')
    assert.equal(plan.byProject.length, plan.projects.length, 'byProject — по проекту')
    for (const project of plan.byProject) {
      assert.deepEqual(Object.keys(project).sort(), ['counts', 'id', 'pullOnly', 'pullOnlyLocal', 'skipReasons', 'toPush'])
      assert.equal(
        project.toPush,
        project.pullOnly ? 0 : project.counts.onlyLocal + project.counts.localAhead,
        'к отправке проекта = writable-корзины',
      )
      assert.equal(project.pullOnlyLocal, project.pullOnly ? project.counts.onlyLocal + project.counts.localAhead : 0)
    }
    assert.equal(
      plan.byProject.reduce((total, project) => total + project.toPush, 0),
      plan.pushCounts.onlyLocal + plan.pushCounts.localAhead,
      'сумма «к отправке» по проектам = pushCounts',
    )
    for (const bucket of PLAN_BUCKETS) {
      assert.ok(Array.isArray(plan.buckets[bucket]), `корзина ${bucket} — список`)
    }

    // Удаление: поля, которые читают CLI (title/humanReason) и панель причинами.
    assert.equal(plan.deletionCount, plan.deletions.length)
    const deletion = plan.deletions[0]
    assert.deepEqual(Object.keys(deletion).sort(), ['groupChild', 'humanReason', 'id', 'projectId', 'reason', 'size', 'title'])
    assert.equal(typeof deletion.id, 'string')
    assert.equal(deletion.projectId, PROJECT)
    assert.equal(typeof deletion.size, 'number')
    assert.equal(deletion.reason, 'prune')
    assert.equal(deletion.humanReason, 'удалено локально')
    assert.equal(deletion.groupChild, false)
    assert.equal(deletion.title, 'Удалённая сессия', 'название из session.json зеркала доехало до плана')
    assert.deepEqual(plan.deletionIds, plan.deletions.map(item => item.id))

    // Подтверждение массового удаления: те же поля, что ждут host и клиент.
    assert.deepEqual(Object.keys(plan.requireConfirmation).sort(), [
      'count', 'groups', 'known', 'maxCount', 'maxRatio', 'needsConfirmation',
      'overCount', 'overRatio', 'removed', 'subagents',
    ].sort())
    assert.equal(plan.requireConfirmation.removed, 1)
    assert.equal(plan.requireConfirmation.count, 1)
    assert.equal(plan.requireConfirmation.needsConfirmation, true)
    assert.equal(typeof plan.requireConfirmation.maxRatio, 'number')
    assert.match(plan.message, /удалений 1 ждёт подтверждения/)
    assert.match(plan.message, /ничего не изменено/)

    // Проект — вложенная копия тех же полей: карточка читает plan.projects.
    const project = plan.projects[0]
    assert.equal(project.id, PROJECT)
    assert.deepEqual(Object.keys(project).sort(), [
      'blank', 'buckets', 'counts', 'deletionCount', 'deletions', 'duplicates', 'id', 'local',
      'localModeCount', 'localSkipped', 'localSkippedIds', 'mirror', 'parentMissingCount', 'path',
      'protected', 'sizes', 'skipReasons', 'warning',
    ].sort())
    assert.deepEqual(Object.keys(project.skipReasons).sort(), SKIP_REASON_CODES.slice().sort(), 'причины проекта — те же коды')
    assert.deepEqual(Object.keys(project.protected).sort(), ['childrenMissing', 'localMirrorProtected', 'orphansProtected'])

    // План сериализуется как есть: host/child передают его JSON-строкой.
    const roundTrip = JSON.parse(JSON.stringify(plan))
    assert.equal(roundTrip.action, 'plan')
    assert.deepEqual(roundTrip.counts, plan.counts)
  } finally {
    await prepared.cleanup()
  }
})

test('формат плана: корзина «дубли» и группы дублей — поля для карточки', async () => {
  const prepared = await prepareScenario('duplicates-local')
  try {
    const { plan } = prepared
    assert.equal(plan.counts.duplicates, 1)
    assert.equal(plan.duplicateCount, 1)
    const item = plan.buckets.duplicates[0]
    assert.deepEqual(Object.keys(item).sort(), [
      'canonicalId', 'contentHash', 'events', 'id', 'match', 'projectId', 'size',
    ].sort())
    assert.equal(item.match, 'contentHash')
    assert.notEqual(item.id, item.canonicalId, 'в корзине — лишняя копия, а не канонический id')
    assert.equal(plan.duplicates.byContentHash, 1)
    assert.equal(plan.duplicates.groups.length, 1)
    const group = plan.duplicates.groups[0]
    assert.deepEqual(Object.keys(group).sort(), ['canonicalId', 'contentHash', 'match', 'projectId', 'sessions'].sort())
    for (const session of group.sessions) {
      assert.deepEqual(Object.keys(session).sort(), ['canonical', 'events', 'id', 'side', 'sizeBytes'].sort())
    }
    assert.equal(group.sessions.filter(session => session.canonical).length, 1)
    assert.match(plan.message, /Дублей: 1/)
  } finally {
    await prepared.cleanup()
  }
})

// --- размеры ----------------------------------------------------------------

test('размеры плана: суммы по корзинам и размеры файлов сходятся', async () => {
  const prepared = await prepareScenario('mixed')
  try {
    const { plan, env } = prepared
    assert.deepEqual(plan.counts, {
      onlyLocal: 1,
      onlyCloud: 1,
      same: 1,
      localAhead: 1,
      cloudAhead: 1,
      conflicts: 1,
      duplicates: 0,
    })
    // Списки не обрезаны лимитом — сумма размеров корзины равна сумме записей.
    for (const bucket of PLAN_BUCKETS) {
      assert.equal(plan.buckets[bucket].length, plan.counts[bucket], `список ${bucket} полный`)
      const sum = plan.buckets[bucket].reduce((total, item) => total + Number(item.size ?? 0), 0)
      assert.equal(plan.sizes[bucket], sum, `sizes.${bucket} = сумма размеров записей`)
    }
    // Каждая запись — размер того файла, который план реально сравнивал.
    const expected = {
      onlyLocal: localLogPath(env, 'session-golden-mixed-local'),
      same: localLogPath(env, 'session-golden-mixed-same'),
      localAhead: localLogPath(env, 'session-golden-mixed-ahead'),
      cloudAhead: mirrorLogPath(env, 'session-golden-mixed-behind'),
      conflicts: localLogPath(env, 'session-golden-mixed-conflict'),
      onlyCloud: mirrorLogPath(env, 'session-golden-mixed-cloud'),
    }
    for (const [bucket, path] of Object.entries(expected)) {
      const item = plan.buckets[bucket][0]
      assert.equal(item.size, (await stat(path)).size, `${bucket}: размер записи = размер файла`)
    }
    // Вложенный проект повторяет счётчики верхнего уровня.
    assert.deepEqual(plan.projects[0].counts, plan.counts)
    assert.equal(plan.projects[0].local, 5)
    assert.equal(plan.projects[0].mirror, 5)
  } finally {
    await prepared.cleanup()
  }
})

test('размеры дублей: байты корзины — сумма лишних копий', async () => {
  const prepared = await prepareScenario('duplicates-local')
  try {
    const { plan, env } = prepared
    const item = plan.buckets.duplicates[0]
    assert.equal(plan.duplicates.bytes, item.size)
    assert.equal(item.size, (await stat(localLogPath(env, item.id))).size)
  } finally {
    await prepared.cleanup()
  }
})

// --- CLI plan ---------------------------------------------------------------

test('CLI plan: код выхода 0 и стабильный текстовый вывод на сценариях', async () => {
  for (const name of CLI_SCENARIOS) {
    const prepared = await prepareScenario(name)
    try {
      const result = await runNode([CLI_PATH, 'plan', '--home', prepared.env.home])
      assert.equal(result.code, 0, `${name}: ${result.stderr}`)
      assert.match(result.stdout, /^проверка: ничего не изменено — это план, а не действие$/m, name)
      for (const [bucket, label] of Object.entries(CLI_BUCKET_LABELS)) {
        const count = prepared.plan.counts[bucket]
        const line = new RegExp(`^${escapeRegExp(label)}: ${count}( \\([^)]*\\))?$`, 'm')
        assert.match(result.stdout, line, `${name}: строка корзины ${bucket}`)
      }
      if (prepared.plan.deletionCount === 0) {
        assert.match(result.stdout, /^удалений нет$/m, name)
      } else {
        assert.match(result.stdout, new RegExp(`^удалений ждёт подтверждения: ${prepared.plan.deletionCount}$`, 'm'), name)
        for (const item of prepared.plan.deletions) {
          assert.ok(result.stdout.includes(item.id), `${name}: id удаляемой сессии в выводе`)
          assert.ok(result.stdout.includes(item.humanReason), `${name}: причина удаления в выводе`)
          if (item.title !== undefined) assert.ok(result.stdout.includes(item.title), `${name}: название в выводе`)
        }
        assert.match(result.stdout, /^применить: dsh-sync prune --confirm$/m, name)
      }
      // План через CLI ничего не пишет: журнала запусков нет.
      assert.equal(existsSync(join(prepared.env.home, 'dsh-sync', 'last-run.json')), false, `${name}: last-run не создан`)
      assert.equal(existsSync(join(prepared.env.home, 'dsh-sync', 'history.jsonl')), false, `${name}: журнал не создан`)
    } finally {
      await prepared.cleanup()
    }
  }
})

// --- JSON плана для host ----------------------------------------------------

test('JSON плана дочернего процесса совпадает с buildPlan (то, что host отдаёт по /plan)', async () => {
  const prepared = await prepareScenario('mixed')
  try {
    const result = await runNode([CHILD_PATH, 'plan'], { DSH_HOME: prepared.env.home })
    assert.equal(result.code, 0, result.stderr)
    const payload = JSON.parse(result.stdout)
    assert.equal(payload.action, 'plan')
    assert.equal(payload.readOnly, true)
    assert.equal(payload.mode, 'child', 'host получает план из дочернего процесса')
    assert.equal(typeof payload.durationMs, 'number')
    assert.deepEqual(payload.counts, prepared.plan.counts)
    assert.deepEqual(payload.buckets, JSON.parse(JSON.stringify(prepared.plan.buckets)))
    assert.deepEqual(payload.deletions, JSON.parse(JSON.stringify(prepared.plan.deletions)))

    // Нормализованный JSON ребёнка совпадает с нормализованным buildPlan:
    // отличается только служебный режим запуска.
    const { normalizePlan } = await import('./plan-golden.mjs')
    const childGolden = normalizePlan(payload, prepared.env)
    const directGolden = normalizePlan(prepared.plan, prepared.env)
    delete childGolden.mode
    delete directGolden.mode
    assert.deepEqual(childGolden, directGolden, 'JSON ребёнка и прямой вызов buildPlan одинаковы')
  } finally {
    await prepared.cleanup()
  }
})
