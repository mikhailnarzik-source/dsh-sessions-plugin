/**
 * Аудит приватности dsh-sessions: что лежит в зеркале и не утекли ли туда
 * секреты из настроек. Только чтение; значения секретов никогда не попадают
 * в отчёт, сообщения и JSON — сравниваем их «внутри» и печатаем лишь путь.
 *
 * Границы проверки: читаются profile/**, docs/**, deletions/** и служебные
 * JSON в корне зеркала. Содержимое sessions/** и attachments/** — это сами
 * пользовательские данные (переписка и файлы); их плагин не шифрует, поэтому
 * они не сканируются на «похоже на токен» и в отчёте честно отмечены.
 */
import { existsSync } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { loadConfig } from './config.mjs'

const MAX_SCAN_BYTES = 32 * 1024 * 1024
const SKIP_CONTENT_DIRS = new Set(['sessions', 'attachments', '.git'])

const SECRET_FILE_PATTERNS = [
  /^browser-secrets\.env$/i,
  /^credentials?(?:\.[a-z0-9_-]+)?$/i,
  /^cookies?(?:\.[a-z0-9_-]+)?$/i,
  /^auth(?:\.[a-z0-9_-]+)?\.json$/i,
  /^token(?:\.[a-z0-9_-]+)?\.json$/i,
  /^id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/i,
  /^.*\.(?:pem|key|p12|pfx|jks)$/i,
  /^\.env(?:\..+)?$/i,
]

const SECRET_CONTENT_PATTERNS = [
  { code: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/, message: 'похоже на GitHub-токен' },
  { code: 'api-key', re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/, message: 'похоже на API-ключ (sk-…)' },
  { code: 'private-key', re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/, message: 'похоже на приватный ключ' },
  { code: 'authorization-header', re: /\bAuthorization\s*:\s*(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/i, message: 'похоже на заголовок Authorization с секретом' },
  { code: 'plain-secret-field', re: /"(?:token|password|passwd|secret|apiKey|api_key|accessToken|refreshToken|clientSecret)"\s*:\s*"[^"]{8,}"/i, message: 'похоже на токен/пароль в поле JSON' },
]

/** Плейсхолдеры из примеров (`https://user:token@host`) — не утечка. */
const PLACEHOLDER_AUTH_RE = /^(?:user(?:name)?|login|token|password|pass(?:wd)?|secret|example|test|demo|xxx+|your[_-]?[a-z0-9_-]*|\$\{[^}]+\}|\{[^}]+\}|<[^>]+>)$/i

function hasRealBasicAuthUrl(text) {
  const re = /https?:\/\/([^/\s:@]+):([^/\s@]+)@/ig
  let match
  while ((match = re.exec(text)) !== null) {
    if (!(PLACEHOLDER_AUTH_RE.test(match[1]) && PLACEHOLDER_AUTH_RE.test(match[2]))) return true
  }
  return false
}

function isSecretFileName(name, relativePath) {
  if (/\.env\.(?:example|sample|template)$/i.test(name)) return false
  if (!SECRET_FILE_PATTERNS.some(pattern => pattern.test(name))) return false
  // .env.example и README не считаем утечкой; библиотечные .key — считаем.
  if (relativePath.startsWith('docs/')) return false
  return true
}

/** Убрать из URL логин/пароль и query/hash — их не показываем ни в UI, ни в отчёте. */
export function redactRemoteAddress(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  try {
    const url = new URL(text)
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      url.username = ''
      url.password = ''
      url.search = ''
      url.hash = ''
      return url.toString().replace(/\/$/, '')
    }
  } catch {
    // scp-подобный адрес git@host:path или локальный путь — не URL
  }
  return text
}

function safeRemoteInfo(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return { hasCredentials: false, address: '', secret: '' }
  try {
    const url = new URL(text)
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      const hasCredentials = url.username !== '' || url.password !== ''
      let secret = ''
      if (hasCredentials) {
        const raw = url.password || url.username || ''
        try {
          secret = decodeURIComponent(raw)
        } catch {
          secret = raw
        }
      }
      return { hasCredentials, address: redactRemoteAddress(text), secret }
    }
  } catch {}
  return { hasCredentials: false, address: text, secret: '' }
}

