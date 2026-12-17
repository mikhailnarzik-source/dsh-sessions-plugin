/**
 * Кеш проекций DSH (`storages/session_projcache/sessions/<id>.json`).
 *
 * Список холодных сессий в левой панели DSH берёт заголовок не из лога, а из
 * строки `title` этого кеша. Если файла нет (новая сессия приехала из зеркала,
 * либо плагин удалил кеш при обновлении лога), строка показывается как
 * «Без названия», пока сессию не откроют. Здесь мы после каждой записи лога
 * кладём в кеш строки `title` и `sessionListMetadata` — те же свёртки, что
 * делает ядро DSH, — и не стираем кеш целиком без нужды.
 *
 * Формат записи (`{ version, record: { identity, rows } }`) — публичный
 * контракт `dsh-session-projection-cache`; строка — `{ ver, seq, val }`.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MAGIC } from './format.mjs'
import { decodeFrame, frameSlices } from './frames.mjs'

export const PROJECTION_CACHE_DIR = join('storages', 'session_projcache', 'sessions')
/** Версия домена на случай, если рядом нет ни одного файла-образца. */
export const PROJECTION_CACHE_VERSION = 7

/** Путь файла кеша проекций сессии. */
export function projectionCacheFile(home, sessionId) {
  return join(home, PROJECTION_CACHE_DIR, `${sessionId}.json`)
}

function applyProjectionEvent(snapshot, event) {
  if (event === null || typeof event !== 'object') return
  if (Number.isFinite(event.seq) && event.seq > snapshot.lastSeq) snapshot.lastSeq = event.seq
  if (event.type === 'session/title' && typeof event.data?.title === 'string') {
    const title = event.data.title.replace(/\s+/g, ' ').trim().slice(0, 160)
    if (title !== '') {
      snapshot.title = title
      snapshot.titleSeq = Number.isFinite(event.seq) ? event.seq : -1
    }
  }
  if (event.type === 'turn/start') snapshot.blank = false
  if (event.type === 'user/message' && event.data?.source?.kind === 'user' && Number.isFinite(event.time)) {
    snapshot.lastPromptAt = event.time
  }
}

/**
 * Свёртки ядра `title` и `sessionListMetadata` по логу сессии.
 * Лог большой? Функция линейна по файлу и нужна только при записи нового лога.
 * @returns {{title:string,titleSeq:number,lastSeq:number,blank:boolean,lastPromptAt:number|null}}
 */
export function projectionSnapshotFromLog(bytes) {
  const snapshot = { title: '', titleSeq: -1, lastSeq: -1, blank: true, lastPromptAt: null }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return snapshot
  const zstd = bytes.length >= 4 && bytes[0] === MAGIC[0] && bytes[1] === MAGIC[1] && bytes[2] === MAGIC[2] && bytes[3] === MAGIC[3]
  if (zstd) {
    let slices = []
    try {
      slices = frameSlices(bytes)
    } catch {
      slices = []
    }
    if (slices.length > 0) {
      for (const [start, end] of slices) {
        let text
        try {
          text = decodeFrame(bytes, start, end).toString('utf8')
        } catch {
          continue
        }
        for (const line of text.split('\n')) {
          if (!line.includes('{')) continue
          let event
          try {
            event = JSON.parse(line)
          } catch {
            continue
          }
          applyProjectionEvent(snapshot, event)
        }
      }
      return snapshot
    }
  }
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.includes('{')) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    applyProjectionEvent(snapshot, event)
  }
  return snapshot
}

/** Identity записи кеша по заголовку сессии (как её пишет DSH). */
export function projectionIdentityOf(header) {
  return {
    formatVersion: Number.isFinite(Number(header?.version)) ? Number(header.version) : 4,
    createdAt: Number.isFinite(Number(header?.createdAt)) ? Number(header.createdAt) : 0,
    cwd: typeof header?.cwd === 'string' ? header.cwd : '',
    isSeeded: header?.isSeeded === true,
    inheritedEventCount: 0,
  }
}

/**
 * Совпадает ли запись кеша с заголовком по жизненному циклу. Проверка та же,
 * что у `checkpointRowsForHeader` в DSH: inheritedEventCount здесь не важен.
 */
