/**
 * dsh-sync — переносимый между устройствами формат сессий.
 *
 * В зеркале каждая сессия лежит с нейтральным абсолютным путём
 * `/dsh-sync/projects/<projectId>`: он считается абсолютным и на Windows
 * (win32.isAbsolute("/x") === true), и на POSIX. На устройстве путь
 * подставляется локальный — тем же приёмом, что и в session-remap.
 */
import { readFile, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir, platform } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createHash } from 'node:crypto'
import { samePath } from './format.mjs'
import { jsonText, writeFileAtomic } from './atomic-write.mjs'
// Алерты синхронизации: пороги и нормализация — в lib/metrics.mjs (там же
// решение «пора предупреждать»). Импорт односторонний: metrics не знает config.
import { ALERTS_DEFAULTS, alertSettings } from './metrics.mjs'
import { GC_DEFAULT_BACKUP_DAYS, GC_DEFAULT_QUARANTINE_DAYS, gcSettings } from './gc.mjs'

export const CONFIG_FILE = 'dsh-sync.json'

/**
 * Версия правил автосинхронизации в конфиге (`autoSync.version`).
 *
 * 2 — автоматический режим включён: приём при старте и отправка при изменениях.
 * Старые конфиги приходят без версии и с `pullOnStart:false`/`pushOnChange:false`
 * — их разово мигрирует `loadConfig` (см. `migrateAutoSync`).
 */
export const AUTO_SYNC_VERSION = 2

/** Значения автосинхронизации по умолчанию (v2: включено всё автоматическое). */
const AUTO_SYNC_DEFAULTS = Object.freeze({
  enabled: true,
  pullOnStart: true,
  pushOnChange: true,
  pushMinIntervalMinutes: 5,
  pullIntervalMinutes: 15,
})

/** Настройки автосинхронизации для нового конфига. */
function defaultAutoSync() {
  return { version: AUTO_SYNC_VERSION, ...AUTO_SYNC_DEFAULTS }
}

/**
 * Разовая миграция автосинхронизации к версии 2.
 *
 * Старые конфиги (без `autoSync.version`) писались до автоматического режима:
 * `enabled: true`, но `pullOnStart: false` и `pushOnChange: false` — то есть
 * синхронизация не запускалась сама. Миграция включает оба автоматических
 * действия и ставит метку версии, чтобы больше не трогать файл.
 *
 * Чистая функция: входной объект не меняется, возвращается новый `config`.
 * При `version === AUTO_SYNC_VERSION` конфиг уважается как есть (в том числе
 * явные `pushOnChange:false`/`enabled:false`, выставленные пользователем).
 *
 * @param {unknown} config конфиг синхронизации (может быть без `autoSync`)
 * @returns {{ config: object, changed: boolean }}
 */
export function migrateAutoSync(config) {
  const source = config !== null && config !== undefined && typeof config === 'object' ? config : {}
  const current = source.autoSync
  const raw = current !== null && current !== undefined && typeof current === 'object' ? current : {}
  if (raw.version === AUTO_SYNC_VERSION) return { config: source, changed: false }

  const interval = (value, fallback) => (Number.isFinite(value) ? value : fallback)
  // Явное выключение автосинхронизации — это предохранитель (например, после
  // инцидента с сессиями), его миграция не имеет права включать обратно.
  const explicitlyDisabled = raw.enabled === false
  const autoSync = {
    ...raw,
    version: AUTO_SYNC_VERSION,
    enabled: explicitlyDisabled ? false : true,
    pullOnStart: explicitlyDisabled ? raw.pullOnStart === true : true,
    pushOnChange: explicitlyDisabled ? raw.pushOnChange === true : true,
    // Интервалы пользователя сохраняем: миграция касается только авто-режима.
    pushMinIntervalMinutes: interval(raw.pushMinIntervalMinutes, AUTO_SYNC_DEFAULTS.pushMinIntervalMinutes),
    pullIntervalMinutes: interval(raw.pullIntervalMinutes, AUTO_SYNC_DEFAULTS.pullIntervalMinutes),
  }
  return { config: { ...source, autoSync }, changed: true }
}

