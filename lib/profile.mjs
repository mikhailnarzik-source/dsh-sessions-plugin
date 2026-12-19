/**
 * Профильный слой синхронизации.
 *
 * Сессии — не всё, что нужно на втором компьютере: там ещё нужны оформление,
 * язык, включённые плагины и их настройки. Этот модуль возит переносимую часть
 * профиля DSH:
 *
 *   profile/cordis.patch.yml      безопасные ключи патча (тема, язык, шрифт, MCP)
 *   profile/bundles.json          package.json → dsh.profile.bundles
 *   profile/settings/<плагин>.json  настройки плагинов по объявлению dsh.profile.settings
 *   profile/files/<id>.json       данные плагинов по объявлению dsh.profile.files
 *   profile/schedule.json         задачи автоматизации (ядро DSH, fallback)
 *   profile/manifest.json         что и когда уехало в зеркало (sha256/bytes)
 *   profile/conflicts.json        журнал конфликтов приёма/отправки
 *
 * Чужие данные возятся только по объявлению самого плагина. Настройки —
 * `dsh.profile.settings` (белый список файловых ключей или браузерных значений),
 * данные — `dsh.profile.files` (`{path, merge, key, schema, limit}`). Путь
 * считается от DSH_HOME и уже включает каталог плагина. Стратегии слияния:
 * `byId` (записи массивов и словарей по полю id), `byKey` (по ключу `key`, по
 * умолчанию id) и `replace` (файл заменяется целиком); при совпадении ключа
 * записи сравниваются по времени (`updatedAt`/`createdAt`/`at`) — побеждает
 * более новая. Читаются только объявленные пути, секреты и машинные поля
 * вычищаются тем же `sanitizeValue`, что и настройки.
 *
 * Старый фиксированный список ниже — fallback на один релиз и только для
 * единиц, которые владелец не объявил (`LEGACY_PROFILE_FILES`). Объявленный
 * путь `dsh.profile.files` или `dsh.profile.settings` перекрывает fallback:
 * такие данные не читаются и не пишутся двумя путями. Единицы без владельца
 * (задачи автоматизации — ядро DSH) остаются на fallback с предупреждением.
 * Старые файлы зеркала (`profile/expenses-sessions.json`,
 * `profile/expenses-topups.json`, `profile/inbox-settings.json`) остаются
 * читаемыми, пока плагин не объявил свои данные: так обновление одного
 * устройства не теряет данные другого.
 *
 * Приём двухшаговый: pull строит план (что применить, откуда и когда), а
 * применение — отдельная кнопка «Применить» (ручной режим по умолчанию).
 * Авто-применение включается `profile.autoApply=true` и только когда конфликтов
 * нет. Перед записью каждый локальный файл сохраняется рядом как
 * `<файл>.before-sync-<время>`.
 *
 * Чего здесь нет и не должно быть: browser-secrets.env, dsh-inbox/device.json,
 * идентификаторов устройства, путей и прочих машинных полей. Пути в
 * переносимых значениях заменяются на `${HOME}` / `${DSH_HOME}` и
 * подставляются обратно при приёме.
 *
 * Политика конфликтов: если и локальная, и удалённая копия изменились с
 * прошлого обмена (базис хранится в `~/.dsh/dsh-sync/profile-base.json`),
 * применяется локальная копия, а случай пишется в журнал. Так ничьи настройки
 * не теряются молча.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createNeutralizer, isMachineKey, sanitizeValue } from './neutralize.mjs'
import { normalizeUnicode } from './format.mjs'
import { isCaseInsensitiveFs } from './fs-case.mjs'
import { resolveExistingPath } from './unicode-fs.mjs'
import { jsonText, writeFileAtomic } from './atomic-write.mjs'
import { signProfileManifest, verifyProfileAuthenticity } from './profile-sign.mjs'
import { parseBlockEntry, parseYaml, serializeBlockEntry, splitTopLevelBlocks, YamlError } from './yaml.mjs'
import {
  detectTaskDeletions,
  filterDeletedTasks,
  mergeTaskLedgers,
  readMirrorTaskLedger,
  readTaskLedger,
  rememberTasks,
  writeMirrorTaskLedger,
  writeTaskLedger,
} from './task-deletions.mjs'

export const PROFILE_DIR = 'profile'
export const PROFILE_PATCH_FILE = 'profile/cordis.patch.yml'
export const PROFILE_BUNDLES_FILE = 'profile/bundles.json'
export const PROFILE_SETTINGS_DIR = 'profile/settings'
export const PROFILE_CONFLICTS_FILE = 'profile/conflicts.json'
export const BASE_FILE = 'profile-base.json'
export const JOURNAL_LIMIT = 200
export const PENDING_BROWSER_FILE = 'browser-settings.pending.json'
export const BROWSER_SETTINGS_FILE = 'browser-settings.json'

/**
 * Ключи настроек, которые принадлежат устройству и не синхронизируются
 * профилем. `panelVisibility` — состав и закрепление панелей левого меню
 * dsh-polish/dsh-cards: у каждого устройства он свой, чужой pending не должен
 * затирать локально снятые/закреплённые плагины. Ключ исключается на всех
 * путях: снимок, запись зеркала, план, очередь и применение.
 *
 * Скрытие панели — свойство устройства по определению; закрепление в принципе
 * можно было бы синхронизировать отдельно, но в localStorage оба списка лежат
 * в одном ключе `panelVisibility`, поэтому ключ не переносится целиком, а
 * локальное состояние всегда побеждает (применение не добавляет панели,
 * которых на устройстве нет).
 */
export const LOCAL_ONLY_SETTINGS_KEYS = Object.freeze(['panelVisibility'])

/** Пояснение для журнала/статуса: панель живёт на устройстве. */
export const PANEL_LOCAL_ONLY_NOTICE = 'состав панели не синхронизируется (свойство устройства)'

/** Локальный по природе ключ настройки (не переносится между устройствами). */
export function isLocalOnlySettingsKey(key) {
  return typeof key === 'string' && LOCAL_ONLY_SETTINGS_KEYS.includes(key)
}

/**
 * Убрать локальные ключи из объекта настроек.
 * @returns {{value: object, removed: string[]}} очищенное значение и снятые ключи.
 */
export function stripLocalOnlySettings(value) {
  const source = isPlainObject(value) ? value : {}
  const filtered = {}
  const removed = []
  for (const [key, item] of Object.entries(source)) {
    if (isLocalOnlySettingsKey(key)) {
      removed.push(key)
      continue
    }
    filtered[key] = item
  }
  return { value: filtered, removed }
}

// Новые единицы профильного слоя: история расходов, задачи автоматизации и
// «Входящие». Хранятся отдельными файлами зеркала, чтобы не смешивать их с
// настройками по белому списку.
export const PROFILE_EXPENSES_FILE = 'profile/expenses-sessions.json'
export const PROFILE_TOPUPS_FILE = 'profile/expenses-topups.json'
export const PROFILE_SCHEDULE_FILE = 'profile/schedule.json'
export const PROFILE_INBOX_FILE = 'profile/inbox-settings.json'
export const PROFILE_MANIFEST_FILE = 'profile/manifest.json'
/** План применения: лежит на устройстве, а не в зеркале. */
export const PROFILE_PLAN_FILE = 'profile-plan.json'
/** Итог последнего применения — для карточки «Профиль». */
export const PROFILE_APPLY_FILE = 'profile-apply.json'
/** Суффикс резервной копии локального файла перед записью. */
export const PROFILE_BACKUP_SUFFIX = '.before-sync-'
/**
 * Суффикс резервной копии стора задач перед восстановлением после применения
 * профиля: `storages/schedule.json.before-apply-<время>`. В отличие от
 * `.before-sync-`, копия содержит состояние *до* применения профиля (с задачами,
 * которые иначе потерялись бы), поэтому ею можно вернуть потерянное вручную.
 */
export const SCHEDULE_PROTECTION_BACKUP_SUFFIX = '.before-apply-'

export const EXPENSES_STORE = join('dsh-expenses', 'sessions.json')
export const TOPUPS_STORE = join('dsh-expenses', 'topups.json')
export const SCHEDULE_STORE = join('storages', 'schedule.json')
export const INBOX_STORE = join('dsh-inbox', 'state.json')

/** Файлы зеркала, которые сливаются объединением, а не перезаписью. */
export const EXTRA_PROFILE_FILES = new Set([PROFILE_EXPENSES_FILE, PROFILE_TOPUPS_FILE, PROFILE_SCHEDULE_FILE])

export const EXPENSES_SESSION_LIMIT = 500
export const TOPUPS_LIMIT = 60
export const SCHEDULE_TASK_LIMIT = 200

// --- объявленные файлы плагинов (dsh.profile.files) -------------------------

/**
 * Каталог данных плагинов в зеркале. Имя файла — путь объявления, в котором
 * разделители каталогов заменены на `__`: `dsh-calendar/data.json` →
 * `profile/files/dsh-calendar__data.json`. Так зеркало остаётся плоским для
 * файловых бэкендов (git/облако), а путь восстанавливается из имени.
 */
export const PROFILE_FILES_DIR = 'profile/files'
/** Лимит записей, если объявление не задаёт свой. */
export const DECLARED_FILE_LIMIT_DEFAULT = 500
export const DECLARED_FILE_MERGE_STRATEGIES = new Set(['byId', 'byKey', 'replace'])
/** Признаки секретов и машинного состояния: такие пути объявлять нельзя. */
export const FORBIDDEN_FILE_PATH_MARKERS = ['vault', 'secret', 'token', 'credential', 'password', 'keychain', 'cookie']

/**
 * Устаревший фиксированный список файлов профиля (до `dsh.profile.files`).
 * Оставлен fallback'ом на один релиз: работает, пока владелец данных не
 * объявил путь сам (`dsh.profile.files` или `dsh.profile.settings`), и попадает
 * предупреждением в снимок профиля.
 *
 * `core: true` — у единицы нет плагина-владельца (задачи автоматизации лежат в
 * ядре DSH), поэтому объявления ждать не от чего: fallback живёт до отдельного
 * решения и всегда честно предупреждает.
 */
export const LEGACY_PROFILE_FILES = [
  { kind: 'expenses', plugin: 'dsh-expenses', path: EXPENSES_STORE, label: 'история расходов' },
  { kind: 'topups', plugin: 'dsh-expenses', path: TOPUPS_STORE, label: 'пополнения' },
  { kind: 'schedule', plugin: 'dsh-sessions', path: SCHEDULE_STORE, label: 'задачи автоматизации', core: true },
  { kind: 'inbox', plugin: 'dsh-inbox', path: INBOX_STORE, label: '«Входящие»' },
]

/** Файл зеркала устаревшей единицы — чтобы пропускать её, когда есть объявление. */
const LEGACY_UNIT_MIRROR = {
  expenses: PROFILE_EXPENSES_FILE,
  topups: PROFILE_TOPUPS_FILE,
  schedule: PROFILE_SCHEDULE_FILE,
  inbox: PROFILE_INBOX_FILE,
}

/**
 * Белый список записей `cordis.patch.yml`: только оформление, язык, шрифты и
 * MCP-серверы. Всё остальное (модели, встроенные сервисы, отключения плагинов,
 * пути, секреты) остаётся машинным и не синхронизируется.
 */
export const SAFE_PATCH_ENTRIES = {
  'ui-theme': {
    name: '@deepseek-ai/dsh-client-ui-theme',
    keys: [
      'preference',
      'fontSize',
      'textFontSize',
      'codeFontSize',
      'terminalFontSize',
      'textFontFamily',
      'codeFontFamily',
      'terminalFontFamily',
    ],
  },
  locale: {
    name: '@deepseek-ai/dsh-client-locale',
    keys: ['preference'],
  },
  'ui-locale': {
    name: '@deepseek-ai/dsh-client-locale',
    keys: ['preference'],
  },
}

/**
 * Настройки плагинов по белому списку. `kind: 'file'` — JSON-файл в каталоге
 * DSH, `kind: 'browser'` — значения браузерного localStorage, которые приносит
 * host-часть из панели плагина.
 */
export const PLUGIN_SETTINGS = [
  {
    plugin: 'dsh-notify',
    kind: 'file',
    file: join('dsh-notify', 'settings.json'),
    keys: ['notifications', 'sound', 'gameMode', 'theme', 'variant', 'position', 'duration', 'volume', 'system', 'textSize', 'fontFamily', 'fontStyle'],
  },
  {
    plugin: 'dsh-calendar',
    kind: 'file',
    file: join('dsh-calendar', 'data.json'),
    keys: ['version', 'events', 'timer', 'log'],
  },
  {
    plugin: 'dsh-expenses',
    kind: 'file',
    file: join('dsh-expenses', 'rates.json'),
    keys: ['base', 'source', 'status', 'rubPerUsd', 'rubPerCny', 'cnyPerUsd'],
  },
  {
    plugin: 'dsh-polish',
    kind: 'browser',
    file: null,
    // `panelVisibility` сюда не входит: состав панели — свойство устройства
    // (см. LOCAL_ONLY_SETTINGS_KEYS и filterSettings).
    keys: ['enabled'],
  },
]
// dsh-cards раньше объявлял только panelVisibility — это локальный ключ, поэтому
// отдельной единицы настроек у плагина больше нет: панель не синхронизируется.

const SETTINGS_BY_PLUGIN = new Map(PLUGIN_SETTINGS.map(item => [item.plugin, item]))

/**
 * Кэш манифестов установленных плагинов: `путь → {mtimeMs, size, value, error}`.
 *
 * Объявления `dsh.profile.settings` читаются при каждом снимке профиля, поэтому
 * манифест кэшируется по (путь, mtime, size): переустановка плагина меняет
 * mtime и сбрасывает запись, а несколько обращений в одном проходе диск не
 * перечитывают.
 */
const PLUGIN_MANIFEST_CACHE = new Map()

/** Сбросить кэш объявлений (тесты, ручная переустановка плагина). */
export function clearPluginSettingsCache() {
  PLUGIN_MANIFEST_CACHE.clear()
}

/** Прочитать JSON-манифест плагина с кэшем по (путь, mtime, size). */
async function readCachedPluginManifest(file) {
  let info
  try {
    info = await stat(file)
  } catch {
    return { value: undefined, error: 'файл не найден' }
  }
  const cached = PLUGIN_MANIFEST_CACHE.get(file)
  if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached
  const entry = { mtimeMs: info.mtimeMs, size: info.size, value: undefined, error: undefined }
  try {
    entry.value = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    entry.error = error instanceof Error ? error.message : String(error)
  }
  PLUGIN_MANIFEST_CACHE.set(file, entry)
  return entry
}

/** Идентификатор плагина в имени файла зеркала: scoped-имена без слэшей. */
export function settingsFileId(plugin) {
  return String(plugin).replace(/^@/, '').replace(/[\\/]+/g, '__')
}

/** Путь единицы настроек плагина в зеркале: `profile/settings/<id>.json`. */
export function settingsRelPath(plugin) {
  return `${PROFILE_SETTINGS_DIR}/${settingsFileId(plugin)}.json`
}

/**
 * Описания из `dsh.profile.settings`: массив описаний, одно описание
 * `{kind, file?, keys}` или словарь вида `{file: {...}, browser: {...}}`
 * (ключ словаря задаёт kind).
 */
function settingsDescriptors(raw) {
  if (Array.isArray(raw)) return raw
  if (!isPlainObject(raw)) return []
  if (raw.kind !== undefined || typeof raw.file === 'string' || Array.isArray(raw.keys)) return [raw]
  const descriptors = []
  for (const [key, value] of Object.entries(raw)) {
    if (!isPlainObject(value)) continue
    descriptors.push(key === 'file' || key === 'browser' ? { kind: key, ...value } : value)
  }
  return descriptors
}

/** Белый список ключей объявления: только непустые строки, без дублей. */
function normalizeSettingsKeys(value) {
  if (!Array.isArray(value)) return []
  const keys = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const key = item.trim()
    if (key === '' || keys.includes(key)) continue
    keys.push(key)
  }
  return keys
}

