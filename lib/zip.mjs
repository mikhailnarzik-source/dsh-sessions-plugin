/**
 * Минимальный ZIP (store/deflate) без внешних зависимостей.
 *
 * Нужен для переносимого архива dsh-sessions: сессии, вложения, workspace и
 * manifest. Поддерживаются только одиночные диски, имена UTF-8, методы 0 и 8,
 * размеры до 4 ГБ и до 65535 файлов — для пользовательского архива этого
 * достаточно; ZIP64 сознательно не поддерживаем и честно отказываем.
 */
import { open, readFile, stat } from 'node:fs/promises'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

const LOCAL_SIG = 0x04034b50
const CENTRAL_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const UTF8_FLAG = 0x0800
const MAX_U16 = 0xffff
const MAX_U32 = 0xffffffff

const CRC_TABLE = new Uint32Array(256)
for (let index = 0; index < 256; index += 1) {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  CRC_TABLE[index] = value >>> 0
}

/** CRC-32 (IEEE) содержимого файла. */
export function crc32(bytes) {
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** Проверить относительное имя внутри ZIP (без абсолютных путей и `..`). */
export function assertSafeZipName(name) {
  if (typeof name !== 'string' || name === '') throw new Error('пустое имя файла в архиве')
  if (name.includes('\\') || name.includes('\0')) throw new Error(`недопустимое имя в архиве: ${name}`)
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw new Error(`абсолютный путь в архиве запрещён: ${name}`)
  const parts = name.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new Error(`недопустимый сегмент пути в архиве: ${name}`)
  }
  return name
}

