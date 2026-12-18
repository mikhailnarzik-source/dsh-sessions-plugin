/**
 * Подлинность профильного слоя: manifest.json подписывается Ed25519-ключом
 * устройства, а публичный ключ запоминается в локальном trust store.
 *
 * Модель доверия — TOFU (trust on first use): первый подписанный манифест
 * незнакомого устройства запоминает его ключ и отпечаток; последующая смена
 * ключа или неподписанный манифест при уже закреплённом доверии отклоняются.
 * Файлы, перечисленные в подписанном манифесте, дополнительно сверяются по
 * SHA-256 и размеру — подмена содержимого после подписи не пройдёт.
 *
 * Приватный ключ и trust store лежат только в ~/.dsh/dsh-sync и в зеркало не
 * попадают. Старые зеркала без подписи допускаются в режиме миграции, пока
 * локально нет ни одного закреплённого подписанта.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { chmod, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { jsonText, writeFileAtomic } from './atomic-write.mjs'

const KEY_FILE = 'profile-signing-key.json'
const TRUST_FILE = 'profile-trust.json'

function stateDir(home) {
  return join(home, 'dsh-sync')
}

function keyPath(home) {
  return join(stateDir(home), KEY_FILE)
}

function trustPath(home) {
  return join(stateDir(home), TRUST_FILE)
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function publicKeyObject(publicKey) {
  return createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' })
}

/** Отпечаток публичного ключа для показа человеку (первые 32 hex, группами). */
export function profileSignerFingerprint(publicKey) {
  const hex = createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('hex').slice(0, 32)
  return hex.toUpperCase().match(/.{1,4}/g).join(' ')
}

async function readTrust(home) {
  try {
    const parsed = JSON.parse(await readFile(trustPath(home), 'utf8'))
    const signers = {}
    for (const [id, entry] of Object.entries(parsed?.signers ?? {})) {
      if (entry === null || typeof entry !== 'object' || typeof entry.publicKey !== 'string') continue
      signers[id] = {
        publicKey: entry.publicKey,
        fingerprint: typeof entry.fingerprint === 'string' ? entry.fingerprint : profileSignerFingerprint(entry.publicKey),
        firstSeenAt: typeof entry.firstSeenAt === 'string' ? entry.firstSeenAt : '',
      }
    }
    return { version: 1, signers }
  } catch {
    return { version: 1, signers: {} }
  }
}

async function writeTrust(home, trust) {
  await mkdir(stateDir(home), { recursive: true })
  await writeFileAtomic(trustPath(home), jsonText(trust))
}

async function pinSigner(home, device, publicKey) {
  const trust = await readTrust(home)
  const fingerprint = profileSignerFingerprint(publicKey)
  trust.signers[device] = {
    publicKey,
    fingerprint,
    firstSeenAt: trust.signers[device]?.firstSeenAt || new Date().toISOString(),
  }
  await writeTrust(home, trust)
  return fingerprint
}

/** Создать (один раз) или прочитать приватный ключ подписи этого устройства. */
export async function loadOrCreateSigningKey(home, device) {
  const id = typeof device === 'string' ? device.trim() : ''
  if (id === '') throw new Error('не задан deviceId для подписи профиля')
  try {
    const saved = JSON.parse(await readFile(keyPath(home), 'utf8'))
    if (saved?.device === id && typeof saved.privateKey === 'string' && typeof saved.publicKey === 'string') {
      // Проверяем, что сохранённая пара действительно читается.
      createPrivateKey({ key: Buffer.from(saved.privateKey, 'base64url'), format: 'der', type: 'pkcs8' })
      publicKeyObject(saved.publicKey)
      return { device: id, publicKey: saved.publicKey, privateKey: saved.privateKey }
    }
  } catch {
    // ключа ещё нет или он повреждён — создаём заново
  }
  const pair = generateKeyPairSync('ed25519')
  const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url')
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  await mkdir(stateDir(home), { recursive: true })
  const path = keyPath(home)
  await writeFileAtomic(path, jsonText({ version: 1, device: id, publicKey, privateKey }))
  try { await chmod(path, 0o600) } catch { /* Windows ACL не поддерживает chmod */ }
  return { device: id, publicKey, privateKey }
}

