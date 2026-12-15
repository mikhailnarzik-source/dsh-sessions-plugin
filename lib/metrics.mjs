/**
 * Метрики синхронизации и алерты: наблюдаемость по журналу запусков.
 *
 * Что считаем (окна 24 ч и 7 д):
 * - по действиям push/pull/sync/secondary: всего, ok, ошибок, success rate,
 *   среднее и p95 durationMs, суммы conflicts/imported/pushed/updated;
 * - ошибки по errorKind и последние N ошибок (at, action, errorKind, message,
 *   hint — «что сделать»);
 * - служебные счётчики skipped/busy и ownerAssigned.
 *
 * Источники: `dsh-sync/history.jsonl` (до 50 последних строк) и
 * `dsh-sync/last-run.json`. Битые строки журнала и отсутствующие файлы не
 * роняют чтение: они пропускаются и считаются (`history.badLines`).
 *
 * Только чтение: `readMetrics`, `readAlert`, `compactMetrics` ничего не пишут.
 * Единственная запись — `evaluateAlerts` → `dsh-sync/alerts.json`; её вызывает
 * host-часть после прогона, не чаще одного раза в ALERT_COOLDOWN_MS (6 ч).
 *
 * Модуль почти самодостаточен: из плагина импортируется только чистая
 * классификация ошибок из lib/history.mjs. Его динамически подключает
 * `.tools/health-check.mjs` по каталогу плагина — поэтому никаких зависимостей
 * от React, конфигурации и состояния движка здесь нет.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { classifyErrorKind } from './history.mjs'

export const HISTORY_FILE = 'history.jsonl'
export const LAST_RUN_FILE = 'last-run.json'
export const ALERTS_FILE = 'alerts.json'

/** Сколько строк журнала считается (recordHistory хранит последние 50). */
export const HISTORY_LIMIT = 50
/** Не чаще одного алерта в 6 часов — чтобы не спамить панель. */
export const ALERT_COOLDOWN_MS = 6 * 60 * 60_000
/** Алерт считается актуальным (панель/health-check предупреждают) 24 часа. */
export const ALERT_ACTIVE_MS = 24 * 60 * 60_000
/** «Низкий success rate» за 24 ч: меньше 80 %. */
export const LOW_SUCCESS_RATE = 80
/** Для правила success rate нужно хотя бы 3 запуска: один сбой — ещё не тренд. */
export const LOW_SUCCESS_RATE_MIN_RUNS = 3
/** Окна метрик: подпись → длительность. */
export const METRIC_WINDOWS = Object.freeze({
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
})
/** Действия обмена, по которым строится разбивка (остальные — в своих ключах). */
export const SYNC_ACTIONS = Object.freeze(['push', 'pull', 'sync', 'secondary'])
/** Допуск часового сдвига: запись «из будущего» на минуту ещё считаем. */
const FUTURE_TOLERANCE_MS = 60_000
/** Сколько последних ошибок отдаём панели/health-check. */
const LAST_ERRORS_LIMIT = 5
/** Значения по умолчанию для alerts.enabled / alerts.errorStreak. */
export const ALERTS_DEFAULTS = Object.freeze({ enabled: true, errorStreak: 2 })

/** Человеческий совет по виду ошибки: «что сделать». */
const ERROR_HINTS = Object.freeze({
  network: 'Проверьте интернет и доступность хранилища, затем повторите синхронизацию.',
  auth: 'Проверьте логин/токен и права доступа к хранилищу, затем сохраните настройки и повторите.',
  format: 'Хранилище новее плагина: обновите dsh-sessions и повторите.',
  guard: 'Сработала защита зеркала: проверьте план и локальные копии перед отправкой.',
  reserve: 'Резервный канал недоступен: проверьте путь резерва и пароль приложения.',
  unknown: 'Посмотрите «Диагностику», проверьте лок (lock), план и verify; затем повторите.',
})

/** Совет к ошибке: для unknown и незнакомых кодов — общий. */
export function errorHint(kind) {
  return ERROR_HINTS[kind] ?? ERROR_HINTS.unknown
}

/** Число из ответа/записи: нечисло и пустое — 0. */
function toNumber(value) {
  const number = Number(value ?? 0)
  return Number.isFinite(number) ? number : 0
}