/** Одинаковые ли относительные пути (в пределах DSH_HOME). */
function sameRelativePath(left, right) {
  const normalize = value => {
    // NFC до сравнения: имя файла с macOS (NFD) и объявление (NFC) — один путь.
    const text = normalizeUnicode(String(value)).replace(/[\\/]+/g, '/').replace(/^\.\//, '')
    return process.platform === 'win32' || isCaseInsensitiveFs() ? text.toLowerCase() : text
  }
  return normalize(left) === normalize(right)
}

/**
 * Разобрать `dsh.profile.settings` одного плагина в записи белого списка.
 *
 * Неверное объявление — предупреждение, а не исключение: битый манифест
 * одного установленного плагина не должен ломать синхронизацию профиля.
 * `plugin` — имя пакета из его package.json (scoped-имена сохраняются).
 */
export function normalizeSettingsDeclaration(raw, plugin, warnings = []) {
  const specs = []
  for (const descriptor of settingsDescriptors(raw)) {
    if (!isPlainObject(descriptor)) {
      warnings.push(`объявление настроек ${plugin} пропущено: ожидается объект`)
      continue
    }
    const kind = descriptor.kind === 'file' || descriptor.kind === 'browser' ? descriptor.kind : undefined
    if (kind === undefined) {
      warnings.push(`объявление настроек ${plugin} пропущено: kind должен быть "file" или "browser"`)
      continue
    }
    const declaredKeys = normalizeSettingsKeys(descriptor.keys)
    const keys = declaredKeys.filter(key => !isLocalOnlySettingsKey(key))
    if (keys.length === 0) {
      // Объявление только локальных ключей (panelVisibility) — это не ошибка:
      // синхронизировать нечего, единица пропускается молча.
      if (declaredKeys.some(isLocalOnlySettingsKey)) continue
      warnings.push(`объявление настроек ${plugin} пропущено: пустой список keys`)
      continue
    }
    if (kind === 'browser') {
      specs.push({ plugin, kind, file: null, keys })
      continue
    }
    const file = typeof descriptor.file === 'string' ? descriptor.file.trim() : ''
    if (file === '') {
      warnings.push(`объявление настроек ${plugin} пропущено: для kind "file" нужен file`)
      continue
    }
    specs.push({ plugin, kind, file: file.replace(/[\\/]+/g, '/'), keys })
  }
  return specs
}

/**
 * Файловые описания одной настройки. Плагин может объявить несколько файлов
 * (например, dsh-expenses — `rates.json` и `budget.json`): в зеркале это одна
 * единица `profile/settings/<плагин>.json` с объединённым белым списком, а на
 * диске каждый ключ пишется в свой файл.
 */
export function settingsFileSpecs(spec) {
  if (spec === null || typeof spec !== 'object' || spec.kind !== 'file') return []
  if (Array.isArray(spec.files) && spec.files.length > 0) return spec.files
  if (typeof spec.file === 'string' && spec.file !== '') {
    return [{ file: spec.file, keys: Array.isArray(spec.keys) ? spec.keys : [] }]
  }
  return []
}

/** Свернуть объявления одного плагина: несколько файлов — одна запись. */
function combineDeclaredSettings(specs) {
  const order = []
  const groups = new Map()
  for (const spec of specs) {
    if (!groups.has(spec.plugin)) {
      groups.set(spec.plugin, [])
      order.push(spec.plugin)
    }
    groups.get(spec.plugin).push(spec)
  }
  const combined = []
  for (const plugin of order) {
    const group = groups.get(plugin)
    if (group.length === 1) {
      combined.push(group[0])
      continue
    }
    const files = []
    let browser
    for (const spec of group) {
      if (spec.kind === 'browser') {
        browser = spec
        continue
      }
      files.push({ file: spec.file, keys: spec.keys })
    }
    // Файлы важнее браузерного объявления того же плагина; пустая группа файлов
    // (только browser) — это просто browser-настройка.
    if (files.length === 0) {
      combined.push(browser)
      continue
    }
    combined.push({
      plugin,
      kind: 'file',
      file: files[0].file,
      files,
      keys: [...new Set(files.flatMap(item => item.keys))],
    })
  }
  return combined
}

/**
 * Прочитать объявления `dsh.profile.settings` из установленных плагинов
 * профиля: зависимости из `profiles/<name>/package.json` → манифест
 * `node_modules/<pkg>/package.json`. Scoped-имена (`@scope/pkg`) резолвятся
 * как вложенный каталог. Ошибки чтения — предупреждение и продолжение.
 */
export async function readInstalledPluginSettings(profileDir) {
  const specs = []
  const warnings = []
  if (typeof profileDir !== 'string' || profileDir === '') return { specs, warnings, dependencies: [] }
  const local = await readLocalBundles(profileDir)
  if (!local.present) return { specs, warnings, dependencies: [] }
  const seen = new Set()
  for (const dependency of local.dependencies) {
    if (typeof dependency !== 'string' || dependency === '' || seen.has(dependency)) continue
    seen.add(dependency)
    const file = join(profileDir, 'node_modules', ...dependency.split('/'), 'package.json')
    const entry = await readCachedPluginManifest(file)
    if (entry.error !== undefined) {
      warnings.push(`объявление настроек ${dependency} не прочитано: ${entry.error}`)
      continue
    }
    const declared = entry.value?.dsh?.profile?.settings
    if (declared === undefined) continue
    const name = typeof entry.value?.name === 'string' && entry.value.name.trim() !== '' ? entry.value.name.trim() : dependency
    specs.push(...normalizeSettingsDeclaration(declared, name, warnings))
  }
  return { specs, warnings, dependencies: local.dependencies }
}

// --- объявленные файлы данных (dsh.profile.files) ---------------------------

/** Одно описание или массив описаний: форма объявления не должна ронять чтение. */
function filesDescriptors(raw) {
  if (Array.isArray(raw)) return raw
  if (isPlainObject(raw)) return [raw]
  return []
}

/**
 * Идентификатор объявленного файла в имени файла зеркала: разделители
 * каталогов и недопустимые в имени символы заменяются, расширение `.json`
 * отделяется (его добавляет `declaredFileRelPath`). Путь
 * `dsh-calendar/data.json` → `dsh-calendar__data`.
 */
export function declaredFileId(path) {
  const text = String(path).replace(/\.json$/i, '')
  return text.replace(/[\\/]+/g, '__').replace(/[^A-Za-z0-9._@-]/g, '_')
}

/** Путь единицы объявленного файла в зеркале: `profile/files/<id>.json`. */
export function declaredFileRelPath(path) {
  return `${PROFILE_FILES_DIR}/${declaredFileId(path)}.json`
}

/**
 * Проверить объявленный путь: относительный, без выхода из DSH_HOME и без
 * явных признаков секретов/состояния устройства. `undefined` — объявление
 * неверно и синхронизировать его нельзя.
 */
function declaredFilePath(raw) {
  if (typeof raw !== 'string') return undefined
  const path = raw.trim().replace(/[\\/]+/g, '/').replace(/^\.\//, '')
  if (path === '') return undefined
  if (/^[A-Za-z]:/.test(path) || path.startsWith('/')) return undefined
  const parts = path.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) return undefined
  return path
}

/** Признак секрета в пути объявления (vault.json, token и т.п.). */
function filePathForbiddenMarker(path) {
  const lower = path.toLowerCase()
  return FORBIDDEN_FILE_PATH_MARKERS.find(marker => lower.includes(marker))
}

/**
 * Разобрать `dsh.profile.files` одного плагина в записи синхронизации.
 *
 * Неверное объявление — предупреждение, а не исключение: битый манифест
 * одного плагина не должен ломать синхронизацию профиля. Пустое объявление
 * (пустой массив) — норма: плагину нечего возить, предупреждения нет.
 */
export function normalizeFilesDeclaration(raw, plugin, warnings = []) {
  const specs = []
  for (const descriptor of filesDescriptors(raw)) {
    if (!isPlainObject(descriptor)) {
      warnings.push(`объявление файлов ${plugin} пропущено: ожидается объект`)
      continue
    }
    const path = declaredFilePath(descriptor.path)
    if (path === undefined) {
      warnings.push(`объявление файлов ${plugin} пропущено: path должен быть относительным путём в DSH_HOME`)
      continue
    }
    const marker = filePathForbiddenMarker(path)
    if (marker !== undefined) {
      warnings.push(`объявление файлов ${plugin} пропущено: путь «${path}» похож на секрет или состояние устройства (${marker})`)
      continue
    }
    const merge = typeof descriptor.merge === 'string' ? descriptor.merge.trim() : ''
    if (!DECLARED_FILE_MERGE_STRATEGIES.has(merge)) {
      warnings.push(`объявление файлов ${plugin} пропущено: merge должен быть byId, byKey или replace`)
      continue
    }
    const key = typeof descriptor.key === 'string' && descriptor.key.trim() !== '' ? descriptor.key.trim() : undefined
    const limit = Number.isInteger(descriptor.limit) && descriptor.limit > 0 ? descriptor.limit : DECLARED_FILE_LIMIT_DEFAULT
    const schema = Number.isInteger(descriptor.schema) && descriptor.schema > 0 ? descriptor.schema : undefined
    const autoApply = descriptor.autoApply === true
    specs.push({ plugin, path, merge, key, limit, schema, ...(autoApply ? { autoApply: true } : {}) })
  }
  return specs
}

/**
 * Прочитать объявления `dsh.profile.files` из установленных плагинов профиля:
 * те же зависимости, что и у настроек. Ошибки чтения — предупреждение.
 */
export async function readInstalledPluginFiles(profileDir) {
  const specs = []
  const warnings = []
  if (typeof profileDir !== 'string' || profileDir === '') return { specs, warnings }
  const local = await readLocalBundles(profileDir)
  if (!local.present) return { specs, warnings }
  const seen = new Set()
  for (const dependency of local.dependencies) {
    if (typeof dependency !== 'string' || dependency === '' || seen.has(dependency)) continue
    seen.add(dependency)
    const file = join(profileDir, 'node_modules', ...dependency.split('/'), 'package.json')
    const entry = await readCachedPluginManifest(file)
    if (entry.error !== undefined) {
      warnings.push(`объявление файлов ${dependency} не прочитано: ${entry.error}`)
      continue
    }
    const declared = entry.value?.dsh?.profile?.files
    if (declared === undefined) continue
    const name = typeof entry.value?.name === 'string' && entry.value.name.trim() !== '' ? entry.value.name.trim() : dependency
    specs.push(...normalizeFilesDeclaration(declared, name, warnings))
  }
  return { specs, warnings }
}

/**
 * Итоговый белый список настроек.
 *
 * Встроенный `PLUGIN_SETTINGS` остаётся fallback'ом для плагинов без
 * объявления: объявление плагина заменяет встроенную запись того же plugin
 * (override) и добавляет новые записи. Поэтому старые версии плагинов
 * синхронизируются как раньше, а новые описывают свои настройки сами.
 *
 * «Входящие» больше не отдельная единица: объявление `dsh-inbox` в
 * `dsh.profile.settings` (state.json + белый список) используется как обычная
 * настройка плагина, а старый отдельный файл `profile/inbox-settings.json`
 * остаётся только fallback'ом для плагина без объявления.
 *
 * Объявленный файл данных (`dsh.profile.files`) важнее настройки того же пути:
 * файл возится целиком по своей стратегии слияния, поэтому старая запись
 * `dsh.profile.settings`/встроенного списка для него не дублируется.
 */
export async function resolvePluginSettings(profileDir) {
  const installed = await readInstalledPluginSettings(profileDir)
  const installedFiles = await readInstalledPluginFiles(profileDir)
  const files = []
  const fileWarnings = []
  const declaredPaths = new Set()
  for (const spec of installedFiles.specs) {
    const id = declaredFileRelPath(spec.path)
    if (declaredPaths.has(id)) {
      fileWarnings.push(`файл ${spec.path} объявлен повторно (${spec.plugin}) — запись пропущена`)
      continue
    }
    declaredPaths.add(id)
    files.push(spec)
  }
  const byPlugin = new Map(PLUGIN_SETTINGS.map(spec => [spec.plugin, spec]))
  for (const spec of combineDeclaredSettings(installed.specs)) byPlugin.set(spec.plugin, spec)
  const specs = []
  const skippedSettings = []
  for (const spec of byPlugin.values()) {
    const declaredFiles = settingsFileSpecs(spec)
    const coveredFile = declaredFiles.find(item => files.some(file => sameRelativePath(item.file, file.path)))
    if (coveredFile !== undefined) {
      skippedSettings.push({ plugin: spec.plugin, file: coveredFile.file })
      continue
    }
    specs.push(spec)
  }
  return {
    specs,
    byPlugin: new Map(specs.map(spec => [spec.plugin, spec])),
    declared: installed.specs.length,
    // Все объявленные настройки (до выкидывания перекрытых) — по ним считается
    // покрытие устаревших единиц профиля.
    settingsSpecs: installed.specs,
    files,
    skippedSettings,
    dependencies: installed.dependencies,
    warnings: [...installed.warnings, ...installedFiles.warnings, ...fileWarnings],
  }
}

/**
 * Какие устаревшие единицы перекрыты объявлением владельца (fallback не нужен).
 *
 * Объявление — это `dsh.profile.files` ИЛИ `dsh.profile.settings` с тем же
 * путём: для «Входящих» достаточно settings-объявления state.json, чтобы старый
 * отдельный файл профиля не читался и не писался второй раз.
 */
export function legacyFileCoverage(files, settingsSpecs) {
  const covered = new Set()
  const paths = []
  for (const spec of Array.isArray(files) ? files : []) {
    if (typeof spec?.path === 'string' && spec.path !== '') paths.push(spec.path)
  }
  for (const spec of Array.isArray(settingsSpecs) ? settingsSpecs : []) {
    if (spec?.kind !== 'file' || typeof spec.file !== 'string' || spec.file === '') continue
    paths.push(spec.file)
  }
  for (const item of LEGACY_PROFILE_FILES) {
    if (paths.some(path => sameRelativePath(path, item.path))) covered.add(item.kind)
  }
  return covered
}

/**
 * Предупреждение о работе устаревшего списка: пока владелец данных не объявил
 * путь в `dsh.profile.files`/`dsh.profile.settings`, его данные возятся
 * встроенным списком. Один релиз — и список удаляется, поэтому предупреждение
 * попадает в summary/лог. Единицы без владельца (`core`, задачи автоматизации
 * в ядре DSH) объявить путь некому — для них fallback честно предупреждает.
 */
function legacyFallbackWarnings({ declared, coverage, extras }) {
  const installed = new Set(Array.isArray(declared?.dependencies) ? declared.dependencies : [])
  const fallbacks = []
  for (const item of LEGACY_PROFILE_FILES) {
    if (coverage.has(item.kind)) continue
    // Объявления ждать не от кого: путь лежит в ядре DSH, не в чужом плагине.
    if (item.core !== true && !installed.has(item.plugin)) continue
    if (extras?.[item.kind]?.found !== true) continue
    fallbacks.push(item.label)
  }
  if (fallbacks.length === 0) return []
  return [`файлы профиля ещё возятся устаревшим списком dsh-sessions: ${fallbacks.join(', ')} — владельцы не объявили dsh.profile.files (fallback на один релиз)`]
}

/** Лежит ли путь внутри каталога (с учётом регистра на Windows и Unicode NFC). */
function isInside(dir, root) {
  const normalize = (value) => {
    // NFC: на macOS и путь профиля, и DSH_HOME могут прийти в разной форме.
    const resolved = normalizeUnicode(String(value)).replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const folder = normalize(dir)
  const base = normalize(root)
  return folder === base || folder.startsWith(`${base}${process.platform === 'win32' ? '\\' : '/'}`) || folder.startsWith(`${base}/`)
}

/** Каталог профиля: из настроек, окружения или единственный найденный. */
export function resolveProfileDir(home, config, env = process.env) {
  const pick = (dir, mustBeInside) => {
    if (typeof dir !== 'string' || dir.trim() === '') return undefined
    // Профиль из окружения принимаем, только если он принадлежит этому DSH_HOME:
    // иначе тестовая/вторая копия плагина трогала бы чужой профиль.
    if (mustBeInside !== undefined && !isInside(dir, mustBeInside)) return undefined
    // Каталог на macOS может называться в NFD — находим его по NFC-запросу.
    const resolved = resolveExistingPath(dir)
    return existsSync(resolved) ? resolved : undefined
  }
  const profilesRoot = join(home, 'profiles')
  const fromConfig = pick(config?.profileDir)
  if (fromConfig !== undefined) return fromConfig
  const fromEnv = pick(env?.DSH_PROFILE_DIR, profilesRoot)
  if (fromEnv !== undefined) return fromEnv
  const name = typeof config?.profile === 'string' && config.profile !== '' ? config.profile : env?.DSH_PROFILE
  if (typeof name === 'string' && name !== '') {
    const candidate = resolveExistingPath(join(profilesRoot, name))
    if (existsSync(candidate)) return candidate
  }
  const root = join(home, 'profiles')
  if (!existsSync(root)) return undefined
  try {
    const dirs = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
    const preferred = dirs.includes('desktop') ? 'desktop' : dirs.length === 1 ? dirs[0] : undefined
    if (preferred !== undefined) {
      const candidate = join(root, preferred)
      if (existsSync(candidate)) return candidate
    }
  } catch {
    // каталог профилей недоступен
  }
  return undefined
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Канонические переводы строк для подписанного манифеста.
 *
 * На Windows git с core.autocrlf=true отдаёт в рабочее дерево CRLF, а в
 * коммите хранит LF. Подпись считается по содержимому файла до коммита,
 * поэтому после pull у другого устройства байты в рабочем дереве отличаются
 * только EOL. Считаем такие файлы одинаковыми, но не прощаем изменений
 * содержимого.
 */
function crlfToLf(bytes) {
  if (!bytes.includes(13)) return bytes
  const out = Buffer.allocUnsafe(bytes.length)
  let length = 0
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 13 && bytes[index + 1] === 10) continue
    out[length] = bytes[index]
    length += 1
  }
  return length === bytes.length ? bytes : out.subarray(0, length)
}

function lfToCrlf(bytes) {
  let added = 0
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 10 && (index === 0 || bytes[index - 1] !== 13)) added += 1
  }
  if (added === 0) return bytes
  const out = Buffer.allocUnsafe(bytes.length + added)
  let length = 0
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 10 && (index === 0 || bytes[index - 1] !== 13)) {
      out[length] = 13
      length += 1
    }
    out[length] = bytes[index]
    length += 1
  }
  return out
}

function profileFileMatches(bytes, entry) {
  if (!Number.isFinite(entry?.bytes) || typeof entry?.sha256 !== 'string') return false
  const lf = crlfToLf(bytes)
  const variants = [bytes, lf, lfToCrlf(lf)]
  return variants.some(candidate => candidate.length === entry.bytes && sha256(candidate) === entry.sha256)
}

/** Стабильная сериализация объекта для хеша (порядок ключей не важен). */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function hashOf(value) {
  return sha256(stableStringify(value))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// --- cordis.patch.yml -------------------------------------------------------

/** Безопасные записи из локального профиля (с нейтрализацией путей). */
export async function readLocalPatch(profileDir, neutralizer) {
  const file = join(profileDir, 'cordis.patch.yml')
  const result = { present: false, file, entries: [], warnings: [] }
  if (!existsSync(file)) return result
  result.present = true
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    result.warnings.push(`cordis.patch.yml не прочитан: ${error instanceof Error ? error.message : String(error)}`)
    return result
  }
  let parts
  try {
    parts = splitTopLevelBlocks(text)
  } catch (error) {
    result.warnings.push(`cordis.patch.yml не разобран: ${error instanceof Error ? error.message : String(error)}`)
    return result
  }
  for (const block of parts.blocks) {
    let entry
    try {
      entry = parseBlockEntry(block)
    } catch (error) {
      if (error instanceof YamlError) {
        result.warnings.push(`запись patch пропущена: ${error.message}`)
        continue
      }
      throw error
    }
    const spec = SAFE_PATCH_ENTRIES[entry?.id]
    if (spec === undefined || !isPlainObject(entry.config)) continue
    const config = safePatchConfig(entry.config, spec, neutralizer)
    if (Object.keys(config).length === 0) continue
    result.entries.push({ id: entry.id, name: spec.name, config })
  }
  return result
}

/** Отфильтровать config записи по белому списку и нейтрализовать пути. */
export function safePatchConfig(config, spec, neutralizer) {
  const filtered = {}
  for (const key of spec.keys) {
    if (!Object.prototype.hasOwnProperty.call(config, key)) continue
    const value = config[key]
    if (value === undefined) continue
    filtered[key] = sanitizeValue(value, { neutralizer })
  }
  return filtered
}

/** Записать переносимый patch в зеркало. */
export async function writePatchMirror(repoDir, entries) {
  const header = [
    '# Профиль, перенесённый dsh-sessions: только безопасные ключи',
    '# (оформление, язык, шрифт, MCP). Пути заменены на ${HOME}/${DSH_HOME}.',
    '',
  ].join('\n')
  const body = entries.map(entry => serializeBlockEntry({ id: entry.id, name: entry.name, config: entry.config })).join('\n')
  const text = `${header}${body}${body === '' ? '' : '\n'}`
  await mkdir(join(repoDir, PROFILE_DIR), { recursive: true })
  await writeFileAtomic(join(repoDir, PROFILE_PATCH_FILE), text)
  return { written: entries.length }
}

/** Прочитать переносимый patch из зеркала. */
export async function readPatchMirror(repoDir) {
  const file = join(repoDir, PROFILE_PATCH_FILE)
  const result = { present: false, entries: [], warnings: [] }
  if (!existsSync(file)) return result
  result.present = true
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    result.warnings.push(`profile/cordis.patch.yml не прочитан: ${error instanceof Error ? error.message : String(error)}`)
    return result
  }
  let doc
  try {
    doc = parseYaml(text)
  } catch (error) {
    result.warnings.push(`profile/cordis.patch.yml не разобран: ${error instanceof Error ? error.message : String(error)}`)
    return result
  }
  for (const entry of Array.isArray(doc) ? doc : []) {
    const spec = SAFE_PATCH_ENTRIES[entry?.id]
    if (spec === undefined || !isPlainObject(entry.config)) continue
    const config = {}
    for (const key of spec.keys) {
      if (Object.prototype.hasOwnProperty.call(entry.config, key)) config[key] = entry.config[key]
    }
    if (Object.keys(config).length > 0) result.entries.push({ id: entry.id, name: spec.name, config })
  }
  return result
}

/** Собрать текст patch-файла из шапки, блоков и хвоста. */
function joinPatchParts(header, blocks, tail) {
  const chunks = []
  const head = header.replace(/\n+$/, '')
  if (head !== '') chunks.push(head)
  for (const block of blocks) chunks.push(block.replace(/\n+$/, ''))
  const end = String(tail ?? '').replace(/\n+$/, '')
  if (end !== '') chunks.push(end)
  return `${chunks.join('\n')}\n`
}

/**
 * Влить безопасные записи зеркала в локальный `cordis.patch.yml`.
 *
 * Меняются только адресованные записи из белого списка; остальные строки
 * (включая `insert`, комментарии и `!!js`) остаются как были. Новые записи
 * добавляются только для известных безопасных id — так на устройстве без
 * нужного плагина не появляется мусорная строка.
 */
export async function applyPatchMirror(profileDir, entries, neutralizer) {
  const file = join(profileDir, 'cordis.patch.yml')
  const exists = existsSync(file)
  const text = exists ? await readFile(file, 'utf8') : ''
  let parts
  try {
    parts = splitTopLevelBlocks(text)
  } catch (error) {
    return { ok: false, changed: 0, warning: `локальный cordis.patch.yml не разобран, приём пропущен: ${error instanceof Error ? error.message : String(error)}` }
  }
  const blocks = parts.blocks.map(raw => {
    let value
    try {
      value = parseBlockEntry(raw)
    } catch {
      value = null
    }
    return { raw, value }
  })
  // Шапка patch-файла — только комментарии: если там что-то ещё, значит файл
  // не является списком записей и переписывать его нельзя.
  const unsafeHeader = parts.header
    .split('\n')
    .some(line => line.trim() !== '' && !line.trim().startsWith('#'))
  if (unsafeHeader) {
    return { ok: false, changed: 0, warning: 'локальный cordis.patch.yml имеет нестандартную шапку, приём пропущен' }
  }
  const byId = new Map()
  for (let index = 0; index < blocks.length; index++) {
    const id = blocks[index].value?.id
    if (typeof id === 'string' && !byId.has(id)) byId.set(id, index)
  }
  let changed = 0
  const serialized = blocks.map(block => block.raw)
  for (const entry of entries) {
    const spec = SAFE_PATCH_ENTRIES[entry.id]
    if (spec === undefined) continue
    const localized = { id: entry.id, name: entry.name, config: localizeConfig(entry.config, neutralizer) }
    const index = byId.get(entry.id)
    if (index === undefined) {
      serialized.push(serializeBlockEntry(localized))
      changed += 1
      continue
    }
    const current = blocks[index].value
    if (!isPlainObject(current)) continue
    const nextConfig = isPlainObject(current.config) ? { ...current.config } : {}
    for (const key of spec.keys) {
      if (Object.prototype.hasOwnProperty.call(entry.config, key)) nextConfig[key] = localized.config[key]
      else if (spec.keys.includes(key)) delete nextConfig[key]
    }
    const nextEntry = { ...current, config: nextConfig }
    const nextRaw = serializeBlockEntry(nextEntry)
    if (nextRaw !== blocks[index].raw.trimEnd()) {
      serialized[index] = nextRaw
      changed += 1
    }
  }
  if (changed === 0) return { ok: true, changed: 0 }
  const backup = exists ? await backupBeforeSync(file) : undefined
  await writeFileAtomic(file, joinPatchParts(parts.header, serialized, parts.tail))
  return { ok: true, changed, backup }
}

/** Локальные пути в значениях записи (обратная замена токенов). */
export function localizeConfig(value, neutralizer) {
  if (typeof value === 'string') return neutralizer.localizeText(value)
  if (Array.isArray(value)) return value.map(item => localizeConfig(item, neutralizer))
  if (isPlainObject(value)) {
    const result = {}
    for (const [key, item] of Object.entries(value)) result[key] = localizeConfig(item, neutralizer)
    return result
  }
  return value
}

