/**
 * Парольное шифрование переносимого архива: AES-256-GCM, ключ из пароля
 * через scrypt. Заголовок (соль, iv, параметры KDF) аутентифицируется как
 * AAD, тег GCM дописывается в конец файла. Пароль нигде не сохраняется.
 *
 * Формат: magic "DSHSAE01" (8) + длина заголовка (4, LE) + JSON-заголовок +
 * ciphertext + auth tag (16). Это не меняет ZIP внутри: после расшифровки
 * проверяются manifest SHA-256 и обычный импорт.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { appendFile, open, rename, rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCallback)

export const ENCRYPTED_ARCHIVE_FORMAT = 'dsh-sessions-archive-encrypted'
export const ENCRYPTED_ARCHIVE_VERSION = 1
export const ENCRYPTED_ARCHIVE_MAGIC = Buffer.from('DSHSAE01', 'ascii')
const TAG_LENGTH = 16
const HEADER_LIMIT = 64 * 1024
const KDF_PARAMS = { N: 32768, r: 8, p: 1, keyLen: 32, maxmem: 64 * 1024 * 1024 }

function newNonce() {
  return `${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`
}

async function deriveKey(passphrase, salt, params) {
  return await scrypt(Buffer.from(String(passphrase), 'utf8'), salt, params.keyLen, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: params.maxmem,
  })
}

function validParams(raw) {
  const N = Number(raw?.N)
  const r = Number(raw?.r)
  const p = Number(raw?.p)
  if (!Number.isInteger(N) || N < 16384 || N > 1048576 || (N & (N - 1)) !== 0) return null
  if (!Number.isInteger(r) || r < 1 || r > 32) return null
  if (!Number.isInteger(p) || p < 1 || p > 16) return null
  return { N, r, p, keyLen: 32, maxmem: KDF_PARAMS.maxmem }
}

/** Быстрая проверка по magic; не читает и не расшифровывает весь файл. */
export async function isEncryptedArchive(path) {
  let handle
  try {
    handle = await open(path, 'r')
    const probe = Buffer.alloc(ENCRYPTED_ARCHIVE_MAGIC.length)
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0)
    return bytesRead === probe.length && probe.equals(ENCRYPTED_ARCHIVE_MAGIC)
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * Зашифровать готовый ZIP в новый файл. Запись атомарная: сначала временный
 * файл рядом, затем rename; при ошибке временный файл удаляется.
 */
export async function encryptArchiveFile(inputPath, outputPath, passphrase) {
  if (typeof passphrase !== 'string' || passphrase === '') throw new Error('не задан пароль для шифрования архива')
  if (typeof outputPath !== 'string' || outputPath === '') throw new Error('не задан путь зашифрованного архива')
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const header = {
    format: ENCRYPTED_ARCHIVE_FORMAT,
    version: ENCRYPTED_ARCHIVE_VERSION,
    cipher: 'aes-256-gcm',
    kdf: 'scrypt',
    kdfParams: { N: KDF_PARAMS.N, r: KDF_PARAMS.r, p: KDF_PARAMS.p },
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
  }
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
  if (headerBytes.length > HEADER_LIMIT) throw new Error('заголовок зашифрованного архива слишком велик')
  const prefix = Buffer.alloc(ENCRYPTED_ARCHIVE_MAGIC.length + 4 + headerBytes.length)
  ENCRYPTED_ARCHIVE_MAGIC.copy(prefix, 0)
  prefix.writeUInt32LE(headerBytes.length, ENCRYPTED_ARCHIVE_MAGIC.length)
  headerBytes.copy(prefix, ENCRYPTED_ARCHIVE_MAGIC.length + 4)
  const key = await deriveKey(passphrase, salt, KDF_PARAMS)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LENGTH })
  cipher.setAAD(prefix)
  const temporary = `${outputPath}.tmp-${newNonce()}`
  try {
    await pipeline(Readable.from([prefix]), createWriteStream(temporary))
    await pipeline(createReadStream(inputPath), cipher, createWriteStream(temporary, { flags: 'a' }))
    const tag = cipher.getAuthTag()
    if (tag.length !== TAG_LENGTH) throw new Error('не удалось получить тег шифрования')
    await appendFile(temporary, tag)
    await rename(temporary, outputPath)
    return { path: outputPath, encrypted: true }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Расшифровать архив во временный ZIP. При неверном пароле или подмене
 * заголовка/шифртекста GCM выбрасывает ошибку; временный файл удаляется.
 */
export async function decryptArchiveFile(inputPath, outputPath, passphrase) {
  if (typeof passphrase !== 'string' || passphrase === '') throw new Error('не задан пароль для расшифровки архива')
  const handle = await open(inputPath, 'r')
  let headerBytes
  let cipherStart
  let cipherEnd
  let tagBytes
  let prefix
  try {
    const info = await handle.stat()
    if (info.size < ENCRYPTED_ARCHIVE_MAGIC.length + 4 + TAG_LENGTH) throw new Error('повреждённый зашифрованный архив')
    const fixed = Buffer.alloc(ENCRYPTED_ARCHIVE_MAGIC.length + 4)
    await handle.read(fixed, 0, fixed.length, 0)
    if (!fixed.subarray(0, ENCRYPTED_ARCHIVE_MAGIC.length).equals(ENCRYPTED_ARCHIVE_MAGIC)) {
      throw new Error('это не зашифрованный архив dsh-sessions')
    }
    const headerLength = fixed.readUInt32LE(ENCRYPTED_ARCHIVE_MAGIC.length)
    if (headerLength < 2 || headerLength > HEADER_LIMIT) throw new Error('повреждённый заголовок архива')
    const headerStart = fixed.length
    const headerEnd = headerStart + headerLength
    cipherStart = headerEnd
    cipherEnd = info.size - TAG_LENGTH - 1
    if (headerEnd + TAG_LENGTH > info.size) throw new Error('повреждённый зашифрованный архив')
    headerBytes = Buffer.alloc(headerLength)
    await handle.read(headerBytes, 0, headerLength, headerStart)
    tagBytes = Buffer.alloc(TAG_LENGTH)
    await handle.read(tagBytes, 0, TAG_LENGTH, info.size - TAG_LENGTH)
    prefix = Buffer.concat([fixed, headerBytes])
  } finally {
    await handle.close().catch(() => {})
  }
  let header
  try {
    header = JSON.parse(headerBytes.toString('utf8'))
  } catch {
    throw new Error('повреждённый заголовок архива')
  }
  if (header?.format !== ENCRYPTED_ARCHIVE_FORMAT || header?.version !== ENCRYPTED_ARCHIVE_VERSION
    || header?.cipher !== 'aes-256-gcm' || header?.kdf !== 'scrypt') {
    throw new Error('неподдерживаемый зашифрованный архив')
  }
  const params = validParams(header.kdfParams)
  if (params === null) throw new Error('неподдерживаемые параметры шифрования архива')
  const salt = Buffer.from(String(header.salt ?? ''), 'base64')
  const iv = Buffer.from(String(header.iv ?? ''), 'base64')
  if (salt.length !== 16 || iv.length !== 12) throw new Error('повреждённый заголовок архива')
  const key = await deriveKey(passphrase, salt, params)
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LENGTH })
  decipher.setAAD(prefix)
  decipher.setAuthTag(tagBytes)
  const source = cipherEnd < cipherStart
    ? Readable.from([])
    : createReadStream(inputPath, { start: cipherStart, end: cipherEnd })
  try {
    await pipeline(source, decipher, createWriteStream(outputPath))
    return { path: outputPath, decrypted: true }
  } catch (error) {
    await rm(outputPath, { force: true }).catch(() => {})
    throw new Error('не удалось расшифровать архив: неверный пароль или файл повреждён', { cause: error })
  }
}