/** Округление до одного знака (success rate в процентах). */
function round1(value) {
  return Math.round(Number(value) * 10) / 10
}

/** Время записи в миллисекундах; undefined — даты нет/битая. */
function recordAt(record) {
  const raw = record?.at
  if (typeof raw !== 'string' || raw === '') return undefined
  const at = Date.parse(raw)
  return Number.isFinite(at) ? at : undefined
}

/** Один и тот же запуск? Контракт истории: runId либо совпавшие at+action. */
function isSameRun(candidate, previous) {
  const runId = typeof candidate?.runId === 'string' && candidate.runId !== '' ? candidate.runId : ''
  if (runId !== '' && previous?.runId === runId) return true
  const at = typeof candidate?.at === 'string' && candidate.at !== '' ? candidate.at : ''
  return at !== '' && previous?.at === at && previous?.action === candidate?.action
}

/** Число конфликтов: верхний уровень сильнее вложенного pull. */
function recordConflicts(record) {
  return toNumber(record?.conflicts ?? record?.pull?.conflicts)
}

function recordImported(record) {
  return toNumber(record?.imported ?? record?.pull?.imported)
}

function recordPushed(record) {
  return toNumber(record?.pushed ?? record?.push?.pushed)
}

function recordUpdated(record) {
  return toNumber(record?.updated ?? record?.pull?.updated)
}

/** Неотрицательная длительность запуска: мусор не портит среднее. */
function recordDuration(record) {
  const duration = toNumber(record?.durationMs)
  return duration > 0 ? duration : 0
}

/** Прочитать JSON-файл; undefined — файла нет/битый (чтение вспомогательное). */
async function readJsonFile(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Строки журнала запусков (последние HISTORY_LIMIT) и число битых строк.
 * @returns {{ exists: boolean, rows: object[], badLines: number }}
 */
export async function readRunRows(home) {
  let text
  try {
    text = await readFile(join(home, 'dsh-sync', HISTORY_FILE), 'utf8')
  } catch {
    return { exists: false, rows: [], badLines: 0 }
  }
  const rows = []
  let badLines = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      badLines += 1
      continue
    }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      badLines += 1
      continue
    }
    rows.push(row)
  }
  return { exists: true, rows: rows.slice(-HISTORY_LIMIT), badLines }
}

/** Прочитать последний запуск; undefined — файла нет/битый. */
export async function readLastRun(home) {
  return readJsonFile(join(home, 'dsh-sync', LAST_RUN_FILE))
}

/**
 * Все записи для метрик: журнал плюс last-run, если его строки в журнале нет.
 * Нужно для только что завершившегося запуска: host дописывает last-run
 * позже журнала, и без склейки последняя ошибка терялась бы до следующего
 * прогона. Дубль (тот же runId или at+action) не добавляется, но недостающие
 * поля last-run (ownerAssigned host считает позже журнала) переносятся в
 * найденную строку — иначе счётчик владельцев всегда был бы нулевым.
 */
function mergeRows(rows, lastRun) {
  const merged = rows.slice()
  if (lastRun === undefined || lastRun === null || typeof lastRun !== 'object') return merged
  const index = merged.findIndex((row) => isSameRun(lastRun, row))
  if (index < 0) {
    merged.push(lastRun)
    return merged
  }
  const row = merged[index]
  const patched = { ...row }
  for (const key of ['ownerAssigned']) {
    if (patched[key] === undefined && lastRun[key] !== undefined) patched[key] = lastRun[key]
  }
  merged[index] = patched
  return merged
}

/** p95 методом ближайшего ранга; пустой список — 0. */
function percentile95(values) {
  if (values.length === 0) return 0
  const sorted = values.slice().sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1))
  return sorted[index]
}

/** Пустая статистика действия: одинаковый набор полей для всех. */
function emptyActionStats() {
  return {
    total: 0,
    ok: 0,
    errors: 0,
    successRate: null,
    avgDurationMs: 0,
    p95DurationMs: 0,
    conflicts: 0,
    imported: 0,
    pushed: 0,
    updated: 0,
    uploaded: 0,
    skipped: 0,
    busy: 0,
    ownerAssigned: 0,
    durations: [],
  }
}