function collectSecretValues(config) {
  const values = new Set()
  const seen = new Set()
  const keyRe = /(?:password|passwd|token|secret|apikey|api_key)/i
  const skipKeyRe = /(?:stored$|enabled$|path$|login$|file$|dir$|hours$|days$|retention$|schedule|notify$)/i
  function walk(value, key, depth) {
    if (value === null || value === undefined || depth > 6) return
    if (typeof value === 'string') {
      if (keyRe.test(key) && !skipKeyRe.test(key) && !seen.has(value)) {
        if (value.length >= 8 && !/^https?:\/\//i.test(value) && !/^[a-z]:[\\/]/i.test(value)) {
          seen.add(value)
          values.add(value)
        }
      }
      return
    }
    if (typeof value !== 'object' || Array.isArray(value)) return
    for (const [childKey, child] of Object.entries(value)) walk(child, childKey, depth + 1)
  }
  walk(config, '', 0)
  for (const candidate of [config?.remote, config?.secondary?.remote]) {
    const info = safeRemoteInfo(candidate)
    if (info.secret.length >= 4) values.add(info.secret)
  }
  return [...values]
}

async function walkMirror(root) {
  const files = []
  async function walk(dir, rel) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      return { error }
    }
    for (const entry of entries) {
      const absolute = join(dir, entry.name)
      const relativePath = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.name === '.git' && rel === '') continue
      if (entry.isSymbolicLink()) {
        files.push({ path: relativePath, absolute, symlink: true })
        continue
      }
      if (entry.isDirectory()) await walk(absolute, relativePath)
      else if (entry.isFile()) files.push({ path: relativePath, absolute })
    }
    return {}
  }
  await walk(root, '')
  return files
}

function primaryDestination(config) {
  const backend = config?.backend ?? 'git'
  if (backend === 'folder') {
    return { backend, label: config?.repoDir ? `облачная папка ${config.repoDir}` : 'папка облачного диска не задана' }
  }
  if (backend === 'webdav') {
    return { backend, label: `Яндекс.Диск (WebDAV)${config?.webdavPath ? ` /${config.webdavPath}` : ''}` }
  }
  if (backend === 'yandex') {
    return { backend, label: `Яндекс.Диск (API)${config?.yandexPath ? ` /${config.yandexPath}` : ''}` }
  }
  const remote = redactRemoteAddress(config?.remote)
  return { backend: 'git', label: remote === '' ? 'Git-репозиторий не задан' : `Git: ${remote}` }
}

function secondaryDestination(config) {
  const secondary = config?.secondary
  if (secondary === undefined || secondary === null || secondary.backend === undefined || secondary.backend === 'none') return null
  const backend = secondary.backend
  if (backend === 'folder') return { backend, label: secondary.folderDir ? `папка ${secondary.folderDir}` : 'папка не задана' }
  if (backend === 'git') {
    const remote = redactRemoteAddress(secondary.remote)
    return { backend, label: remote !== '' ? `Git: ${remote}` : 'Git-репозиторий не задан' }
  }
  if (backend === 'webdav') return { backend, label: 'Яндекс.Диск (WebDAV)' }
  if (backend === 'yandex') return { backend, label: 'Яндекс.Диск (API)' }
  return { backend, label: String(backend) }
}

function scanText(text, path, findings, valueMatchers, seen) {
  const add = (code, message) => {
    const key = `${path}\u0000${code}`
    if (seen.has(key)) return
    seen.add(key)
    findings.push({ path, code, message })
  }
  for (const pattern of SECRET_CONTENT_PATTERNS) {
    if (pattern.re.test(text)) add(pattern.code, pattern.message)
  }
  if (hasRealBasicAuthUrl(text)) add('basic-auth-url', 'URL с логином и паролем')
  for (const secret of valueMatchers) {
    if (secret.value.length >= 8 && text.includes(secret.value)) {
      add('local-secret-value', `в файле встречается значение секрета из локальной настройки (${secret.label})`)
    }
  }
}

/**
 * Проверить зеркало и вернуть отчёт. Ничего не пишет и не возвращает значения
 * секретов — только факт совпадения и путь файла.
 */