// --- включённые плагины -----------------------------------------------------

/** `dsh.profile.bundles` из package.json профиля. */
export async function readLocalBundles(profileDir) {
  const file = join(profileDir, 'package.json')
  const empty = { present: false, file, bundles: [], dependencies: [] }
  if (!existsSync(file)) return empty
  try {
    const manifest = JSON.parse(await readFile(file, 'utf8'))
    const bundles = Array.isArray(manifest?.dsh?.profile?.bundles)
      ? manifest.dsh.profile.bundles.filter(item => typeof item === 'string' && item.trim() !== '')
      : []
    const dependencies = isPlainObject(manifest?.dependencies) ? Object.keys(manifest.dependencies) : []
    return { present: true, file, bundles, dependencies }
  } catch {
    return empty
  }
}

/** Установлен ли пакет в профиле (есть каталог с манифестом). */
export function isInstalledInProfile(profileDir, name) {
  if (typeof name !== 'string' || name === '') return false
  return existsSync(join(profileDir, 'node_modules', ...name.split('/'), 'package.json'))
}

export async function writeBundlesMirror(repoDir, bundles) {
  const value = { version: 1, source: 'dsh.profile.bundles', bundles }
  await mkdir(join(repoDir, PROFILE_DIR), { recursive: true })
  await writeFileAtomic(join(repoDir, PROFILE_BUNDLES_FILE), jsonText(value))
  return { written: bundles.length }
}

export async function readBundlesMirror(repoDir) {
  const file = join(repoDir, PROFILE_BUNDLES_FILE)
  if (!existsSync(file)) return { present: false, bundles: [] }
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const bundles = Array.isArray(parsed?.bundles)
      ? parsed.bundles.filter(item => typeof item === 'string' && item.trim() !== '')
      : []
    return { present: true, bundles }
  } catch {
    return { present: false, bundles: [] }
  }
}

/**
 * Добавить недостающие включённые плагины. Ничего не удаляем и не трогаем
 * пакеты, которых нет в профиле: общий список должен остаться рабочим.
 */
export async function applyBundlesMirror(profileDir, remoteBundles) {
  const local = await readLocalBundles(profileDir)
  if (!local.present) return { ok: false, added: [], skipped: [], warning: 'package.json профиля не найден' }
  const known = new Set(local.bundles)
  const added = []
  const skipped = []
  for (const name of remoteBundles) {
    if (known.has(name)) continue
    if (!isInstalledInProfile(profileDir, name)) {
      skipped.push({ name, reason: 'плагин не установлен в этом профиле' })
      continue
    }
    known.add(name)
    added.push(name)
  }
  if (added.length === 0) return { ok: true, added, skipped }
  const file = local.file
  let manifest
  try {
    manifest = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return { ok: false, added: [], skipped, warning: 'package.json профиля не разобран' }
  }
  manifest.dsh ??= {}
  manifest.dsh.profile ??= {}
  manifest.dsh.profile.bundles = [...(manifest.dsh.profile.bundles ?? []), ...added]
  await backupBeforeSync(file).catch(() => {})
  await writeFileAtomic(file, jsonText(manifest))
  return { ok: true, added, skipped }
}

// --- настройки плагинов по белому списку ------------------------------------

/**
 * Собрать настройки плагинов для зеркала.
 * @param {{home: string, neutralizer: object, browserSettings?: object, byPlugin?: Map}} options
 *   `byPlugin` — итоговый белый список из `resolvePluginSettings`; без него
 *   используется встроенный PLUGIN_SETTINGS (fallback для старого профиля).
 */
export async function readPluginSettings({ home, neutralizer, browserSettings, byPlugin }) {
  const settings = {}
  const sources = {}
  const warnings = []
  const specs = byPlugin instanceof Map ? [...byPlugin.values()] : PLUGIN_SETTINGS
  for (const spec of specs) {
    if (spec.kind === 'file') {
      // Плагин может объявить несколько файлов (rates.json и budget.json):
      // в зеркало едет одна единица с объединённым белым списком.
      const fileSpecs = settingsFileSpecs(spec)
      const filtered = {}
      let found = 0
      let error = false
      for (const item of fileSpecs) {
        const file = join(home, item.file)
        if (!existsSync(file)) continue
        found += 1
        try {
          const parsed = JSON.parse(await readFile(file, 'utf8'))
          Object.assign(filtered, filterSettings(parsed, { ...spec, file: item.file, keys: item.keys }, neutralizer))
        } catch (readError) {
          error = true
          warnings.push(`настройки ${spec.plugin} (${item.file}) не прочитаны: ${readError instanceof Error ? readError.message : String(readError)}`)
        }
      }
      if (found === 0) {
        sources[spec.plugin] = 'missing'
        continue
      }
      if (Object.keys(filtered).length === 0) {
        sources[spec.plugin] = error ? 'error' : 'empty'
        continue
      }
      settings[spec.plugin] = filtered
      sources[spec.plugin] = error ? 'error' : 'file'
      continue
    }
    const values = browserSettings?.[spec.plugin]
    if (!isPlainObject(values)) {
      sources[spec.plugin] = 'missing'
      continue
    }
    const filtered = filterSettings(values, spec, neutralizer)
    if (Object.keys(filtered).length === 0) {
      sources[spec.plugin] = 'empty'
      continue
    }
    settings[spec.plugin] = filtered
    sources[spec.plugin] = 'browser'
  }
  return { settings, sources, warnings }
}

/** Отфильтровать значения настроек по белому списку. */
export function filterSettings(value, spec, neutralizer) {
  if (!isPlainObject(value)) return {}
  const filtered = {}
  for (const key of spec.keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue
    if (isMachineKey(key)) continue
    if (isLocalOnlySettingsKey(key)) continue
    const sanitized = sanitizeValue(value[key], { neutralizer })
    if (sanitized !== undefined) filtered[key] = sanitized
  }
  return filtered
}

export async function writeSettingsMirror(repoDir, settings) {
  const written = []
  const removed = []
  for (const [plugin, value] of Object.entries(settings)) {
    const file = join(repoDir, settingsRelPath(plugin))
    const pruned = stripLocalOnlySettings(value)
    if (Object.keys(pruned.value).length === 0) {
      // Единица состояла только из локальных ключей (panelVisibility): в зеркале
      // ей не место — старый файл убираем, чтобы состав панели не путешествовал.
      if (existsSync(file)) {
        await rm(file, { force: true })
        removed.push(plugin)
      }
      continue
    }
    await mkdir(dirname(file), { recursive: true })
    await writeFileAtomic(file, jsonText(pruned.value))
    written.push(plugin)
  }
  return { written, removed }
}

/**
 * Почистить уже лежащие в зеркале настройки от локальных ключей: старые
 * версии синхронизировали `panelVisibility`, после обновления он должен
 * исчезнуть и из зеркала. Файл без единого переносимого ключа удаляется —
 * иначе он висел бы в манифесте и плане пустой единицей.
 */
export async function pruneLocalOnlySettingsMirror(repoDir) {
  const dir = join(repoDir, PROFILE_SETTINGS_DIR)
  if (!existsSync(dir)) return []
  const cleaned = []
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const file = join(dir, entry.name)
    let parsed
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      continue
    }
    const pruned = stripLocalOnlySettings(parsed)
    if (pruned.removed.length === 0) continue
    if (Object.keys(pruned.value).length === 0) {
      await rm(file, { force: true })
    } else {
      await writeFileAtomic(file, jsonText(pruned.value))
    }
    cleaned.push({ file: `${PROFILE_SETTINGS_DIR}/${entry.name}`, removed: pruned.removed })
  }
  return cleaned
}