/** Дописать запись в статистику одного действия. */
function addToAction(stats, record, ok) {
  stats.total += 1
  if (ok) stats.ok += 1
  else stats.errors += 1
  const duration = recordDuration(record)
  if (duration > 0) stats.durations.push(duration)
  stats.conflicts += recordConflicts(record)
  stats.imported += recordImported(record)
  stats.pushed += recordPushed(record)
  stats.updated += recordUpdated(record)
  stats.uploaded += toNumber(record?.uploaded)
  if (record?.skipped === true) stats.skipped += 1
  if (record?.busy === true) stats.busy += 1
  stats.ownerAssigned += toNumber(record?.ownerAssigned)
}

/** Убрать из статистики служебный список durations и посчитать производные. */
function finalizeAction(stats) {
  const durations = stats.durations
  const sum = durations.reduce((total, value) => total + value, 0)
  stats.successRate = stats.total === 0 ? null : round1((stats.ok / stats.total) * 100)
  stats.avgDurationMs = durations.length === 0 ? 0 : Math.round(sum / durations.length)
  stats.p95DurationMs = percentile95(durations)
  delete stats.durations
  return stats
}

/** Компактная ошибка для панели: без обрезки сообщения в самом журнале. */
function compactError(record) {
  const at = typeof record?.at === 'string' ? record.at : ''
  const action = typeof record?.action === 'string' && record.action !== '' ? record.action : 'unknown'
  const kind = typeof record?.errorKind === 'string' && record.errorKind !== ''
    ? record.errorKind
    : classifyErrorKind(record)
  const message = typeof record?.message === 'string' ? record.message : ''
  return { at, action, errorKind: kind, message, hint: errorHint(kind) }
}

/**
 * Сводка одного окна: по действиям и общий итог.
 * @param rows — записи запусков (журнал + last-run).
 * @param options { now, windowMs }
 */
export function summarizeWindow(rows, { now = Date.now(), windowMs = METRIC_WINDOWS['24h'] } = {}) {
  const since = now - windowMs
  const inWindow = rows
    .filter((row) => {
      const at = recordAt(row)
      return at !== undefined && at >= since && at <= now + FUTURE_TOLERANCE_MS
    })
    .sort((left, right) => recordAt(left) - recordAt(right))

  const actions = {}
  for (const name of SYNC_ACTIONS) actions[name] = emptyActionStats()
  const errorKinds = {}
  const failures = []
  let ok = 0
  let conflicts = 0
  let imported = 0
  let pushed = 0
  let updated = 0
  let uploaded = 0
  let skipped = 0
  let busy = 0
  let ownerAssigned = 0
  const durations = []

  for (const record of inWindow) {
    const success = record?.ok === true
    if (success) {
      ok += 1
    } else {
      const error = compactError(record)
      failures.push(error)
      errorKinds[error.errorKind] = (errorKinds[error.errorKind] ?? 0) + 1
    }
    const action = typeof record?.action === 'string' && record.action !== '' ? record.action : 'unknown'
    // Известные действия всегда в ответе, прочие (restore/prune/mode) — своими ключами.
    if (actions[action] === undefined) actions[action] = emptyActionStats()
    addToAction(actions[action], record, success)

    conflicts += recordConflicts(record)
    imported += recordImported(record)
    pushed += recordPushed(record)
    updated += recordUpdated(record)
    uploaded += toNumber(record?.uploaded)
    if (record?.skipped === true) skipped += 1
    if (record?.busy === true) busy += 1
    ownerAssigned += toNumber(record?.ownerAssigned)
    const duration = recordDuration(record)
    if (duration > 0) durations.push(duration)
  }

  for (const name of Object.keys(actions)) finalizeAction(actions[name])
  const total = inWindow.length
  return {
    windowMs,
    since: new Date(since).toISOString(),
    total,
    ok,
    errors: total - ok,
    successRate: total === 0 ? null : round1((ok / total) * 100),
    avgDurationMs: durations.length === 0 ? 0 : Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length),
    p95DurationMs: percentile95(durations),
    conflicts,
    imported,
    pushed,
    updated,
    uploaded,
    skipped,
    busy,
    ownerAssigned,
    actions,
    errorKinds,
    lastErrors: failures.sort((left, right) => Date.parse(right.at || 0) - Date.parse(left.at || 0)).slice(0, LAST_ERRORS_LIMIT),
  }
}

