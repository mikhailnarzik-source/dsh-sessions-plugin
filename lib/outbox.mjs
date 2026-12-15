/**
 * Очередь невыполненных операций синхронизации (outbox).
 *
 * Назначение: действие пользователя (отправка, удаление, восстановление,
 * смена режима) не должно теряться из-за офлайна. Если операция не удалась —
 * она ложится в `~/.dsh/dsh-sync/outbox.json`, а host-часть повторяет её при
 * старте, по таймеру и при закрытии DSH. Повтор — с нарастающей паузой
 * (backoff), чтобы офлайн не превратился в бесконечные попытки.
 *
 * Здесь только хранение и планирование: сами операции выполняет index.js,
 * передавая обработчики по типу операции.
 *
 * Надёжность (аудит 23, пункт 8):
 * - запись атомарна: temp-файл рядом + fsync + rename (без EXDEV), поэтому
 *   оборванная запись никогда не оставляет полфайла — читатель видит старую
 *   или новую версию целиком;
 * - чтение устойчиво к битому/обрезанному JSON: файл уходит в карантин
 *   `bad-outbox-<ts>.json`, очередь читается пустой, наружу отдаётся warning
 *   (панель не падает);
 * - переполнение очереди обрабатывается явной политикой `planEviction`:
 *   сначала дедупликация по (kind, ключ операции), затем вытеснение самых
 *   старых; факт вытеснения пишется в `outbox-dropped.json` и показывается
 *   в статусе/`last-run` полем `outboxDropped`, а не теряется молча.
 *
 * Дополнительно модуль умеет проверять единый интерфейс резервного канала
 * (H5): если у backend нет метода `sync`/`commit`/`remove`, операция не
 * вызывается вслепую, а получает понятное сообщение «резерв не поддерживает
 * операцию X». Сырое «remote.sync is not a function» в панель не попадает.
 */
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeleted, readDeletionLedger } from './deletion-ledger.mjs'

export const OUTBOX_FILE = 'outbox.json'
export const OUTBOX_VERSION = 1
/** Сколько id помещается в одну операцию удаления: группа целиком, но без роста. */
export const OUTBOX_DELETE_IDS_LIMIT = 200
/** Сколько операций держим, чтобы файл не рос бесконечно. */
export const OUTBOX_LIMIT = 100
/** Жёсткий предел чтения: защита от вручную раздутого файла, не политика. */
export const OUTBOX_HARD_LIMIT = 5_000
/** Переменная окружения: лимит очереди без правки конфига (host/CLI). */
export const OUTBOX_LIMIT_ENV = 'DSH_SYNC_OUTBOX_LIMIT'
/** История вытесненных операций: отдельный файл рядом с очередью. */
export const OUTBOX_DROPPED_FILE = 'outbox-dropped.json'
/** Отметка о последнем битом файле (карантин): для статуса и диагностики. */
export const OUTBOX_QUARANTINE_FILE = 'outbox-quarantine.json'
/** Имя карантинного файла: bad-outbox-<ts>.json. */
export const OUTBOX_QUARANTINE_PREFIX = 'bad-outbox-'
/** Сколько событий вытеснения храним в истории (файл не растёт бесконечно). */
export const OUTBOX_DROPPED_HISTORY_LIMIT = 20
/** Temp-файлы старше этого возраста подчищаются при следующей записи. */
export const OUTBOX_TEMP_MAX_AGE_MS = 60_000
/** Типы операций: ровно те, что аудит требует в очереди. */
export const OUTBOX_TYPES = Object.freeze(['push', 'delete', 'mode'])
/**
 * Типы, которые вытесняются в последнюю очередь: потеря push означает, что
 * локальная сессия может вообще не попасть в зеркало. Если вытеснить всё
 * равно приходится (очередь целиком из push), это явно сообщается в warning.
 */
export const OUTBOX_PROTECTED_TYPES = Object.freeze(['push'])
/** После стольких попыток пауза выходит на максимум. */
export const OUTBOX_MAX_ATTEMPTS = 12
/** Базовая пауза перед повтором. */
export const OUTBOX_BASE_DELAY_MS = 30_000
/** Максимальная пауза между повторами — час. */
export const OUTBOX_MAX_DELAY_MS = 60 * 60_000
/** Таймаут одной операции по умолчанию (аудит: 5–10 с на закрытие). */
export const OUTBOX_OP_TIMEOUT_MS = 10_000
/** Таймаут flush при закрытии DSH: не держим выход дольше этого. */
export const OUTBOX_SHUTDOWN_TIMEOUT_MS = 8_000

/** Единый интерфейс бэкенда: какие методы обязательны. */
export const BACKEND_METHODS = Object.freeze(['list', 'sync', 'commit', 'remove'])
/** Человекочитаемые названия операций backend для сообщений. */
export const BACKEND_OPERATION_LABELS = Object.freeze({
  list: 'получение списка',
  sync: 'синхронизация',
  commit: 'фиксация изменений',
  remove: 'удаление из резерва',
  lightProbe: 'лёгкая сверка',
})

/** Путь к файлу очереди. */
export function outboxPath(home) {
  return join(home, 'dsh-sync', OUTBOX_FILE)
}

/** Каталог состояния синхронизации. */
function outboxDir(home) {
  return join(home, 'dsh-sync')
}

/** Путь к истории вытеснений. */
export function outboxDroppedPath(home) {
  return join(outboxDir(home), OUTBOX_DROPPED_FILE)
}

/** Путь к отметке о карантине битого файла. */
export function outboxQuarantinePath(home) {
  return join(outboxDir(home), OUTBOX_QUARANTINE_FILE)
}

function isoNow(now) {
  const value = now instanceof Date ? now.getTime() : Number(now ?? Date.now())
  return new Date(Number.isFinite(value) ? value : Date.now()).toISOString()
}

/** Пауза перед следующей попыткой: 30 с, 60 с, 2 мин … не больше часа. */
export function backoffDelay(attempts, options = {}) {
  const base = Number.isFinite(options.baseMs) ? options.baseMs : OUTBOX_BASE_DELAY_MS
  const max = Number.isFinite(options.maxMs) ? options.maxMs : OUTBOX_MAX_DELAY_MS
  const count = Math.max(1, Math.trunc(Number(attempts) || 1))
  return Math.min(base * 2 ** (count - 1), max)
}