export async function auditPrivacy({ home } = {}) {
  if (typeof home !== 'string' || home === '') throw new Error('не задан каталог DSH')
  const config = await loadConfig(home)
  const repoDir = typeof config.repoDir === 'string' && config.repoDir !== '' ? config.repoDir : join(home, 'dsh-sync', 'repo')
  const primary = primaryDestination(config)
  const secondary = secondaryDestination(config)
  const remoteInfo = safeRemoteInfo(config.remote)
  const secondaryRemoteInfo = safeRemoteInfo(config?.secondary?.remote)
  const findings = []
  const warnings = []
  const notes = []
  const seen = new Set()
  let files = []
  const mirrorExists = existsSync(repoDir)
  if (!mirrorExists) {
    warnings.push('зеркало ещё не создано — проверять нечего; синхронизация не настроена или ещё не запускалась')
  } else {
    files = await walkMirror(repoDir)
  }
  if (remoteInfo.hasCredentials) {
    warnings.push('в адресе Git-remote есть логин/пароль; уберите их из URL и используйте credential helper или GITHUB_TOKEN')
  }
  if (secondaryRemoteInfo.hasCredentials) {
    warnings.push('в адресе резервного Git-remote есть логин/пароль; уберите их из URL')
  }
  const secretValues = collectSecretValues(config)
  const valueMatchers = []
  if (config?.webdavPassword) valueMatchers.push({ value: String(config.webdavPassword), label: 'webdavPassword' })
  if (config?.yandexToken) valueMatchers.push({ value: String(config.yandexToken), label: 'yandexToken' })
  if (config?.secondary?.webdavPassword) valueMatchers.push({ value: String(config.secondary.webdavPassword), label: 'secondary.webdavPassword' })
  for (const value of secretValues) {
    if (!valueMatchers.some(item => item.value === value)) valueMatchers.push({ value, label: 'настройка' })
  }

  const counts = { sessionFiles: 0, attachmentFiles: 0, profileFiles: 0, otherFiles: 0, totalFiles: 0 }
  let scannedFiles = 0
  let skippedLarge = 0
  let skippedBinary = 0
  for (const file of files) {
    counts.totalFiles += 1
    const top = file.path.split('/')[0]
    if (top === 'sessions') counts.sessionFiles += 1
    else if (top === 'attachments') counts.attachmentFiles += 1
    else if (top === 'profile') counts.profileFiles += 1
    else counts.otherFiles += 1
    if (file.symlink) {
      const key = `${file.path}\u0000symlink`
      if (!seen.has(key)) {
        seen.add(key)
        findings.push({ path: file.path, code: 'symlink', message: 'символическая ссылка в зеркале — проверьте, куда она ведёт' })
      }
      continue
    }
    if (isSecretFileName(basename(file.path), file.path)) {
      const key = `${file.path}\u0000secret-file`
      if (!seen.has(key)) {
        seen.add(key)
        findings.push({ path: file.path, code: 'secret-file', message: 'файл с секретами или ключами не должен лежать в зеркале' })
      }
      // всё равно проверяем содержимое: в отчёте будет и совпадение значения
    }
    if (SKIP_CONTENT_DIRS.has(top)) continue
    let info
    try {
      info = await lstat(file.absolute)
    } catch {
      continue
    }
    if (!info.isFile()) continue
    if (info.size > MAX_SCAN_BYTES) {
      skippedLarge += 1
      continue
    }
    let raw
    try {
      raw = await readFile(file.absolute)
    } catch {
      continue
    }
    scannedFiles += 1
    if (raw.includes(0)) {
      skippedBinary += 1
      continue
    }
    const text = raw.toString('utf8')
    if (file.path === 'vault.json') {
      try {
        const vault = JSON.parse(text)
        if (vault !== null && typeof vault === 'object'
          && typeof vault.data === 'string'
          && typeof vault.salt === 'string'
          && typeof vault.iv === 'string'
          && typeof vault.tag === 'string') {
          notes.push('vault.json в зеркале зашифрован (salt/iv/tag/data)')
          continue
        }
      } catch {}
      findings.push({ path: file.path, code: 'vault-not-encrypted', message: 'vault.json не похож на зашифрованный сейф — проверьте содержимое' })
      continue
    }
    scanText(text, file.path, findings, valueMatchers, seen)
  }
  if (skippedLarge > 0) warnings.push(`файлов больше ${Math.round(MAX_SCAN_BYTES / (1024 * 1024))} МБ не проверено на содержимое: ${skippedLarge}`)
  if (skippedBinary > 0) warnings.push(`двоичных файлов вне sessions/attachments не проверено: ${skippedBinary}`)
  if (mirrorExists) {
  warnings.push('содержимое sessions/ и attachments/ не сканируется: там полная переписка и вложения, они лежат в зеркале без шифрования плагина; экспортный ZIP можно зашифровать паролем, но это не шифрует зеркало')
  }
  if (config?.profile?.enabled === false) notes.push('профильный слой выключен — настройки в зеркало не отправляются')
  if (config?.attachments !== true) notes.push('вложения в зеркало не отправляются (attachments выключен)')

  return {
    ok: findings.length === 0,
    mirror: {
      exists: mirrorExists,
      dir: repoDir,
      ...primary,
    },
    secondary,
    layers: {
      sessions: true,
      attachments: config?.attachments === true,
      profile: config?.profile?.enabled !== false,
      workspace: config?.workspace?.enabled !== false,
    },
    counts,
    scannedFiles,
    skippedLarge,
    skippedBinary,
    findings,
    warnings,
    notes,
    // Никаких значений секретов в отчёте: только количество проверенных.
    checkedLocalSecretValues: secretValues.length,
  }
}