/**
 * Серия ошибок подряд: смотрим записи по времени, с конца. Успех обрывает
 * серию. Записи без явного ok серию тоже обрывают (не считаем их ошибкой).
 * @returns {{ count: number, at: string, action: string, errorKind: string, message: string } | null}
 */
export function failureStreak(rows) {
  const timed = rows
    .filter((row) => recordAt(row) !== undefined)
    .sort((left, right) => recordAt(left) - recordAt(right))
  let latest
  for (let index = timed.length - 1; index >= 0; index -= 1) {
    const record = timed[index]
    if (record?.ok === false) {
      // latest — самая свежая ошибка серии: фиксируем при первом попадании.
      if (latest === undefined) latest = record
      continue
    }
    break
  }
  if (latest === undefined) return null
  let count = 0
  for (let index = timed.length - 1; index >= 0; index -= 1) {
    if (timed[index]?.ok === false) count += 1
    else break
  }
  const error = compactError(latest)
  return { count, at: error.at, action: error.action, errorKind: error.errorKind, message: error.message }
}

/** Длительность для строки: всегда секунды с одним знаком («166,8 с»). */
function shortDuration(ms) {
  return `${(toNumber(ms) / 1000).toFixed(1).replace('.', ',')} с`
}

/** Сообщение ошибки, чтобы строка не распухала на весь экран. */
function shortMessage(message) {
  const text = typeof message === 'string' ? message.trim() : ''
  return text.length > 90 ? `${text.slice(0, 89)}…` : text
}

/**
 * Компактная строка метрик для панели и `sync_status`:
 * «за 24 ч: ok N, ошибок M, среднее X с, конфликтов K, последняя ошибка …».
 */
export function metricsLine(summary) {
  if (summary === null || summary === undefined) return 'за 24 ч: данных нет'
  if (summary.total === 0) return 'за 24 ч: запусков не было'
  const parts = [
    `ok ${summary.ok ?? 0}`,
    `ошибок ${summary.errors ?? 0}`,
    `среднее ${shortDuration(toNumber(summary.avgDurationMs))}`,
    `конфликтов ${summary.conflicts ?? 0}`,
  ]
  const lastError = Array.isArray(summary.lastErrors) ? summary.lastErrors[0] : undefined
  parts.push(lastError === undefined
    ? 'ошибок нет'
    : `последняя ошибка ${formatErrorAt(lastError.at)} (${lastError.errorKind}): ${shortMessage(lastError.message)}`)
  return `за 24 ч: ${parts.join(', ')}`
}

/** Время ошибки в строке метрик: день.месяц часы:минуты (локальная зона). */
function formatErrorAt(at) {
  const time = Date.parse(typeof at === 'string' ? at : '')
  if (!Number.isFinite(time)) return '?'
  return new Date(time).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
}

/**
 * Прочитать метрики за оба окна. Ничего не пишет.
 * @param home каталог DSH
 * @param options { now }
 */
export async function readMetrics(home, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const history = await readRunRows(home)
  const storedLastRun = await readLastRun(home)
  const rows = mergeRows(history.rows, storedLastRun)
  const windows = {}
  // Сначала 24 ч, затем 7 д: порядок ключей в ответе стабилен для клиента.
  for (const [label, windowMs] of Object.entries(METRIC_WINDOWS)) {
    windows[label] = summarizeWindow(rows, { now, windowMs })
  }
  return {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    history: { exists: history.exists, rows: history.rows.length, badLines: history.badLines, limit: HISTORY_LIMIT },
    windows,
    lastRun: storedLastRun === undefined
      ? null
      : {
          at: typeof storedLastRun.at === 'string' ? storedLastRun.at : null,
          ok: storedLastRun.ok === true,
          action: typeof storedLastRun.action === 'string' ? storedLastRun.action : null,
          message: typeof storedLastRun.message === 'string' ? storedLastRun.message : '',
          durationMs: toNumber(storedLastRun.durationMs),
          errorKind: typeof storedLastRun.errorKind === 'string' ? storedLastRun.errorKind : '',
          failures: toNumber(storedLastRun.failures),
        },
    streak: failureStreak(rows),
    line: metricsLine(windows['24h']),
  }
}

