/**
 * Единая атомарная запись небольших файлов состояния (P1-7).
 *
 * Все служебные JSON/текстовые файлы плагина (конфиг, профиль, каталог,
 * реестр, прогресс, история, метаданные зеркала) переживают обрыв питания и
 * падение процесса: файл либо старый целиком, либо новый целиком, но никогда
 * не «половина JSON».
 *
 * Порядок:
 *   1. временный файл в том же каталоге (rename в пределах одной ФС атомарен);
 *   2. запись всех байт;
 *   3. fsync временного файла — данные на диске до переименования;
 *   4. опциональный бэкап прежнего файла (`.bak-last`);
 *   5. rename поверх целевого;
 *   6. best-effort fsync каталога — запись имени файла тоже должна доехать
 *      (на Windows каталог открыть нельзя, ошибка игнорируется).
 *
 * При любой ошибке временный файл удаляется, целевой не меняется: вызывающий
 * может повторить запись или показать ошибку, но битого файла не останется.
 *
 * `options.fail` (`'before-write' | 'write' | 'fsync' | 'rename' | 'dir-fsync'`) —
 * только тестовый шов: имитирует обрыв на нужном шаге. `options.fsync: false` —
 * для заведомо некритичных файлов (и в тестах на платформах без fsync).
 */
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** Имя бэкапа последней успешной записи (по умолчанию не создаётся). */
export const ATOMIC_BACKUP_SUFFIX = '.bak-last'
/** Общий префикс временных файлов: по нему видно, кто оставил мусор. */
export const ATOMIC_TMP_PREFIX = '.dsh-sync-atomic-'

/** Текст/буфер → буфер UTF-8 без изменения содержимого строки. */
export function atomicBytes(data) {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof Uint8Array) return Buffer.from(data)
  return Buffer.from(String(data ?? ''), 'utf8')
}

/** JSON с завершающим переводом строки — общий формат служебных файлов. */
export function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

/** Коды ошибок rename, которые на Windows означают временную блокировку. */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST'])

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * rename с короткими повторами: на Windows замена существующего файла может
 * временно упасть EPERM/EACCES (антивирус, параллельный писатель), и повтор
 * через несколько миллисекунд обычно проходит. Остальные ошибки — сразу.
 */
export async function renameWithRetry(from, to, options = {}) {
  const attempts = Number.isFinite(options.attempts) && options.attempts > 0 ? Math.trunc(options.attempts) : 10
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      lastError = error
      if (!RENAME_RETRY_CODES.has(error?.code)) throw error
      await delay(Math.min(200, 10 * (attempt + 1)))
    }
  }
  throw lastError
}

/**
 * fsync каталога: best-effort. На Windows каталог открыть нельзя (EPERM/
 * EISDIR), на сетевых ФС fsync может не поддерживаться — молча пропускаем.
 */
export async function fsyncDirectory(dir) {
  let handle
  try {
    handle = await open(dir, 'r')
    await handle.sync()
  } catch {
    // best-effort: атомарность rename от этого не зависит
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * Атомарно записать файл.
 *
 * @param {string} file путь назначения
 * @param {string|Buffer|Uint8Array} data содержимое
 * @param {{ backup?: boolean, fsync?: boolean, fail?: string, tmpPrefix?: string, mode?: number }} [options]
 *   `backup` — сохранить прежнюю версию в `<file>.bak-last` перед заменой;
 *   `fsync` — fsync файла/каталога (по умолчанию true);
 *   `fail` — тестовый шов имитации обрыва.
 * @returns {Promise<{ bytes: number, path: string, backupPath?: string }>}
 */
export async function writeFileAtomic(file, data, options = {}) {
  const bytes = atomicBytes(data)
  const dir = dirname(file)
  const prefix = typeof options.tmpPrefix === 'string' && options.tmpPrefix !== '' ? options.tmpPrefix : ATOMIC_TMP_PREFIX
  const tmp = join(dir, `${prefix}${basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  const fail = typeof options.fail === 'string' ? options.fail : ''
  const doFsync = options.fsync !== false
  let backupPath
  let handle

  try {
    if (fail === 'before-write') throw new Error('atomic-write: тестовая ошибка до записи')
    await mkdir(dir, { recursive: true })
    handle = await open(tmp, 'w', options.mode)
    if (fail === 'write') {
      // Обрыв посреди записи: в целевом файле по-прежнему старая версия.
      await handle.write(bytes, 0, Math.max(1, Math.floor(bytes.length / 2)), 0)
      throw new Error('atomic-write: тестовая ошибка во время записи')
    }
    let offset = 0
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset)
      if (!(bytesWritten > 0)) throw new Error('atomic-write: записано 0 байт')
      offset += bytesWritten
    }
    if (doFsync) {
      if (fail === 'fsync') throw new Error('atomic-write: тестовая ошибка fsync')
      await handle.sync()
    }
    await handle.close()
    handle = undefined

    if (options.backup === true) {
      try {
        backupPath = `${file}${ATOMIC_BACKUP_SUFFIX}`
        await copyFile(file, backupPath)
      } catch {
        // прежней версии нет — бэкап не нужен
        backupPath = undefined
      }
    }

    if (fail === 'rename') throw new Error('atomic-write: тестовая ошибка rename')
    await renameWithRetry(tmp, file)
    if (doFsync) {
      if (fail === 'dir-fsync') throw new Error('atomic-write: тестовая ошибка fsync каталога')
      await fsyncDirectory(dir)
    }
  } catch (error) {
    await handle?.close().catch(() => {})
    // Временный файл не должен попасть в коммит зеркала или остаться мусором.
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return { bytes: bytes.length, path: file, ...(backupPath === undefined ? {} : { backupPath }) }
}

/** Атомарно записать JSON тем же форматом, что и остальные файлы состояния. */
export async function writeJsonAtomic(file, value, options = {}) {
  return writeFileAtomic(file, jsonText(value), options)
}