/** Метка времени, безопасная для имени файла бэкапа. */
function backupStamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '-')
}

/** Срок хранения вложений в облаке по умолчанию и верхняя граница (дней). */
export const ATTACHMENTS_RETENTION_DEFAULT_DAYS = 30
export const ATTACHMENTS_RETENTION_MAX_DAYS = 3650

/**
 * Нормализовать «Хранить вложения в облаке (дней)»: целое 0–3650.
 *
 * `0` — не хранить вложения в облаке (локальные копии не трогаются).
 * Пустое или нечисловое значение — сохранённое/дефолтное: поле не должно
 * сбрасывать настройку из-за опечатки. Дробное — усекается, отрицательное — 0.
 *
 * @param {unknown} value значение из конфига или формы
 * @param {number} [fallback] что вернуть для пустого/нечислового значения
 * @returns {number}
 */
export function normalizeAttachmentsRetentionDays(value, fallback = ATTACHMENTS_RETENTION_DEFAULT_DAYS) {
  const base = Number.isFinite(fallback)
    ? Math.min(ATTACHMENTS_RETENTION_MAX_DAYS, Math.max(0, Math.trunc(fallback)))
    : ATTACHMENTS_RETENTION_DEFAULT_DAYS
  if (value === undefined || value === null) return base
  if (typeof value === 'string' && value.trim() === '') return base
  const days = Number(value)
  if (!Number.isFinite(days)) return base
  return Math.min(ATTACHMENTS_RETENTION_MAX_DAYS, Math.max(0, Math.trunc(days)))
}

/**
 * Авто-карантин пустых сессий: через сколько часов сессию без сообщений и без
 * `session/title` убирать в карантин. `0` — не убирать автоматически.
 *
 * Пустая сессия — это только заголовок лога (и максимум одно служебное
 * событие), без названия и без переписки (см. lib/blank.mjs). Такие сессии не
 * отправляются в зеркало; локальную копию через N часов пора убрать в архив.
 */
export const BLANK_QUARANTINE_DEFAULT_HOURS = 24
/** Верхняя граница настройки: год. */
export const BLANK_QUARANTINE_MAX_HOURS = 24 * 365

/**
 * Нормализовать «Убирать пустые сессии через (часов)»: целое 0–8760.
 *
 * `0` — выключено. Пустое или нечисловое значение не сбрасывает сохранённую
 * настройку: возвращается `fallback`. Дробное усекается, отрицательное — 0.
 */
export function normalizeBlankQuarantineHours(value, fallback = BLANK_QUARANTINE_DEFAULT_HOURS) {
  const base = Number.isFinite(Number(fallback))
    ? Math.min(BLANK_QUARANTINE_MAX_HOURS, Math.max(0, Math.trunc(Number(fallback))))
    : BLANK_QUARANTINE_DEFAULT_HOURS
  if (value === undefined || value === null) return base
  if (typeof value === 'string' && value.trim() === '') return base
  const hours = Number(value)
  if (!Number.isFinite(hours)) return base
  return Math.min(BLANK_QUARANTINE_MAX_HOURS, Math.max(0, Math.trunc(hours)))
}

/**
 * Предохранители автоматического удаления сессий по меткам.
 *
 * Инцидент 25.11: после восстановления сессий из архива старое зеркало с
 * метками удаления при первом же pull удалило 18 живых сессий. Поэтому
 * автоудаление по метке ограничено: не больше `maxAutoRemove` независимых
 * удалений за проход, только метки не старше `maxTombstoneAgeDays` дней и
 * только при включённом `autoApply`. Всё, что не прошло предохранитель,
 * удаляется только подтверждённым действием «Применить удаления».
 */
export const DELETIONS_DEFAULTS = Object.freeze({
  autoApply: true,
  maxAutoRemove: 3,
  maxTombstoneAgeDays: 7,
})