function dosDateTime(value) {
  const date = value instanceof Date && !Number.isNaN(value.getTime()) ? value : new Date()
  const year = Math.max(1980, date.getFullYear())
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((Math.min(year, 2107) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, day }
}

async function writeAll(handle, buffer, position) {
  let written = 0
  while (written < buffer.length) {
    const result = await handle.write(buffer, written, buffer.length - written, position + written)
    if (result.bytesWritten <= 0) throw new Error('не удалось записать данные архива')
    written += result.bytesWritten
  }
}

/**
 * Записать ZIP с потоковым чтением исходных файлов (по одному в памяти).
 *
 * @param {string} filePath итоговый .zip
 * @param {Array<{name:string, source?:string, data?:Buffer|string, compress?:boolean, mtime?:Date}>} entries
 */
export async function writeZip(filePath, entries) {
  if (!Array.isArray(entries)) throw new Error('entries должен быть массивом')
  if (entries.length > MAX_U16) throw new Error('слишком много файлов для ZIP без ZIP64 (больше 65535)')
  const seen = new Set()
  for (const entry of entries) {
    assertSafeZipName(entry?.name)
    if (seen.has(entry.name)) throw new Error(`повторяющееся имя в архиве: ${entry.name}`)
    seen.add(entry.name)
  }
  const handle = await open(filePath, 'w')
  let offset = 0
  const central = []
  try {
    for (const entry of entries) {
      const raw = entry.data !== undefined
        ? (Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8'))
        : await readFile(entry.source)
      const { time, day } = dosDateTime(entry.mtime)
      const crc = crc32(raw)
      let method = 0
      let payload = raw
      if (entry.compress === true && raw.length > 0) {
        const deflated = deflateRawSync(raw, { level: 6 })
        if (deflated.length < raw.length) {
          method = 8
          payload = deflated
        }
      }
      if (raw.length > MAX_U32 || payload.length > MAX_U32 || offset > MAX_U32) {
        throw new Error(`файл ${entry.name} слишком велик для ZIP без ZIP64 (больше 4 ГБ)`)
      }
      const name = Buffer.from(entry.name, 'utf8')
      const local = Buffer.alloc(30)
      local.writeUInt32LE(LOCAL_SIG, 0)
      local.writeUInt16LE(20, 4)
      local.writeUInt16LE(UTF8_FLAG, 6)
      local.writeUInt16LE(method, 8)
      local.writeUInt16LE(time, 10)
      local.writeUInt16LE(day, 12)
      local.writeUInt32LE(crc, 14)
      local.writeUInt32LE(payload.length, 18)
      local.writeUInt32LE(raw.length, 22)
      local.writeUInt16LE(name.length, 26)
      local.writeUInt16LE(0, 28)
      await writeAll(handle, local, offset)
      offset += local.length
      await writeAll(handle, name, offset)
      offset += name.length
      await writeAll(handle, payload, offset)
      offset += payload.length
      central.push({ name, method, time, day, crc, compressedSize: payload.length, uncompressedSize: raw.length, localOffset: offset - name.length - payload.length - local.length })
    }
    const centralStart = offset
    for (const item of central) {
      const header = Buffer.alloc(46)
      header.writeUInt32LE(CENTRAL_SIG, 0)
      header.writeUInt16LE(0x031e, 4)
      header.writeUInt16LE(20, 6)
      header.writeUInt16LE(UTF8_FLAG, 8)
      header.writeUInt16LE(item.method, 10)
      header.writeUInt16LE(item.time, 12)
      header.writeUInt16LE(item.day, 14)
      header.writeUInt32LE(item.crc, 16)
      header.writeUInt32LE(item.compressedSize, 20)
      header.writeUInt32LE(item.uncompressedSize, 24)
      header.writeUInt16LE(item.name.length, 28)
      header.writeUInt16LE(0, 30)
      header.writeUInt16LE(0, 32)
      header.writeUInt16LE(0, 34)
      header.writeUInt16LE(0, 36)
      header.writeUInt32LE(0, 38)
      header.writeUInt32LE(item.localOffset, 42)
      await writeAll(handle, header, offset)
      offset += header.length
      await writeAll(handle, item.name, offset)
      offset += item.name.length
    }
    const centralSize = offset - centralStart
    if (offset > MAX_U32 || centralSize > MAX_U32) throw new Error('архив слишком велик для ZIP без ZIP64 (больше 4 ГБ)')
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(EOCD_SIG, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(central.length, 8)
    eocd.writeUInt16LE(central.length, 10)
    eocd.writeUInt32LE(centralSize, 12)
    eocd.writeUInt32LE(centralStart, 16)
    eocd.writeUInt16LE(0, 20)
    await writeAll(handle, eocd, offset)
    offset += eocd.length
  } finally {
    await handle.close()
  }
  const info = await stat(filePath)
  return { path: filePath, size: info.size, entries: entries.length }
}

/** Прочитать оглавление ZIP. */
export async function readZipDirectory(filePath) {
  const info = await stat(filePath)
  if (info.size < 22) throw new Error('файл не похож на ZIP: слишком маленький')
  const handle = await open(filePath, 'r')
  try {
    const tailSize = Math.min(info.size, 22 + MAX_U16)
    const tail = Buffer.alloc(tailSize)
    await handle.read(tail, 0, tailSize, info.size - tailSize)
    let eocdAt = -1
    for (let index = tail.length - 22; index >= 0; index -= 1) {
      if (tail.readUInt32LE(index) === EOCD_SIG) {
        if (index + 22 + tail.readUInt16LE(index + 20) === tail.length) {
          eocdAt = index
          break
        }
      }
    }
    if (eocdAt < 0) throw new Error('в файле не найден конец ZIP-оглавления')
    const disk = tail.readUInt16LE(eocdAt + 4)
    const centralDisk = tail.readUInt16LE(eocdAt + 6)
    const onDisk = tail.readUInt16LE(eocdAt + 8)
    const total = tail.readUInt16LE(eocdAt + 10)
    const centralSize = tail.readUInt32LE(eocdAt + 12)
    const centralOffset = tail.readUInt32LE(eocdAt + 16)
    if (disk !== 0 || centralDisk !== 0 || onDisk !== total) throw new Error('многодисковые или ZIP64-архивы не поддерживаются')
    if (centralOffset + centralSize > info.size) throw new Error('оглавление ZIP выходит за пределы файла')
    const central = Buffer.alloc(centralSize)
    await handle.read(central, 0, centralSize, centralOffset)
    const entries = []
    let position = 0
    for (let index = 0; index < total; index += 1) {
      if (position + 46 > central.length || central.readUInt32LE(position) !== CENTRAL_SIG) {
        throw new Error('повреждено оглавление ZIP')
      }
      const flags = central.readUInt16LE(position + 8)
      const method = central.readUInt16LE(position + 10)
      const time = central.readUInt16LE(position + 12)
      const day = central.readUInt16LE(position + 14)
      const crc = central.readUInt32LE(position + 16)
      const compressedSize = central.readUInt32LE(position + 20)
      const uncompressedSize = central.readUInt32LE(position + 24)
      const nameLength = central.readUInt16LE(position + 28)
      const extraLength = central.readUInt16LE(position + 30)
      const commentLength = central.readUInt16LE(position + 32)
      const localOffset = central.readUInt32LE(position + 42)
      const nameStart = position + 46
      const nameEnd = nameStart + nameLength
      if (nameEnd + extraLength + commentLength > central.length) throw new Error('повреждено имя файла в оглавлении ZIP')
      const name = central.subarray(nameStart, nameEnd).toString((flags & UTF8_FLAG) !== 0 ? 'utf8' : 'latin1')
      entries.push({ name, flags, method, time, day, crc, compressedSize, uncompressedSize, localOffset })
      position = nameEnd + extraLength + commentLength
    }
    return entries
  } finally {
    await handle.close()
  }
}

/** Прочитать и проверить один файл ZIP по записи оглавления. */
export async function readZipEntry(filePath, entry) {
  if (entry.flags & 0x0001) throw new Error(`зашифрованные файлы ZIP не поддерживаются: ${entry.name}`)
  if (entry.method !== 0 && entry.method !== 8) throw new Error(`метод сжатия ZIP ${entry.method} не поддерживается: ${entry.name}`)
  const handle = await open(filePath, 'r')
  try {
    const local = Buffer.alloc(30)
    const localResult = await handle.read(local, 0, 30, entry.localOffset)
    if (localResult.bytesRead !== 30 || local.readUInt32LE(0) !== LOCAL_SIG) throw new Error(`повреждён локальный заголовок ZIP: ${entry.name}`)
    const nameLength = local.readUInt16LE(26)
    const extraLength = local.readUInt16LE(28)
    const dataStart = entry.localOffset + 30 + nameLength + extraLength
    const payload = Buffer.alloc(entry.compressedSize)
    if (payload.length > 0) {
      const read = await handle.read(payload, 0, payload.length, dataStart)
      if (read.bytesRead !== payload.length) throw new Error(`файл ZIP обрезан: ${entry.name}`)
    }
    const raw = entry.method === 8 ? inflateRawSync(payload) : payload
    if (raw.length !== entry.uncompressedSize) throw new Error(`размер файла ZIP не совпадает: ${entry.name}`)
    if (crc32(raw) !== entry.crc) throw new Error(`CRC файла ZIP не совпадает: ${entry.name}`)
    return raw
  } finally {
    await handle.close()
  }
}
