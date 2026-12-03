/**
 * Дописывающая запись лога (P2-дельта, append-only).
 *
 * Логи сессий append-only: первый zstd-фрейм — заголовок, дальше независимые
 * кадры событий. Синхронизация уже сравнивает хвосты побайтово, но записывала
 * лог целиком: каждое новое событие на устройстве-получателе переписывало
 * десятки мегабайт. Здесь — безопасный хвост:
 *
 * - `appendPlan(previous, next)` решает, можно ли дописать только хвост:
 *   `previous` (то, что уже лежит в файле) обязан быть байт-в-байт префиксом
 *   `next` (то, что должны получить). Формат лога не меняется — итог append
 *   байт-в-байт равен полной записи.
 * - `appendLogTail(path, prefixLength, tail, options)` открывает файл, проверяет,
 *   что его длина ровно `prefixLength` (между чтением и записью файл не
 *   изменился), дописывает хвост, делает fsync и проверяет итоговую длину.
 *   При ошибке частичная запись откатывается (`ftruncate` до префикса), поэтому
 *   файл остаётся в состоянии «до вызова»; вызывающий делает fallback на полную
 *   атомарную запись.
 * - `writeLogAtomic(path, bytes)` — полная запись через временный файл в том же
 *   каталоге и `rename` (атомарная замена). Используется для первой записи,
 *   для не-prefix случаев и как fallback после неудачного append.
 *
 * Бэкап сам модуль не делает: его делает вызывающий до записи (в pull так и
 * есть). Append не защищает от чужой записи того же размера — длина проверяется,
 * содержимое нет; на сетевых ФС fsync может врать. Это осознанно: цена полной
 * сверки — чтение всего лога, ради экономии которого append и нужен.
 *
 * `options.fail` (`'before-write'` | `'partial-write'` | `'rename'`) — только
 * тестовый шов: имитирует обрыв записи, чтобы проверить восстановление.
 */
import { randomUUID } from 'node:crypto'
import { open, readdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fsyncDirectory, renameWithRetry } from './atomic-write.mjs'

/** Префикс временных файлов полной записи: по нему же убираем брошенные. */
const TMP_PREFIX = '.dsh-sync-write-'
/** Брошенный временный файл моложе этого возраста не трогаем (активный писатель). */
const TMP_STALE_MS = 60_000

/**
 * Убрать временные файлы прошлых записей, оставшиеся после жёсткого завершения
 * процесса. Без этого брошенный `.tmp` попал бы в коммит (`git add -A`) и
 * остался бы в зеркале навсегда. Трогаем только свои имена и только старые
 * файлы: свежий `.tmp` может принадлежать идущей прямо сейчас записи.
 */
async function cleanStaleTmp(dir) {
  let entries
  try {
    entries = await readdir(dir)
  } catch {
    return 0
  }
  const staleBefore = Date.now() - TMP_STALE_MS
  let removed = 0
  for (const name of entries) {
    if (!name.startsWith(TMP_PREFIX) || !name.endsWith('.tmp')) continue
    const path = join(dir, name)
    try {
      const info = await stat(path)
      if (info.mtimeMs > staleBefore) continue
      await rm(path, { force: true })
      removed += 1
    } catch {
      // файл уже исчез или занят — уборка не критична
    }
  }
  return removed
}

/** `prefix` — байт-в-байт начало `whole` (включая равенство). */
export function isBytePrefix(prefix, whole) {
  return Buffer.isBuffer(prefix) && Buffer.isBuffer(whole)
    && whole.length >= prefix.length
    && whole.subarray(0, prefix.length).equals(prefix)
}

/**
 * План записи лога: дописать хвост или писать целиком.
 *
 * Append возможен только когда файл уже содержит непустой байт-префикс нового
 * лога. Пустой/отсутствующий файл и расхождение в середине — полная запись:
 * так короткий или битый файл не превращается в «дописывание мусора».
 *
 * @param {Buffer|undefined} previous что сейчас лежит в файле (undefined — файла нет)
 * @param {Buffer} next что должно лежать после записи
 * @returns {{ append: boolean, prefixLength: number, tail: Buffer, appendedBytes: number, savedBytes: number }}
 */
export function appendPlan(previous, next) {
  if (
    Buffer.isBuffer(previous) && Buffer.isBuffer(next)
    && previous.length > 0 && next.length > previous.length
    && isBytePrefix(previous, next)
  ) {
    const tail = next.subarray(previous.length)
    return {
      append: true,
      prefixLength: previous.length,
      tail,
      appendedBytes: tail.length,
      savedBytes: previous.length,
    }
  }
  return { append: false, prefixLength: 0, tail: Buffer.alloc(0), appendedBytes: 0, savedBytes: 0 }
}

