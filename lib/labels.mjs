/**
 * Единый реестр отображаемых подписей «код → подпись/тон».
 *
 * Аудит 23, п.9: до этого подписи жили в трёх местах — host (reasonLabel,
 * подписи пресетов правил), клиент (DELETED_REASON_LABELS, SESSION_BADGES,
 * RULE_SOURCE_LABELS…) и строки интерфейса. Теперь истина одна: этот модуль,
 * а клиент получает словари готовым полем `labels` в GET /state и рисует
 * ровно то, что пришло. Смена подписи здесь меняет её в панели без релиза
 * клиента; неизвестный код клиент показывает как есть, а не прячет.
 *
 * Коды-ключи не выдумываются: списки берутся из модулей-владельцев
 * (tombstones, session-modes, session-rules, titles, onboarding), поэтому
 * новый код нельзя добавить без подписи — тест полноты (test/labels.test.mjs)
 * сверяет словари с этими списками.
 *
 * Модуль намеренно не импортирует движок (`sync.mjs`, `deletions.mjs`,
 * `secondary-init.mjs`, `replica.mjs`): его читают и `deletions.mjs`, и
 * `secondary-init.mjs`, иначе получился бы цикл импортов.
 */
import { TOMBSTONE_BY, TOMBSTONE_REASONS } from './tombstones.mjs'
import { MODE_CLOUD, MODE_LOCAL, SESSION_BADGE_CODES } from './session-modes.mjs'
import { PRESET_NAMES, RULE_SOURCES } from './session-rules.mjs'
import { TITLE_SOURCES } from './titles.mjs'
import { ONBOARDING_STATUSES } from './onboarding.mjs'

/** Версия формата словарей: клиент не парсит, но поле помогает эволюции. */
export const LABELS_VERSION = 1

/**
 * Причины удаления. `orphan` — не метка надгробия (такая не пишется), а код
 * причины для локального архива/сводок; поэтому он добавлен отдельно.
 */
const DELETION_REASONS = Object.freeze({
  manual: Object.freeze({ label: 'вручную' }),
  prune: Object.freeze({ label: 'автоочистка' }),
  expired: Object.freeze({ label: 'срок карантина истёк' }),
  replaced: Object.freeze({ label: 'заменено более новой версией' }),
  restored: Object.freeze({ label: 'восстановлено' }),
  children: Object.freeze({ label: 'удалено вместе с родителем' }),
  duplicate: Object.freeze({ label: 'дубль сессии' }),
  'made-local': Object.freeze({ label: 'оставлена только на этом устройстве' }),
  superseded: Object.freeze({ label: 'копия уступила восстановлению' }),
  blank: Object.freeze({ label: 'пустая сессия (только заголовок)' }),
  // Не метка надгробия: причина «сирота» в локальном архиве/сводках.
  orphan: Object.freeze({ label: 'сирота: родителя нет в источнике' }),
})

/** Авторы удаления: код `by` в метке. */
const DELETION_AUTHORS = Object.freeze({
  owner: Object.freeze({ label: 'пользователь' }),
  sync: Object.freeze({ label: 'синхронизация' }),
})

/** Режимы сессии: код host-части → короткая подпись. */
const MODES = Object.freeze({
  [MODE_LOCAL]: Object.freeze({ label: 'Локальная' }),
  [MODE_CLOUD]: Object.freeze({ label: 'Облачная' }),
})

/**
 * Значки состояния сессии. `tone` — стиль клиента (ok/warn/error/muted/owner/
 * info), сами цвета остаются в клиенте: это оформление, а не подпись.
 * `exchanging` host-часть кодом не отдаёт: это состояние индикатора на время
 * обмена, но подпись у него тоже должна быть одна.
 */
const BADGES = Object.freeze({
  synced: Object.freeze({ label: 'Синхронизирована', tone: 'ok' }),
  pending: Object.freeze({ label: 'Есть неотправленные изменения', tone: 'warn' }),
  never: Object.freeze({ label: 'Ещё не уходила в зеркало', tone: 'error' }),
  local: Object.freeze({ label: 'Локальная сессия: не синхронизируется', tone: 'muted' }),
  conflict: Object.freeze({ label: 'Конфликт: правки на двух устройствах', tone: 'error' }),
  offline: Object.freeze({ label: 'Облако недоступно: последняя синхронизация не удалась', tone: 'warn' }),
  unattached: Object.freeze({ label: 'Сессия не привязана к рабочему пространству', tone: 'owner' }),
  exchanging: Object.freeze({ label: 'Идёт обмен с облаком', tone: 'info' }),
  // R3: отдельная ветка (копия истории) — не состояние синхронизации, но
  // показывается тем же словарём badges и тем же стилем чипа.
  fork: Object.freeze({ label: 'форк', tone: 'info' }),
})