/** Настройки алертов из конфига: старый конфиг получает безопасные умолчания. */
export function alertSettings(config) {
  const source = config?.alerts !== null && config?.alerts !== undefined && typeof config.alerts === 'object'
    ? config.alerts
    : {}
  const streak = Number(source.errorStreak)
  return {
    // Выключено может быть только явным false: старый конфиг продолжает алертить.
    enabled: source.enabled !== false,
    errorStreak: Number.isFinite(streak) && streak > 0 ? Math.trunc(streak) : ALERTS_DEFAULTS.errorStreak,
  }
}

/** Прочитать последний алерт (`dsh-sync/alerts.json`); null — файла нет/битый. */
export async function readAlert(home) {
  const parsed = await readJsonFile(join(home, 'dsh-sync', ALERTS_FILE))
  if (parsed === undefined) return null
  return {
    at: typeof parsed.at === 'string' ? parsed.at : null,
    reason: typeof parsed.reason === 'string' ? parsed.reason : '',
    errorKind: typeof parsed.errorKind === 'string' ? parsed.errorKind : '',
    message: typeof parsed.message === 'string' ? parsed.message : '',
    hint: typeof parsed.hint === 'string' ? parsed.hint : '',
    streak: toNumber(parsed.streak),
    successRate: parsed.successRate === null || parsed.successRate === undefined ? null : toNumber(parsed.successRate),
    runs: toNumber(parsed.runs),
  }
}

/** Алерт ещё актуален для предупреждения (запись не старше ALERT_ACTIVE_MS). */
export function isAlertActive(alert, now = Date.now()) {
  const at = Date.parse(typeof alert?.at === 'string' ? alert.at : '')
  return Number.isFinite(at) && now - at <= ALERT_ACTIVE_MS && now - at >= 0
}

/**
 * Сработало ли условие алерта на текущих метриках.
 * Условия: серия ошибок подряд ≥ alerts.errorStreak ИЛИ success rate за 24 ч
 * < 80 % (при минимум 3 запусках, иначе один сбой выглядел бы трендом).
 * @returns {{ triggered: boolean, reason: string, at: string, errorKind: string, message: string, hint: string, streak: number, successRate: number|null }}
 */
export function alertTrigger(metrics, settings = ALERTS_DEFAULTS) {
  const streak = metrics?.streak ?? null
  const window = metrics?.windows?.['24h'] ?? null
  const empty = {
    triggered: false,
    reason: '',
    at: '',
    errorKind: '',
    message: '',
    hint: '',
    streak: 0,
    successRate: window?.successRate ?? null,
  }
  if (streak !== null && streak.count >= (settings?.errorStreak ?? ALERTS_DEFAULTS.errorStreak)) {
    return {
      ...empty,
      triggered: true,
      reason: 'errorStreak',
      at: streak.at,
      errorKind: streak.errorKind,
      message: `ошибок подряд: ${streak.count}${streak.message !== '' ? ` — ${streak.message}` : ''}`,
      hint: errorHint(streak.errorKind),
      streak: streak.count,
    }
  }
  const successRate = window?.successRate ?? null
  if (successRate !== null && (window?.total ?? 0) >= LOW_SUCCESS_RATE_MIN_RUNS && successRate < LOW_SUCCESS_RATE) {
    const lastError = Array.isArray(window?.lastErrors) ? window.lastErrors[0] : undefined
    const kind = lastError?.errorKind ?? 'unknown'
    return {
      ...empty,
      triggered: true,
      reason: 'successRate',
      at: lastError?.at ?? new Date().toISOString(),
      errorKind: kind,
      message: `success rate за 24 ч: ${successRate}% при ${window.total} запусках${lastError?.message ? ` — ${lastError.message}` : ''}`,
      hint: errorHint(kind),
      successRate,
    }
  }
  return empty
}

