/**
 * Golden-сценарии плана «Проверить».
 *
 * Один набор детерминированных сценариев (локально/зеркало/новее/конфликт/
 * удаления/дубли/группы/режимы/метки формата и версии) общий для двух вещей:
 *
 * 1. `test/plan-golden.test.mjs` сравнивает фактический план с эталоном
 *    `test/fixtures/plan-golden.json` — так рефакторинг движка (вынос общих
 *    хелперов) доказуемо не меняет поведение;
 * 2. этот же файл пересобирает эталон:
 *
 *        node test/plan-golden.mjs --write
 *
 * Пересобирать эталон нужно только осознанно — когда формат плана меняется
 * намеренно. Обычный прогон тестов ничего не пишет.
 *
 * Почему размеры в эталоне заменены меткой `>0`: план берёт размер файла из
 * файловой системы, а логи сжаты zstd — побайтовый размер зависит от сборки
 * Node/zstd, а не от логики плана. Точные размеры проверяются отдельно в
 * `plan-golden.test.mjs` (суммы по корзинам и размер файла в сторе/зеркале).
 * Всё остальное в эталоне — дословный вывод плана: счётчики, списки, причины
 * удаления, группы, дубли, предупреждения, сообщения и флаги.
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

import { canonicalCwd, defaultConfig, saveConfig } from '../lib/config.mjs'
import { writeMeta, readMeta } from '../lib/mirror-meta.mjs'
import { localSessionDir } from '../lib/store.mjs'
import { push } from '../lib/sync.mjs'
import { buildPlan } from '../lib/plan.mjs'
import { setSessionMode } from '../lib/session-modes.mjs'
import { TOMBSTONES_FILE } from '../lib/tombstones.mjs'
import { LOG_FORMAT } from '../lib/frames.mjs'

/** Файл эталона. */
export const GOLDEN_FILE = fileURLToPath(new URL('./fixtures/plan-golden.json', import.meta.url))

const PROJECT = 'alpha'
const PROJECT_PATH = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
const CREATED_AT = 1_700_000_000_000
const TOMBSTONE_AT = '2026-01-01T00:00:00.000Z'
const DELETED_TITLE = 'Удалённая сессия'

// --- фикстуры логов ---------------------------------------------------------

function makeLog(header, events) {
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))]
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(frames)
}