export async function readSettingsMirror(repoDir, byPlugin) {
  const dir = join(repoDir, PROFILE_SETTINGS_DIR)
  const settings = {}
  const warnings = []
  const ignoredLocalOnly = []
  if (!existsSync(dir)) return { settings, warnings, ignoredLocalOnly }
  const specs = byPlugin instanceof Map ? [...byPlugin.values()] : PLUGIN_SETTINGS
  const byFile = new Map(specs.map(spec => [settingsFileId(spec.plugin), spec]))
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.json'))
  } catch {
    return { settings, warnings, ignoredLocalOnly }
  }
  for (const entry of entries) {
    const spec = byFile.get(entry.name.replace(/\.json$/, ''))
    if (spec === undefined) continue // не белый список — не трогаем
    try {
      const parsed = JSON.parse(await readFile(join(dir, entry.name), 'utf8'))
      // Локальные ключи из старого зеркала не применяются и не попадают в план.
      const pruned = stripLocalOnlySettings(parsed)
      if (pruned.removed.length > 0) ignoredLocalOnly.push({ plugin: spec.plugin, keys: pruned.removed })
      const filtered = filterSettings(pruned.value, spec, undefined)
      if (Object.keys(filtered).length > 0) settings[spec.plugin] = filtered
    } catch (error) {
      warnings.push(`profile/settings/${entry.name} не разобран: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (ignoredLocalOnly.length > 0) warnings.push(PANEL_LOCAL_ONLY_NOTICE)
  return { settings, warnings, ignoredLocalOnly }
}

/** Записать настройки плагина на диск; браузерные — в очередь для клиента. */
export async function applyPluginSettings({ home, settings, browserPending, byPlugin }) {
  const applied = []
  const skipped = []
  const pending = { ...(browserPending ?? {}) }
  const ignoredLocalOnly = []
  const lookup = byPlugin instanceof Map ? byPlugin : SETTINGS_BY_PLUGIN
  for (const [plugin, value] of Object.entries(settings)) {
    const spec = lookup.get(plugin)
    if (spec === undefined) continue
    if (spec.kind === 'browser') {
      // Состав панели (panelVisibility) — свойство устройства: в очередь не
      // пишем, локальный состав не трогаем. Остальные ключи (enabled) едут.
      const pruned = stripLocalOnlySettings(value)
      if (pruned.removed.length > 0) ignoredLocalOnly.push({ plugin, keys: pruned.removed })
      if (Object.keys(pruned.value).length === 0) continue
      pending[plugin] = pruned.value
      applied.push({ plugin, kind: 'browser' })
      continue
    }
    // Каждый ключ пишется в свой объявленный файл; локальные ключи вне
    // объявления в файле сохраняются.
    for (const item of settingsFileSpecs(spec)) {
      const file = join(home, item.file)
      const patch = {}
      for (const key of item.keys) {
        if (Object.prototype.hasOwnProperty.call(value, key)) patch[key] = value[key]
      }
      if (Object.keys(patch).length === 0) continue
      try {
        let current = {}
        if (existsSync(file)) {
          current = JSON.parse(await readFile(file, 'utf8'))
          await backupBeforeSync(file)
        }
        if (!isPlainObject(current)) current = {}
        await mkdir(dirname(file), { recursive: true })
        await writeFileAtomic(file, jsonText({ ...current, ...patch }))
        applied.push({ plugin, kind: 'file' })
      } catch (error) {
        skipped.push({ plugin, reason: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  if (Object.keys(pending).length > 0) {
    await mkdir(join(home, 'dsh-sync'), { recursive: true })
    await writeFileAtomic(join(home, 'dsh-sync', PENDING_BROWSER_FILE), jsonText({ version: 1, at: new Date().toISOString(), settings: pending }))
  }
  return {
    applied,
    skipped,
    pendingBrowser: Object.keys(pending).length,
    ignoredLocalOnly,
    warnings: ignoredLocalOnly.length > 0 ? [PANEL_LOCAL_ONLY_NOTICE] : [],
  }
}

// --- данные плагинов по объявлению dsh.profile.files ------------------------

/** Пустой снимок объявленных файлов (объявлений нет или профиль не найден). */
export function emptyDeclaredFiles() {
  return { entries: {}, warnings: [], declared: 0 }
}

/** Ключ записи массива по стратегии слияния (строки и числа). */
function declaredRecordKey(item, key) {
  if (!isPlainObject(item)) return undefined
  const value = item[key]
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/** Все элементы массива — записи с ключом слияния. */
function isDeclaredRecordArray(items, key) {
  return items.length > 0 && items.every(item => declaredRecordKey(item, key) !== undefined)
}

/** Время записи для лимита: первое известное поле времени. */
function declaredItemTime(item) {
  if (!isPlainObject(item)) return 0
  for (const field of ['updatedAt', 'createdAt', 'at', 'start', 'ts', 'time', 'timestamp']) {
    if (!Object.prototype.hasOwnProperty.call(item, field)) continue
    const time = recordTime(item[field])
    if (time !== 0) return time
  }
  return 0
}

/** Все значения объекта — записи с ключом слияния (словарь «id → запись»). */
function isDeclaredRecordMap(value, key) {
  const values = Object.values(value)
  return values.length > 0 && values.every(item => declaredRecordKey(item, key) !== undefined)
}

/**
 * Ограничить данные объявленным лимитом: массивы записей и словари записей
 * («id → запись», как `dsh-expenses/sessions.json`) сохраняют самые новые (по
 * времени), прочие массивы — последние элементы, прочие объекты не режутся.
 * Лимит из объявления; без него — DECLARED_FILE_LIMIT_DEFAULT.
 */
export function capDeclaredValue(value, spec = {}) {
  const limit = Number.isInteger(spec?.limit) && spec.limit > 0 ? spec.limit : DECLARED_FILE_LIMIT_DEFAULT
  const key = typeof spec?.key === 'string' && spec.key !== '' ? spec.key : 'id'
  if (Array.isArray(value)) {
    const items = value.map(item => capDeclaredValue(item, spec))
    if (items.length <= limit) return items
    if (isDeclaredRecordArray(items, key)) {
      const indexed = items.map((item, index) => ({ item, index, time: declaredItemTime(item) }))
      indexed.sort((left, right) => right.time - left.time || left.index - right.index)
      return indexed.slice(0, limit).sort((left, right) => left.index - right.index).map(entry => entry.item)
    }
    return items.slice(-limit)
  }
  if (isPlainObject(value)) {
    const result = {}
    for (const [field, item] of Object.entries(value)) result[field] = capDeclaredValue(item, spec)
    const fields = Object.entries(result)
    if (fields.length <= limit || !isDeclaredRecordMap(result, key)) return result
    const indexed = fields.map(([field, item], index) => ({ field, item, index, time: declaredItemTime(item) }))
    indexed.sort((left, right) => right.time - left.time || left.index - right.index)
    const keep = new Set(indexed.slice(0, limit).map(entry => entry.field))
    const capped = {}
    for (const [field] of fields) {
      if (keep.has(field)) capped[field] = result[field]
    }
    return capped
  }
  return value
}

/**
 * Чья запись важнее при совпадении ключа: более новая по времени. Если времени
 * нет или оно равно, действует обычное правило стороны (`prefer`). Так
 * переносимые данные не откатываются к старой копии при обмене между
 * устройствами (история расходов, пополнения).
 */
function declaredRecordPrefer(current, incoming, key, fallback) {
  if (declaredRecordKey(current, key) === undefined || declaredRecordKey(incoming, key) === undefined) return fallback
  const currentTime = declaredItemTime(current)
  const incomingTime = declaredItemTime(incoming)
  if (currentTime === 0 || incomingTime === 0 || currentTime === incomingTime) return fallback
  return incomingTime > currentTime ? 'right' : 'left'
}

/** Слить массивы записей по ключу: записи с тем же ключом объединяются. */
function mergeDeclaredRecords(left, right, key, merge, depth) {
  const result = [...left]
  const index = new Map()
  for (let position = 0; position < result.length; position += 1) {
    const id = declaredRecordKey(result[position], key)
    if (id !== undefined) index.set(id, position)
  }
  for (const item of right) {
    const id = declaredRecordKey(item, key)
    const position = id === undefined ? undefined : index.get(id)
    if (position === undefined) {
      if (id !== undefined) index.set(id, result.length)
      result.push(item)
      continue
    }
    result[position] = merge(result[position], item, depth + 1)
  }
  return result
}

/**
 * Слить данные объявленного файла по стратегии из манифеста плагина.
 *
 * `left` — текущее состояние цели (локальный файл при приёме, зеркало при
 * отправке), `right` — приходящая сторона, `prefer` — чьи скалярные значения
 * важнее при совпадении (`right` — приходящая). Массивы записей сливаются по
 * `id` (`byId`) или по `key` (`byKey`, по умолчанию id), `replace` оставляет
 * только приходящую сторону. При совпадении ключа записи сравниваются по
 * времени (`updatedAt`/`createdAt`/`at`): поля более новой записи не
 * перетираются старой копией; стороны без времени — по `prefer`. Лимит
 * применяется к каждому массиву и словарю записей.
 */
export function mergeDeclaredFile(left, right, spec = {}, prefer = 'right') {
  const strategy = DECLARED_FILE_MERGE_STRATEGIES.has(spec?.merge) ? spec.merge : 'byId'
  const key = typeof spec?.key === 'string' && spec.key !== '' ? spec.key : 'id'
  const limit = Number.isInteger(spec?.limit) && spec.limit > 0 ? spec.limit : DECLARED_FILE_LIMIT_DEFAULT
  if (strategy === 'replace') return capDeclaredValue(prefer === 'right' ? right : left, spec)
  const merge = (current, incoming, depth, preferSide) => {
    if (depth > 12) return preferSide === 'right' ? incoming : current
    if (Array.isArray(current) && Array.isArray(incoming)) {
      if (isDeclaredRecordArray(current, key) && isDeclaredRecordArray(incoming, key)) {
        const merged = mergeDeclaredRecords(current, incoming, key, (a, b, d) => merge(a, b, d, preferSide), depth)
        return capDeclaredValue(merged, spec)
      }
      const result = [...current]
      for (const item of incoming) {
        if (!result.some(existing => stableStringify(existing) === stableStringify(item))) result.push(item)
      }
      return result.length > limit ? result.slice(-limit) : result
    }
    if (isPlainObject(current) && isPlainObject(incoming)) {
      const nextPrefer = declaredRecordPrefer(current, incoming, key, preferSide)
      const result = { ...current }
      for (const [field, item] of Object.entries(incoming)) {
        result[field] = Object.prototype.hasOwnProperty.call(result, field) ? merge(result[field], item, depth + 1, nextPrefer) : item
      }
      return result
    }
    return preferSide === 'right' ? incoming : current
  }
  return capDeclaredValue(merge(left, right, 0, prefer), spec)
}

/**
 * Прочитать объявленные файлы из DSH_HOME. Читаются только объявленные пути;
 * значения проходят через `sanitizeValue` (машинные ключи и секреты не уезжают),
 * затем ограничиваются объявленным лимитом.
 */
export async function readLocalDeclaredFiles({ home, neutralizer, specs }) {
  const entries = {}
  const warnings = []
  const list = Array.isArray(specs) ? specs : []
  for (const spec of list) {
    const file = join(home, ...spec.path.split('/'))
    if (!existsSync(file)) continue
    let parsed
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      warnings.push(`файл ${spec.path} не прочитан: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const portable = sanitizeValue(parsed, { neutralizer })
    if (portable === undefined || portable === null || typeof portable !== 'object') {
      warnings.push(`файл ${spec.path} пропущен: ожидается JSON-объект или массив`)
      continue
    }
    entries[declaredFileRelPath(spec.path)] = { ...spec, file, value: capDeclaredValue(portable, spec) }
  }
  return { entries, warnings, declared: list.length }
}

/** Прочитать все объявленные данные из зеркала (`profile/files/*.json`). */
export async function readDeclaredFilesMirror(repoDir) {
  const dir = join(repoDir, PROFILE_FILES_DIR)
  const files = {}
  const warnings = []
  if (!existsSync(dir)) return { present: false, files, warnings }
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.json'))
  } catch {
    return { present: false, files, warnings }
  }
  for (const entry of entries) {
    const rel = `${PROFILE_FILES_DIR}/${entry.name}`
    try {
      const parsed = JSON.parse(await readFile(join(dir, entry.name), 'utf8'))
      if (parsed === null || typeof parsed !== 'object') {
        warnings.push(`${rel} пропущен: ожидается JSON-объект или массив`)
        continue
      }
      files[rel] = parsed
    } catch (error) {
      warnings.push(`${rel} не разобран: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { present: entries.length > 0, files, warnings }
}

/**
 * Записать объявленные файлы в зеркало, не теряя данные другого устройства:
 * с уже лежащим значением приходящее (локальное) сливается по стратегии.
 */
export async function writeDeclaredFilesMirror(repoDir, declaredFiles, existingFiles = {}) {
  const written = []
  const entries = declaredFiles?.entries ?? {}
  for (const [rel, entry] of Object.entries(entries)) {
    const current = isPlainObject(existingFiles) ? existingFiles[rel] : undefined
    const value = current === undefined ? entry.value : mergeDeclaredFile(current, entry.value, entry, 'right')
    const file = join(repoDir, rel)
    await mkdir(dirname(file), { recursive: true })
    await writeFileAtomic(file, jsonText(capDeclaredValue(value, entry)))
    written.push(rel)
  }
  return { written }
}

/**
 * Влить объявленный файл из зеркала в локальный JSON по стратегии слияния.
 * Локальные машинные поля (deviceId, пути) не теряются: при слиянии они
 * остаются, а `${HOME}`/`${DSH_HOME}` подставляются обратно локальными путями.
 */
export async function applyDeclaredFileMirror({ home, spec, remoteValue, neutralizer }) {
  const file = join(home, ...spec.path.split('/'))
  const portable = neutralizer === undefined ? remoteValue : localizeConfig(remoteValue, neutralizer)
  let raw
  let existed = false
  if (existsSync(file)) {
    existed = true
    try {
      raw = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      raw = undefined
    }
  }
  const next = spec.merge === 'replace' || !isPlainObject(raw)
    ? portable
    : mergeDeclaredFile(raw, portable, spec, 'right')
  const capped = capDeclaredValue(next, spec)
  if (existed && raw !== undefined && stableStringify(capped) === stableStringify(raw)) {
    return { ok: true, changed: 0 }
  }
  const backup = existed ? await backupBeforeSync(file) : undefined
  await mkdir(dirname(file), { recursive: true })
  await writeFileAtomic(file, jsonText(capped))
  return { ok: true, changed: 1, backup }
}

// --- журнал конфликтов и базис ----------------------------------------------

export async function readJournal(repoDir) {
  const file = join(repoDir, PROFILE_CONFLICTS_FILE)
  if (!existsSync(file)) return { version: 1, entries: [] }
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return { version: 1, entries: Array.isArray(parsed?.entries) ? parsed.entries.slice(-JOURNAL_LIMIT) : [] }
  } catch {
    return { version: 1, entries: [] }
  }
}

/**
 * Активные (неразрешённые) конфликты: записи журнала без `resolution`.
 * Разрешённые остаются историей и не должны висеть в статусе как «конфликтов: 1».
 */
export function activeConflictCount(entries = []) {
  return (entries ?? []).filter(entry => {
    if (entry?.resolution !== undefined && entry.resolution !== '') return false
    // Конфликты слияния правил сессий разрешаются детерминированно по
    // updatedAt: победившее правило уже применено. Скрываем только старые
    // записи с явным winner (до 1.1.62 писались без resolution); запись без
    // победителя остаётся видимой как потенциально неразрешённая.
    if (entry?.kind === 'session-rules' && (entry.winner === 'local' || entry.winner === 'incoming')) return false
    return true
  }).length
}

/** Дописать конфликты в журнал зеркала; возвращает число записей. */
export async function appendJournal(repoDir, entries, deviceId) {
  if (!Array.isArray(entries) || entries.length === 0) return 0
  const journal = await readJournal(repoDir)
  const at = new Date().toISOString()
  let added = 0
  for (const entry of entries) {
    // Повторный обмен с тем же конфликтом правил не должен плодить дубли и
    // вытеснять из журнала другие записи.
    if (entry?.kind === 'session-rules') {
      const known = journal.entries.some(old => old?.kind === 'session-rules'
        && old.id === entry.id && old.winner === entry.winner)
      if (known) continue
    }
    journal.entries.push({ at, device: deviceId ?? '', ...entry })
    added += 1
  }
  if (added === 0) return 0
  journal.entries = journal.entries.slice(-JOURNAL_LIMIT)
  await mkdir(join(repoDir, PROFILE_DIR), { recursive: true })
  await writeFileAtomic(join(repoDir, PROFILE_CONFLICTS_FILE), jsonText(journal))
  return added
}

function basePath(home) {
  return join(home, 'dsh-sync', BASE_FILE)
}

export async function readBase(home) {
  try {
    const parsed = JSON.parse(await readFile(basePath(home), 'utf8'))
    return { version: 1, entries: isPlainObject(parsed?.entries) ? parsed.entries : {} }
  } catch {
    return { version: 1, entries: {} }
  }
}

export async function writeBase(home, base) {
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  await writeFileAtomic(basePath(home), jsonText({ version: 1, updatedAt: new Date().toISOString(), entries: base.entries }))
}

/**
 * Решение по одной синхронизируемой единице.
 * @returns {{conflict: boolean, apply: boolean, remoteHash: string|undefined}}
 */
export function decideSync({ baseHash, localHash, remoteHash }) {
  if (remoteHash === undefined) return { conflict: false, apply: true, reason: 'в зеркале нет' }
  if (localHash === remoteHash) return { conflict: false, apply: false, reason: 'совпадает' }
  if (baseHash !== undefined && localHash !== baseHash && remoteHash !== baseHash) {
    return { conflict: true, apply: false, reason: 'обе копии изменились с прошлого обмена' }
  }
  return { conflict: false, apply: true, reason: baseHash === undefined ? 'первый обмен' : 'изменилась одна сторона' }
}

// --- сборка переносимого профиля -------------------------------------------

/** Прочитать браузерные настройки, сохранённые host-частью. */
export async function readBrowserSettings(home) {
  try {
    const parsed = JSON.parse(await readFile(join(home, 'dsh-sync', BROWSER_SETTINGS_FILE), 'utf8'))
    const raw = isPlainObject(parsed?.settings) ? parsed.settings : {}
    // Локальные ключи (panelVisibility) не должны видеть ни снимок, ни сравнение
    // с зеркалом: состав панели живёт только в localStorage устройства.
    const settings = {}
    for (const [plugin, value] of Object.entries(raw)) {
      const pruned = stripLocalOnlySettings(value)
      if (Object.keys(pruned.value).length > 0) settings[plugin] = pruned.value
    }
    return settings
  } catch {
    return {}
  }
}

/**
 * Сохранить снимок браузерных настроек от клиента. Локальные ключи
 * (panelVisibility) отбрасываются: host-часть их не хранит и не синхронизирует.
 */
export async function writeBrowserSettings(home, settings) {
  const clean = {}
  const removed = []
  for (const [plugin, value] of Object.entries(isPlainObject(settings) ? settings : {})) {
    const pruned = stripLocalOnlySettings(value)
    if (pruned.removed.length > 0) removed.push(...pruned.removed)
    if (Object.keys(pruned.value).length > 0) clean[plugin] = pruned.value
  }
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  await writeFileAtomic(join(home, 'dsh-sync', BROWSER_SETTINGS_FILE), jsonText({ version: 1, at: new Date().toISOString(), settings: clean }))
  return { settings: clean, removed }
}

/** Очередь браузерных настроек после приёма (её забирает клиент). */
export async function readPendingBrowserSettings(home) {
  try {
    const parsed = JSON.parse(await readFile(join(home, 'dsh-sync', PENDING_BROWSER_FILE), 'utf8'))
    const raw = isPlainObject(parsed?.settings) ? parsed.settings : {}
    const settings = {}
    const ignored = []
    for (const [plugin, value] of Object.entries(raw)) {
      const pruned = stripLocalOnlySettings(value)
      if (pruned.removed.length > 0) ignored.push({ plugin, keys: pruned.removed })
      if (Object.keys(pruned.value).length > 0) settings[plugin] = pruned.value
    }
    return { at: parsed?.at ?? '', settings, ignored }
  } catch {
    return { at: '', settings: {}, ignored: [] }
  }
}

export async function clearPendingBrowserSettings(home) {
  await writeFileAtomic(join(home, 'dsh-sync', PENDING_BROWSER_FILE), jsonText({ version: 1, at: new Date().toISOString(), settings: {} })).catch(() => {})
}

/**
 * Собрать снимок переносимой части профиля.
 * @returns {{profileDir?: string, patch, bundles, settings, files, extras, sources, warnings}}
 */
export async function readProfileSnapshot({ home, config, neutralizer }) {
  const profileDir = resolveProfileDir(home, config)
  const ne = neutralizer ?? createNeutralizer({ home: homedir(), dshHome: home })
  if (profileDir === undefined) {
    return { profileDir: undefined, warnings: ['каталог профиля не найден — профильный слой пропущен'], patch: { entries: [], present: false }, bundles: { bundles: [], present: false }, settings: { settings: {}, sources: {} }, files: emptyDeclaredFiles(), extras: emptyExtras(), legacyCoverage: [], sources: {}, scheduleSync: scheduleSyncEnabled(config) }
  }
  const patch = await readLocalPatch(profileDir, ne)
  const bundles = await readLocalBundles(profileDir)
  const browserSettings = await readBrowserSettings(home)
  // Объявления читаются из установленных плагинов профиля: файлы данных
  // (`dsh.profile.files`) и настройки (`dsh.profile.settings`). Встроенный
  // PLUGIN_SETTINGS и старый список extras — только fallback для плагинов без
  // объявления.
  const declared = await resolvePluginSettings(profileDir)
  const settings = await readPluginSettings({ home, neutralizer: ne, browserSettings, byPlugin: declared.byPlugin })
  settings.warnings = [...declared.warnings, ...settings.warnings]
  const files = await readLocalDeclaredFiles({ home, neutralizer: ne, specs: declared.files })
  // Объявленный путь важнее старого фиксированного списка: перекрытые единицы
  // (по `dsh.profile.files` ИЛИ `dsh.profile.settings`) не читаем и не
  // отправляем второй раз, иначе данные уезжали бы двумя путями.
  const coverage = legacyFileCoverage(declared.files, declared.settingsSpecs)
  const baseExtras = emptyExtras()
  const syncSchedule = scheduleSyncEnabled(config)
  const extras = {
    expenses: coverage.has('expenses') ? baseExtras.expenses : await readLocalExpenses({ home, neutralizer: ne }),
    topups: coverage.has('topups') ? baseExtras.topups : await readLocalTopups({ home }),
    // Задачи автоматизации можно полностью исключить из синхронизации.
    schedule: syncSchedule && !coverage.has('schedule') ? await readLocalSchedule({ home, neutralizer: ne }) : baseExtras.schedule,
    // «Входящие» без объявления — старый встроенный белый список (fallback).
    inbox: coverage.has('inbox') ? baseExtras.inbox : await readLocalInbox({ home, neutralizer: ne }),
  }
  // Список удалённых задач нужен только когда задачи синхронизируются.
  let taskLedger
  if (syncSchedule) {
    // задачи в зеркале, которых больше нет локально, помечаются удалёнными.
    const localLedger = await readTaskLedger(home)
    const mirrorLedger = config?.repoDir ? await readMirrorTaskLedger(config.repoDir) : undefined
    const mergedLedger = mirrorLedger ? mergeTaskLedgers(localLedger, mirrorLedger) : localLedger
    const deletedTasks = detectTaskDeletions(mergedLedger, extras.schedule?.tasks ?? {})
    taskLedger = rememberTasks({ ...mergedLedger, deleted: deletedTasks }, extras.schedule?.tasks ?? {})
    await writeTaskLedger(home, taskLedger)
  }
  const fallbackWarnings = legacyFallbackWarnings({ declared, coverage, extras })
  return {
    profileDir,
    patch,
    bundles,
    settings,
    files,
    extras,
    legacyCoverage: [...coverage],
    taskLedger,
    scheduleSync: syncSchedule,
    sources: settings.sources,
    warnings: [
      ...patch.warnings,
      ...settings.warnings,
      ...files.warnings,
      ...extras.expenses.warnings,
      ...extras.topups.warnings,
      ...extras.schedule.warnings,
      ...extras.inbox.warnings,
      ...fallbackWarnings,
    ],
  }
}

/** Задачи автоматизации участвуют в синхронизации (profile.scheduleSync !== false). */
export function scheduleSyncEnabled(config) {
  return config?.profile?.scheduleSync !== false
}

/** Пустые переносимые данные, когда каталога профиля нет. */
export function emptyExtras() {
  return {
    expenses: { found: false, file: '', sessions: {}, warnings: [] },
    topups: { found: false, file: '', topups: [], warnings: [] },
    schedule: { found: false, file: '', tasks: {}, warnings: [] },
    inbox: { found: false, file: '', settings: {}, warnings: [] },
  }
}

/**
 * Записать снимок профиля в зеркало.
 * История расходов и задачи автоматизации сливаются с тем, что уже лежит в
 * зеркале: записи другого устройства не теряются от отправки этого. После
 * записи обновляется manifest.json — по нему видно, чьи данные и когда приехали.
 */
export async function writeProfileMirror(repoDir, snapshot, { device, home } = {}) {
  await writePatchMirror(repoDir, snapshot.patch.entries)
  await writeBundlesMirror(repoDir, snapshot.bundles.bundles)
  const written = await writeSettingsMirror(repoDir, snapshot.settings.settings)
  // Старое зеркало могло содержать panelVisibility: чистим его, чтобы состав
  // панели не путешествовал даже как «наследство» прошлых версий.
  await pruneLocalOnlySettingsMirror(repoDir)
  const existing = await readProfileMirror(repoDir, snapshot.profileDir)
  const declaredFiles = snapshot.files ?? emptyDeclaredFiles()
  const writtenFiles = await writeDeclaredFilesMirror(repoDir, declaredFiles, existing.files?.files ?? {})
  const extras = snapshot.extras ?? emptyExtras()
  const covered = new Set(Array.isArray(snapshot.legacyCoverage) ? snapshot.legacyCoverage : [])
  const expenses = mergeExpenseSessions([existing.expenses.sessions, extras.expenses?.sessions ?? {}], { limit: EXPENSES_SESSION_LIMIT })
  // Пополнения сливаются объединением: локальная пустая история не затирает
  // непустую зеркальную (записи другого устройства остаются).
  const topups = mergeTopUps([existing.topups.topups, extras.topups?.topups ?? []], { limit: TOPUPS_LIMIT })
  const syncSchedule = snapshot.scheduleSync !== false
  let schedule = {}
  if (syncSchedule) {
    const pushLedger = mergeTaskLedgers(snapshot.taskLedger ?? { version: 1, known: {}, deleted: {}, updatedAt: '' }, await readMirrorTaskLedger(repoDir))
    schedule = filterDeletedTasks(mergeScheduleTasks([existing.schedule.tasks, extras.schedule?.tasks ?? {}], { limit: SCHEDULE_TASK_LIMIT }), pushLedger)
    await writeMirrorTaskLedger(repoDir, pushLedger)
  }
  const inbox = isPlainObject(extras.inbox?.settings) ? extras.inbox.settings : {}
  if (!covered.has('expenses') && (Object.keys(expenses).length > 0 || existing.expenses.present)) await writeExpensesMirror(repoDir, expenses)
  if (!covered.has('topups') && (topups.length > 0 || existing.topups.present)) await writeTopupsMirror(repoDir, topups)
  if (syncSchedule && !covered.has('schedule') && (Object.keys(schedule).length > 0 || existing.schedule.present)) await writeScheduleMirror(repoDir, schedule)
  // «Входящие» — настройки устройства: если локального файла нет (плагин не
  // установлен), чужой белый список не затираем.
  if (!covered.has('inbox') && extras.inbox?.found === true) await writeInboxMirror(repoDir, inbox)
      const manifestFile = await writeProfileManifest(repoDir, { device, home })
  return {
    patchEntries: snapshot.patch.entries.length,
    bundles: snapshot.bundles.bundles.length,
    settings: written.written,
    files: writtenFiles.written.length,
    extras: {
      expenses: Object.keys(expenses).length,
      topups: topups.length,
      schedule: Object.keys(schedule).length,
      inbox: Object.keys(inbox).length,
    },
    manifest: { files: Object.keys(manifestFile.files).length, device: manifestFile.device, updatedAt: manifestFile.updatedAt },
  }
}

/** Хеш переносимого снимка по каждой единице синхронизации. */
export function profileHashes(snapshot) {
  const extras = snapshot.extras ?? emptyExtras()
  const files = snapshot.files ?? emptyDeclaredFiles()
  return {
    [PROFILE_PATCH_FILE]: hashOf(snapshot.patch.entries),
    [PROFILE_BUNDLES_FILE]: hashOf(snapshot.bundles.bundles),
    ...Object.fromEntries(Object.entries(snapshot.settings.settings).map(([plugin, value]) => [settingsRelPath(plugin), hashOf(value)])),
    [PROFILE_EXPENSES_FILE]: hashOf(extras.expenses?.sessions ?? {}),
    [PROFILE_TOPUPS_FILE]: hashOf(extras.topups?.topups ?? []),
    [PROFILE_SCHEDULE_FILE]: hashOf(extras.schedule?.tasks ?? {}),
    [PROFILE_INBOX_FILE]: hashOf(extras.inbox?.settings ?? {}),
    ...Object.fromEntries(Object.entries(files.entries ?? {}).map(([rel, entry]) => [rel, hashOf(entry.value)])),
  }
}

/** Хеши единиц, лежащих в зеркале. */
export function mirrorHashes(mirror) {
  return {
    [PROFILE_PATCH_FILE]: hashOf(mirror.patch.entries),
    [PROFILE_BUNDLES_FILE]: hashOf(mirror.bundles.bundles),
    ...Object.fromEntries(Object.entries(mirror.settings ?? {}).map(([plugin, value]) => [settingsRelPath(plugin), hashOf(value)])),
    [PROFILE_EXPENSES_FILE]: hashOf(mirror.expenses?.sessions ?? {}),
    [PROFILE_TOPUPS_FILE]: hashOf(mirror.topups?.topups ?? []),
    [PROFILE_SCHEDULE_FILE]: hashOf(mirror.schedule?.tasks ?? {}),
    [PROFILE_INBOX_FILE]: hashOf(mirror.inbox?.settings ?? {}),
    ...Object.fromEntries(Object.entries(mirror.files?.files ?? {}).map(([rel, value]) => [rel, hashOf(value)])),
  }
}

/**
 * Прочитать всё профильное зеркало.
 * `profileDir` нужен, чтобы отфильтровать настройки по объявлениям
 * установленных плагинов: без него используется встроенный белый список.
 */
export async function readProfileMirror(repoDir, profileDir) {
  const taskLedger = await readMirrorTaskLedger(repoDir)
  const declared = typeof profileDir === 'string' && profileDir !== '' ? await resolvePluginSettings(profileDir) : undefined
  const patch = await readPatchMirror(repoDir)
  const bundles = await readBundlesMirror(repoDir)
  const settings = await readSettingsMirror(repoDir, declared?.byPlugin)
  const files = await readDeclaredFilesMirror(repoDir)
  const expenses = await readExpensesMirror(repoDir)
  const topups = await readTopupsMirror(repoDir)
  const schedule = await readScheduleMirror(repoDir)
  const inbox = await readInboxMirror(repoDir)
  const manifest = await readProfileManifest(repoDir)
  const journal = await readJournal(repoDir)
  return {
    patch,
    bundles,
    settings: settings.settings,
    files,
    expenses,
    topups,
    schedule,
    taskLedger,
    inbox,
    manifest,
    warnings: [...patch.warnings, ...settings.warnings, ...files.warnings, ...expenses.warnings, ...topups.warnings, ...schedule.warnings, ...inbox.warnings, ...manifest.warnings],
    present: patch.present || bundles.present || Object.keys(settings.settings).length > 0 || files.present || expenses.present || topups.present || schedule.present || inbox.present || manifest.present,
    journal,
  }
}

/**
 * Отправка профильного слоя: собрать локальное, сравнить с зеркалом и базисом,
 * записать переносимую часть. Локальная копия при конфликте приоритетнее —
 * она и уезжает в зеркало, а случай попадает в журнал.
 */
export async function pushProfile({ home, config, repoDir, neutralizer }) {
  const ne = neutralizer ?? createNeutralizer({ home: homedir(), dshHome: home })
  const snapshot = await readProfileSnapshot({ home, config, neutralizer: ne })
  if (snapshot.profileDir === undefined) {
    return { skipped: true, reason: 'каталог профиля не найден', conflicts: [], warnings: snapshot.warnings }
  }
  const mirror = await readProfileMirror(repoDir, snapshot.profileDir)
  const base = await readBase(home)
  const localHashes = profileHashes(snapshot)
  const remoteHashes = mirrorHashes(mirror)
  const conflicts = []
  const covered = new Set(Array.isArray(snapshot.legacyCoverage) ? snapshot.legacyCoverage : [])
  const coveredMirrors = new Set([...covered].map(kind => LEGACY_UNIT_MIRROR[kind]).filter(Boolean))
  for (const [file, localHash] of Object.entries(localHashes)) {
    // История расходов и задачи объединяются по id: это не конфликт, а слияние.
    if (EXTRA_PROFILE_FILES.has(file)) continue
    // Перекрытые объявлением устаревшие единицы не синхронизируются этим путём.
    if (coveredMirrors.has(file)) continue
    const decision = decideSync({ baseHash: base.entries[file], localHash, remoteHash: remoteHashes[file] })
    if (decision.conflict) {
      conflicts.push({ file, reason: decision.reason, resolution: 'локальная копия отправлена в зеркало' })
    }
  }
  const result = await writeProfileMirror(repoDir, snapshot, { device: config?.deviceId, home })
  // Базис фиксируем по локальному состоянию: именно его это устройство только
  // что разослало (стратегия «локальная копия приоритетнее»).
  for (const [file, localHash] of Object.entries(localHashes)) base.entries[file] = localHash
  if (conflicts.length > 0) await appendJournal(repoDir, conflicts, config?.deviceId)
  await writeBase(home, base)
  return {
    skipped: false,
    ...result,
    conflicts: conflicts.length,
    warnings: snapshot.warnings,
  }
}

/**
 * Приём профильного слоя: сначала строим план, потом (по кнопке) применяем.
 *
 * По умолчанию режим ручной: pull только сохраняет план в
 * `~/.dsh/dsh-sync/profile-plan.json`, а локальные файлы не меняются. Если в
 * настройках стоит `profile.autoApply=true` и конфликтов нет — применяем сразу.
 * При конфликте локальная копия не затирается, случай пишется в журнал.
 */
export async function pullProfile({ home, config, repoDir, neutralizer, dryRun = false }) {
  const ne = neutralizer ?? createNeutralizer({ home: homedir(), dshHome: home })
  const plan = await planProfilePull({ home, config, repoDir, neutralizer: ne })
  const summary = summarizePlan(plan)
  if (!plan.mirrorPresent) {
    return { skipped: true, reason: 'в зеркале нет профильного слоя', conflicts: 0, applied: 0, pendingPlan: false, mode: 'none', plan: summary, warnings: plan.warnings }
  }
  if (plan.profileDir === undefined) {
    return { skipped: true, reason: 'каталог профиля не найден', conflicts: 0, applied: 0, pendingPlan: false, mode: 'none', plan: summary, warnings: plan.warnings }
  }
  if (plan.authenticity?.ok === false) {
    return {
      skipped: true,
      reason: plan.authenticity.message || 'подлинность профиля не подтверждена',
      conflicts: 0,
      applied: 0,
      pendingPlan: false,
      mode: 'none',
      plan: summary,
      warnings: plan.warnings,
      authenticity: plan.authenticity,
    }
  }
  const conflicts = plan.conflicts.length
  const actionable = plan.entries.filter(entry => entry.action === 'apply')
  const autoApply = config?.profile?.autoApply === true
  let applied = []
  let warnings = [...plan.warnings]
  let scheduleProtection
  let mode = dryRun ? 'plan' : 'manual'
  let pendingPlan = false
  if (!dryRun) {
    // Браузерные настройки (dsh-polish.enabled) приезжают очередью для клиента:
    // host их не хранит, поэтому в «ждут применения» они не попадают. Состав
    // панели (panelVisibility) сюда не входит — свойство устройства.
    try {
      const declared = await resolvePluginSettings(plan.profileDir)
      const mirror = await readProfileMirror(repoDir, plan.profileDir)
      const current = await readBrowserSettings(home)
      const browserSettings = {}
      for (const [plugin, value] of Object.entries(mirror.settings ?? {})) {
        if (declared.byPlugin.get(plugin)?.kind !== 'browser') continue
        if (JSON.stringify(current[plugin] ?? null) === JSON.stringify(value)) continue
        browserSettings[plugin] = value
      }
      if (Object.keys(browserSettings).length > 0) {
        const browserResult = await applyPluginSettings({ home, settings: browserSettings, byPlugin: declared.byPlugin })
        warnings = [...warnings, ...(browserResult.warnings ?? [])]
      }
    } catch {
      // браузерные настройки — вспомогательная часть профиля
    }
    const base = await readBase(home)
    let baseChanged = false
    // Совпавшие единицы сразу фиксируем в базисе: иначе следующее расхождение
    // не с чем сравнивать и конфликт не будет замечен.
    for (const entry of plan.entries) {
      if (entry.action !== 'skip' || EXTRA_PROFILE_FILES.has(entry.file)) continue
      const next = entry.localHash
      if (next === undefined) {
        if (base.entries[entry.file] === undefined) continue
        delete base.entries[entry.file]
        baseChanged = true
        continue
      }
      if (base.entries[entry.file] === next) continue
      base.entries[entry.file] = next
      baseChanged = true
    }
    // Плагин может пометить свои объявленные данные autoApply: такие единицы
    // (только byId/byKey, т.е. без потери локальных записей) применяются
    // сразу, не дожидаясь общей кнопки. Остальные единицы остаются в плане.
    const autoEntries = actionable.filter(entry => entry.autoApply === true)
    const applyNow = autoApply ? (conflicts === 0 ? actionable : []) : autoEntries
    const manualEntries = actionable.filter(entry => !applyNow.includes(entry))
    if (applyNow.length > 0) {
      const mirror = await readProfileMirror(repoDir, plan.profileDir)
      const result = await applyPlanEntries({ home, config, profileDir: plan.profileDir, entries: applyNow, mirror, neutralizer: ne, base })
      applied = result.applied
      warnings = [...warnings, ...result.warnings]
      scheduleProtection = result.scheduleProtection
      baseChanged = baseChanged || result.baseChanged
      mode = 'auto'
      if (manualEntries.length > 0) {
        await writeProfilePlan(home, { ...plan, entries: manualEntries })
        pendingPlan = true
      } else {
        await clearProfilePlan(home)
      }
      await writeProfileApplyRecord(home, { mode: 'auto', applied: applied.length, conflicts, files: applied.map(item => item.file), device: config?.deviceId, scheduleProtection })
    } else if (manualEntries.length > 0) {
      await writeProfilePlan(home, plan)
      pendingPlan = true
      mode = 'pending'
    } else {
      await clearProfilePlan(home)
      if (applied.length === 0) mode = 'none'
    }
    if (baseChanged) await writeBase(home, base)
    if (conflicts > 0) await appendJournal(repoDir, plan.conflicts, config?.deviceId)
  }
  return {
    skipped: false,
    applied: applied.length,
    details: applied,
    conflicts,
    conflictDetails: plan.conflicts,
    warnings,
    mode,
    pendingPlan,
    plan: summary,
    ...(scheduleProtection !== undefined ? { scheduleProtection } : {}),
  }
}

/**
 * Применить отложенный план (кнопка «Применить»).
 *
 * Перед записью сверяем план с текущим состоянием: если зеркало или локальный
 * файл изменились после построения плана, единица пропускается с объяснением —
 * так применение не затирает более новое.
 */
export async function applyPendingProfile({ home, config, neutralizer }) {
  const ne = neutralizer ?? createNeutralizer({ home: homedir(), dshHome: home })
  const pending = await readProfilePlan(home)
  if (!pending.present) {
    return { ok: false, code: 'no-plan', message: 'Плана применения нет: сначала выполните приём профиля.' }
  }
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  if (pending.repoDir !== '' && repoDir !== '' && pending.repoDir !== repoDir) {
    await clearProfilePlan(home)
    return { ok: false, code: 'stale-plan', message: 'План построен для другого зеркала — выполните приём заново.' }
  }
  const plan = await planProfilePull({ home, config, repoDir, neutralizer: ne })
  if (!plan.mirrorPresent) {
    await clearProfilePlan(home)
    return { ok: false, code: 'no-mirror', message: 'В зеркале больше нет профильного слоя — выполните приём заново.' }
  }
  if (plan.profileDir === undefined) {
    await clearProfilePlan(home)
    return { ok: false, code: 'no-profile', message: 'Каталог профиля не найден.' }
  }
  if (plan.authenticity?.ok === false) {
    await clearProfilePlan(home)
    return {
      ok: false,
      code: plan.authenticity.code || 'profile/unauthentic',
      message: plan.authenticity.message || 'Подлинность профиля не подтверждена — применение остановлено.',
      skipped: [],
      conflicts: 0,
      warnings: plan.warnings,
      authenticity: plan.authenticity,
    }
  }
  const expected = new Map(pending.entries.map(entry => [entry.file, entry]))
  const fresh = []
  const skipped = []
  for (const entry of plan.entries) {
    const planned = expected.get(entry.file)
    if (planned === undefined) continue
    // История расходов, пополнения, задачи и объявленные файлы с объединением
    // (byId/byKey) сливаются: локальные изменения не требуют точного хэша.
    // replace-файл применяется целиком, поэтому его хэши сверяются как раньше.
    const unionKind = entry.kind === 'expenses' || entry.kind === 'topups' || entry.kind === 'schedule'
      || (entry.kind === 'file' && entry.merge !== 'replace')
    if (!unionKind) {
      if (planned.remoteHash !== entry.remoteHash) {
        skipped.push({ file: entry.file, reason: 'зеркало изменилось после плана — выполните приём заново' })
        continue
      }
      if (planned.localHash !== entry.localHash) {
        skipped.push({ file: entry.file, reason: 'локальный файл изменился после плана' })
        continue
      }
    }
    if (entry.action === 'conflict') {
      skipped.push({ file: entry.file, reason: 'конфликт: локальная копия сохранена' })
      continue
    }
    if (entry.action !== 'apply') continue
    fresh.push(entry)
  }
  if (fresh.length === 0) {
    await clearProfilePlan(home)
    return {
      ok: false,
      code: 'nothing',
      message: 'Применять нечего: план устарел или в нём только конфликты.',
      skipped,
      conflicts: plan.conflicts.length,
    }
  }
  const mirror = await readProfileMirror(repoDir, plan.profileDir)
  const base = await readBase(home)
  const result = await applyPlanEntries({ home, config, profileDir: plan.profileDir, entries: fresh, mirror, neutralizer: ne, base })
  for (const entry of plan.entries) {
    if (entry.action !== 'skip' || EXTRA_PROFILE_FILES.has(entry.file)) continue
    if (entry.localHash === undefined) continue
    base.entries[entry.file] = entry.localHash
  }
  await writeBase(home, base)
  await clearProfilePlan(home)
  await writeProfileApplyRecord(home, { mode: 'manual', applied: result.applied.length, conflicts: plan.conflicts.length, files: result.applied.map(item => item.file), device: config?.deviceId, scheduleProtection: result.scheduleProtection })
  return {
    ok: true,
    applied: result.applied.length,
    details: result.applied,
    skipped: [...skipped, ...result.warnings.map(text => ({ reason: text }))],
    conflicts: plan.conflicts.length,
    conflictDetails: plan.conflicts,
    warnings: result.warnings,
    source: plan.source,
    ...(result.scheduleProtection !== undefined ? { scheduleProtection: result.scheduleProtection } : {}),
  }
}

/** Заново построить план применения из текущего зеркала. */
export async function refreshProfilePlan({ home, config, neutralizer }) {
  const ne = neutralizer ?? createNeutralizer({ home: homedir(), dshHome: home })
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  const plan = await planProfilePull({ home, config, repoDir, neutralizer: ne })
  const actionable = plan.entries.filter(entry => entry.action === 'apply')
  if (!plan.mirrorPresent || plan.profileDir === undefined || actionable.length === 0) {
    await clearProfilePlan(home)
    return { ok: true, pending: false, plan: summarizePlan(plan) }
  }
  await writeProfilePlan(home, plan)
  return { ok: true, pending: true, plan: summarizePlan(plan) }
}

/** Отменить отложенный план: локальные файлы не меняются. */
export async function discardProfilePlan(home) {
  const removed = await clearProfilePlan(home)
  return { ok: true, discarded: removed }
}

/** Краткий статус профильного слоя для панели. */
export async function readProfileStatus({ home, config }) {
  const profileDir = resolveProfileDir(home, config)
  const ne = createNeutralizer({ home: homedir(), dshHome: home })
  const snapshot = await readProfileSnapshot({ home, config, neutralizer: ne })
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  const emptyMirror = {
    patch: { present: false, entries: [] },
    bundles: { present: false, bundles: [] },
    settings: {},
    files: { present: false, files: {}, warnings: [] },
    expenses: { present: false, sessions: {}, warnings: [] },
    topups: { present: false, topups: [], warnings: [] },
    schedule: { present: false, tasks: {}, warnings: [] },
    inbox: { present: false, settings: {}, warnings: [] },
    manifest: { present: false, version: 1, device: '', updatedAt: '', files: {}, warnings: [] },
    present: false,
    warnings: [],
  }
  const mirror = repoDir === '' ? emptyMirror : await readProfileMirror(repoDir, profileDir)
  const journal = repoDir === '' ? { entries: [] } : await readJournal(repoDir)
  const plan = await readProfilePlan(home)
  const lastApply = await readProfileApplyRecord(home)
  const bundles = snapshot.bundles.bundles ?? []
  const extras = snapshot.extras ?? emptyExtras()
  const declaredFiles = snapshot.files ?? emptyDeclaredFiles()
  return {
    enabled: config?.profile?.enabled !== false,
    autoApply: config?.profile?.autoApply === true,
    profileDir: profileDir ?? '',
    available: profileDir !== undefined,
    patch: {
      present: snapshot.patch.present,
      entries: snapshot.patch.entries.map(entry => entry.id),
      warnings: snapshot.warnings,
    },
    bundles: {
      count: bundles.length,
      installed: profileDir === undefined
        ? 0
        : bundles.filter(name => (snapshot.bundles.dependencies ?? []).includes(name) || isInstalledInProfile(profileDir, name)).length,
      mirrorCount: mirror.bundles.bundles.length,
    },
    settings: Object.entries(snapshot.sources)
      .filter(([, source]) => source !== 'missing')
      .map(([plugin, source]) => ({ plugin, source })),
    extras: {
      expenses: Object.keys(extras.expenses?.sessions ?? {}).length,
      topups: Array.isArray(extras.topups?.topups) ? extras.topups.topups.length : 0,
      schedule: Object.keys(extras.schedule?.tasks ?? {}).length,
      inbox: Object.keys(extras.inbox?.settings ?? {}).length,
      files: Object.keys(declaredFiles.entries ?? {}).length,
    },
    mirror: {
      present: mirror.present,
      patchEntries: mirror.patch.entries.map(entry => entry.id),
      bundles: mirror.bundles.bundles.length,
      settings: Object.keys(mirror.settings),
      files: Object.keys(mirror.files?.files ?? {}).length,
      expenses: Object.keys(mirror.expenses?.sessions ?? {}).length,
      topups: Array.isArray(mirror.topups?.topups) ? mirror.topups.topups.length : 0,
      schedule: Object.keys(mirror.schedule?.tasks ?? {}).length,
      inbox: Object.keys(mirror.inbox?.settings ?? {}).length,
      manifest: {
        present: mirror.manifest?.present === true,
        device: mirror.manifest?.device ?? '',
        updatedAt: mirror.manifest?.updatedAt ?? '',
        files: Object.keys(mirror.manifest?.files ?? {}).length,
      },
    },
    plan: summarizePlan(plan),
    lastApply: lastApply.present
      ? {
          present: true,
          at: lastApply.at,
          mode: lastApply.mode ?? '',
          applied: lastApply.applied ?? 0,
          conflicts: lastApply.conflicts ?? 0,
          files: lastApply.files ?? [],
          device: lastApply.device ?? '',
          ...(lastApply.scheduleProtection !== undefined ? { scheduleProtection: lastApply.scheduleProtection } : {}),
        }
      : { present: false },
    conflicts: journal.entries.slice(-5),
    // Разрешённые конфликты остаются в журнале как история, но не считаются
    // активными: иначе «конфликтов: 1» висит вечно после ручного применения.
    conflictCount: activeConflictCount(journal.entries),
    conflictHistory: journal.entries.length - activeConflictCount(journal.entries),
    pendingBrowser: Object.keys((await readPendingBrowserSettings(home)).settings).length,
    // Состав левой панели не переносится: у каждого устройства свои скрытые и
    // закреплённые плагины. Строка статуса объясняет это в UI и журнале.
    panelVisibility: { synced: false, note: PANEL_LOCAL_ONLY_NOTICE },
  }
}

// --- резервные копии перед записью ------------------------------------------

/** Метка времени, безопасная для имени файла: 2026-11-23T22-30-00-000Z. */
function backupStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/**
 * Сохранить копию локального файла рядом с ним перед перезаписью:
 * `<файл>.before-sync-<время>`. Возвращает путь копии или undefined.
 */
export async function backupBeforeSync(file, stamp) {
  if (typeof file !== 'string' || file === '' || !existsSync(file)) return undefined
  const target = `${file}${PROFILE_BACKUP_SUFFIX}${stamp ?? backupStamp()}`
  await copyFile(file, target)
  return target
}

// --- история расходов (dsh-expenses/sessions.json) --------------------------

/**
 * Переносимые поля записи истории расходов. Счётчики «за сегодня» (today*)
 * машинные: на каждом устройстве они пересчитываются по своим логам.
 */
export const EXPENSE_SESSION_FIELDS = [
  'id',
  'title',
  'createdAt',
  'updatedAt',
  'input',
  'cacheHit',
  'output',
  'requests',
  'toolCalls',
  'costUsd',
  'subagent',
  'error',
]

/** Время записи для слияния: число миллисекунд или ISO-строка. */
export function recordTime(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return numeric
  }
  return fallback
}

/** Одна запись истории расходов в переносимом виде. */
export function portableExpenseSession(record, neutralizer, fallbackId) {
  if (!isPlainObject(record)) return undefined
  const id = typeof record.id === 'string' && record.id !== ''
    ? record.id
    : typeof fallbackId === 'string' && fallbackId !== ''
      ? fallbackId
      : undefined
  if (id === undefined) return undefined
  const portable = { id }
  for (const field of EXPENSE_SESSION_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) continue
    const value = sanitizeValue(record[field], { neutralizer })
    if (value !== undefined) portable[field] = value
  }
  return portable
}

/** Переносимый словарь истории расходов по id записи. */
export function portableExpenses(sessions, neutralizer) {
  const result = {}
  for (const [key, record] of Object.entries(isPlainObject(sessions) ? sessions : {})) {
    const portable = portableExpenseSession(record, neutralizer, key)
    if (portable !== undefined) result[portable.id] = portable
  }
  return result
}

export async function readLocalExpenses({ home, neutralizer }) {
  const file = join(home, EXPENSES_STORE)
  const empty = { found: false, file, sessions: {}, warnings: [] }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return { found: true, file, sessions: portableExpenses(parsed?.sessions, neutralizer), warnings: [] }
  } catch (error) {
    return { ...empty, found: true, warnings: [`история расходов не прочитана: ${error instanceof Error ? error.message : String(error)}`] }
  }
}

export async function readExpensesMirror(repoDir) {
  const file = join(repoDir, PROFILE_EXPENSES_FILE)
  const empty = { present: false, sessions: {}, warnings: [] }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return { present: true, sessions: portableExpenses(parsed?.sessions), warnings: [] }
  } catch (error) {
    return { ...empty, warnings: [`profile/expenses-sessions.json не разобран: ${error instanceof Error ? error.message : String(error)}`] }
  }
}

/**
 * Слить словари истории расходов по id записи: побеждает более новый updatedAt,
 * одинаковые id не дублируются. Лимит отбрасывает самые старые записи.
 */
export function mergeExpenseSessions(sources, { limit = EXPENSES_SESSION_LIMIT } = {}) {
  const merged = new Map()
  for (const source of sources) {
    for (const record of Object.values(isPlainObject(source) ? source : {})) {
      if (!isPlainObject(record)) continue
      const id = typeof record.id === 'string' && record.id !== '' ? record.id : undefined
      if (id === undefined) continue
      const previous = merged.get(id)
      if (previous === undefined) {
        merged.set(id, record)
        continue
      }
      merged.set(id, recordTime(record.updatedAt) >= recordTime(previous.updatedAt) ? { ...previous, ...record } : { ...record, ...previous })
    }
  }
  // Копии одной сессии сохраняют её исходный createdAt, а название и объём растут
  // вместе с работой. Группируем по точному createdAt и оставляем самый поздний
  // (и дорогой) снимок: иначе копии складываются и сумма завышается в разы.
  const lineages = new Map()
  for (const [id, record] of [...merged.entries()]) {
    const title = typeof record.title === 'string' ? record.title : ''
    const requests = Number(record.requests ?? 0)
    const costPart = requests > 0 ? `r${requests}` : `c${Math.round(Number(record.costUsd ?? 0) * 100)}`
    const key = `${Math.floor(recordTime(record.createdAt) / 120000)}|${title}|${costPart}`
    const current = lineages.get(key)
    if (current === undefined) { lineages.set(key, [id, record]); continue }
    if (Number(record.costUsd ?? 0) > Number(current[1].costUsd ?? 0)) {
      merged.delete(current[0])
      lineages.set(key, [id, record])
    } else {
      merged.delete(id)
    }
  }

  const items = [...merged.entries()]
    .sort((left, right) => {
      const delta = recordTime(right[1].updatedAt) - recordTime(left[1].updatedAt)
      if (delta !== 0) return delta
      return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
    })
    .slice(0, Math.max(1, limit))
  return Object.fromEntries(items)
}

/** Есть ли в зеркале записи новее или такие, которых нет локально. */
export function needsExpenseMerge(local, remote) {
  for (const record of Object.values(isPlainObject(remote) ? remote : {})) {
    if (!isPlainObject(record)) continue
    const current = isPlainObject(local) ? local[record.id] : undefined
    if (current === undefined) return true
    if (recordTime(record.updatedAt) > recordTime(current.updatedAt)) return true
  }
  return false
}

export async function writeExpensesMirror(repoDir, sessions) {
  await mkdir(join(repoDir, PROFILE_DIR), { recursive: true })
  const value = { version: 1, sessions: isPlainObject(sessions) ? sessions : {} }
  await writeFileAtomic(join(repoDir, PROFILE_EXPENSES_FILE), jsonText(value))
  return { written: Object.keys(value.sessions).length }
}

/** Влить историю расходов из зеркала в локальный файл (объединение по id). */
export async function applyExpensesMirror({ home, sessions, neutralizer, limit = EXPENSES_SESSION_LIMIT }) {
  const file = join(home, EXPENSES_STORE)
  let raw = {}
  if (existsSync(file)) {
    try {
      raw = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      raw = {}
    }
  }
  if (!isPlainObject(raw)) raw = {}
  const local = isPlainObject(raw.sessions) ? raw.sessions : {}
  let added = 0
  let updated = 0
  let normalized = 0
  for (const value of Object.values(isPlainObject(sessions) ? sessions : {})) {
    if (!isPlainObject(value)) continue
    const remote = localizeConfig(value, neutralizer)
    const id = remote.id
    if (typeof id !== 'string' || id === '') continue
    const current = local[id]
    if (!isPlainObject(current)) {
      local[id] = {
        todayInput: 0,
        todayCacheHit: 0,
        todayOutput: 0,
        todayRequests: 0,
        todayToolCalls: 0,
        todayCostUsd: 0,
        ...remote,
      }
      added += 1
      continue
    }
    for (const field of ['todayInput', 'todayCacheHit', 'todayOutput', 'todayRequests', 'todayToolCalls', 'todayCostUsd']) {
      if (current[field] === undefined) {
        current[field] = 0
        normalized += 1
      }
    }
    if (recordTime(remote.updatedAt) > recordTime(current.updatedAt)) {
      local[id] = { ...current, ...remote }
      updated += 1
    }
  }
  let removed = 0
  const ids = Object.keys(local)
  if (ids.length > limit) {
    ids.sort((left, right) => recordTime(local[right]?.updatedAt) - recordTime(local[left]?.updatedAt))
    for (const id of ids.slice(limit)) {
      delete local[id]
      removed += 1
    }
  }
  if (added + updated + normalized + removed === 0) {
    return { ok: true, changed: 0, added: 0, updated: 0, removed: 0 }
  }
  const backup = await backupBeforeSync(file)
  await mkdir(dirname(file), { recursive: true })
  const next = { ...raw, version: isPlainObject(raw.version) ? raw.version : 1, sessions: local }
  await writeFileAtomic(file, jsonText(next))
  return { ok: true, changed: added + updated + normalized + removed, added, updated, removed, backup }
}

// --- история пополнений (dsh-expenses/topups.json) --------------------------

/**
 * Детерминированный id записи пополнения — тот же, что `topUpId` в
 * dsh-expenses: одно и то же наблюдение, приехавшее с двух устройств или
 * отправленное дважды, не задваивается.
 */
export function topUpId(at, currency, amount) {
  return `topup:${Number(at)}:${currency}:${amount}`
}

/**
 * Курсы на момент пополнения: переносится только полный и положительный набор.
 * Формат совпадает с dsh-expenses, чтобы записи оставались совместимыми.
 */
function normalizeTopUpRates(rates) {
  if (!isPlainObject(rates)) return undefined
  const rubPerUsd = Number(rates.rubPerUsd)
  const rubPerCny = Number(rates.rubPerCny)
  const cnyPerUsd = Number(rates.cnyPerUsd)
  if (!Number.isFinite(rubPerUsd) || rubPerUsd <= 0
    || !Number.isFinite(rubPerCny) || rubPerCny <= 0
    || !Number.isFinite(cnyPerUsd) || cnyPerUsd <= 0) return undefined
  const updatedAt = Number(rates.updatedAt)
  return {
    rubPerUsd,
    rubPerCny,
    cnyPerUsd,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
  }
}

/**
 * Проверить одну запись пополнения и дать ей merge-id. Id всегда пересчитывается
 * из at/currency/amount, поэтому копии с разных устройств сливаются; лишние
 * поля отбрасываются. Непригодная запись — `undefined`.
 */
export function normalizeTopUp(entry) {
  if (!isPlainObject(entry)) return undefined
  const at = Number(entry.at)
  const currency = typeof entry.currency === 'string' ? entry.currency : ''
  const amount = Number(entry.amount)
  if (!Number.isFinite(at) || at <= 0) return undefined
  if (!/^[A-Za-z]{2,8}$/u.test(currency)) return undefined
  if (!Number.isFinite(amount) || amount <= 0) return undefined
  const rates = normalizeTopUpRates(entry.rates)
  return {
    id: topUpId(at, currency, amount),
    at,
    currency,
    amount,
    ...(rates === undefined ? {} : { rates }),
  }
}

/** Записи из источника: массив (файл dsh-expenses) или словарь по id. */
function topUpList(source) {
  if (Array.isArray(source)) return source
  if (isPlainObject(source)) return Object.values(source)
  return []
}

/** Побеждает более свежий набор курсов; запись без курсов свежие не стирает. */
function fresherTopUpRates(previous, next) {
  if (next === undefined) return previous
  if (previous === undefined) return next
  return recordTime(next.updatedAt) >= recordTime(previous.updatedAt) ? next : previous
}

/**
 * Слить истории пополнений по id: одинаковые id не дублируются, записи с
 * разными валютой/суммой остаются, более свежий rates побеждает. Повторное
 * слияние тех же источников ничего не меняет (идемпотентно). Лимит оставляет
 * самые новые по `at`; возвращается массив, новые сверху — как файл dsh-expenses.
 */
export function mergeTopUps(sources, { limit = TOPUPS_LIMIT } = {}) {
  const merged = new Map()
  for (const source of Array.isArray(sources) ? sources : []) {
    for (const raw of topUpList(source)) {
      const record = normalizeTopUp(raw)
      if (record === undefined) continue
      const previous = merged.get(record.id)
      if (previous === undefined) {
        merged.set(record.id, record)
        continue
      }
      const rates = fresherTopUpRates(previous.rates, record.rates)
      merged.set(record.id, { ...previous, ...record, ...(rates === undefined ? {} : { rates }) })
    }
  }
  return [...merged.values()]
    .sort((left, right) => {
      const delta = right.at - left.at
      if (delta !== 0) return delta
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    })
    .slice(0, Math.max(1, limit))
}

/** Есть ли в зеркале пополнения, которых нет локально, или более свежие курсы. */
export function needsTopupsMerge(local, remote) {
  const byId = new Map()
  for (const raw of topUpList(local)) {
    const record = normalizeTopUp(raw)
    if (record !== undefined) byId.set(record.id, record)
  }
  for (const raw of topUpList(remote)) {
    const record = normalizeTopUp(raw)
    if (record === undefined) continue
    const current = byId.get(record.id)
    if (current === undefined) return true
    if (record.rates !== undefined && recordTime(record.rates.updatedAt) > recordTime(current.rates?.updatedAt)) return true
  }
  return false
}

/** Прочитать локальную историю пополнений (файл dsh-expenses). */
export async function readLocalTopups({ home } = {}) {
  const file = join(home ?? '', TOPUPS_STORE)
  const empty = { found: false, file, topups: [], warnings: [] }
  if (typeof home !== 'string' || home === '' || !existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const topups = mergeTopUps([topUpList(Array.isArray(parsed) ? parsed : parsed?.topups)], { limit: TOPUPS_LIMIT })
    return { found: true, file, topups, warnings: [] }
  } catch (error) {
    return { ...empty, found: true, warnings: [`история пополнений не прочитана: ${error instanceof Error ? error.message : String(error)}`] }
  }
}

/** Прочитать историю пополнений из зеркала профиля. */
export async function readTopupsMirror(repoDir) {
  const file = join(repoDir, PROFILE_TOPUPS_FILE)
  const empty = { present: false, topups: [], warnings: [] }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const topups = mergeTopUps([topUpList(Array.isArray(parsed) ? parsed : parsed?.topups)], { limit: TOPUPS_LIMIT })
    return { present: true, topups, warnings: [] }
  } catch (error) {
    return { ...empty, warnings: [`profile/expenses-topups.json не разобран: ${error instanceof Error ? error.message : String(error)}`] }
  }
}

/** Записать историю пополнений в зеркало профиля (слияние уже сделано). */
export async function writeTopupsMirror(repoDir, topups) {
  await mkdir(join(repoDir, PROFILE_DIR), { recursive: true })
  const records = mergeTopUps([topUpList(Array.isArray(topups) ? topups : topups?.topups)], { limit: TOPUPS_LIMIT })
  const value = { version: 1, topups: records }
  await writeFileAtomic(join(repoDir, PROFILE_TOPUPS_FILE), jsonText(value))
  return { written: records.length }
}

/**
 * Влить историю пополнений из зеркала в локальный файл dsh-expenses:
 * объединение по id, более свежие курсы побеждают. Перед записью локальный
 * файл сохраняется рядом как `<файл>.before-sync-<время>`.
 */
export async function applyTopupsMirror({ home, topups, limit = TOPUPS_LIMIT }) {
  const file = join(home, TOPUPS_STORE)
  let raw
  let found = false
  if (existsSync(file)) {
    found = true
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'))
      raw = Array.isArray(parsed) ? parsed : parsed?.topups
    } catch {
      raw = undefined
    }
  }
  const local = mergeTopUps([topUpList(raw)], { limit })
  const remote = mergeTopUps([topUpList(topups)], { limit })
  const localById = new Map(local.map(record => [record.id, record]))
  let added = 0
  let updated = 0
  for (const record of remote) {
    const current = localById.get(record.id)
    if (current === undefined) {
      added += 1
      continue
    }
    if (record.rates !== undefined && recordTime(record.rates.updatedAt) > recordTime(current.rates?.updatedAt)) updated += 1
  }
  const merged = mergeTopUps([local, remote], { limit })
  const mergedIds = new Set(merged.map(record => record.id))
  const removed = local.filter(record => !mergedIds.has(record.id)).length
  if (added + updated + removed === 0) {
    return { ok: true, changed: 0, added: 0, updated: 0, removed: 0, found }
  }
  const backup = await backupBeforeSync(file)
  await mkdir(dirname(file), { recursive: true })
  await writeFileAtomic(file, jsonText(merged))
  return { ok: true, changed: added + updated + removed, added, updated, removed, backup, found }
}

// --- задачи автоматизации (storages/schedule.json) --------------------------

function emptySchedule() {
  return { unit: { name: 'schedule', version: 2 }, global: null, tables: { tasks: {} } }
}

function scheduleTasksOf(raw) {
  return isPlainObject(raw?.tables?.tasks) ? raw.tables.tasks : {}
}

function scheduleEntryId(entry, fallbackId) {
  if (isPlainObject(entry) && isPlainObject(entry.record)) {
    const id = entry.record.id
    if (typeof id === 'string' && id !== '') return id
  }
  return typeof fallbackId === 'string' && fallbackId !== '' ? fallbackId : undefined
}

/** Одна задача автоматизации в переносимом виде (пути нейтрализуются). */
export function portableScheduleEntry(entry, neutralizer, fallbackId) {
  if (!isPlainObject(entry)) return undefined
  const sanitized = sanitizeValue(entry, { neutralizer })
  if (!isPlainObject(sanitized)) return undefined
  const id = scheduleEntryId(sanitized, fallbackId)
  if (id === undefined) return undefined
  const record = isPlainObject(sanitized.record) ? { ...sanitized.record, id } : { id }
  return { ...sanitized, record }
}

/** Переносимый словарь задач по id. */
export function portableScheduleTasks(tasks, neutralizer) {
  const result = {}
  for (const [key, entry] of Object.entries(isPlainObject(tasks) ? tasks : {})) {
    const portable = portableScheduleEntry(entry, neutralizer, key)
    if (portable !== undefined) result[portable.record.id] = portable
  }
  return result
}

export async function readLocalSchedule({ home, neutralizer }) {
  const file = join(home, SCHEDULE_STORE)
  const empty = { found: false, file, tasks: {}, warnings: [] }
  if (!existsSync(file)) return empty
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'))
    return { found: true, file, tasks: portableScheduleTasks(scheduleTasksOf(raw), neutralizer), warnings: [] }
  } catch (error) {
    return { ...empty, found: true, warnings: [`задачи автоматизации не прочитаны: ${error instanceof Error ? error.message : String(error)}`] }
  }
}

export async function readScheduleMirror(repoDir) {
  const file = join(repoDir, PROFILE_SCHEDULE_FILE)
  const empty = { present: false, tasks: {}, warnings: [] }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return { present: true, tasks: portableScheduleTasks(parsed?.tasks), warnings: [] }
  } catch (error) {
    return { ...empty, warnings: [`profile/schedule.json не разобран: ${error instanceof Error ? error.message : String(error)}`] }
  }
}

/**
 * Слить задачи по id: при совпадении побеждает более новый updatedAt, список
 * involvedSessionIds объединяется. Лимит отбрасывает самые старые задачи.
 */
export function mergeScheduleTasks(sources, { limit = SCHEDULE_TASK_LIMIT } = {}) {
  const merged = new Map()
  const add = (id, entry) => {
    const previous = merged.get(id)
    if (previous === undefined) {
      merged.set(id, entry)
      return
    }
    const winner = recordTime(entry.updatedAt) >= recordTime(previous.updatedAt) ? entry : previous
    const loser = winner === entry ? previous : entry
    const involved = [...new Set([
      ...(Array.isArray(loser.involvedSessionIds) ? loser.involvedSessionIds : []),
      ...(Array.isArray(winner.involvedSessionIds) ? winner.involvedSessionIds : []),
    ])]
    merged.set(id, { ...loser, ...winner, involvedSessionIds: involved })
  }
  for (const source of sources) {
    for (const [key, entry] of Object.entries(isPlainObject(source) ? source : {})) {
      const portable = portableScheduleEntry(entry, undefined, key)
      if (portable === undefined) continue
      add(portable.record.id, portable)
    }
  }
  const items = [...merged.entries()]
    .sort((left, right) => {
      const delta = recordTime(right[1].updatedAt) - recordTime(left[1].updatedAt)
      if (delta !== 0) return delta
      return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
    })
    .slice(0, Math.max(1, limit))
  return Object.fromEntries(items)
}

/** Есть ли в зеркале задачи новее или такие, которых нет локально. */
export function needsScheduleMerge(local, remote) {
  for (const entry of Object.values(isPlainObject(remote) ? remote : {})) {
    if (!isPlainObject(entry)) continue
    const id = scheduleEntryId(entry, entry.record?.id)
    if (id === undefined) continue
    const current = isPlainObject(local) ? local[id] : undefined
    if (current === undefined) return true
    if (recordTime(entry.updatedAt) > recordTime(current.updatedAt)) return true
  }
  return false
}

export async function writeScheduleMirror(repoDir, tasks) {
  await mkdir(join(repoDir, PROFILE_DIR), { recursive: true })
  const value = { version: 1, tasks: isPlainObject(tasks) ? tasks : {} }
  await writeFileAtomic(join(repoDir, PROFILE_SCHEDULE_FILE), jsonText(value))
  return { written: Object.keys(value.tasks).length }
}

/** Влить задачи автоматизации из зеркала в локальный стор DSH. */
export async function applyScheduleMirror({ home, tasks, neutralizer }) {
  const file = join(home, SCHEDULE_STORE)
  let raw
  let found = false
  if (existsSync(file)) {
    try {
      raw = JSON.parse(await readFile(file, 'utf8'))
      found = true
    } catch {
      raw = undefined
    }
  }
  if (!isPlainObject(raw)) raw = emptySchedule()
  if (!isPlainObject(raw.tables)) raw.tables = {}
  if (!isPlainObject(raw.tables.tasks)) raw.tables.tasks = {}
  const local = raw.tables.tasks
  const byId = new Map()
  for (const [key, entry] of Object.entries(local)) {
    const id = scheduleEntryId(entry, key)
    if (id !== undefined) byId.set(id, key)
  }
  let added = 0
  let updated = 0
  for (const remote of Object.values(isPlainObject(tasks) ? tasks : {})) {
    if (!isPlainObject(remote)) continue
    const id = scheduleEntryId(remote)
    if (id === undefined) continue
    const localized = localizeConfig(remote, neutralizer)
    const key = byId.get(id)
    if (key === undefined) {
      local[id] = localized
      byId.set(id, id)
      added += 1
      continue
    }
    const current = local[key]
    if (recordTime(remote.updatedAt) > recordTime(current?.updatedAt)) {
      const involved = [...new Set([
        ...(Array.isArray(current?.involvedSessionIds) ? current.involvedSessionIds : []),
        ...(Array.isArray(localized?.involvedSessionIds) ? localized.involvedSessionIds : []),
      ])]
      local[key] = {
        ...(isPlainObject(current) ? current : {}),
        ...localized,
        record: {
          ...(isPlainObject(current) && isPlainObject(current.record) ? current.record : {}),
          ...(isPlainObject(localized.record) ? localized.record : {}),
        },
        involvedSessionIds: involved,
      }
      updated += 1
    }
  }
  if (added + updated === 0) {
    return { ok: true, changed: 0, added: 0, updated: 0, found }
  }
  const backup = await backupBeforeSync(file)
  await mkdir(dirname(file), { recursive: true })
  await writeFileAtomic(file, jsonText(raw))
  return { ok: true, changed: added + updated, added, updated, backup, found }
}

// --- защита активных задач при применении профиля ---------------------------
//
// Инцидент 30.11: после pull+apply профиля локально осталось 32 задачи/0 активных
// вместо 37/5 — старый план профиля затёр регулярные задачи планировщика. Теперь
// перед применением снимаем снимок `storages/schedule.json`, после применения
// сравниваем по id и возвращаем потерянные активные задачи (merge by id).
// Завершённые (`ended`) не восстанавливаются и не меняются: они уже историчны.

/**
 * Задача активна, пока её статус — `active`. `ended` (и неизвестный статус)
 * активной не считаются: такие записи защита не трогает.
 */
export function isActiveScheduleTask(entry) {
  return isPlainObject(entry) && entry.status === 'active'
}

/** Число задач и активных в таблице `tables.tasks`. */
export function countScheduleTasks(tasks) {
  const entries = Object.values(isPlainObject(tasks) ? tasks : {})
  let active = 0
  for (const entry of entries) {
    if (isActiveScheduleTask(entry)) active += 1
  }
  return { total: entries.length, active }
}

/** Карта id задачи → {key, entry} по таблице `tables.tasks`. */
function scheduleTasksById(tasks) {
  const byId = new Map()
  for (const [key, entry] of Object.entries(isPlainObject(tasks) ? tasks : {})) {
    const id = scheduleEntryId(entry, key)
    if (id === undefined) continue
    byId.set(id, { key, entry })
  }
  return byId
}

/** Ключ в `tables.tasks`, под которым уже лежит задача с этим id, или undefined. */
function scheduleTaskKeyForId(tasks, id) {
  for (const [key, entry] of Object.entries(isPlainObject(tasks) ? tasks : {})) {
    if (scheduleEntryId(entry, key) === id) return key
  }
  return undefined
}

/**
 * Снимок локального стора задач *до* применения профиля. Хранится сырой текст:
 * для восстановления нужны все поля записи, а не только переносимые, и точная
 * копия «до» для бэкапа.
 */
export async function readScheduleSnapshot({ home }) {
  const file = join(home, SCHEDULE_STORE)
  const empty = { found: false, present: false, file, text: '', raw: undefined, tasks: {}, counts: { total: 0, active: 0 }, warnings: [] }
  if (!existsSync(file)) return empty
  try {
    const text = await readFile(file, 'utf8')
    const raw = JSON.parse(text)
    if (!isPlainObject(raw)) {
      return { ...empty, found: true, text, warnings: ['задачи автоматизации не проверены: schedule.json — не JSON-объект'] }
    }
    const tasks = scheduleTasksOf(raw)
    return { found: true, present: true, file, text, raw, tasks, counts: countScheduleTasks(tasks), warnings: [] }
  } catch (error) {
    return { ...empty, found: true, warnings: [`задачи автоматизации не проверены: ${error instanceof Error ? error.message : String(error)}`] }
  }
}

/** Бэкап снимка «до применения»: `schedule.json.before-apply-<время>`. */
async function backupScheduleSnapshot(snapshot) {
  if (typeof snapshot.text !== 'string' || snapshot.text === '') return undefined
  const target = `${snapshot.file}${SCHEDULE_PROTECTION_BACKUP_SUFFIX}${backupStamp()}`
  await writeFileAtomic(target, snapshot.text)
  return target
}

/**
 * Дописать в стор потерянные активные задачи по id. Существующие записи
 * (включая `ended`) не меняются, дубли не создаются. Возвращает число
 * восстановленных задач.
 */
async function restoreLostScheduleTasks({ home, raw, lost }) {
  const file = join(home, SCHEDULE_STORE)
  const store = isPlainObject(raw) ? raw : emptySchedule()
  if (!isPlainObject(store.tables)) store.tables = {}
  if (!isPlainObject(store.tables.tasks)) store.tables.tasks = {}
  const tasks = store.tables.tasks
  let restored = 0
  for (const item of lost) {
    const entry = item.entry
    const id = scheduleEntryId(entry, item.id)
    if (id === undefined) continue
    // Такую задачу уже вернули на предыдущем шаге — не дублируем.
    if (scheduleTaskKeyForId(tasks, id) !== undefined) continue
    let key = typeof item.key === 'string' && item.key !== '' && tasks[item.key] === undefined ? item.key : id
    if (tasks[key] !== undefined || scheduleTaskKeyForId(tasks, key) !== undefined) {
      let suffix = 2
      let candidate = `${id}-restored`
      while (tasks[candidate] !== undefined || scheduleTaskKeyForId(tasks, candidate) !== undefined) {
        candidate = `${id}-restored-${suffix}`
        suffix += 1
      }
      key = candidate
    }
    tasks[key] = entry
    restored += 1
  }
  if (restored === 0) return 0
  await mkdir(dirname(file), { recursive: true })
  await writeFileAtomic(file, jsonText(store))
  return restored
}

/**
 * Сравнить стор задач со снимком и вернуть потерянные активные задачи.
 *
 * `undefined` — снимка нет (файла задач не было), сравнивать нечего.
 * Иначе `{before, after, lostActive, lostTotal, restored, backup, warnings}`:
 * `before`/`after` — `{total, active}` до применения и после защиты (для строки
 * статуса «задачи: до N (активных A) → после M (активных B)»), `lostActive` —
 * сколько активных потеряно по id, `restored` — сколько удалось вернуть.
 */
export async function protectScheduleTasks({ home, snapshot }) {
  if (!isPlainObject(snapshot) || snapshot.found !== true) return undefined
  const warnings = [...(snapshot.warnings ?? [])]
  if (snapshot.present !== true) {
    // Снимок не прочитан: сравнивать не с чем, но и падать нельзя.
    return { unknown: true, before: snapshot.counts, after: snapshot.counts, lostActive: 0, lostTotal: 0, restored: 0, warnings }
  }
  const after = await readScheduleSnapshot({ home })
  if (after.present !== true && after.found === true) {
    // Файл после применения не разобран: восстановить нельзя, но и падать нельзя.
    warnings.push('восстановление потерянных задач невозможно: schedule.json после применения не разобран')
    return { unknown: true, before: snapshot.counts, after: { total: 0, active: 0 }, lostActive: 0, lostTotal: 0, restored: 0, warnings }
  }
  const beforeById = scheduleTasksById(snapshot.tasks)
  const afterById = scheduleTasksById(after.tasks)
  const lost = []
  let lostTotal = 0
  for (const [id, item] of beforeById) {
    if (afterById.has(id)) continue
    lostTotal += 1
    if (isActiveScheduleTask(item.entry)) lost.push({ id, key: item.key, entry: item.entry })
  }
  // Намеренные удаления (список удалений задач): такие задачи не «потеряны»,
  // а удалены пользователем — защита не должна их воскрешать.
  let taskLedger = { version: 1, known: {}, deleted: {}, updatedAt: '' }
  try {
    taskLedger = await readTaskLedger(home)
  } catch {
    taskLedger = { version: 1, known: {}, deleted: {}, updatedAt: '' }
  }
  const intentional = []
  const restorable = []
  for (const item of lost) {
    const kept = filterDeletedTasks({ [item.id]: item.entry }, taskLedger)
    if (Object.keys(kept).length === 0) intentional.push(item)
    else restorable.push(item)
  }
  const protection = {
    before: snapshot.counts,
    after: after.counts,
    lostActive: restorable.length,
    lostTotal,
    intentionalDeletions: intentional.length,
    restored: 0,
    warnings,
  }
  const activeDropped = after.counts.active < snapshot.counts.active
  if (lostTotal === 0) {
    if (activeDropped) {
      warnings.push(`активных задач стало меньше после применения профиля: ${snapshot.counts.active} → ${after.counts.active} (ни одна не потеряна по id — возможно, задачи завершены в зеркале)`)
    }
    return protection
  }
  if (lost.length === 0) {
    warnings.push(`задач автоматизации стало меньше после применения профиля: ${snapshot.counts.total} → ${after.counts.total}; активные задачи не потеряны`)
    return protection
  }
  if (restorable.length === 0) {
    warnings.push(`активных задач удалено намеренно: ${intentional.length} — не восстанавливаем (есть в списке удалений)`)
    return protection
  }
  // Бэкап «до применения»: снимок содержит задачи, которые сейчас теряются.
  try {
    protection.backup = await backupScheduleSnapshot(snapshot)
  } catch (error) {
    warnings.push(`бэкап задач перед восстановлением не создан: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    protection.restored = await restoreLostScheduleTasks({ home, raw: after.raw, lost: restorable })
  } catch (error) {
    warnings.push(`потерянные активные задачи не восстановлены: ${error instanceof Error ? error.message : String(error)}`)
  }
  const backupNote = protection.backup === undefined ? '' : `, бэкап ${basename(protection.backup)}`
  if (intentional.length > 0) {
    warnings.push(`активных задач удалено намеренно: ${intentional.length} — не восстановлены (есть в списке удалений)`)
  }
  if (protection.restored < restorable.length) {
    warnings.push(`потеряно активных задач: ${restorable.length}, восстановлено: ${protection.restored} — проверьте задачи вручную${backupNote}`)
  } else {
    warnings.push(`при применении профиля потеряно активных задач: ${restorable.length} — восстановлено из снимка${backupNote}`)
  }
  if (lostTotal > lost.length) {
    warnings.push(`вместе с активными потеряно завершённых задач: ${lostTotal - lost.length} (ended не восстанавливаются)`)
  }
  const final = await readScheduleSnapshot({ home })
  if (final.present) protection.after = final.counts
  return protection
}

/**
 * Человекочитаемая строка защиты для статуса: «задачи: до N (активных A) →
 * после M (активных B)». Пустая строка — защиты в итоге применения не было
 * (или снимок стора не прочитан).
 */
export function formatScheduleProtection(protection) {
  if (!isPlainObject(protection) || protection.unknown === true) return ''
  if (!isPlainObject(protection.before) || !isPlainObject(protection.after)) return ''
  const before = protection.before
  const after = protection.after
  const lost = Number(protection.lostActive ?? 0) || 0
  const restored = Number(protection.restored ?? 0) || 0
  const suffix = lost > 0 ? `; потеряно активных ${lost}, восстановлено ${restored}` : ''
  return `задачи: до ${before.total ?? 0} (активных ${before.active ?? 0}) → после ${after.total ?? 0} (активных ${after.active ?? 0})${suffix}`
}

// --- «Входящие» (dsh-inbox/state.json) --------------------------------------

/**
 * Белый список полей `dsh-inbox/state.json`: настройки и доверенные чаты.
 * Машинные поля (deviceId, offset/lastUpdateId, queue, messages, текущая
 * сессия, состояние меню и профиля бота) не переносятся.
 */
export const INBOX_SETTING_KEYS = [
  'enabled',
  'allowedChatIds',
  'allowedUserIds',
  'ownerUserId',
  'ownerChatId',
  'security',
  'botUsername',
]

function normalizeIdList(value) {
  if (!Array.isArray(value)) return []
  const result = []
  for (const item of value) {
    const id = typeof item === 'number' ? String(item) : typeof item === 'string' ? item.trim() : ''
    if (id === '' || result.includes(id)) continue
    result.push(id)
  }
  return result
}

/**
 * Настройки «Входящих» в переносимом виде.
 * `keys` — белый список из объявления dsh-inbox (fallback — встроенный).
 */
export function portableInboxSettings(raw, neutralizer, keys = INBOX_SETTING_KEYS) {
  if (!isPlainObject(raw)) return {}
  const activeKeys = Array.isArray(keys) && keys.length > 0 ? keys : INBOX_SETTING_KEYS
  const settings = {}
  for (const key of activeKeys) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue
    if (key === 'allowedChatIds' || key === 'allowedUserIds') {
      settings[key] = normalizeIdList(raw[key])
      continue
    }
    if (key === 'security') {
      settings[key] = { groupsEnabled: raw.security?.groupsEnabled === true }
      continue
    }
    if (key === 'enabled') {
      settings[key] = raw.enabled === true
      continue
    }
    const value = sanitizeValue(raw[key], { neutralizer })
    if (value !== undefined) settings[key] = value
  }
  return settings
}

export async function readLocalInbox({ home, neutralizer, keys }) {
  const file = join(home, INBOX_STORE)
  const empty = { found: false, file, settings: {}, warnings: [] }
  if (!existsSync(file)) return empty
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'))
    return { found: true, file, settings: portableInboxSettings(raw, neutralizer, keys), warnings: [] }
  } catch (error) {
    return { ...empty, found: true, warnings: [`«Входящие» не прочитаны: ${error instanceof Error ? error.message : String(error)}`] }
  }
}