/**
 * Нормализовать настройки автоудаления: старый конфиг без `deletions` получает
 * безопасные значения по умолчанию, а не «удалять всё».
 *
 * @param config настройки синхронизации (может быть без `deletions`).
 * @returns {{ autoApply: boolean, maxAutoRemove: number, maxTombstoneAgeDays: number }}
 */
export function deletionsConfig(config) {
  const raw = config?.deletions
  const source = raw !== null && raw !== undefined && typeof raw === 'object' ? raw : {}
  const count = (value, fallback) => (Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback)
  return {
    // Выключено может быть только явным false: `undefined` в старом конфиге
    // означает «работать как раньше», а не «удалять без ограничений».
    autoApply: source.autoApply !== false,
    maxAutoRemove: count(source.maxAutoRemove, DELETIONS_DEFAULTS.maxAutoRemove),
    maxTombstoneAgeDays: count(source.maxTombstoneAgeDays, DELETIONS_DEFAULTS.maxTombstoneAgeDays),
  }
}

export function resolveDshHome(cliHome) {
  if (cliHome) return resolve(cliHome)
  if (process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '') return resolve(process.env.DSH_HOME)
  return join(homedir(), '.dsh')
}

export function defaultConfig(home) {
  return {
    version: 1,
    deviceId: `device-${createHash('sha256').update(`${platform()}-${homedir()}-${Date.now()}`).digest('hex').slice(0, 12)}`,
    backend: 'git',
    repoDir: join(home, 'dsh-sync', 'repo'),
    remote: '',
    branch: 'main',
    attachments: false,
    // Вложения старше N дней не отправляются в облако и удаляются из зеркала.
    // 0 — не хранить вложения в облаке (локальные копии не трогаем).
    attachmentsRetentionDays: ATTACHMENTS_RETENTION_DEFAULT_DAYS,
    // Пустые сессии (только заголовок, без названия и переписки) не уходят в
    // зеркало; через N часов локальная копия убирается в карантин. 0 — не убирать.
    blankQuarantineHours: BLANK_QUARANTINE_DEFAULT_HOURS,
    useExternal: true,
    // Автосинхронизация: v2 — приём при старте и отправка при изменениях.
    autoSync: defaultAutoSync(),
    // Удаления из зеркала: только отдельным подтверждённым действием
    // «Применить удаления» (маршрут /api/dsh-sync/prune). push и pull ничего не
    // удаляют; autoPrune оставлен в конфиге для совместимости и по умолчанию
    // выключен — автоматической очистки зеркала нет.
    sync: { autoPrune: false },
    // Автоудаление локальных копий по меткам другого устройства (pull и
    // «повторно применить метки»). Предохранители — см. DELETIONS_DEFAULTS:
    // при массовой пачке, старой метке или autoApply:false ничего не удаляется,
    // требуется подтверждение «Применить удаления».
    deletions: { ...DELETIONS_DEFAULTS },
    // GC: уборка своих каталогов — старых бэкапов перед pull и локального
    // карантина удалённых. Только по сроку и только вручную (кнопка/CLI
    // `dsh-sync gc --apply`); сессии, зеркало и важные json не трогаются.
    // 0 — не трогать соответствующий каталог; enabled:false выключает уборку.
    gc: {
      enabled: true,
      backupDays: GC_DEFAULT_BACKUP_DAYS,
      quarantineDays: GC_DEFAULT_QUARANTINE_DAYS,
    },
    // Профильный слой: оформление, язык, включённые плагины и их настройки.
    // По умолчанию приём ручной: pull строит план, применяет кнопка «Применить».
    // scheduleSync: false — задачи автоматизации не участвуют в синхронизации
    // вообще (не читаются, не отправляются и не применяются из зеркала).
    profile: { enabled: true, autoApply: false, scheduleSync: true },
    // Привязка сессий к рабочим пространствам.
    workspace: { enabled: true },
    // Правила сессий: autoOwner — новым локальным сессиям автоматически
    // назначать владельца (устройство, создавшее сессию). Начиная с 1.1.63
    // по умолчанию выключено: автоматические ownerDevice блокировали отправку
    // изменений сессий с других устройств (ownerBlocked).
    rules: { autoOwner: false, ownerBlockingMigration: 2 },
    // Алерты наблюдаемости: писать dsh-sync/alerts.json при серии ошибок
    // (errorStreak подряд) или низком success rate за 24 ч. Выключение — явным
    // alerts.enabled: false; порог серии — alerts.errorStreak.
    // alerts.notify (A4): дублировать записанный алерт в общий канал dsh-notify
    // (POST /api/dsh-notify/push). По умолчанию включено; false — только панель.
    alerts: { ...ALERTS_DEFAULTS, notify: true },
    projects: {},
  }
}