/**
 * Дописать `tail` в конец файла, если он всё ещё длиной `prefixLength`.
 *
 * @param {string} path файл лога
 * @param {number} prefixLength ожидаемая текущая длина файла (длина префикса)
 * @param {Buffer} tail хвост, которого в файле нет
 * @param {{ fail?: string }} [options] тестовый шов имитации обрыва
 * @returns {Promise<{ ok: boolean, reason?: string, appendedBytes?: number, size?: number, actualSize?: number, expectedSize?: number, restored?: boolean, error?: Error }>}
 */
export async function appendLogTail(path, prefixLength, tail, options = {}) {
  if (!Buffer.isBuffer(tail) || tail.length === 0) {
    return { ok: false, reason: 'empty-tail', expectedSize: prefixLength }
  }
  if (!Number.isInteger(prefixLength) || prefixLength < 0) {
    return { ok: false, reason: 'bad-prefix-length', expectedSize: prefixLength }
  }
  const expectedSize = prefixLength + tail.length
  const fail = typeof options.fail === 'string' ? options.fail : ''

  let handle
  try {
    handle = await open(path, 'r+')
  } catch (error) {
    return { ok: false, reason: 'open-error', expectedSize, error }
  }

  let restored = true
  try {
    const before = await handle.stat()
    if (before.size !== prefixLength) {
      // Файл изменился после чтения (DSH дописал событие, другая сессия):
      // дописывать вслепую нельзя — вызывающий перезапишет целиком.
      return { ok: false, reason: 'size-mismatch', actualSize: before.size, expectedSize: prefixLength }
    }
    if (fail === 'before-write') throw new Error('append: тестовая ошибка до записи хвоста')
    if (fail === 'partial-write') {
      // Обрыв посреди записи: половина хвоста уже в файле.
      const half = Math.max(1, Math.floor(tail.length / 2))
      await handle.write(tail, 0, Math.min(half, tail.length), prefixLength)
      throw new Error('append: тестовая ошибка во время записи хвоста')
    }
    let offset = 0
    while (offset < tail.length) {
      const { bytesWritten } = await handle.write(tail, offset, tail.length - offset, prefixLength + offset)
      if (!(bytesWritten > 0)) throw new Error('append: записано 0 байт')
      offset += bytesWritten
    }
    await handle.sync()
  } catch (error) {
    // Откат частичного хвоста: файл должен остаться таким, каким был до вызова.
    try {
      await handle.truncate(prefixLength)
      await handle.sync()
    } catch {
      restored = false
    }
    return { ok: false, reason: 'write-error', expectedSize, restored, error }
  } finally {
    await handle.close().catch(() => {})
  }

  let size
  try {
    size = (await stat(path)).size
  } catch (error) {
    return { ok: false, reason: 'verify-error', expectedSize, error }
  }
  if (size !== expectedSize) {
    // Размер не сошёлся: хвост записан не полностью (или файл ещё кто-то
    // менял). Полная атомарная запись у вызывающего приведёт файл к норме.
    return { ok: false, reason: 'verify-mismatch', actualSize: size, expectedSize }
  }
  return { ok: true, appendedBytes: tail.length, size }
}

/**
 * Полная атомарная запись лога: временный файл рядом и `rename` поверх.
 * Временный файл убирается при любой ошибке, чтобы не попасть в коммит;
 * брошенные прошлыми оборванными записями `.tmp` убираются перед записью.
 *
 * @param {string} path файл назначения
 * @param {Buffer} bytes полное содержимое
 * @param {{ fail?: string }} [options] тестовый шов имитации обрыва
 * @returns {Promise<{ bytes: number, path: string }>}
 */
export async function writeLogAtomic(path, bytes, options = {}) {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('writeLogAtomic: нужен Buffer')
  const dir = dirname(path)
  const tmp = join(dir, `${TMP_PREFIX}${basename(path)}.${process.pid}.${randomUUID()}.tmp`)
  const fail = typeof options.fail === 'string' ? options.fail : ''
  let handle
  try {
    if (fail === 'before-write') throw new Error('append-write: тестовая ошибка до записи')
    // Брошенные временные файлы прошлых (жёстко оборванных) записей не должны
    // попасть в коммит зеркала.
    await cleanStaleTmp(dir)
    handle = await open(tmp, 'w')
    if (fail === 'write') {
      await handle.write(bytes, 0, Math.max(1, Math.floor(bytes.length / 2)), 0)
      throw new Error('append-write: тестовая ошибка во время записи')
    }
    let offset = 0
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset)
      if (!(bytesWritten > 0)) throw new Error('append-write: записано 0 байт')
      offset += bytesWritten
    }
    // fsync до rename: после переименования содержимое уже не исправить.
    if (fail === 'fsync') throw new Error('append-write: тестовая ошибка fsync')
    await handle.sync()
    await handle.close()
    handle = undefined
    if (fail === 'rename') throw new Error('append-write: тестовая ошибка rename')
    await renameWithRetry(tmp, path)
    // Best-effort fsync каталога: запись имени после обрыва питания.
    await fsyncDirectory(dir)
  } catch (error) {
    await handle?.close().catch(() => {})
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return { bytes: bytes.length, path }
}