/** Источники названия сессии (`titleSource` из lib/titles.mjs). */
const TITLE_SOURCES_MAP = Object.freeze({
  session: Object.freeze({ label: 'из окружения DSH' }),
  log: Object.freeze({ label: 'из лога сессии' }),
  mirror: Object.freeze({ label: 'из зеркала (session.json)' }),
  fallback: Object.freeze({ label: 'названия нет' }),
  'quarantine-log': Object.freeze({ label: 'из карантинного лога' }),
  quarantine: Object.freeze({ label: 'из карантина' }),
  derived: Object.freeze({ label: 'производное имя субагента' }),
})

/**
 * Статусы резервного канала. Ключи совпадают с состояниями
 * `readSecondaryInitStatus` (comparing/compared/not-compared/error) плюс
 * клиентские «резерв не включён» и «настройки не сохранены».
 */
const RESERVE_STATUSES = Object.freeze({
  off: Object.freeze({ label: 'не включён', tone: 'muted' }),
  dirty: Object.freeze({ label: 'не сохранён', tone: 'warn' }),
  comparing: Object.freeze({ label: 'сверяется', tone: 'info' }),
  compared: Object.freeze({ label: 'сверен', tone: 'ok' }),
  'not-compared': Object.freeze({ label: 'не сверен', tone: 'warn' }),
  error: Object.freeze({ label: 'ошибка', tone: 'error' }),
})

/**
 * Фазы полной сверки резерва. `error`/`cancelled` пишет сам процесс сверки,
 * поэтому они в словаре наравне с обычными фазами.
 */
const RESERVE_PHASES_MAP = Object.freeze({
  starting: Object.freeze({ label: 'подготовка' }),
  listing: Object.freeze({ label: 'читаем состав облака' }),
  download: Object.freeze({ label: 'скачиваем файлы' }),
  plan: Object.freeze({ label: 'считаем расхождения' }),
  pull: Object.freeze({ label: 'принимаем данные из облака' }),
  done: Object.freeze({ label: 'готово' }),
  error: Object.freeze({ label: 'ошибка' }),
  cancelled: Object.freeze({ label: 'отменено' }),
})

/**
 * Карантин: `{days}` подставляется клиентом. Текст «сколько осталось» зависит
 * от числа дней и не является кодом, поэтому это шаблон, а не готовая строка.
 */
const QUARANTINE = Object.freeze({
  expired: Object.freeze({ label: 'карантин истёк' }),
  remaining: Object.freeze({ label: 'в карантине ещё {days} дн.' }),
  today: Object.freeze({ label: 'карантин истекает сегодня' }),
  unknown: Object.freeze({ label: 'карантин' }),
})

/** Источники правила сессии (`ruleSource` из lib/session-rules.mjs). */
const RULE_SOURCES_MAP = Object.freeze({
  session: Object.freeze({ label: 'правило сессии' }),
  parent: Object.freeze({ label: 'унаследовано от родителя' }),
  match: Object.freeze({ label: 'правило по шаблону' }),
  default: Object.freeze({ label: 'без правила' }),
})

/** Встроенные пресеты правил: подпись и подсказка-пояснение. */
const RULE_PRESETS_MAP = Object.freeze({
  control: Object.freeze({ label: 'Контрольная', hint: 'не удалять, лимит 15 МБ, запрет развилки, уведомлять' }),
  keep: Object.freeze({ label: 'Неприкосновенная', hint: 'не удалять из зеркала' }),
  archive: Object.freeze({ label: 'Архив', hint: 'локальная навсегда и не удалять' }),
  none: Object.freeze({ label: 'Обычная', hint: 'снять правило: сессия как все' }),
})

/** Статусы шагов онбординга (`status` из lib/onboarding.mjs). */
const ONBOARDING_STATUSES_MAP = Object.freeze({
  ok: Object.freeze({ label: 'в порядке', tone: 'ok' }),
  warn: Object.freeze({ label: 'внимание', tone: 'warn' }),
  fail: Object.freeze({ label: 'ошибка', tone: 'error' }),
  todo: Object.freeze({ label: 'не настроено', tone: 'muted' }),
})

/** Типы хранилищ (`config.backend`/`secondaryBackend`). */
const BACKENDS = Object.freeze({
  git: Object.freeze({ label: 'GitHub' }),
  webdav: Object.freeze({ label: 'Яндекс.Диск' }),
  yandex: Object.freeze({ label: 'Яндекс.Диск' }),
  folder: Object.freeze({ label: 'Папка' }),
})

/** Одиночная подпись «названия нет» (было продублировано в клиенте). */
const SESSION_TITLES = Object.freeze({
  untitled: Object.freeze({ label: 'Без названия' }),
})

/** Группы словарей, которые host отдаёт клиенту в /state. */
export const LABEL_GROUPS = Object.freeze([
  'deletionReasons',
  'deletionAuthors',
  'modes',
  'badges',
  'titleSources',
  'reserveStatuses',
  'reservePhases',
  'quarantine',
  'ruleSources',
  'rulePresets',
  'onboardingStatuses',
  'backends',
  'sessionTitles',
])

