/**
 * Разбор zstd-логов по кадрам.
 *
 * Потоковый декодер Node и `zstdDecompressSync` останавливаются на первом
 * кадре, а лог сессии — это тысячи склеенных кадров. Поэтому границы кадров
 * считаются по структуре формата (RFC 8878): заголовок кадра и блоки.
 */
import { zstdCompressSync } from 'node:zlib'
import { decompressZstd, MAX_FRAME_DECOMPRESSED_BYTES } from './format.mjs'

const MAGIC = 0xfd2fb528

/** Формат лога сессий, который умеет читать эта сборка плагина. */
// Поколение синхронизации dsh-sessions. 6 — обязательный стартовый шлюз и
// безопасный перезапуск после обновления логов. Старые сборки (≤1.5.2,
// LOG_FORMAT=5) увидят формат 6 в projects.json и откажутся и pull, и push,
// пока плагин не обновлён. Это защищает облако от записи устаревшим клиентом.
export const LOG_FORMAT = 6

/** Длина кадра, начинающегося в `start`, либо -1, если структура битая. */
export function frameLength(bytes, start) {
  if (start + 4 > bytes.length || bytes.readUInt32LE(start) !== MAGIC) return -1
  let pos = start + 4
  if (pos >= bytes.length) return -1
  const fhd = bytes[pos++]
  const fcsFlag = fhd >> 6
  const singleSegment = (fhd >> 5) & 1
  const checksum = (fhd >> 2) & 1
  const dictFlag = fhd & 3

  if (!singleSegment) pos += 1
  pos += [0, 1, 2, 4][dictFlag]
  pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag]

  for (;;) {
    if (pos + 3 > bytes.length) return -1
    const header = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16)
    const last = header & 1
    const type = (header >> 1) & 3
    const size = header >>> 3
    pos += 3
    if (type === 0 || type === 2) pos += size
    else if (type === 1) pos += 1
    else return -1
    if (pos > bytes.length) return -1
    if (last) break
  }

  if (checksum) pos += 4
  return pos - start
}

/** Все кадры лога как пары [начало, конец). */
export function frameSlices(bytes) {
  const slices = []
  let pos = 0
  while (pos < bytes.length) {
    const length = frameLength(bytes, pos)
    if (length <= 0) break
    slices.push([pos, pos + length])
    pos += length
  }
  return slices
}

/**
 * Распаковать один кадр в текст.
 *
 * Предел выхода (8 МиБ) защищает от лог-«бомбы»: один кадр — одно событие,
 * больше предела он быть не должен. Превышение — ошибка формата
 * (см. `decompressZstd`), а не молчаливое поедание памяти.
 */
export function decodeFrame(bytes, start, end) {
  return decompressZstd(bytes.subarray(start, end), MAX_FRAME_DECOMPRESSED_BYTES, 'кадр события').toString('utf8')
}

/** Упаковать текст в один кадр. */
export function encodeFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'))
}