/**
 * Прочитать конфиг, подставив безопасные значения для старых/битых полей.
 *
 * Одна миграция: старый `autoSync` (без версии 2) превращается в автоматический
 * режим и один раз записывается на диск — с бэкапом прежнего файла. Дальше
 * `version: 2` в файле, поэтому каждый такт автосинхронизации файл не трогает.
 * Запись здесь необязательна: в read-only контексте (sync_status) вернём
 * мигрированный конфиг в памяти, даже если сохранить его не удалось.
 */
export async function loadConfig(home) {
  const path = join(home, CONFIG_FILE)
  if (!existsSync(path)) {
    const config = defaultConfig(home)
    await saveConfig(home, config).catch(() => {})
    return config
  }

  let raw
  try {
    // BOM в начале файла — не повод считать конфиг битым.
    raw = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    // Битый/нечитаемый JSON: работаем на дефолтах, файл пользователя не трогаем
    // (иначе проекты и адреса молча пропали бы). Копию для разбора кладём рядом —
    // ровно одну, поверх прошлой.
    try {
      await copyFile(path, join(home, `${CONFIG_FILE}.corrupt-last`))
    } catch {
      // не удалось сохранить копию — файл всё равно не перезаписываем
    }
    return defaultConfig(home)
  }
  if (raw === null || typeof raw !== 'object') return defaultConfig(home)

  const config = raw
  config.projects ??= {}
  // 1.1.63: автоназначение владельца выключено по умолчанию. Старые конфиги
  // (в том числе с записанным `autoOwner: true`) один раз мигрируют на false;
  // маркер ownerBlockingMigration не даёт повторно применять миграцию.
  if (config.rules === null || typeof config.rules !== 'object' || Array.isArray(config.rules)) config.rules = {}
  const ownerMigration = config.rules.ownerBlockingMigration !== 2
  if (ownerMigration) {
    config.rules.autoOwner = false
    config.rules.ownerBlockingMigration = 2
  } else if (typeof config.rules.autoOwner !== 'boolean') {
    config.rules.autoOwner = false
  }
  // Конфиг со старой версии не знает про предохранители автоудаления: подставляем
  // их в памяти, чтобы первая же синхронизация не удалила пачку «как раньше».
  config.deletions = deletionsConfig(config)
  // Срок вложений: старый/испорченный конфиг не должен давать отрицательный
  // порог или значение вне 0–3650.
  config.attachmentsRetentionDays = normalizeAttachmentsRetentionDays(config.attachmentsRetentionDays)
  // Пустые сессии: старый конфиг получает безопасные 24 часа, 0 — выключено.
  config.blankQuarantineHours = normalizeBlankQuarantineHours(config.blankQuarantineHours)
  // Профиль: старый конфиг без `profile` получает включённый слой; задачи
  // автоматизации по умолчанию синхронизируются, выключение — явным false.
  if (config.profile === null || typeof config.profile !== 'object' || Array.isArray(config.profile)) config.profile = {}
  if (typeof config.profile.scheduleSync !== 'boolean') config.profile.scheduleSync = true
  // Алерты: старый конфиг без блока `alerts` получает enabled/errorStreak по
  // умолчанию в памяти; явное `enabled: false` сохраняется как есть.
  // A4: `alerts.notify` нормализуется здесь же — выключено только явным false,
  // старый конфиг без поля получает notify: true (уведомления включены).
  const alertsNotify = config.alerts?.notify !== false
  config.alerts = { ...alertSettings(config), notify: alertsNotify }
  // GC: старый конфиг без блока получает безопасные 30/30; явные сроки и
  // enabled нормализуются в памяти (карантин не моложе правила хранения).
  config.gc = gcSettings(config)

  // P3: Яндекс-резерв и облачные REST/WebDAV-бэкенды удалены. Старый конфиг
  // переводим на git (folder сохраняем), чистим мёртвые поля и один раз
  // записываем с бэкапом. Секреты в сейфе не трогаем — они станут недоступны
  // только после отдельной очистки профиля.
  const legacyBackend = config.backend === 'yandex' || config.backend === 'webdav'
  const legacyKeys = ['secondary', 'webdavLogin', 'webdavPassword', 'webdavPasswordStored', 'webdavPath', 'yandexPath', 'yandexToken', 'yandexTokenStored']
  const legacyFound = legacyBackend || legacyKeys.some(key => Object.hasOwn(config, key))
  if (legacyFound) {
    if (legacyBackend) config.backend = 'git'
    for (const key of legacyKeys) delete config[key]
    try {
      await copyFile(path, join(home, `${CONFIG_FILE}.before-p3-${backupStamp()}`))
    } catch {
      // Бэкап необязателен; запись ниже атомарная.
    }
    await writeFileAtomic(path, jsonText(config)).catch(() => {})
  }

  const migration = migrateAutoSync(config)
  if (migration.changed) await persistMigratedConfig(home, path, migration.config)
  return migration.config
}