export function projectionRecordMatchesHeader(record, header) {
  if (record === null || record === undefined || typeof record !== 'object') return false
  const identity = record.identity
  if (identity === null || typeof identity !== 'object') return false
  const expected = projectionIdentityOf(header)
  return identity.formatVersion === expected.formatVersion
    && identity.createdAt === expected.createdAt
    && identity.cwd === expected.cwd
    && (identity.isSeeded === true) === expected.isSeeded
}

/** Минимальная запись кеша: заголовок (+ метаданные списка, если известны). */
export function minimalProjectionRecord(header, title, options = {}) {
  const rows = {}
  if (typeof title === 'string' && title.trim() !== '') {
    rows.title = { ver: 1, seq: Number.isFinite(options.titleSeq) ? options.titleSeq : -1, val: title.replace(/\s+/g, ' ').trim().slice(0, 160) }
  }
  if (Number.isFinite(options.lastSeq) || options.blank !== undefined) {
    rows.sessionListMetadata = {
      ver: 1,
      seq: Number.isFinite(options.lastSeq) ? options.lastSeq : -1,
      val: { blank: options.blank !== false, lastPromptAt: Number.isFinite(options.lastPromptAt) ? options.lastPromptAt : null },
    }
  }
  return { identity: projectionIdentityOf(header), rows }
}

async function cacheVersionOf(file, existing) {
  if (existing !== null && existing !== undefined && Number.isInteger(existing.version)) return existing.version
  try {
    const dir = dirname(file)
    const names = (await readdir(dir)).filter(name => name.endsWith('.json')).slice(0, 8)
    for (const name of names) {
      try {
        const sample = JSON.parse(await readFile(join(dir, name), 'utf8'))
        if (Number.isInteger(sample?.version)) return sample.version
      } catch {
        // битый сосед не повод падать
      }
    }
  } catch {
    // каталога ещё нет — ниже версия по умолчанию
  }
  return PROJECTION_CACHE_VERSION
}

async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(value)}\n`, 'utf8')
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Обновить кеш проекций после записи лога сессии.
 *
 * @param {object} options
 * @param {string} options.home DSH home
 * @param {string} options.sessionId id сессии (как в заголовке лога)
 * @param {Buffer} options.bytes новый лог целиком
 * @param {object} [options.header] заголовок лога (если уже прочитан)
 * @param {boolean} [options.keepRows] true — лог дописан (fast-forward), и
 *   остальные строки кеша всё ещё верны: их сохраняем, title и метаданные
 *   обновляем. false — лог заменён/импортирован: оставляем только безопасные
 *   строки (title и sessionListMetadata), чтобы не подсунуть чужие проекции.
 */
export async function writeProjectionCacheAfterWrite({ home, sessionId, bytes, header, keepRows = false }) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  if (header === null || header === undefined || typeof header !== 'object') return false
  if (!Number.isFinite(Number(header.createdAt))) return false
  const snapshot = projectionSnapshotFromLog(bytes)
  const file = projectionCacheFile(home, sessionId)
  let existing = null
  try {
    existing = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    existing = null
  }
  let rows = {}
  let identity = projectionIdentityOf(header)
  if (keepRows && existing !== null && existing !== undefined && projectionRecordMatchesHeader(existing.record, header)) {
    rows = { ...(existing.record.rows ?? {}) }
    identity = existing.record.identity
  }
  if (snapshot.title !== '') rows.title = { ver: 1, seq: snapshot.titleSeq, val: snapshot.title }
  else delete rows.title
  rows.sessionListMetadata = {
    ver: 1,
    seq: snapshot.lastSeq,
    val: { blank: snapshot.blank, lastPromptAt: snapshot.lastPromptAt },
  }
  const version = await cacheVersionOf(file, existing)
  try {
    await writeJsonAtomic(file, { version, record: { identity, rows } })
    return true
  } catch {
    return false
  }
}

/** Удалить файл кеша (например, сессия удалена из стора). */
export async function removeProjectionCache(home, sessionId) {
  await rm(projectionCacheFile(home, sessionId), { force: true }).catch(() => {})
  return true
}

/** Есть ли файл кеша у сессии. */
export function hasProjectionCache(home, sessionId) {
  return existsSync(projectionCacheFile(home, sessionId))
}
