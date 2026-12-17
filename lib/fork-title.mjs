/**
 * Название автофорка (копии, созданной при расхождении версий сессии).
 *
 * Копия получает тот же заголовок, что и исходная сессия; в списке это
 * выглядело как две одинаковые строки. Добавляем в лог копии явное событие
 * `session/title` с датой — оно последнее, поэтому ядро DSH показывает
 * «<название> · копия ДД.ММ ЧЧ:ММ», а строка остаётся узнаваемой.
 */
import { encodeFrame } from './frames.mjs'
import { MAGIC } from './format.mjs'
import { projectionSnapshotFromLog } from './projection-cache.mjs'

function pad2(value) {
  return String(value).padStart(2, '0')
}

/** Короткая метка времени в локальной зоне: «17.12 22:25». */
export function forkStamp(now = Date.now()) {
  const date = new Date(now)
  return `${pad2(date.getDate())}.${pad2(date.getMonth() + 1)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** «GTA 6 · копия 17.12 22:25»; пустое/служебное название заменяется на «Сессия». */
export function makeForkTitle(base, now = Date.now()) {
  const clean = String(base ?? '').replace(/\s+/g, ' ').trim()
  const suffix = ` · копия ${forkStamp(now)}`
  const head = clean === '' || clean === 'Без названия' ? 'Сессия' : clean
  const max = Math.max(8, 96 - suffix.length)
  const clipped = head.length > max ? `${head.slice(0, max - 1).trimEnd()}…` : head
  return `${clipped}${suffix}`
}

/**
 * Дописать в лог копии последнее событие `session/title`.
 * @param {Buffer} bytes лог форка (zstd-кадры или plain JSONL)
 * @param {string} title новое название
 * @param {number} [now] время события
 */
export function appendSessionTitleEvent(bytes, title, now = Date.now()) {
  const snapshot = projectionSnapshotFromLog(bytes)
  const event = {
    type: 'session/title',
    seq: snapshot.lastSeq + 1,
    time: now,
    data: { title, messageSeqs: [], source: { kind: 'user' } },
  }
  const line = JSON.stringify(event)
  const zstd = Buffer.isBuffer(bytes) && bytes.length >= 4
    && bytes[0] === MAGIC[0] && bytes[1] === MAGIC[1] && bytes[2] === MAGIC[2] && bytes[3] === MAGIC[3]
  if (zstd) return Buffer.concat([bytes, encodeFrame(`${line}\n`)])
  const prefix = bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a ? '\n' : ''
  return Buffer.concat([bytes, Buffer.from(`${prefix}${line}\n`, 'utf8')])
}