export async function readInboxMirror(repoDir, keys) {
  const file = join(repoDir, PROFILE_INBOX_FILE)
  const empty = { present: false, settings: {}, warnings: [] }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return { present: true, settings: portableInboxSettings(parsed?.settings, undefined, keys), warnings: [] }
  } catch (error) {
    return { ...empty, warnings: [`profile/inbox-settings.json не разобран: ${error instanceof Error ? error.message : String(error)}`] }
  }
}

export async function writeInboxMirror(repoDir, settings) {
  await mkdir(join(repoDir, PROFILE_DIR), { recursive: true })
  const value = { version: 1, settings: isPlainObject(settings) ? settings : {} }
  await writeFileAtomic(join(repoDir, PROFILE_INBOX_FILE), jsonText(value))
  return { written: Object.keys(value.settings).length }
}

/**
 * Применить настройки «Входящих»: меняются только поля белого списка,
 * deviceId/queue/offset/messages и прочие машинные поля локального файла
 * остаются как были.
 */
export async function applyInboxMirror({ home, settings, neutralizer, keys }) {
  const file = join(home, INBOX_STORE)
  if (!existsSync(file)) return { ok: true, changed: 0, created: false }
  let raw
  try {
    raw = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return { ok: false, changed: 0, warning: 'локальный state.json «Входящих» не разобран, приём пропущен' }
  }
  if (!isPlainObject(raw)) return { ok: false, changed: 0, warning: 'локальный state.json «Входящих» имеет неожиданный формат, приём пропущен' }
  const next = { ...raw }
  const remote = portableInboxSettings(settings, neutralizer, keys)
  const activeKeys = Array.isArray(keys) && keys.length > 0 ? keys : INBOX_SETTING_KEYS
  let changed = 0
  for (const key of activeKeys) {
    if (Object.prototype.hasOwnProperty.call(remote, key)) {
      if (JSON.stringify(next[key]) !== JSON.stringify(remote[key])) {
        next[key] = remote[key]
        changed += 1
      }
    } else if (Object.prototype.hasOwnProperty.call(next, key)) {
      delete next[key]
      changed += 1
    }
  }
  if (changed === 0) return { ok: true, changed: 0, created: false }
  const backup = await backupBeforeSync(file)
  await writeFileAtomic(file, jsonText(next))
  return { ok: true, changed, created: false, backup }
}