/**
 * Сохранить мигрированный конфиг: сначала бэкап прежнего файла, потом атомарная
 * запись (tmp + fsync + rename), без BOM и с pretty JSON. Ошибки не
 * пробрасываются: миграция не должна ронять чтение настроек.
 */
async function persistMigratedConfig(home, path, config) {
  try {
    await copyFile(path, join(home, `${CONFIG_FILE}.before-autosync-v2-${backupStamp()}`))
  } catch {
    // Бэкап необязателен: главное — не потерять конфиг при записи.
  }
  try {
    await writeFileAtomic(path, jsonText(config))
  } catch {
    // Файл недоступен (read-only): возвращаем мигрированный конфиг в памяти.
  }
}

export async function saveConfig(home, config) {
  await writeFileAtomic(join(home, CONFIG_FILE), jsonText(config))
}

/**
 * Файл настроек существует, но не читается как JSON-объект.
 *
 * Нужен вызывающему коду, который иначе принял бы `loadConfig`-дефолты за
 * «настроек нет» и записал их поверх пользовательского файла. Ошибки доступа
 * тоже считаем повреждением: перезапись в таком состоянии опаснее.
 */
export async function configFileBroken(home) {
  const path = join(home, CONFIG_FILE)
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    return error?.code !== 'ENOENT'
  }
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''))
    return value === null || typeof value !== 'object' || Array.isArray(value)
  } catch {
    return true
  }
}

// --- проекты: направление обмена (P0-3) ------------------------------------
//
// Запись `config.projects[<id>]` описывает зеркало и локальный путь проекта.
// Поле `pullOnly: true` (нет поля = false) помечает пространство, которое
// только принимается: push в него не отправляет, pull/plan/status видят его как
// обычный проект. Несколько проектов могут смотреть на один локальный путь —
// тогда ровно один из них writable, остальные pullOnly (см. validateProjects).

/** Проект только принимается (push его пропускает). */
export function isPullOnlyProject(entry) {
  return entry !== null && typeof entry === 'object' && entry.pullOnly === true
}

/** Пары «id проекта, запись конфига» в порядке конфига. */
export function projectEntries(config) {
  const projects = config?.projects
  if (projects === null || projects === undefined || typeof projects !== 'object') return []
  return Object.entries(projects)
}