/**
 * Идентификаторы из payload операции удаления: `ids[]` (группа), а для старых
 * записей — одиночный `id`. Дубли и пустые значения отбрасываются.
 */
export function deletePayloadIds(payload) {
  const data = payload !== null && typeof payload === 'object' ? payload : {}
  const raw = Array.isArray(data.ids) ? data.ids : (data.id !== undefined ? [data.id] : [])
  const ids = []
  for (const value of raw) {
    const id = String(value ?? '').trim()
    if (id === '' || ids.includes(id)) continue
    ids.push(id)
    if (ids.length >= OUTBOX_DELETE_IDS_LIMIT) break
  }
  return ids
}

/** Payload операции удаления группы: всегда `ids[]`, прочие поля сохраняются. */
export function deleteOperationPayload(ids, extra = {}) {
  const payload = { ...(extra !== null && typeof extra === 'object' ? extra : {}) }
  const normalized = deletePayloadIds({ ids })
  // `id` мог остаться от старого формата: источник истины — `ids[]`.
  delete payload.id
  if (normalized.length > 0) payload.ids = normalized
  return payload
}

/**
 * Идентификаторы сессий из payload: `ids[]`, одиночный `id` или `sessionId`.
 * По ним строится ключ дедупликации вида "одна сессия — одна операция".
 */
function payloadSessionIds(payload) {
  const data = payload !== null && typeof payload === 'object' ? payload : {}
  const raw = Array.isArray(data.ids) ? data.ids : data.sessionId !== undefined ? [data.sessionId] : data.id !== undefined ? [data.id] : []
  return [...new Set(raw.map(value => String(value ?? '').trim()).filter(id => id !== ''))].sort()
}

/** Стабильный ключ операции: по нему дубли не размножаются. */
export function operationKey(type, payload) {
  const kind = String(type ?? '').trim()
  if (!OUTBOX_TYPES.includes(kind)) return ''
  const data = payload !== null && typeof payload === 'object' ? payload : {}
  const parts = [kind]
  if (kind === 'push') {
    parts.push(String(data.action ?? 'push'))
    // Отправка в резерв — отдельная операция: не сливаем её с обычным push.
    parts.push(data.secondary === true ? 'secondary' : 'primary')
    // Одиночная сессия в payload (новый формат/расширение) — тоже часть ключа.
    const ids = payloadSessionIds(data)
    if (ids.length > 0) parts.push(`ids=${ids.join(',')}`)
  }
  if (kind === 'mode') {
    parts.push(String(data.mode ?? 'cloud'))
    parts.push(Array.isArray(data.ids) ? [...data.ids].map(String).sort().join(',') : '')
  }
  if (kind === 'delete') {
    // Удаление облачной копии локальной сессии — отдельный сценарий: не сливаем
    // его с групповым удалением сессий.
    parts.push(data.cloudCopy === true ? 'cloud-copy' : 'group')
    // Одна операция — вся группа: ключ — отсортированный список id.
    parts.push(deletePayloadIds(data).sort().join(','))
  }
  if (kind === 'restore') {
    if (data.all === true) parts.push('all')
    else parts.push(payloadSessionIds(data).join(','))
  }
  return parts.join(':')
}

/** Проверить и нормализовать запись очереди. */
export function normalizeOperation(operation) {
  if (operation === null || typeof operation !== 'object') return undefined
  const type = typeof operation.type === 'string' ? operation.type.trim() : ''
  if (!OUTBOX_TYPES.includes(type)) return undefined
  const payload = operation.payload !== null && typeof operation.payload === 'object' ? { ...operation.payload } : {}
  // Удаление — всегда список id: так групповое удаление (родитель + дети)
  // переживает офлайн одной операцией, а старый формат `{id}` читается.
  if (type === 'delete') {
    const ids = deletePayloadIds(payload)
    if (ids.length > 0) payload.ids = ids
  }
  const attempts = Number(operation.attempts)
  const at = typeof operation.at === 'string' && operation.at !== '' ? operation.at : isoNow()
  const nextAt = typeof operation.nextAt === 'string' ? operation.nextAt : at
  const id = typeof operation.id === 'string' && operation.id !== '' ? operation.id : `${type}-${Date.parse(at) || Date.now()}`
  return {
    id,
    type,
    payload,
    at,
    attempts: Number.isFinite(attempts) && attempts > 0 ? Math.trunc(attempts) : 0,
    lastError: typeof operation.lastError === 'string' ? operation.lastError.slice(0, 500) : '',
    nextAt,
    ...(typeof operation.errorKind === 'string' && operation.errorKind !== '' ? { errorKind: operation.errorKind } : {}),
  }
}

// --- лимит очереди ----------------------------------------------------------

/**
 * Нормализовать лимит очереди: целое от 1 до OUTBOX_HARD_LIMIT.
 * @param value — предлагаемое значение (может быть строкой из конфига/окружения)
 * @param fallback — что вернуть, если значение не число
 */
export function normalizeOutboxLimit(value, fallback = OUTBOX_LIMIT) {
  const count = Number(value)
  if (!Number.isFinite(count) || count < 1) return fallback
  return Math.min(OUTBOX_HARD_LIMIT, Math.max(1, Math.trunc(count)))
}

/**
 * Лимит из конфига: `outbox.limit` (новый блок) или устаревший `outboxLimit`.
 * undefined — в конфиге лимита нет, действует значение по умолчанию.
 */
export function outboxLimitFromConfig(config) {
  const section = config?.outbox !== null && typeof config?.outbox === 'object' ? config.outbox : {}
  const raw = section.limit ?? config?.outboxLimit
  const count = Number(raw)
  return Number.isFinite(count) && count >= 1 ? normalizeOutboxLimit(count) : undefined
}

/** Действующий лимит: явная опция → переменная окружения → OUTBOX_LIMIT. */
export function effectiveOutboxLimit(options = {}) {
  if (options !== null && typeof options === 'object' && Number.isFinite(options.limit) && options.limit >= 1) {
    return normalizeOutboxLimit(options.limit)
  }
  const env = Number(process.env[OUTBOX_LIMIT_ENV])
  if (Number.isFinite(env) && env >= 1) return normalizeOutboxLimit(env)
  return OUTBOX_LIMIT
}