// --- manifest.json в зеркале -----------------------------------------------

function manifestRelPath(root, full) {
  const prefix = root.endsWith('\\') || root.endsWith('/') ? root : `${root}${process.platform === 'win32' ? '\\' : '/'}`
  return `${PROFILE_DIR}/${full.slice(prefix.length).replace(/\\/g, '/')}`
}

async function listMirrorProfileFiles(repoDir) {
  const root = join(repoDir, PROFILE_DIR)
  if (!existsSync(root)) return []
  const found = []
  const walk = async (dir) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (!entry.isFile()) continue
      if (entry.name.includes(PROFILE_BACKUP_SUFFIX) || entry.name.endsWith('.tmp')) continue
      const rel = manifestRelPath(root, full)
      if (rel === PROFILE_MANIFEST_FILE || rel === PROFILE_CONFLICTS_FILE) continue
      found.push({ full, rel })
    }
  }
  await walk(root)
  found.sort((left, right) => left.rel.localeCompare(right.rel))
  return found
}

/** Описать каждый файл профиля в зеркале: sha256 содержимого и размер. */
export async function buildProfileManifest(repoDir, { device = '', updatedAt } = {}) {
  const files = {}
  for (const item of await listMirrorProfileFiles(repoDir)) {
    const bytes = await readFile(item.full)
    const canonical = crlfToLf(bytes)
    files[item.rel] = { sha256: sha256(canonical), bytes: canonical.length }
  }
  return {
    version: 1,
    device: typeof device === 'string' ? device : '',
    updatedAt: typeof updatedAt === 'string' && updatedAt !== '' ? updatedAt : new Date().toISOString(),
    files,
  }
}