function appendEvent(bytes, event) {
  return Buffer.concat([bytes, zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`))])
}

function headerFor(id, extra = {}) {
  return { type: 'session', version: 4, id, createdAt: CREATED_AT, cwd: PROJECT_PATH, isSeeded: false, delegationDepth: 0, ...extra }
}

/** Базовый лог сессии: заголовок и одно событие. */
function baseLog(id, extra = {}) {
  return makeLog(headerFor(id, extra), [{ type: 'text', seq: 0, text: `сессия ${id}` }])
}

/** Лог той же сессии в формате зеркала: cwd нейтральный, событие то же. */
function mirrorLog(id, extra = {}) {
  return makeLog({ ...headerFor(id, extra), cwd: canonicalCwd(PROJECT) }, [{ type: 'text', seq: 0, text: `сессия ${id}` }])
}

async function writeSession(env, id, bytes) {
  const dir = localSessionDir(env.home, PROJECT_PATH, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), bytes)
  return dir
}

async function writeMirrorSession(env, id, bytes) {
  const dir = join(env.config.repoDir, 'sessions', PROJECT, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), bytes)
  return dir
}

async function removeLocalSession(env, id) {
  await rm(localSessionDir(env.home, PROJECT_PATH, id), { recursive: true, force: true })
}

/** Отправить всё локальное в зеркало: state.json запоминает отправленные id. */
async function pushAll(env) {
  const result = await push({ home: env.home, config: env.config })
  if (result.ok === false) throw new Error(`push не выполнен: ${result.message ?? result.error ?? '?'}`)
  return result
}

async function writeTombstone(env, id, extra = {}) {
  await writeFile(
    join(env.config.repoDir, TOMBSTONES_FILE),
    `${JSON.stringify({
      version: 1,
      sessions: {
        [id]: {
          at: TOMBSTONE_AT,
          device: 'device-b',
          reason: 'manual',
          by: 'owner',
          ...extra,
        },
      },
    }, null, 2)}\n`,
    'utf8',
  )
}

// --- сценарии ---------------------------------------------------------------
// Каждый setup получает окружение и готовит состояние перед buildPlan.

export const SCENARIOS = [
  {
    name: 'empty',
    title: 'пустое зеркало и пустой стор',
    async setup() {},
  },
  {
    name: 'only-local',
    title: 'только локально: две новые сессии',
    async setup(env) {
      await writeSession(env, 'session-golden-local-1', baseLog('session-golden-local-1'))
      await writeSession(env, 'session-golden-local-2', baseLog('session-golden-local-2'))
    },
  },
  {
    name: 'only-cloud',
    title: 'только в зеркале: две сессии без локальных копий',
    async setup(env) {
      await writeMirrorSession(env, 'session-golden-cloud-1', mirrorLog('session-golden-cloud-1'))
      await writeMirrorSession(env, 'session-golden-cloud-2', mirrorLog('session-golden-cloud-2'))
    },
  },
  {
    name: 'same',
    title: 'одинаковые: сессия уже отправлена и не менялась',
    async setup(env) {
      await writeSession(env, 'session-golden-same', baseLog('session-golden-same'))
      await pushAll(env)
    },
  },
  {
    name: 'local-ahead',
    title: 'локально новее: после отправки дописано событие',
    async setup(env) {
      const id = 'session-golden-ahead'
      await writeSession(env, id, baseLog(id))
      await pushAll(env)
      await writeSession(env, id, appendEvent(baseLog(id), { type: 'text', seq: 1, text: 'дописано локально' }))
    },
  },
  {
    name: 'cloud-ahead',
    title: 'в зеркале новее: другое устройство дописало событие',
    async setup(env) {
      const id = 'session-golden-behind'
      await writeSession(env, id, baseLog(id))
      await pushAll(env)
      await writeMirrorSession(env, id, appendEvent(mirrorLog(id), { type: 'text', seq: 1, text: 'дописано в зеркале' }))
    },
  },
  {
    name: 'conflict',
    title: 'расхождение: обе стороны дописали разное',
    async setup(env) {
      const id = 'session-golden-conflict'
      await writeSession(env, id, baseLog(id))
      await pushAll(env)
      await writeSession(env, id, appendEvent(baseLog(id), { type: 'text', seq: 1, text: 'локальная ветка' }))
      await writeMirrorSession(env, id, appendEvent(mirrorLog(id), { type: 'text', seq: 1, text: 'зеркальная ветка' }))
    },
  },
  {
    name: 'mixed',
    title: 'шесть корзин сразу: onlyLocal/onlyCloud/same/localAhead/cloudAhead/conflicts',
    async setup(env) {
      const ids = {
        same: 'session-golden-mixed-same',
        ahead: 'session-golden-mixed-ahead',
        behind: 'session-golden-mixed-behind',
        conflict: 'session-golden-mixed-conflict',
        onlyLocal: 'session-golden-mixed-local',
        onlyCloud: 'session-golden-mixed-cloud',
      }
      for (const id of [ids.same, ids.ahead, ids.behind, ids.conflict]) await writeSession(env, id, baseLog(id))
      await pushAll(env)
      await writeSession(env, ids.onlyLocal, baseLog(ids.onlyLocal))
      await writeSession(env, ids.ahead, appendEvent(baseLog(ids.ahead), { type: 'text', seq: 1, text: 'локально' }))
      await writeMirrorSession(env, ids.behind, appendEvent(mirrorLog(ids.behind), { type: 'text', seq: 1, text: 'зеркало' }))
      await writeSession(env, ids.conflict, appendEvent(baseLog(ids.conflict), { type: 'text', seq: 1, text: 'локально' }))
      await writeMirrorSession(env, ids.conflict, appendEvent(mirrorLog(ids.conflict), { type: 'text', seq: 1, text: 'зеркало' }))
      await writeMirrorSession(env, ids.onlyCloud, mirrorLog(ids.onlyCloud))
    },
  },
  {
    name: 'mirror-unknown-project',
    title: 'в зеркале есть проект, которого нет в настройках',
    async setup(env) {
      await writeMirrorSession(env, 'session-golden-known', mirrorLog('session-golden-known'))
      const dir = join(env.config.repoDir, 'sessions', 'other-project', 'session-golden-other')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'session.v4.jsonl.zstd'), makeLog({
        ...headerFor('session-golden-other'),
        cwd: canonicalCwd('other-project'),
      }, [{ type: 'text', seq: 0 }]))
    },
  },
  {
    name: 'deletion-local',
    title: 'удаление: локально удалена отправленная сессия, в зеркале есть название',
    async setup(env) {
      const keep = 'session-golden-deleted-keep'
      const drop = 'session-golden-deleted'
      await writeSession(env, keep, baseLog(keep))
      const dropDir = await writeSession(env, drop, baseLog(drop))
      await pushAll(env)
      // Название рядом с логом зеркала: план показывает его в списке удалений.
      await writeFile(join(env.config.repoDir, 'sessions', PROJECT, drop, 'session.json'), JSON.stringify({ title: DELETED_TITLE }))
      await rm(dropDir, { recursive: true, force: true })
    },
  },
  {
    name: 'deletion-by-tombstone',
    title: 'удаление по метке другого устройства',
    async setup(env) {
      const keep = 'session-golden-marked-keep'
      const drop = 'session-golden-marked'
      await writeSession(env, keep, baseLog(keep))
      await writeSession(env, drop, baseLog(drop))
      await pushAll(env)
      await removeLocalSession(env, drop)
      await writeTombstone(env, drop)
    },
  },
  {
    name: 'group-child-missing',
    title: 'группа: субагента нет локально — защищён от удаления',
    async setup(env) {
      const parent = 'session-golden-parent'
      const child = 'session-golden-child'
      await writeSession(env, parent, baseLog(parent))
      await writeSession(env, child, makeLog(headerFor(child, { parentSession: parent }), [{ type: 'text', seq: 0, text: 'субагент' }]))
      await pushAll(env)
      await removeLocalSession(env, child)
    },
  },
  {
    name: 'group-cascade',
    title: 'группа: родитель и субагент удалены локально — субагент уходит вместе с родителем',
    async setup(env) {
      const keep = 'session-golden-group-keep'
      const parent = 'session-golden-group-parent'
      const child = 'session-golden-group-child'
      await writeSession(env, keep, baseLog(keep))
      await writeSession(env, parent, baseLog(parent))
      await writeSession(env, child, makeLog(headerFor(child, { parentSession: parent }), [{ type: 'text', seq: 0, text: 'субагент' }]))
      await pushAll(env)
      await removeLocalSession(env, child)
      await removeLocalSession(env, parent)
    },
  },
  {
    name: 'deletion-blocked',
    title: 'каталог сессий проекта пропал — удаление пропущено с предупреждением',
    async setup(env) {
      const only = 'session-golden-blocked'
      await writeSession(env, only, baseLog(only))
      await pushAll(env)
      // Удаляем корень стора целиком: план не должен решить «удалили всё».
      await rm(join(env.home, 'sessions'), { recursive: true, force: true })
    },
  },
  {
    name: 'duplicates-local',
    title: 'дубли: две локальные копии одной сессии под разными id',
    async setup(env) {
      const first = 'session-golden-copy-a'
      const second = 'session-golden-copy-b'
      const log = makeLog(headerFor(first), [{ type: 'text', seq: 0, text: 'общая сессия' }])
      await writeSession(env, first, log)
      await writeSession(env, second, makeLog({ ...headerFor(second) }, [{ type: 'text', seq: 0, text: 'общая сессия' }]))
    },
  },
  {
    name: 'duplicates-mirror',
    title: 'дубли: копия приехала в зеркало под другим id',
    async setup(env) {
      const local = 'session-golden-dup-local'
      const cloud = 'session-golden-dup-cloud'
      await writeSession(env, local, makeLog(headerFor(local), [{ type: 'text', seq: 0, text: 'общая сессия' }]))
      await writeMirrorSession(env, cloud, makeLog({
        ...headerFor(cloud),
        cwd: canonicalCwd(PROJECT),
      }, [{ type: 'text', seq: 0, text: 'общая сессия' }]))
    },
  },
  {
    name: 'local-mode',
    title: 'режим «локальная»: сессия не участвует в обмене',
    async setup(env) {
      const skipped = 'session-golden-local-only'
      const normal = 'session-golden-normal'
      await writeSession(env, skipped, baseLog(skipped))
      await writeSession(env, normal, baseLog(normal))
      await setSessionMode(env.home, [skipped], 'local')
    },
  },
  {
    name: 'format-newer',
    title: 'зеркало в более новом формате логов',
    async setup(env) {
      await writeSession(env, 'session-golden-format', baseLog('session-golden-format'))
      await pushAll(env)
      const meta = await readMeta(env.config.repoDir)
      await writeMeta(env.config.repoDir, { ...meta, dsh: { version: '1.0.0', format: LOG_FORMAT + 1 } })
    },
  },
  {
    name: 'version-newer',
    title: 'зеркало синхронизировалось более новой версией DSH',
    async setup(env) {
      await writeSession(env, 'session-golden-version', baseLog('session-golden-version'))
      await pushAll(env)
      const meta = await readMeta(env.config.repoDir)
      await writeMeta(env.config.repoDir, { ...meta, dsh: { version: '9.9.9', format: LOG_FORMAT } })
    },
    dshVersion: '1.0.0',
  },
  {
    name: 'version-prerelease',
    title: 'версия с префиксом: план не сравнивает неизвестные метки и не предупреждает',
    async setup(env) {
      await writeSession(env, 'session-golden-alpha', baseLog('session-golden-alpha'))
      await pushAll(env)
      const meta = await readMeta(env.config.repoDir)
      await writeMeta(env.config.repoDir, { ...meta, dsh: { version: '2.0.0-alpha.1', format: LOG_FORMAT } })
    },
    dshVersion: '2.0.0',
  },
  {
    name: 'version-same',
    title: 'та же версия DSH: предупреждения нет',
    async setup(env) {
      await writeSession(env, 'session-golden-same-version', baseLog('session-golden-same-version'))
      await pushAll(env)
      const meta = await readMeta(env.config.repoDir)
      await writeMeta(env.config.repoDir, { ...meta, dsh: { version: '1.0.0', format: LOG_FORMAT } })
    },
    dshVersion: '1.0.0',
  },
]

// --- окружение --------------------------------------------------------------

/** Временное окружение: свой DSH_HOME, папка-зеркало и один проект. */
export async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-plan-golden-'))
  const home = join(root, 'home')
  const shared = join(root, 'shared')
  await mkdir(home, { recursive: true })
  await mkdir(shared, { recursive: true })
  const config = { ...defaultConfig(home), backend: 'folder', deviceId: 'device-a', repoDir: shared }
  config.projects = { [PROJECT]: { path: PROJECT_PATH, title: PROJECT } }
  await saveConfig(home, config)
  return { root, home, shared, config, projectPath: PROJECT_PATH }
}

/**
 * Собрать окружение и план одного сценария. Возвращает план (сырой и
 * нормализованный для эталона) и функцию уборки.
 */
export async function prepareScenario(name) {
  const scenario = SCENARIOS.find(item => item.name === name)
  if (scenario === undefined) throw new Error(`нет сценария: ${name}`)
  const env = await makeEnvironment()
  try {
    await scenario.setup(env)
    const plan = await buildPlan({ home: env.home, config: env.config, dshVersion: scenario.dshVersion })
    return {
      env,
      plan,
      golden: normalizePlan(plan, env),
      cleanup: () => rm(env.root, { recursive: true, force: true }),
    }
  } catch (error) {
    await rm(env.root, { recursive: true, force: true })
    throw error
  }
}

/** Все эталонные планы: имя сценария → нормализованный план. */
export async function collectGolden() {
  const golden = {}
  for (const scenario of SCENARIOS) {
    const prepared = await prepareScenario(scenario.name)
    try {
      golden[scenario.name] = prepared.golden
    } finally {
      await prepared.cleanup()
    }
  }
  return golden
}

// --- нормализация -----------------------------------------------------------

/** Метка размера: точное число зависит от сборки zstd, важен факт «есть/нет». */
function sizeMark(value) {
  const size = Number(value)
  return Number.isFinite(size) && size > 0 ? '>0' : 0
}

/**
 * Убрать из плана всё, что не является поведением движка:
 * - `at` (текущее время) и `durationMs` (замер);
 * - абсолютные временные пути (заменить на метки);
 * - размеры сжатых файлов (заменить на `>0`).
 */
export function normalizePlan(plan, env) {
  const scrub = (value) => {
    if (typeof value === 'string') {
      return value.split(env.root).join('<root>').split(env.projectPath).join('<projectPath>')
    }
    if (Array.isArray(value)) return value.map(item => scrub(item))
    if (value !== null && typeof value === 'object') {
      const result = {}
      for (const [key, raw] of Object.entries(value)) {
        // undefined — «поля нет»: в JSON такого ключа тоже нет, и эталон должен
        // совпадать с фактическим планом без сюрпризов в глубоком сравнении.
        if (raw === undefined) continue
        if (key === 'at' || key === 'durationMs') continue
        // fastPath — счётчики чтений текущего процесса: в эталон не входит.
        if (key === 'fastPath') continue
        if (key === 'size' || key === 'sizeBytes' || key === 'bytes') {
          result[key] = sizeMark(raw)
          continue
        }
        if ((key === 'sizes' || key === 'pushSizes') && raw !== null && typeof raw === 'object') {
          result[key] = Object.fromEntries(Object.entries(raw).map(([bucket, size]) => [bucket, sizeMark(size)]))
          continue
        }
        result[key] = scrub(raw)
      }
      return result
    }
    return value
  }
  return scrub(plan)
}

/** Прочитать эталон с диска; undefined — файла нет. */
export async function readGolden() {
  if (!existsSync(GOLDEN_FILE)) return undefined
  return JSON.parse(await readFile(GOLDEN_FILE, 'utf8'))
}

/** Записать эталон (осознанная пересборка). */
export async function writeGolden(golden) {
  const data = golden ?? await collectGolden()
  await mkdir(fileURLToPath(new URL('./fixtures/', import.meta.url)), { recursive: true })
  await writeFile(GOLDEN_FILE, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return GOLDEN_FILE
}

// --- CLI-помощники ----------------------------------------------------------

/** Сценарии, удобные для проверок CLI (мало файлов, быстрый прогон). */
export const CLI_SCENARIOS = ['empty', 'only-local', 'deletion-local', 'mixed']

// Прямой запуск файла: пересборка эталона.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--write')) {
    const file = await writeGolden()
    console.log(`эталон плана пересобран: ${file}`)
  } else {
    console.log('ничего не сделано: для пересборки эталона запустите node test/plan-golden.mjs --write')
  }
}

// Экспорт для сценарных проверок размеров.
export const scenarioNames = SCENARIOS.map(scenario => scenario.name)
export const scenarioTitles = Object.fromEntries(SCENARIOS.map(scenario => [scenario.name, scenario.title]))
export { PROJECT, PROJECT_PATH }