// --- атомарная запись -------------------------------------------------------

function delay(ms) {
  // Не unref: пауза между попытками блокировки — единственная работа процесса,
  // и с unref-таймером Node может выйти с «unsettled top-level await».
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Коды, при которых rename на Windows может быть временно занят (антивирус). */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EEXIST'])

/**
 * rename с повторами: на Windows замена файла падает с EPERM, если его прямо
 * сейчас открыл читатель (панель, второй процесс). Читатели держат файл
 * миллисекунды, поэтому несколько коротких повторов с нарастающей паузой
 * надёжно «ловят» окно; суммарно ждём не дольше ~0,6 с.
 */
async function renameWithRetry(renameFile, from, to, attempts = 7) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await renameFile(from, to)
      return
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? error.code : undefined
      if (!RENAME_RETRY_CODES.has(code) || attempt === attempts - 1) throw error
      const pause = Math.min(10 * 2 ** attempt, 250) + Math.floor(Math.random() * 10)
      await delay(pause)
    }
  }
}

/** Сбросить каталог на диск (POSIX). На Windows каталог открыть нельзя — пропускаем. */
async function fsyncDirectory(dir) {
  if (process.platform === 'win32') return
  let handle
  try {
    handle = await open(dir, 'r')
    await handle.sync()
  } catch {
    // каталог не поддержал fsync — rename уже сделал запись видимой
  } finally {
    try {
      await handle?.close()
    } catch {
      // закрывать нечего
    }
  }
}

/**
 * Записать текст атомарно: temp рядом → fsync → rename поверх цели.
 *
 * Temp-файл создаётся в том же каталоге, поэтому rename не упирается в EXDEV.
 * При любой ошибке (включая «процесс убили» до rename) исходный файл остаётся
 * прежним, а temp удаляется.
 *
 * @param file — целевой путь
 * @param text — полное содержимое
 * @param options.hooks — подмена fs-операций для тестов (open/rename/unlink)
 */
export async function writeFileAtomic(file, text, options = {}) {
  const hooks = options.hooks ?? {}
  const openFile = typeof hooks.open === 'function' ? hooks.open : open
  const renameFile = typeof hooks.rename === 'function' ? hooks.rename : rename
  const unlinkFile = typeof hooks.unlink === 'function' ? hooks.unlink : unlink
  const dir = dirname(file)
  const name = basename(file)
  await mkdir(dir, { recursive: true })
  const temp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  let handle
  try {
    handle = await openFile(temp, 'w')
    await handle.writeFile(text, 'utf8')
    if (typeof handle.sync === 'function') await handle.sync()
    await handle.close()
    handle = undefined
    await renameWithRetry(renameFile, temp, file)
    await fsyncDirectory(dir)
  } catch (error) {
    try {
      if (handle !== undefined) await handle.close()
    } catch {
      // уже закрыт
    }
    try {
      await unlinkFile(temp)
    } catch {
      // temp не успел появиться
    }
    throw error
  }
}

/**
 * Подчистить temp-файлы, оставшиеся от прерванной записи.
 * Свежие temp не трогаем: их может писать параллельный процесс.
 * @returns сколько файлов удалено
 */
export async function cleanStaleTemps(dir, name, options = {}) {
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : OUTBOX_TEMP_MAX_AGE_MS
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const prefix = `.${name}.`
  let names
  try {
    names = await readdir(dir)
  } catch {
    return 0
  }
  let removed = 0
  for (const entry of names) {
    if (!entry.startsWith(prefix) || !entry.endsWith('.tmp')) continue
    const path = join(dir, entry)
    try {
      const info = await stat(path)
      if (now - info.mtimeMs < maxAgeMs) continue
      await unlink(path)
      removed += 1
    } catch {
      // файл уже удалён или занят — не мешает
    }
  }
  return removed
}

// --- сериализация записей в процессе ---------------------------------------

/** Очереди операций по пути: две записи одного процесса не теряют правки друг друга. */
const fileLocks = new Map()

function withFileLock(file, task) {
  const previous = fileLocks.get(file) ?? Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.then(() => {}, () => {})
  fileLocks.set(file, tail)
  void tail.finally(() => {
    if (fileLocks.get(file) === tail) fileLocks.delete(file)
  })
  return run
}

/** Сколько ждём межпроцессную блокировку очереди: записи короткие. */
export const OUTBOX_CROSS_LOCK_TIMEOUT_MS = 4_000
/** Через сколько брошенная блокировка (убитый процесс) считается протухшей. */
export const OUTBOX_CROSS_LOCK_STALE_MS = 15_000
/** Файл межпроцессной блокировки рядом с очередью. */
export const OUTBOX_LOCK_FILE = 'outbox.lock'

/**
 * Взять межпроцессную блокировку очереди (создание файла с флагом wx).
 *
 * Нужна, чтобы host и CLI, работающие одновременно, не теряли операции при
 * read-modify-write: атомарный rename защищает файл от половинчатой записи, а
 * эта блокировка — от «последний записавший затёр чужое добавление».
 *
 * @returns функцию освобождения; если блокировку взять не удалось за таймаут,
 *          возвращается no-op: атомарная запись всё равно не перемешает файл.
 */