/** Записать profile/manifest.json — по нему видно, что и когда приехало. */
export async function writeProfileManifest(repoDir, options = {}) {
  let manifest = await buildProfileManifest(repoDir, options)
  if (typeof options.home === 'string' && options.home !== '' && typeof options.device === 'string' && options.device !== '') {
    manifest = await signProfileManifest(manifest, { home: options.home, device: options.device })
  }
  await mkdir(join(repoDir, PROFILE_DIR), { recursive: true })
  await writeFileAtomic(join(repoDir, PROFILE_MANIFEST_FILE), jsonText(manifest))
  return manifest
}

export async function readProfileManifest(repoDir) {
  const file = join(repoDir, PROFILE_MANIFEST_FILE)
  const empty = { present: false, version: 1, device: '', updatedAt: '', files: {}, signature: '', warnings: [] }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const files = {}
    for (const [rel, value] of Object.entries(isPlainObject(parsed?.files) ? parsed.files : {})) {
      if (!isPlainObject(value)) continue
      files[rel] = {
        sha256: typeof value.sha256 === 'string' ? value.sha256 : '',
        bytes: Number.isFinite(value.bytes) ? value.bytes : 0,
      }
    }
    return {
      present: true,
      version: Number.isFinite(parsed?.version) ? parsed.version : 1,
      device: typeof parsed?.device === 'string' ? parsed.device : '',
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : '',
      files,
      signer: isPlainObject(parsed?.signer)
        ? {
            device: typeof parsed.signer.device === 'string' ? parsed.signer.device : '',
            publicKey: typeof parsed.signer.publicKey === 'string' ? parsed.signer.publicKey : '',
          }
        : undefined,
      signature: typeof parsed?.signature === 'string' ? parsed.signature : '',
      warnings: [],
    }
  } catch (error) {
    return { ...empty, warnings: [`profile/manifest.json не разобран: ${error instanceof Error ? error.message : String(error)}`] }
  }
}

function manifestBytes(manifest, file) {
  const entry = isPlainObject(manifest?.files) ? manifest.files[file] : undefined
  return isPlainObject(entry) && Number.isFinite(entry.bytes) ? entry.bytes : undefined
}

// --- «нужно ли что-то применять» для единиц с частичным слиянием ------------

/**
 * Частичные единицы (патч, настройки, плагины) не всегда становятся побайтно
 * равны зеркалу: локальные безопасные записи и неизвестные ключи остаются.
 * Поэтому «применять ли» решаем по вложенности: есть ли в зеркале значение,
 * которого нет локально. Так план не появляется повторно из-за локальных
 * дополнений.
 */
export function needsPatchMerge(localEntries, remoteEntries) {
  const local = new Map((Array.isArray(localEntries) ? localEntries : []).map(entry => [entry?.id, entry?.config ?? {}]))
  for (const entry of Array.isArray(remoteEntries) ? remoteEntries : []) {
    if (!isPlainObject(entry)) continue
    const spec = SAFE_PATCH_ENTRIES[entry.id]
    if (spec === undefined) continue
    const current = local.get(entry.id)
    if (!isPlainObject(current)) return true
    for (const key of spec.keys) {
      if (!Object.prototype.hasOwnProperty.call(entry.config ?? {}, key)) continue
      if (JSON.stringify(current[key]) !== JSON.stringify(entry.config[key])) return true
    }
  }
  return false
}

export function needsSettingsMerge(localValue, remoteValue) {
  for (const [key, value] of Object.entries(isPlainObject(remoteValue) ? remoteValue : {})) {
    if (JSON.stringify(isPlainObject(localValue) ? localValue[key] : undefined) !== JSON.stringify(value)) return true
  }
  return false
}

export function needsBundlesMerge(localBundles, remoteBundles, profileDir) {
  const known = new Set(Array.isArray(localBundles) ? localBundles : [])
  for (const name of Array.isArray(remoteBundles) ? remoteBundles : []) {
    if (known.has(name)) continue
    if (profileDir === undefined || isInstalledInProfile(profileDir, name)) return true
  }
  return false
}

// --- план приёма, применение и журнал применения ---------------------------

/**
 * Сверить содержимое profile/ с подписанным манифестом: каждый файл должен
 * быть перечислен, иметь тот же размер и SHA-256, а лишних файлов быть не должно.
 */
async function verifySignedProfileFiles(repoDir, manifest) {
  const listed = await listMirrorProfileFiles(repoDir)
  const actual = new Map(listed.map(item => [item.rel, item.full]))
  const expected = manifest?.files !== null && typeof manifest?.files === 'object' ? manifest.files : {}
  for (const [rel, entry] of Object.entries(expected)) {
    const full = actual.get(rel)
    if (full === undefined) {
      return { ok: false, code: 'profile/manifest-mismatch', message: `подписанный манифест перечисляет отсутствующий файл ${rel} — приём остановлен` }
    }
    actual.delete(rel)
    if (entry === null || typeof entry !== 'object') {
      return { ok: false, code: 'profile/manifest-mismatch', message: `в подписанном манифесте некорректная запись ${rel} — приём остановлен` }
    }
    let bytes
    try { bytes = await readFile(full) } catch {
      return { ok: false, code: 'profile/manifest-mismatch', message: `не удалось прочитать ${rel} для проверки подписи — приём остановлен` }
    }
    if (!profileFileMatches(bytes, entry)) {
      return { ok: false, code: 'profile/manifest-mismatch', message: `файл ${rel} не совпадает с подписанным манифестом (размер или SHA-256) — приём остановлен` }
    }
  }
  if (actual.size > 0) {
    const extra = [...actual.keys()].slice(0, 5).join(', ')
    return { ok: false, code: 'profile/manifest-mismatch', message: `в зеркале есть файлы вне подписанного манифеста: ${extra} — приём остановлен` }
  }
  return { ok: true }
}