/** Реестры по имени группы: один объект на группу, без копий на каждый вызов. */
const GROUPS = Object.freeze({
  deletionReasons: DELETION_REASONS,
  deletionAuthors: DELETION_AUTHORS,
  modes: MODES,
  badges: BADGES,
  titleSources: TITLE_SOURCES_MAP,
  reserveStatuses: RESERVE_STATUSES,
  reservePhases: RESERVE_PHASES_MAP,
  quarantine: QUARANTINE,
  ruleSources: RULE_SOURCES_MAP,
  rulePresets: RULE_PRESETS_MAP,
  onboardingStatuses: ONBOARDING_STATUSES_MAP,
  backends: BACKENDS,
  sessionTitles: SESSION_TITLES,
})

/** Копия словаря записей: наружу отдаём данные, а не общий объект. */
function copyDictionary(source) {
  const result = {}
  for (const [code, entry] of Object.entries(source)) result[code] = { ...entry }
  return result
}

/**
 * Словари для клиента: `{ version, deletionReasons: { code: {label, tone?} } … }`.
 * Вызывается на каждый /state; объекты свежие, чтобы никто не мутировал общий.
 */
export function buildLabels() {
  const labels = { version: LABELS_VERSION }
  for (const group of LABEL_GROUPS) labels[group] = copyDictionary(GROUPS[group])
  return labels
}

/** Запись группы по коду: `{label, tone?}` или undefined. */
function entryOf(group, code) {
  const key = typeof code === 'string' ? code : ''
  if (key === '') return undefined
  return GROUPS[group]?.[key]
}

/**
 * Подпись по коду. Неизвестный код возвращается как есть: пустая подпись хуже
 * технического кода — так панель честно показывает, что host-словарь отстал.
 */
export function labelOf(group, code) {
  const key = typeof code === 'string' ? code : ''
  if (key === '') return ''
  return entryOf(group, key)?.label ?? key
}

/** Подпись причины удаления (используется в deleted-at.json и локальном архиве). */
export function deletionReasonLabel(reason) {
  return labelOf('deletionReasons', reason)
}

/** Подпись автора удаления. */
export function deletionAuthorLabel(by) {
  return labelOf('deletionAuthors', by)
}

/** Подпись источника названия (`titleSource`). */
export function titleSourceLabel(source) {
  return labelOf('titleSources', source)
}

/** Подпись источника правила сессии. */
export function ruleSourceLabel(source) {
  return labelOf('ruleSources', source)
}

/** Подпись встроенного пресета правил. */
export function rulePresetLabel(preset) {
  return labelOf('rulePresets', preset)
}

/** Подсказка пресета правил. */
export function rulePresetHint(preset) {
  return entryOf('rulePresets', preset)?.hint ?? ''
}

/** Подпись статуса резервного канала. */
export function reserveStatusLabel(status) {
  return labelOf('reserveStatuses', status)
}

/** Подпись фазы полной сверки резерва. */
export function reservePhaseLabel(phase) {
  return labelOf('reservePhases', phase)
}

/** Подпись статуса шага онбординга. */
export function onboardingStatusLabel(status) {
  return labelOf('onboardingStatuses', status)
}

/** Подпись типа хранилища. */
export function backendLabel(backend) {
  return labelOf('backends', backend)
}

/**
 * Текст карантина с подстановкой `{days}`: `{ text }` всегда непустой —
 * неизвестный код вернётся как есть.
 */
export function quarantineText(key, params = {}) {
  const template = labelOf('quarantine', key)
  return String(template).replace(/\{(\w+)\}/g, (match, name) =>
    (params[name] === undefined ? match : String(params[name])))
}

// Экспорт списков кодов для теста полноты: словарь обязан покрывать каждый.
export const LABEL_CODES = Object.freeze({
  deletionReasons: Object.freeze([...TOMBSTONE_REASONS, 'orphan']),
  deletionAuthors: Object.freeze([...TOMBSTONE_BY]),
  modes: Object.freeze([MODE_LOCAL, MODE_CLOUD]),
  badges: Object.freeze([...SESSION_BADGE_CODES, 'exchanging', 'fork']),
  titleSources: Object.freeze([...TITLE_SOURCES]),
  reserveStatuses: Object.freeze(['off', 'dirty', 'comparing', 'compared', 'not-compared', 'error']),
  reservePhases: Object.freeze(['starting', 'listing', 'download', 'plan', 'pull', 'done', 'error', 'cancelled']),
  quarantine: Object.freeze(['expired', 'remaining', 'today', 'unknown']),
  ruleSources: Object.freeze([...RULE_SOURCES]),
  rulePresets: Object.freeze([...PRESET_NAMES, 'none']),
  onboardingStatuses: Object.freeze([...ONBOARDING_STATUSES]),
  backends: Object.freeze(['git', 'webdav', 'yandex', 'folder']),
  sessionTitles: Object.freeze(['untitled']),
})