/**
 * Подписать манифест. Без home/device возвращает исходный объект (совместимость
 * юнит-тестов и ручных инструментов, которые не работают с профильным слоем).
 */
export async function signProfileManifest(manifest, { home, device } = {}) {
  const id = typeof device === 'string' ? device.trim() : ''
  if (typeof home !== 'string' || home === '' || id === '') return manifest
  const key = await loadOrCreateSigningKey(home, id)
  const signed = { ...manifest, signer: { device: id, publicKey: key.publicKey } }
  const payload = Buffer.from(stableStringify(signed), 'utf8')
  signed.signature = sign(null, payload, createPrivateKey({
    key: Buffer.from(key.privateKey, 'base64url'), format: 'der', type: 'pkcs8',
  })).toString('base64url')
  // Свой ключ доверяем сразу: иначе неподписанный манифест после первой
  // подписанной отправки мог бы обойти проверку.
  await pinSigner(home, id, key.publicKey)
  return signed
}

/**
 * Проверить подпись манифеста и закрепить/сверить ключ подписанта.
 * @returns {{ok: boolean, mode: string, code?: string, message?: string, warning?: string, signer?: string, fingerprint?: string}}
 */
export async function verifyProfileAuthenticity({ home, manifest } = {}) {
  if (manifest === undefined || manifest === null || manifest.present !== true) {
    return { ok: true, mode: 'absent' }
  }
  const hasSignature = typeof manifest.signature === 'string' && manifest.signature !== ''
  const signer = manifest.signer
  if (!hasSignature) {
    const trust = await readTrust(home)
    if (Object.keys(trust.signers).length > 0) {
      return {
        ok: false,
        mode: 'unsigned',
        code: 'profile/unsigned',
        message: 'profile/manifest.json без подписи, а доверенные подписанты уже закреплены — приём профиля остановлен',
      }
    }
    return {
      ok: true,
      mode: 'legacy-unsigned',
      warning: 'profile/manifest.json без подписи (старое зеркало): приём разрешён до первой подписанной отправки.',
    }
  }
  if (signer === null || typeof signer !== 'object'
    || typeof signer.device !== 'string' || signer.device.trim() === ''
    || typeof signer.publicKey !== 'string' || signer.publicKey === ''
    || typeof manifest.device === 'string' && manifest.device !== '' && manifest.device !== signer.device) {
    return { ok: false, mode: 'invalid', code: 'profile/signature-invalid', message: 'подпись profile/manifest.json некорректна: отсутствует подписант или он не совпадает с устройством' }
  }
  let valid = false
  try {
    // В манифест, прочитанный из зеркала, добавляются служебные поля
    // (present/warnings), которые не входят в подписываемое тело.
    const body = {
      version: manifest.version ?? 1,
      device: typeof manifest.device === 'string' ? manifest.device : '',
      updatedAt: typeof manifest.updatedAt === 'string' ? manifest.updatedAt : '',
      files: manifest.files,
      signer,
    }
    valid = verify(
      null,
      Buffer.from(stableStringify(body), 'utf8'),
      publicKeyObject(signer.publicKey),
      Buffer.from(manifest.signature, 'base64url'),
    )
  } catch {
    valid = false
  }
  if (!valid) {
    return { ok: false, mode: 'invalid', code: 'profile/signature-invalid', message: 'подпись profile/manifest.json не прошла проверку — содержимое профиля не принимается' }
  }
  const fingerprint = profileSignerFingerprint(signer.publicKey)
  const trust = await readTrust(home)
  const known = trust.signers[signer.device]
  if (known !== undefined) {
    if (known.publicKey !== signer.publicKey || known.fingerprint !== fingerprint) {
      return { ok: false, mode: 'signer-changed', code: 'profile/signer-changed', message: `ключ подписанта ${signer.device} изменился (ожидался отпечаток ${known.fingerprint}) — приём остановлен`, signer: signer.device, fingerprint }
    }
    return { ok: true, mode: 'verified', signer: signer.device, fingerprint }
  }
  await pinSigner(home, signer.device, signer.publicKey)
  return {
    ok: true,
    mode: 'pinned-new',
    signer: signer.device,
    fingerprint,
    warning: `новый подписант ${signer.device}: ключ ${fingerprint} запомнен при первом контакте (TOFU) — сверьте отпечаток, если не ожидали это устройство.`,
  }
}