/** Id pullOnly-проектов (можно сузить фильтром по id). */
export function pullOnlyProjectIds(config, filter) {
  return projectEntries(config)
    .filter(([id, entry]) => isPullOnlyProject(entry) && (filter === undefined || id === filter))
    .map(([id]) => id)
}

/**
 * Конфликты, которые подсвечивают строку сессии (красный индикатор), — по
 * деталям приёма из `summary.conflictDetails`.
 *
 * Расхождение в pullOnly-проекте (например, старая копия HOME в зеркале
 * `harness`) не означает, что локальные данные под угрозой: такой проект не
 * отправляется, поэтому его конфликты строку не красят. В панели полное число
 * конфликтов проекта остаётся — фильтр касается только бейджа сессии.
 *
 * Обратная совместимость: запись без `projectId` (старый last-run, где поля
 * ещё не было) считается writable и остаётся видимой. Id дедуплицируются:
 * одна сессия может конфликтовать в нескольких зеркалах.
 *
 * @param conflicts детали конфликтов (`[{ id, projectId?, ... }]`).
 * @param projects маппинг `config.projects` (id → запись с `pullOnly?`).
 * @returns {string[]} id сессий, которые нужно подсветить.
 */
export function filterConflictsForBadge(conflicts, projects) {
  const list = Array.isArray(conflicts) ? conflicts : []
  const map = projects !== null && typeof projects === 'object' ? projects : {}
  const ids = []
  const seen = new Set()
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id : ''
    if (id === '' || seen.has(id)) continue
    const projectId = typeof item.projectId === 'string' ? item.projectId : ''
    if (projectId !== '' && isPullOnlyProject(map[projectId])) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/**
 * Основной проект устройства: первый writable, иначе первый настроенный.
 * По нему карточка «Хранилище» показывает путь/идентификатор и счётчики.
 */
export function primaryProjectEntry(config) {
  const entries = projectEntries(config)
  return entries.find(([, entry]) => !isPullOnlyProject(entry)) ?? entries[0]
}

/** Сводка проектов для /state и панели: id, путь, название и «только приём». */
export function projectSummaries(config) {
  return projectEntries(config).map(([id, entry]) => ({
    id,
    path: typeof entry?.path === 'string' ? entry.path : '',
    title: typeof entry?.title === 'string' && entry.title !== '' ? entry.title : id,
    pullOnly: isPullOnlyProject(entry),
  }))
}

/**
 * Проверить маппинг проектов: на один локальный путь может смотреть несколько
 * проектов, но отправлять из него имеет право только один writable. Если
 * writable-проектов на путь больше одного, push дублировал бы сессии в два
 * зеркала — вместо этого понятная ошибка конфигурации.
 *
 * @throws {Error} при двух writable-проектах на одном пути.
 */
export function validateProjects(config) {
  const writable = []
  for (const [id, entry] of projectEntries(config)) {
    if (isPullOnlyProject(entry)) continue
    const path = typeof entry?.path === 'string' ? entry.path.trim() : ''
    if (path === '') continue
    const clash = writable.find(item => samePath(item.path, path))
    if (clash !== undefined) {
      throw new Error(
        `проекты «${clash.id}» и «${id}» указывают на один локальный путь ${path}, `
        + 'но отправлять в него может только один: пометьте второй проект как pull-only '
        + `(dsh-sync project add ${id} --path "${path}" --pull-only) или удалите его`,
      )
    }
    writable.push({ id, path })
  }
  return writable
}

/** Идентификатор проекта: стабильный, безопасный для пути. */
export function normalizeProjectId(raw) {
  const id = String(raw).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  if (id === '' || id === '.' || id === '..') throw new Error(`недопустимый id проекта: ${raw}`)
  return id
}

/** Нейтральный абсолютный путь, одинаково валидный на Windows и POSIX. */
export function canonicalCwd(projectId) {
  return `/dsh-sync/projects/${projectId}`
}

export function newId() {
  return randomUUID()
}