/** Атомарно записать alerts.json (tmp + rename), без BOM. */
async function writeAlertFile(home, alert) {
  const dir = join(home, 'dsh-sync')
  await mkdir(dir, { recursive: true })
  const file = join(dir, ALERTS_FILE)
  const tmp = join(dir, `.${ALERTS_FILE}.${process.pid}.${Date.now()}.tmp`)
  try {
    await writeFile(tmp, `${JSON.stringify(alert, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Оценить алерты и, если условие сработало и не было алерта последние 6 ч,
 * записать `dsh-sync/alerts.json`. Вызывается host-частью после прогона.
 *
 * @param home каталог DSH
 * @param options { now, config, force }
 * force — записать даже при активном cooldown (для тестов/ручного вызова).
 * @returns {{ written: boolean, disabled?: boolean, throttled?: boolean, alert: object|null, trigger: object }}
 */
export async function evaluateAlerts(home, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  let config = options.config
  if (config === undefined) {
    // Модуль не импортирует config.mjs: читаем только блок alerts.
    const raw = await readJsonFile(join(home, 'dsh-sync.json'))
    config = raw
  }
  const settings = alertSettings(config)
  const previous = await readAlert(home)
  if (!settings.enabled) {
    return { written: false, disabled: true, alert: previous, trigger: { triggered: false } }
  }
  const metrics = await readMetrics(home, { now })
  const trigger = alertTrigger(metrics, settings)
  if (!trigger.triggered) {
    // Успешный прогон оборвал серию ошибок (или success rate восстановился):
    // старый алерт больше не соответствует действительности — снимаем его,
    // чтобы панель не показывала «ошибки подряд: 2» рядом с успешным статусом.
    if (previous !== null) {
      try {
        await rm(join(home, 'dsh-sync', ALERTS_FILE), { force: true })
        return { written: false, cleared: true, alert: null, trigger }
      } catch {
        // Не смогли удалить — вернём прежний алерт, но не роняем прогон.
      }
    }
    return { written: false, alert: previous, trigger }
  }
  const previousAt = Date.parse(typeof previous?.at === 'string' ? previous.at : '')
  if (options.force !== true && Number.isFinite(previousAt) && now - previousAt < ALERT_COOLDOWN_MS && now - previousAt >= 0) {
    // Условие держится, но алерт уже был меньше 6 ч назад: не спамим.
    return { written: false, throttled: true, alert: previous, trigger }
  }
  const alert = {
    version: 1,
    at: new Date(now).toISOString(),
    reason: trigger.reason,
    errorKind: trigger.errorKind,
    message: trigger.message,
    hint: trigger.hint,
    streak: trigger.streak,
    successRate: trigger.successRate,
    runs: metrics.windows?.['24h']?.total ?? 0,
  }
  try {
    await writeAlertFile(home, alert)
    return { written: true, alert, trigger }
  } catch {
    // Алерт — вспомогательные данные: сбой записи не должен ронять прогон.
    return { written: false, alert: previous, trigger }
  }
}

/**
 * Компактные метрики для `/state` и панели: те же цифры, но одной строкой и
 * без разбивки по действиям. `alert` — актуальный сохранённый алерт,
 * `pendingAlert` — сработавшее условие, которое ещё не записано (панель тоже
 * может предупредить, не дожидаясь записи).
 */
export function compactMetrics(metrics, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const settings = alertSettings(options.config)
  const window = metrics?.windows?.['24h'] ?? null
  const stored = options.alert ?? null
  const active = settings.enabled && stored !== null && isAlertActive(stored, now) ? stored : null
  const trigger = settings.enabled ? alertTrigger(metrics, settings) : { triggered: false }
  const pending = active === null && trigger.triggered === true
    ? {
        reason: trigger.reason,
        at: trigger.at,
        errorKind: trigger.errorKind,
        message: trigger.message,
        hint: trigger.hint,
        streak: trigger.streak,
        successRate: trigger.successRate,
      }
    : null
  return {
    window: '24h',
    generatedAt: metrics?.generatedAt ?? new Date(now).toISOString(),
    total: window?.total ?? 0,
    ok: window?.ok ?? 0,
    errors: window?.errors ?? 0,
    successRate: window?.successRate ?? null,
    avgDurationMs: window?.avgDurationMs ?? 0,
    p95DurationMs: window?.p95DurationMs ?? 0,
    conflicts: window?.conflicts ?? 0,
    skipped: window?.skipped ?? 0,
    busy: window?.busy ?? 0,
    ownerAssigned: window?.ownerAssigned ?? 0,
    lastError: window?.lastErrors?.[0] ?? null,
    line: metrics?.line ?? metricsLine(window),
    alert: active,
    pendingAlert: pending,
  }
}