export async function acquireOutboxLock(home, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : OUTBOX_CROSS_LOCK_TIMEOUT_MS
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : OUTBOX_CROSS_LOCK_STALE_MS
  const create = options.create !== false
  const file = join(outboxDir(home), OUTBOX_LOCK_FILE)
  if (create) {
    // Писатель создаёт каталог: иначе самый первый enqueue двух процессов шёл
    // бы без лока (каталога ещё нет) и мог затереть чужую операцию.
    try {
      await mkdir(outboxDir(home), { recursive: true })
    } catch {
      return async () => {}
    }
  } else if (!existsSync(outboxDir(home))) {
    // Читатель каталог не создаёт: иначе гонялся бы с уборкой home.
    return async () => {}
  }
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    try {
      const handle = await open(file, 'wx')
      await handle.close()
      return async () => {
        try {
          await unlink(file)
        } catch {
          // блокировку уже сняли (например, по протуханию)
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') return async () => {}
      try {
        const info = await stat(file)
        if (Date.now() - info.mtimeMs > staleMs) {
          // Блокировку держал убитый процесс: снимаем и пробуем снова.
          await unlink(file).catch(() => {})
          continue
        }
      } catch {
        // файл исчез между open и stat — пробуем снова
        continue
      }
      if (Date.now() >= deadline) return async () => {}
      await delay(8 + Math.floor(Math.random() * 17))
    }
  }
}

/**
 * Контекст «мы уже держим лок этой очереди»: readOutbox внутри
 * read-modify-write не должен пытаться взять лок повторно (иначе дедлок).
 */
const outboxLockContext = new AsyncLocalStorage()

function heldOutboxFiles() {
  return outboxLockContext.getStore()?.files ?? null
}

/** Выполнить read-modify-write очереди: лок в процессе + лок между процессами. */
export function withOutboxLock(home, task) {
  const file = outboxPath(home)
  const held = heldOutboxFiles()
  if (held !== null && held.has(file)) return task()
  return withFileLock(file, async () => {
    const release = await acquireOutboxLock(home)
    const files = new Set(held ?? [])
    files.add(file)
    try {
      return await outboxLockContext.run({ files }, task)
    } finally {
      await release()
    }
  })
}

// --- дедупликация и политика вытеснения ------------------------------------

function operationTime(operation) {
  const value = Date.parse(operation?.at)
  return Number.isFinite(value) ? value : 0
}

function operationNextTime(operation) {
  const value = Date.parse(operation?.nextAt)
  return Number.isFinite(value) ? value : operationTime(operation)
}

/** Какая из двух записей с одним ключом свежее (по at, затем nextAt). */
function fresherOperation(left, right) {
  const byAt = operationTime(left) - operationTime(right)
  if (byAt !== 0) return byAt > 0 ? left : right
  const byNext = operationNextTime(left) - operationNextTime(right)
  if (byNext !== 0) return byNext > 0 ? left : right
  return (left.attempts ?? 0) >= (right.attempts ?? 0) ? left : right
}

/** Слить дубль: свежие payload/at, но максимальный прогресс повторов сохраняем. */
function mergeDuplicate(previous, incoming) {
  const fresh = fresherOperation(previous, incoming)
  const stale = fresh === previous ? incoming : previous
  return {
    ...stale,
    ...fresh,
    attempts: Math.max(previous.attempts ?? 0, incoming.attempts ?? 0),
    lastError: fresh.lastError !== '' ? fresh.lastError : stale.lastError,
    nextAt: fresh.nextAt,
    ...(fresh.errorKind !== undefined
      ? { errorKind: fresh.errorKind }
      : stale.errorKind !== undefined
        ? { errorKind: stale.errorKind }
        : {}),
  }
}

/** Порядок операций: старые раньше новых (так flush обрабатывает по очереди). */
function compareOperations(left, right) {
  const byAt = operationTime(left) - operationTime(right)
  if (byAt !== 0) return byAt
  const leftId = String(left.id ?? '')
  const rightId = String(right.id ?? '')
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0
}

/** Ключ дедупликации: (kind + ключ операции) или id для нетиповой записи. */
export function outboxOperationKey(operation) {
  if (operation === null || typeof operation !== 'object') return ''
  const key = operationKey(operation.type, operation.payload)
  if (key !== '') return key
  const id = typeof operation.id === 'string' ? operation.id : ''
  return id === '' ? '' : `id:${id}`
}

/**
 * Слить операции и убрать дубли по ключу (kind + sessionId/ключ операции).
 * Дубль не размножается: остаётся более свежая запись с максимальным прогрессом.
 *
 * @param operations — уже лежащие в очереди
 * @param incoming — добавляемые (например, при повторной записи)
 * @returns отсортированный массив без дублей
 */
export function mergeOutbox(operations = [], incoming = []) {
  const merged = []
  const positions = new Map()
  const add = (value) => {
    const operation = normalizeOperation(value)
    if (operation === undefined) return
    const key = outboxOperationKey(operation)
    const index = positions.get(key)
    if (index === undefined) {
      positions.set(key, merged.length)
      merged.push(operation)
      return
    }
    merged[index] = mergeDuplicate(merged[index], operation)
  }
  for (const operation of Array.isArray(operations) ? operations : []) add(operation)
  for (const operation of Array.isArray(incoming) ? incoming : []) add(operation)
  return merged.sort(compareOperations)
}

/**
 * Спланировать запись очереди: дедупликация, затем вытеснение при переполнении.
 *
 * Приоритет вытеснения: сначала самые старые операции незащищённых типов
 * (`delete`/`mode`/`restore`), и только если очередь всё равно больше лимита —
 * самые старые `push`. Так отправка сессии в зеркало теряется последней;
 * если она всё же теряется, это видно в `info.kinds.push` и warning.
 *
 * @param operations — текущие операции
 * @param options.limit — лимит (иначе env/OUTBOX_LIMIT)
 * @param options.now — время события вытеснения (для тестов)
 * @param options.protectTypes — типы, вытесняемые последними
 * @param options.incoming — операции, которые тоже участвуют (сливаются)
 * @returns {{ limit: number, keep: object[], dropped: object[], info: null|{count:number,kinds:object,at:string} }}
 */
export function planEviction(operations = [], options = {}) {
  const limit = effectiveOutboxLimit(options)
  const merged = mergeOutbox(operations, options.incoming ?? [])
  if (merged.length <= limit) return { limit, keep: merged, dropped: [], info: null }
  const protectTypes = Array.isArray(options.protectTypes) ? options.protectTypes : OUTBOX_PROTECTED_TYPES
  const rank = operation => (protectTypes.includes(operation.type) ? 1 : 0)
  const candidates = merged
    .map(operation => ({ operation, rank: rank(operation) }))
    .sort((left, right) => left.rank - right.rank || compareOperations(left.operation, right.operation))
  const overflow = merged.length - limit
  const chosen = candidates.slice(0, overflow)
  const evicted = new Set(chosen.map(entry => entry.operation))
  const dropped = chosen.map(entry => entry.operation)
  const keep = merged.filter(operation => !evicted.has(operation))
  const kinds = {}
  for (const operation of dropped) kinds[operation.type] = (kinds[operation.type] ?? 0) + 1
  return { limit, keep, dropped, info: { count: dropped.length, kinds, at: isoNow(options.now) } }
}

/** Человекочитаемое предупреждение о вытеснении (UI/статус/last-run). */
export function describeOutboxDropped(info) {
  if (info === null || typeof info !== 'object') return ''
  const count = Number(info.count)
  if (!Number.isFinite(count) || count <= 0) return ''
  const kinds = info.kinds !== null && typeof info.kinds === 'object' ? info.kinds : {}
  const parts = Object.entries(kinds).map(([kind, value]) => `${kind}: ${Number(value) || 0}`)
  const pushes = Number(kinds.push ?? 0) || 0
  const when = typeof info.at === 'string' && info.at !== '' ? ` (${info.at})` : ''
  const head = `Очередь повторов переполнена: вытеснено ${count} операций${parts.length > 0 ? ` — ${parts.join(', ')}` : ''}${when}.`
  if (pushes === 0) return head
  return `${head} Важно: среди них ${pushes} отправок push — эти изменения могут не попасть в зеркало автоматически.`
}

// --- история вытеснений и карантин ----------------------------------------

/** Нормализовать запись о вытеснении: только count/kinds/at(+total). */
function normalizeDroppedInfo(parsed) {
  if (parsed === null || typeof parsed !== 'object') return null
  const count = Number(parsed.count)
  const at = typeof parsed.at === 'string' && parsed.at !== '' ? parsed.at : ''
  if (!Number.isFinite(count) || count <= 0 || at === '') return null
  const kinds = {}
  if (parsed.kinds !== null && typeof parsed.kinds === 'object' && !Array.isArray(parsed.kinds)) {
    for (const [kind, value] of Object.entries(parsed.kinds)) {
      const normalized = Number(value)
      if (Number.isFinite(normalized) && normalized > 0) kinds[kind] = Math.trunc(normalized)
    }
  }
  const total = Number(parsed.total)
  return {
    count: Math.trunc(count),
    kinds,
    at,
    total: Number.isFinite(total) && total >= count ? Math.trunc(total) : Math.trunc(count),
  }
}

/** Последнее вытеснение из `outbox-dropped.json`; null — вытеснений не было. */
export async function readOutboxDropped(home) {
  try {
    return normalizeDroppedInfo(JSON.parse(await readFile(outboxDroppedPath(home), 'utf8')))
  } catch {
    return null
  }
}

/** Записать событие вытеснения в историю (атомарно, с ограничением размера). */
async function recordOutboxDropped(home, info) {
  const path = outboxDroppedPath(home)
  return withFileLock(path, async () => {
    let previous = null
    try {
      previous = JSON.parse(await readFile(path, 'utf8'))
    } catch {
      previous = null
    }
    const entries = Array.isArray(previous?.entries)
      ? previous.entries.filter(entry => entry !== null && typeof entry === 'object' && Number(entry.count) > 0).slice(-OUTBOX_DROPPED_HISTORY_LIMIT)
      : []
    entries.push({ at: info.at, count: info.count, kinds: { ...info.kinds } })
    while (entries.length > OUTBOX_DROPPED_HISTORY_LIMIT) entries.shift()
    const previousTotal = Number(previous?.total)
    const total = (Number.isFinite(previousTotal) && previousTotal > 0 ? previousTotal : 0) + info.count
    const doc = { version: 1, at: info.at, count: info.count, kinds: { ...info.kinds }, total, entries }
    await writeFileAtomic(path, `${JSON.stringify(doc, null, 2)}\n`)
    return { at: info.at, count: info.count, kinds: { ...info.kinds }, total }
  })
}

/** Очистить историю вытеснений (используется тестами и ручной диагностикой). */
export async function clearOutboxDropped(home) {
  try {
    await unlink(outboxDroppedPath(home))
    return true
  } catch {
    return false
  }
}

/** Отметка о последнем карантине битого outbox.json; null — карантина не было. */
export async function readOutboxQuarantine(home) {
  try {
    const parsed = JSON.parse(await readFile(outboxQuarantinePath(home), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    const at = typeof parsed.at === 'string' ? parsed.at : ''
    if (at === '') return null
    return {
      at,
      file: typeof parsed.file === 'string' ? parsed.file : '',
      reason: typeof parsed.reason === 'string' ? parsed.reason : '',
    }
  } catch {
    return null
  }
}

async function recordOutboxQuarantine(home, info) {
  const path = outboxQuarantinePath(home)
  try {
    await withFileLock(path, () => writeFileAtomic(path, `${JSON.stringify({ version: 1, ...info }, null, 2)}\n`))
  } catch {
    // отметка вспомогательная: карантин уже случился
  }
}

/**
 * Убрать битый файл очереди в карантин `bad-outbox-<ts>.json`.
 * Если переименовать не удалось (файл занят), сохраняем копию содержимого —
 * битый файл не должен оставаться на месте и ломать каждый следующий запуск.
 *
 * @returns {{ at: string, path: string, reason: string } | null}
 */
export async function quarantineOutbox(home, fallbackText = '', reason = 'invalid-json') {
  const dir = outboxDir(home)
  const file = outboxPath(home)
  const at = isoNow()
  const stamp = at.replace(/[:.]/g, '-')
  const target = join(dir, `${OUTBOX_QUARANTINE_PREFIX}${stamp}.json`)
  let path = ''
  try {
    await mkdir(dir, { recursive: true })
    if (existsSync(file)) {
      await rename(file, target)
      path = target
    } else if (typeof fallbackText === 'string' && fallbackText !== '') {
      await writeFileAtomic(target, fallbackText)
      path = target
    }
  } catch {
    if (typeof fallbackText === 'string' && fallbackText !== '') {
      try {
        await writeFileAtomic(target, fallbackText)
        path = target
        // Копия сохранена — битый оригинал убираем, иначе он ломает чтение снова.
        await unlink(file)
      } catch {
        path = ''
      }
    }
  }
  await recordOutboxQuarantine(home, { at, file: path, reason })
  return path === '' ? null : { at, path, reason }
}

// --- чтение и запись --------------------------------------------------------

/** Разобрать JSON очереди с диагностикой (битый файл ≠ пустая очередь молча). */
export function parseOutboxDetailed(text) {
  const empty = { version: OUTBOX_VERSION, operations: [] }
  if (typeof text !== 'string' || text.trim() === '') return { data: empty, corrupt: false, reason: '', truncated: false }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { data: empty, corrupt: true, reason: 'invalid-json', truncated: false }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { data: empty, corrupt: true, reason: 'invalid-shape', truncated: false }
  }
  const raw = Array.isArray(parsed.operations) ? parsed.operations : []
  const truncated = raw.length > OUTBOX_HARD_LIMIT
  const operations = mergeOutbox(raw.slice(0, OUTBOX_HARD_LIMIT))
  return { data: { version: OUTBOX_VERSION, operations }, corrupt: false, reason: '', truncated }
}

/** Разобрать содержимое файла очереди: битый JSON — пустая очередь. */
export function parseOutbox(text) {
  return parseOutboxDetailed(text).data
}

/**
 * Прочитать очередь под тем же локом, что и запись.
 *
 * На Windows rename поверх файла падает с EPERM, пока его кто-то держит
 * открытым на чтение. Поэтому все штатные читатели (панель, flush) берут лок
 * очереди: окно «читатель открыл → писатель переименовывает» не возникает.
 * Внутри уже взятого лока чтение идёт напрямую (без рекурсии).
 *
 * @param options.lock — false: прочитать без лока (диагностика/тесты)
 * @param options.lockTimeoutMs — сколько ждать лок на чтение (по умолчанию 500 мс)
 */
export async function readOutbox(home, options = {}) {
  const file = outboxPath(home)
  // Файла нет — читать нечего и лок не нужен (не создаём каталог из читателя).
  if (!existsSync(file)) return { version: OUTBOX_VERSION, operations: [] }
  const held = heldOutboxFiles()
  if (options.lock === false || (held !== null && held.has(file))) return readOutboxUnlocked(home)
  return withFileLock(file, async () => {
    const release = await acquireOutboxLock(home, {
      timeoutMs: Number.isFinite(options.lockTimeoutMs) ? options.lockTimeoutMs : 500,
      create: false,
    })
    try {
      return await outboxLockContext.run({ files: new Set([file]) }, () => readOutboxUnlocked(home))
    } finally {
      await release()
    }
  })
}

/** Чтение без лока: вызывается только внутри уже взятого лока или явно. */
async function readOutboxUnlocked(home) {
  const file = outboxPath(home)
  if (!existsSync(file)) return { version: OUTBOX_VERSION, operations: [] }
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return { version: OUTBOX_VERSION, operations: [] }
  }
  const detailed = parseOutboxDetailed(text)
  if (detailed.corrupt) {
    const quarantine = await quarantineOutbox(home, text, detailed.reason)
    return {
      version: OUTBOX_VERSION,
      operations: [],
      warning: {
        code: 'outbox-corrupt',
        reason: detailed.reason,
        file: quarantine?.path ?? '',
        at: quarantine?.at ?? isoNow(),
        message: quarantine === null
          ? 'Файл очереди повреждён: прочитать его не удалось, очередь пуста.'
          : `Файл очереди повреждён и перемещён в карантин ${basename(quarantine.path)} — очередь пуста, операции можно восстановить из карантина вручную.`,
      },
    }
  }
  const data = detailed.data
  if (detailed.truncated) {
    data.warning = {
      code: 'outbox-truncated',
      at: isoNow(),
      message: `Файл очереди больше ${OUTBOX_HARD_LIMIT} операций — прочитаны первые ${OUTBOX_HARD_LIMIT}, остальные не тронуты.`,
    }
  }
  return data
}

/**
 * Записать очередь с явной политикой: дедупликация → вытеснение → атомарная
 * запись. Факт вытеснения пишется в историю и возвращается вызывающему.
 *
 * @returns {{ count: number, limit: number, dropped: null|{count:number,kinds:object,at:string,total:number} }}
 */
export async function writeOutboxPolicy(home, data, options = {}) {
  const operations = Array.isArray(data?.operations) ? data.operations : []
  const plan = planEviction(operations, {
    limit: options.limit,
    now: options.now,
    protectTypes: options.protectTypes,
  })
  await mkdir(outboxDir(home), { recursive: true })
  await writeFileAtomic(outboxPath(home), `${JSON.stringify({ version: OUTBOX_VERSION, operations: plan.keep }, null, 2)}\n`)
  // Оборванная запись могла оставить temp: старые подчищаем, свежие не трогаем
  // (их может писать параллельный процесс).
  await cleanStaleTemps(outboxDir(home), OUTBOX_FILE)
  const dropped = plan.info === null ? null : await recordOutboxDropped(home, plan.info)
  return { count: plan.keep.length, limit: plan.limit, dropped }
}

/** Записать очередь (атомарно, с политикой вытеснения). Возвращает длину. */
export async function writeOutbox(home, data, options = {}) {
  const written = await writeOutboxPolicy(home, data, options)
  return written.count
}

/** Свободный id операции: не пересекается с уже лежащими в очереди. */
function nextOperationId(type, operations) {
  const stamp = Date.now()
  const used = new Set(operations.map(item => item.id))
  let index = 1
  let id = `${type}-${stamp}-${index}`
  while (used.has(id)) {
    index += 1
    id = `${type}-${stamp}-${index}`
  }
  return id
}

/**
 * Поставить операцию в очередь (или обновить уже стоящую с тем же ключом).
 * @returns {{ added: boolean, operation: object, count: number, dropped?: object }}
 */
export async function enqueueOutbox(home, { type, payload = {}, at = Date.now(), error = '', errorKind = '', limit } = {}) {
  const operation = normalizeOperation({
    type,
    payload,
    at: isoNow(at),
    nextAt: isoNow(at),
    attempts: 0,
    lastError: error,
    errorKind,
  })
  if (operation === undefined) return { added: false, operation: undefined, count: 0 }
  return withOutboxLock(home, async () => {
    const data = await readOutbox(home)
    const key = operationKey(operation.type, operation.payload)
    const existing = data.operations.find(item => operationKey(item.type, item.payload) === key)
    if (existing !== undefined) {
      // Операция уже в очереди: не размножаем, только обновляем текст ошибки и
      // возвращаем паузу на «сейчас», чтобы ближайший flush попробовал снова.
      existing.lastError = operation.lastError
      existing.nextAt = isoNow(at)
      existing.at = existing.at ?? operation.at
      if (operation.errorKind !== '') existing.errorKind = operation.errorKind
    } else {
      operation.id = nextOperationId(operation.type, data.operations)
      data.operations.push(operation)
    }
    const written = await writeOutboxPolicy(home, data, { limit })
    return {
      added: existing === undefined,
      operation: existing ?? operation,
      count: written.count,
      ...(written.dropped !== null ? { dropped: written.dropped } : {}),
    }
  })
}

/**
 * Поставить в очередь удаление группы сессий (родитель + субагенты).
 *
 * Офлайн-удаление не должно размножать операции: все ещё не выполненные
 * групповые удаления сливаются в одну запись с общим списком `ids[]`, чтобы
 * повтор при flush применил группу целиком. Удаление облачной копии локальной
 * сессии (`payload.cloudCopy`) — отдельный сценарий, его не сливаем.
 *
 * @param home каталог DSH
 * @param ids id сессий группы (могут быть короткими — приводятся к строке)
 * @param options.error/errorKind — почему операция отложена
 * @param options.extra — дополнительные поля payload (например projectId)
 * @returns {{ added: boolean, operation?: object, ids: string[], count: number }}
 */
export async function enqueueDelete(home, ids, { at = Date.now(), error = '', errorKind = '', limit, ...extra } = {}) {
  return withOutboxLock(home, async () => {
    const data = await readOutbox(home)
    const incoming = deletePayloadIds({ ids })
    if (incoming.length === 0) {
      return { added: false, operation: undefined, ids: [], count: data.operations.length }
    }
    const groupOperations = data.operations.filter(item => item.type === 'delete' && item.payload?.cloudCopy !== true)
    const merged = []
    for (const id of incoming) merged.push(id)
    for (const operation of groupOperations) {
      for (const id of deletePayloadIds(operation.payload)) {
        if (!merged.includes(id)) merged.push(id)
      }
    }
    if (groupOperations.length > 0) {
      data.operations = data.operations.filter(item => !groupOperations.includes(item))
    }
    const operation = normalizeOperation({
      type: 'delete',
      payload: deleteOperationPayload(merged, extra),
      at: isoNow(at),
      nextAt: isoNow(at),
      attempts: 0,
      lastError: error,
      errorKind,
    })
    operation.id = nextOperationId('delete', data.operations)
    data.operations.push(operation)
    const written = await writeOutboxPolicy(home, data, { limit })
    return {
      added: true,
      operation,
      ids: merged.slice(0, OUTBOX_DELETE_IDS_LIMIT),
      count: written.count,
      ...(written.dropped !== null ? { dropped: written.dropped } : {}),
    }
  })
}

/** Убрать операцию из очереди по id. */
export async function removeOutbox(home, id) {
  return withOutboxLock(home, async () => {
    const data = await readOutbox(home)
    const before = data.operations.length
    data.operations = data.operations.filter(item => item.id !== id)
    if (data.operations.length === before) return false
    await writeOutboxPolicy(home, data)
    return true
  })
}

/** Обновить поля операции (attempts/lastError/nextAt). */
export async function updateOutbox(home, id, patch = {}) {
  return withOutboxLock(home, async () => {
    const data = await readOutbox(home)
    const operation = data.operations.find(item => item.id === id)
    if (operation === undefined) return false
    if (Number.isFinite(patch.attempts)) operation.attempts = Math.trunc(patch.attempts)
    if (typeof patch.lastError === 'string') operation.lastError = patch.lastError.slice(0, 500)
    if (typeof patch.nextAt === 'string') operation.nextAt = patch.nextAt
    await writeOutboxPolicy(home, data)
    return true
  })
}

/**
 * Короткая сводка для панели: счётчик «в очереди: N», последняя ошибка,
 * последнее вытеснение и карантин битого файла (если были).
 */
export async function outboxSummary(home, options = {}) {
  const [data, dropped, quarantine] = await Promise.all([
    readOutbox(home),
    readOutboxDropped(home),
    readOutboxQuarantine(home),
  ])
  const pending = data.operations.map(item => ({
    id: item.id,
    type: item.type,
    attempts: item.attempts,
    at: item.at,
    nextAt: item.nextAt,
    lastError: item.lastError,
    ...(item.errorKind !== undefined ? { errorKind: item.errorKind } : {}),
  }))
  const lastError = pending.length === 0
    ? ''
    : [...pending].reverse().find(item => item.lastError !== '')?.lastError ?? ''
  return {
    count: pending.length,
    pending,
    lastError,
    limit: effectiveOutboxLimit(options),
    dropped,
    ...(quarantine !== null ? { quarantine } : {}),
    ...(data.warning !== undefined ? { warning: data.warning } : {}),
  }
}

// --- единый интерфейс бэкендов (H5) ---------------------------------------

/** Умеет ли backend операцию единого интерфейса. */
export function backendSupports(backend, operation) {
  if (backend === null || backend === undefined) return false
  if (typeof backend[operation] !== 'function') return false
  // Если backend объявил возможности и операция выключена — доверяем ему.
  const capabilities = backend.capabilities
  if (capabilities !== null && typeof capabilities === 'object' && capabilities[operation] === false) return false
  return true
}

/** Сообщение «резерв не поддерживает операцию X». */
export function unsupportedBackendMessage(operation, kind = 'резерв') {
  const label = BACKEND_OPERATION_LABELS[operation] ?? String(operation ?? 'операция')
  return `${kind} не поддерживает операцию «${label}» — данные сохранены, повторим позже`
}

/**
 * Привести ошибку вызова backend к понятному виду.
 *
 * Узнаём три случая: сырое «remote.sync is not a function», явный код
 * `reserve/unsupported` от нового интерфейса и собственную проверку
 * `backendSupports`. Остальные ошибки возвращаем как есть.
 * @returns {{ message: string, code: string, unsupported: boolean }}
 */
export function classifyBackendFailure(error, { operation, kind = 'резерв' } = {}) {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
  if (code === 'reserve/unsupported') {
    return { message: raw !== '' ? raw : unsupportedBackendMessage(operation, kind), code, unsupported: true }
  }
  if (/is not a function|is not a constructor/i.test(raw)) {
    return { message: unsupportedBackendMessage(operation, kind), code: 'reserve/unsupported', unsupported: true }
  }
  if (/не поддерживает операцию/i.test(raw)) {
    return { message: raw, code: 'reserve/unsupported', unsupported: true }
  }
  return { message: raw, code, unsupported: false }
}

// --- flush -----------------------------------------------------------------

/** Обернуть промис таймаутом: { timedOut, value }. */
async function withTimeout(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return { timedOut: false, value: await promise }
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
    timer.unref?.()
  })
  try {
    const result = await Promise.race([promise.then(value => ({ timedOut: false, value })), timeout])
    return result
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Выполнить операции, которым пришло время, и обновить файл очереди.
 *
 * @param home каталог DSH
 * @param options.handlers — { push?, delete?, mode?, restore? } функции (op) → boolean|Promise<boolean>
 * @param options.now — текущее время (для тестов)
 * @param options.opTimeoutMs — таймаут одной операции
 * @param options.totalTimeoutMs — общий бюджет цикла (при закрытии — 5–10 с)
 * @param options.max — сколько операций за один цикл
 * @param options.limit — лимит очереди при записи
 * @returns {{ flushed: string[], failed: string[], skipped: number, timedOut: boolean, remaining: number, results: object[], dropped: object[] }}
 */
export async function flushOutbox(home, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const opTimeoutMs = Number.isFinite(options.opTimeoutMs) ? options.opTimeoutMs : OUTBOX_OP_TIMEOUT_MS
  const totalTimeoutMs = Number.isFinite(options.totalTimeoutMs) ? options.totalTimeoutMs : OUTBOX_OP_TIMEOUT_MS
  const handlers = options.handlers ?? {}
  const max = Number.isFinite(options.max) ? Math.max(1, Math.trunc(options.max)) : 10
  const data = await readOutbox(home)
  const ready = data.operations
    .filter(item => Date.parse(item.nextAt) <= now)
    .slice(0, max)
  const result = {
    flushed: [],
    failed: [],
    skipped: data.operations.length - ready.length,
    timedOut: false,
    remaining: data.operations.length,
    results: [],
    dropped: [],
  }
  // Ledger сильнее очереди: операции по уже удалённым id повторять не нужно,
  // а битый журнал — fail-closed (такие операции не исполняются).
  let outboxLedger
  try {
    outboxLedger = await readDeletionLedger({ home, repoDir: typeof options.repoDir === 'string' ? options.repoDir : undefined })
  } catch {
    outboxLedger = { ok: false, ids: new Set() }
  }
  if (outboxLedger.ok !== true) {
    result.skipped += ready.length
    result.ledgerCorrupt = true
    return result
  }
  if (ready.length === 0) return result

  const deadline = Date.now() + totalTimeoutMs
  for (const operation of ready) {
    if (Date.now() >= deadline) {
      result.timedOut = true
      break
    }
    const handler = handlers[operation.type]
    const ledgerIds = deletePayloadIds(operation.payload)
    if (ledgerIds.length > 0 && ledgerIds.every(id => isDeleted(outboxLedger, id))) {
      // Все id уже в ledger: операция выполнена (повтор после сбоя записи
      // очереди), снимаем её без вызова обработчика.
      await withOutboxLock(home, async () => {
        const fresh = await readOutbox(home)
        fresh.operations = fresh.operations.filter(item => item.id !== operation.id)
        await writeOutboxPolicy(home, fresh, { limit: options.limit })
      })
      result.flushed.push(operation.id)
      result.results.push({ id: operation.id, type: operation.type, ok: true, message: 'already in deletion ledger' })
      continue
    }
    if (typeof handler !== 'function') {
      // Нет обработчика — операция остаётся в очереди, но не считается ошибкой.
      result.skipped += 1
      continue
    }
    let ok = false
    let message = ''
    let timedOut = false
    try {
      const budget = Math.min(opTimeoutMs, Math.max(1, deadline - Date.now()))
      const outcome = await withTimeout(Promise.resolve().then(() => handler(operation)), budget)
      if (outcome.timedOut === true) {
        timedOut = true
        result.timedOut = true
        message = `операция не уложилась в ${Math.round(budget / 1000)} с — повторим позже`
      } else {
        ok = outcome.value === true || outcome.value?.ok === true
        if (!ok) message = typeof outcome.value?.message === 'string' ? outcome.value.message : 'операция не выполнена'
      }
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    // Читаем и пишем под локом: параллельные enqueue этой же очереди не теряются.
    await withOutboxLock(home, async () => {
      const fresh = await readOutbox(home)
      const current = fresh.operations.find(item => item.id === operation.id)
      if (current === undefined) {
        // Операцию уже сняли (например, успешный повтор из другого flush).
        result.results.push({ id: operation.id, type: operation.type, ok: true, message: '' })
        result.flushed.push(operation.id)
        return
      }
      if (ok) {
        fresh.operations = fresh.operations.filter(item => item.id !== operation.id)
        const written = await writeOutboxPolicy(home, fresh, { limit: options.limit })
        if (written.dropped !== null) result.dropped.push(written.dropped)
        result.flushed.push(operation.id)
        result.results.push({ id: operation.id, type: operation.type, ok: true, message: '' })
        return
      }
      const attempts = current.attempts + 1
      current.attempts = attempts
      current.lastError = message.slice(0, 500)
      current.nextAt = isoNow(now + backoffDelay(attempts))
      const written = await writeOutboxPolicy(home, fresh, { limit: options.limit })
      if (written.dropped !== null) result.dropped.push(written.dropped)
      result.failed.push(operation.id)
      result.results.push({ id: operation.id, type: operation.type, ok: false, message, timedOut })
    })
    if (timedOut) break
  }
  result.remaining = (await readOutbox(home)).operations.length
  return result
}