/** План приёма: что, откуда и когда приехало; конфликты не применяются. */
export async function planProfilePull({ home, config, repoDir, neutralizer }) {
  const ne = neutralizer ?? createNeutralizer({ home: homedir(), dshHome: home })
  const mirror = await readProfileMirror(repoDir, resolveProfileDir(home, config))
  const authenticity = await verifyProfileAuthenticity({ home, manifest: mirror.manifest })
  const plan = {
    version: 1,
    at: new Date().toISOString(),
    repoDir: typeof repoDir === 'string' ? repoDir : '',
    profileDir: undefined,
    mirrorPresent: mirror.present,
    source: {
      device: mirror.manifest?.device ?? '',
      updatedAt: mirror.manifest?.updatedAt ?? '',
      version: mirror.manifest?.version ?? 1,
    },
    entries: [],
    conflicts: [],
    warnings: [...mirror.warnings],
    manifest: {
      present: mirror.manifest?.present === true,
      files: Object.keys(mirror.manifest?.files ?? {}).length,
    },
    authenticity: {
      ok: authenticity.ok,
      mode: authenticity.mode,
      ...(authenticity.signer !== undefined ? { signer: authenticity.signer } : {}),
      ...(authenticity.fingerprint !== undefined ? { fingerprint: authenticity.fingerprint } : {}),
      ...(authenticity.code !== undefined ? { code: authenticity.code } : {}),
      ...(authenticity.message !== undefined ? { message: authenticity.message } : {}),
    },
  }
  if (authenticity.warning !== undefined) plan.warnings.push(authenticity.warning)
  if (authenticity.ok !== true) {
    plan.warnings.push(authenticity.message)
    return plan
  }
  if (authenticity.mode === 'verified' || authenticity.mode === 'pinned-new') {
    const filesCheck = await verifySignedProfileFiles(repoDir, mirror.manifest)
    if (filesCheck.ok !== true) {
      plan.authenticity = { ...plan.authenticity, ok: false, code: filesCheck.code, message: filesCheck.message }
      plan.warnings.push(filesCheck.message)
      return plan
    }
  }
  if (!mirror.present) return plan
  const snapshot = await readProfileSnapshot({ home, config, neutralizer: ne })
  plan.profileDir = snapshot.profileDir
  plan.warnings.push(...snapshot.warnings)
  if (snapshot.profileDir === undefined) return plan
  const declared = await resolvePluginSettings(snapshot.profileDir)
  const base = await readBase(home)
  const localHashes = profileHashes(snapshot)
  const remoteHashes = mirrorHashes(mirror)
  const pushLegacy = (file, kind, needed, extra = {}) => {
    const remoteHash = remoteHashes[file]
    if (remoteHash === undefined) return
    const localHash = localHashes[file]
    const decision = decideSync({ baseHash: base.entries[file], localHash, remoteHash })
    // Конфликт важен только если действительно есть что применять: локальные
    // дополнения (безопасные записи, неизвестные ключи) не конфликт.
    // byId/byKey не конфликтуют при встречной правке: слияние сохраняет
    // локальные записи и добавляет чужие. Конфликт остаётся для replace —
    // там приходящая копия действительно заменила бы локальную.
    const mergeKeepsLocal = extra.merge === 'byId' || extra.merge === 'byKey'
    const conflict = needed === true && decision.conflict && !mergeKeepsLocal
    if (conflict) {
      plan.conflicts.push({ file, reason: decision.reason, resolution: 'локальная копия сохранена' })
    }
    plan.entries.push({
      file,
      kind,
      ...extra,
      action: needed !== true ? 'skip' : conflict ? 'conflict' : 'apply',
      localHash,
      remoteHash,
      reason: conflict ? decision.reason : needed === true ? 'в зеркале есть изменения' : 'совпадает',
      bytes: manifestBytes(mirror.manifest, file),
    })
  }
  if (mirror.patch.present) pushLegacy(PROFILE_PATCH_FILE, 'patch', needsPatchMerge(snapshot.patch.entries, mirror.patch.entries))
  if (mirror.bundles.present) {
    const localBundles = snapshot.bundles.bundles ?? []
    for (const name of mirror.bundles.bundles) {
      if (localBundles.includes(name)) continue
      if (isInstalledInProfile(snapshot.profileDir, name)) continue
      plan.warnings.push(`плагин ${name}: не установлен в этом профиле`)
    }
    pushLegacy(PROFILE_BUNDLES_FILE, 'bundles', needsBundlesMerge(localBundles, mirror.bundles.bundles, snapshot.profileDir))
  }
  for (const plugin of Object.keys(mirror.settings)) {
    // Браузерные настройки (dsh-polish.enabled) host не пишет локально: их
    // приносит и забирает клиент очередью. Состав панели (panelVisibility) —
    // свойство устройства, он вычищен ещё при чтении зеркала и в план не
    // попадает (readSettingsMirror + PANEL_LOCAL_ONLY_NOTICE в warnings).
    if (declared.byPlugin.get(plugin)?.kind === 'browser') continue
    pushLegacy(
      settingsRelPath(plugin),
      'settings',
      needsSettingsMerge(snapshot.settings.settings[plugin], mirror.settings[plugin]),
      { plugin },
    )
  }
  // Данные плагинов по объявлению dsh.profile.files: локально объявленные файлы
  // сравниваем с зеркалом по стратегии слияния; файлы зеркала без объявления
  // пропускаем с объяснением — данные чужого плагина не пишем.
  const declaredFiles = snapshot.files?.entries ?? {}
  const localFileRels = new Set(Object.keys(declaredFiles))
  const declaredFileSpecs = new Map((declared.files ?? []).map(spec => [declaredFileRelPath(spec.path), spec]))
  const plannedFileRels = new Set(localFileRels)
  for (const [rel, entry] of Object.entries(declaredFiles)) {
    const remoteValue = mirror.files?.files?.[rel]
    if (remoteValue === undefined) continue
    const merged = mergeDeclaredFile(entry.value, remoteValue, entry, 'right')
    const needed = stableStringify(merged) !== stableStringify(entry.value)
    pushLegacy(rel, 'file', needed, {
      plugin: entry.plugin,
      path: entry.path,
      merge: entry.merge,
      limit: entry.limit,
      ...(entry.autoApply === true ? { autoApply: true } : {}),
    })
  }
  // Файл объявлен установленным плагином, но локально ещё не создан (новое
  // устройство, первый запуск плагина): это не «чужой файл». Берём объявление
  // из манифеста и принимаем данные зеркала — иначе autoApply-навык памяти не
  // приедет без ручного копирования.
  for (const [rel, remoteValue] of Object.entries(mirror.files?.files ?? {})) {
    if (plannedFileRels.has(rel)) continue
    const spec = declaredFileSpecs.get(rel)
    if (spec === undefined) continue
    // Файл на диске есть, но не прочитан (например, оборванный JSON): не
    // выдаём его за отсутствующий и не затираем данные зеркалом.
    if (existsSync(join(home, ...spec.path.split('/')))) continue
    plannedFileRels.add(rel)
    const merged = mergeDeclaredFile(undefined, remoteValue, spec, 'right')
    const needed = stableStringify(merged) !== stableStringify(undefined)
    pushLegacy(rel, 'file', needed, {
      plugin: spec.plugin,
      path: spec.path,
      merge: spec.merge,
      limit: spec.limit,
      ...(spec.autoApply === true ? { autoApply: true } : {}),
    })
  }
  for (const rel of Object.keys(mirror.files?.files ?? {})) {
    if (plannedFileRels.has(rel)) continue
    if (declaredFileSpecs.has(rel)) {
      plan.warnings.push(`файл ${rel} есть в зеркале, но локальная копия не прочитана — пропущен`)
      plan.entries.push({
        file: rel,
        kind: 'file',
        action: 'skip',
        localHash: localHashes[rel],
        remoteHash: remoteHashes[rel],
        reason: 'локальная копия не прочитана',
        bytes: manifestBytes(mirror.manifest, rel),
      })
      continue
    }
    plan.warnings.push(`файл ${rel} есть в зеркале, но не объявлен установленными плагинами — пропущен`)
    plan.entries.push({
      file: rel,
      kind: 'file',
      action: 'skip',
      localHash: undefined,
      remoteHash: remoteHashes[rel],
      reason: 'нет объявления dsh.profile.files в этом профиле',
      bytes: manifestBytes(mirror.manifest, rel),
    })
  }
  const covered = new Set(Array.isArray(snapshot.legacyCoverage) ? snapshot.legacyCoverage : [])
  if (mirror.inbox.present && !covered.has('inbox')) {
    if (snapshot.extras?.inbox?.found === true) {
      pushLegacy(PROFILE_INBOX_FILE, 'inbox', needsSettingsMerge(snapshot.extras.inbox.settings, mirror.inbox.settings))
    } else {
      plan.warnings.push('настройки «Входящих» не применены: локальный state.json не найден (плагин «Входящие» не установлен)')
      plan.entries.push({
        file: PROFILE_INBOX_FILE,
        kind: 'inbox',
        action: 'skip',
        localHash: localHashes[PROFILE_INBOX_FILE],
        remoteHash: remoteHashes[PROFILE_INBOX_FILE],
        reason: 'локальный файл «Входящих» не найден',
        bytes: manifestBytes(mirror.manifest, PROFILE_INBOX_FILE),
      })
    }
  }
  const extras = snapshot.extras ?? emptyExtras()
  if (mirror.expenses.present && !covered.has('expenses')) {
    const needed = needsExpenseMerge(extras.expenses?.sessions ?? {}, mirror.expenses.sessions)
    plan.entries.push({
      file: PROFILE_EXPENSES_FILE,
      kind: 'expenses',
      action: needed ? 'apply' : 'skip',
      localHash: localHashes[PROFILE_EXPENSES_FILE],
      remoteHash: remoteHashes[PROFILE_EXPENSES_FILE],
      reason: needed ? 'в зеркале есть записи новее или которых нет локально' : 'совпадает',
      bytes: manifestBytes(mirror.manifest, PROFILE_EXPENSES_FILE),
    })
  }
  if (scheduleSyncEnabled(config) && mirror.schedule.present && !covered.has('schedule')) {
    const needed = needsScheduleMerge(extras.schedule?.tasks ?? {}, mirror.schedule.tasks)
    plan.entries.push({
      file: PROFILE_SCHEDULE_FILE,
      kind: 'schedule',
      action: needed ? 'apply' : 'skip',
      localHash: localHashes[PROFILE_SCHEDULE_FILE],
      remoteHash: remoteHashes[PROFILE_SCHEDULE_FILE],
      reason: needed ? 'в зеркале есть задачи новее или которых нет локально' : 'совпадает',
      bytes: manifestBytes(mirror.manifest, PROFILE_SCHEDULE_FILE),
    })
  }
  if (mirror.topups.present && !covered.has('topups')) {
    const needed = needsTopupsMerge(extras.topups?.topups ?? [], mirror.topups.topups)
    plan.entries.push({
      file: PROFILE_TOPUPS_FILE,
      kind: 'topups',
      action: needed ? 'apply' : 'skip',
      localHash: localHashes[PROFILE_TOPUPS_FILE],
      remoteHash: remoteHashes[PROFILE_TOPUPS_FILE],
      reason: needed ? 'в зеркале есть пополнения или курсы новее' : 'совпадает',
      bytes: manifestBytes(mirror.manifest, PROFILE_TOPUPS_FILE),
    })
  }
  return plan
}

/** Краткая сводка плана для панели. */
export function summarizePlan(plan) {
  const entries = (plan?.entries ?? []).map(entry => ({
    file: entry.file,
    kind: entry.kind ?? '',
    ...(entry.plugin !== undefined ? { plugin: entry.plugin } : {}),
    ...(entry.kind === 'file' && entry.path !== undefined ? { path: entry.path } : {}),
    ...(entry.kind === 'file' && entry.merge !== undefined ? { merge: entry.merge } : {}),
    action: entry.action,
    bytes: entry.bytes,
    reason: entry.reason ?? '',
  }))
  return {
    present: entries.length > 0,
    at: plan?.at ?? '',
    repoDir: plan?.repoDir ?? '',
    source: plan?.source ?? { device: '', updatedAt: '' },
    entries,
    files: entries.filter(entry => entry.action === 'apply').length,
    conflictCount: entries.filter(entry => entry.action === 'conflict').length,
    conflicts: plan?.conflicts ?? [],
    manifest: plan?.manifest ?? { present: false, files: 0 },
  }
}

function planFilePath(home) {
  return join(home, 'dsh-sync', PROFILE_PLAN_FILE)
}

function applyFilePath(home) {
  return join(home, 'dsh-sync', PROFILE_APPLY_FILE)
}

/** Сохранить отложенный план рядом с локальным состоянием синхронизации. */
export async function writeProfilePlan(home, plan) {
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  const value = {
    version: 1,
    at: plan.at ?? new Date().toISOString(),
    repoDir: plan.repoDir ?? '',
    source: plan.source ?? { device: '', updatedAt: '' },
    manifest: plan.manifest ?? { present: false, files: 0 },
    entries: (plan.entries ?? []).map(entry => ({
      file: entry.file,
      kind: entry.kind,
      ...(entry.plugin !== undefined ? { plugin: entry.plugin } : {}),
      // Объявленный файл хранит путь, стратегию и лимит: по ним видно, что
      // именно и как будет слито, и план остаётся самодостаточным.
      ...(entry.kind === 'file' && entry.path !== undefined ? { path: entry.path } : {}),
      ...(entry.kind === 'file' && entry.merge !== undefined ? { merge: entry.merge } : {}),
      ...(entry.kind === 'file' && entry.limit !== undefined ? { limit: entry.limit } : {}),
      action: entry.action,
      localHash: entry.localHash,
      remoteHash: entry.remoteHash,
      bytes: entry.bytes,
    })),
    conflicts: plan.conflicts ?? [],
    warnings: (plan.warnings ?? []).slice(0, 20),
  }
  await writeFileAtomic(planFilePath(home), jsonText(value))
  return value
}

export async function readProfilePlan(home) {
  const file = planFilePath(home)
  const empty = { present: false, version: 1, at: '', repoDir: '', source: { device: '', updatedAt: '' }, manifest: { present: false, files: 0 }, entries: [], conflicts: [], warnings: [] }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return {
      present: true,
      version: Number.isFinite(parsed?.version) ? parsed.version : 1,
      at: typeof parsed?.at === 'string' ? parsed.at : '',
      repoDir: typeof parsed?.repoDir === 'string' ? parsed.repoDir : '',
      source: isPlainObject(parsed?.source) ? parsed.source : { device: '', updatedAt: '' },
      manifest: isPlainObject(parsed?.manifest) ? parsed.manifest : { present: false, files: 0 },
      entries: Array.isArray(parsed?.entries) ? parsed.entries.filter(entry => isPlainObject(entry) && typeof entry.file === 'string') : [],
      conflicts: Array.isArray(parsed?.conflicts) ? parsed.conflicts : [],
      warnings: Array.isArray(parsed?.warnings) ? parsed.warnings : [],
    }
  } catch {
    return empty
  }
}

/** Убрать отложенный план; возвращает true, если файл был. */
export async function clearProfilePlan(home) {
  const file = planFilePath(home)
  if (!existsSync(file)) return false
  await rm(file, { force: true }).catch(() => {})
  return true
}

/**
 * Нормализовать итог защиты задач для записи/статуса: только известные поля,
 * числовые счётчики и предупреждения. Неизвестная структура не ломает карточку.
 */
export function normalizeScheduleProtection(value) {
  if (!isPlainObject(value)) return undefined
  const counts = raw => ({ total: Number(raw?.total ?? 0) || 0, active: Number(raw?.active ?? 0) || 0 })
  const normalized = {
    before: counts(value.before),
    after: counts(value.after),
    lostActive: Number(value.lostActive ?? 0) || 0,
    lostTotal: Number(value.lostTotal ?? 0) || 0,
    restored: Number(value.restored ?? 0) || 0,
    warnings: Array.isArray(value.warnings) ? value.warnings.filter(text => typeof text === 'string' && text !== '') : [],
  }
  if (typeof value.backup === 'string' && value.backup !== '') normalized.backup = value.backup
  if (value.unknown === true) normalized.unknown = true
  return normalized
}

/** Записать итог применения — карточка «Профиль» показывает его в журнале. */
export async function writeProfileApplyRecord(home, record) {
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  const scheduleProtection = normalizeScheduleProtection(record.scheduleProtection)
  const value = {
    version: 1,
    at: new Date().toISOString(),
    mode: record.mode ?? 'manual',
    applied: record.applied ?? 0,
    conflicts: record.conflicts ?? 0,
    files: Array.isArray(record.files) ? record.files : [],
    device: typeof record.device === 'string' ? record.device : '',
    ...(scheduleProtection !== undefined ? { scheduleProtection } : {}),
  }
  await writeFileAtomic(applyFilePath(home), jsonText(value))
  return value
}

export async function readProfileApplyRecord(home) {
  const file = applyFilePath(home)
  if (!existsSync(file)) return { present: false }
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const scheduleProtection = normalizeScheduleProtection(parsed?.scheduleProtection)
    return {
      present: true,
      at: typeof parsed?.at === 'string' ? parsed.at : '',
      mode: typeof parsed?.mode === 'string' ? parsed.mode : 'manual',
      applied: Number.isFinite(parsed?.applied) ? parsed.applied : 0,
      conflicts: Number.isFinite(parsed?.conflicts) ? parsed.conflicts : 0,
      files: Array.isArray(parsed?.files) ? parsed.files : [],
      device: typeof parsed?.device === 'string' ? parsed.device : '',
      ...(scheduleProtection !== undefined ? { scheduleProtection } : {}),
    }
  } catch {
    return { present: false }
  }
}

/** Применить одну единицу плана к локальному профилю. */
async function applyPlanEntry({ home, profileDir, entry, mirror, neutralizer, declared }) {
  if (entry.kind === 'patch') {
    const result = await applyPatchMirror(profileDir, mirror.patch.entries, neutralizer)
    if (result.ok === false) return { ok: false, warning: result.warning }
    return { ok: true, detail: { file: entry.file, kind: 'patch', changed: result.changed ?? 0, backup: result.backup } }
  }
  if (entry.kind === 'bundles') {
    const result = await applyBundlesMirror(profileDir, mirror.bundles.bundles)
    if (result.ok === false) return { ok: false, warning: result.warning }
    return {
      ok: true,
      detail: { file: entry.file, kind: 'bundles', added: result.added.length },
      warnings: result.skipped.map(item => `плагин ${item.name}: ${item.reason}`),
    }
  }
  if (entry.kind === 'settings') {
    const plugin = entry.plugin
    const value = isPlainObject(mirror.settings) ? mirror.settings[plugin] : undefined
    if (!isPlainObject(value)) return { ok: false, warning: `настройки ${plugin} пропали из зеркала` }
    const pendingBrowser = (await readPendingBrowserSettings(home)).settings
    const result = await applyPluginSettings({ home, settings: { [plugin]: value }, browserPending: pendingBrowser, byPlugin: declared?.byPlugin })
    if (result.skipped.length > 0) {
      return { ok: false, warning: `настройки ${plugin} не записаны: ${result.skipped[0].reason}` }
    }
    return { ok: true, detail: { file: entry.file, kind: 'settings', plugin }, warnings: result.warnings ?? [] }
  }
  if (entry.kind === 'file') {
    const spec = (declared?.files ?? []).find(item => declaredFileRelPath(item.path) === entry.file)
    if (spec === undefined) {
      return { ok: false, warning: `файл ${entry.file} не объявлен в этом профиле — пропущен` }
    }
    const remoteValue = mirror.files?.files?.[entry.file]
    if (remoteValue === undefined) return { ok: false, warning: `файл ${entry.file} пропал из зеркала` }
    const result = await applyDeclaredFileMirror({ home, spec, remoteValue, neutralizer })
    if (result.ok === false) return { ok: false, warning: result.warning }
    return {
      ok: true,
      detail: { file: entry.file, kind: 'file', plugin: spec.plugin, path: spec.path, changed: result.changed, backup: result.backup },
    }
  }
  if (entry.kind === 'inbox') {
    const result = await applyInboxMirror({ home, settings: mirror.inbox.settings, neutralizer })
    if (result.ok === false) return { ok: false, warning: result.warning }
    return { ok: true, detail: { file: entry.file, kind: 'inbox', changed: result.changed } }
  }
  if (entry.kind === 'expenses') {
    const result = await applyExpensesMirror({ home, sessions: mirror.expenses.sessions, neutralizer })
    return { ok: true, detail: { file: entry.file, kind: 'expenses', changed: result.changed, added: result.added, updated: result.updated, backup: result.backup } }
  }
  if (entry.kind === 'schedule') {
    const applyLedger = mirror.taskLedger ?? { version: 1, known: {}, deleted: {}, updatedAt: '' }
    const tasks = filterDeletedTasks(mirror.schedule.tasks, applyLedger)
    const result = await applyScheduleMirror({ home, tasks, neutralizer })
    await writeTaskLedger(home, rememberTasks(applyLedger, tasks))
    return { ok: true, detail: { file: entry.file, kind: 'schedule', changed: result.changed, added: result.added, updated: result.updated, backup: result.backup } }
  }
  if (entry.kind === 'topups') {
    const result = await applyTopupsMirror({ home, topups: mirror.topups?.topups ?? [] })
    return { ok: true, detail: { file: entry.file, kind: 'topups', changed: result.changed, added: result.added, updated: result.updated, removed: result.removed, backup: result.backup } }
  }
  return { ok: false, warning: `неизвестная единица профиля: ${entry.kind}` }
}

/** Применить набор единиц плана; базис выставляем по локальному состоянию. */
async function applyPlanEntries({ home, config, profileDir, entries, mirror, neutralizer, base }) {
  const applied = []
  const warnings = []
  let baseChanged = false
  // Объявления профиля: определяют вид настройки (file/browser) и общий путь
  // файла; без каталога профиля остаётся встроенный fallback.
  const declared = typeof profileDir === 'string' && profileDir !== '' ? await resolvePluginSettings(profileDir) : undefined
  // Снимок задач планировщика до применения: единица профиля (в т.ч. объявленный
  // файл с merge=replace) может перезаписать storages/schedule.json, а активные
  // задачи терять нельзя. Снимок читается всегда — это один файл.
  const scheduleSnapshot = await readScheduleSnapshot({ home })
  for (const entry of entries) {
    if (entry.action !== 'apply') continue
    let result
    try {
      result = await applyPlanEntry({ home, profileDir, entry, mirror, neutralizer, declared })
    } catch (error) {
      warnings.push(`${entry.file} не применён: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (result.ok === false) {
      if (typeof result.warning === 'string' && result.warning !== '') warnings.push(result.warning)
      continue
    }
    applied.push(result.detail)
    for (const text of result.warnings ?? []) {
      if (typeof text === 'string' && text !== '') warnings.push(text)
    }
  }
  // Защита активных задач: сравнить стор со снимком, вернуть потерянное.
  let scheduleProtection
  try {
    scheduleProtection = await protectScheduleTasks({ home, snapshot: scheduleSnapshot })
    for (const text of scheduleProtection?.warnings ?? []) {
      if (typeof text === 'string' && text !== '') warnings.push(text)
    }
  } catch (error) {
    warnings.push(`защита задач планировщика не выполнена: ${error instanceof Error ? error.message : String(error)}`)
  }
  // После применения перечитываем локальный профиль: базис — это локальное
  // состояние после слияния, а не побайтно зеркало. Локальные дополнения
  // (безопасные записи, неизвестные ключи) остаются и не должны выглядеть
  // конфликтом при следующем приёме.
  if (base !== undefined && applied.length > 0) {
    try {
      const after = await readProfileSnapshot({ home, config, neutralizer })
      const afterHashes = profileHashes(after)
      for (const detail of applied) {
        if (EXTRA_PROFILE_FILES.has(detail.file)) continue
        const hash = afterHashes[detail.file]
        if (hash === undefined) continue
        base.entries[detail.file] = hash
        baseChanged = true
      }
    } catch {
      // базис — вспомогательная структура, приём уже прошёл
    }
  }
  return { applied, warnings, baseChanged, scheduleProtection }
}
