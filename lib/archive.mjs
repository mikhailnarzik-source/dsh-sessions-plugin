/**
 * Переносимый архив dsh-sessions: сессии, вложения, workspace и manifest
 * SHA-256. Экспорт не требует git/сети и работает только с локальным `~/.dsh`;
 * импорт проверяет каждый файл и по умолчанию ничего не перезаписывает.
 *
 * В архив не попадают секреты, настройки плагина, журналы синхронизации и
 * удалённые сессии. Восстановленный архив можно открыть без плагина: сессии
 * лежат в обычном формате DSH, README.txt внутри объясняет ручной перенос.
 */
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { listLocalSessions } from './store.mjs'
import { projectKey } from './format.mjs'
import { loadConfig } from './config.mjs'
import { attachmentHashesOfBytes } from './delete-everywhere.mjs'
import { assertSafeZipName, readZipDirectory, readZipEntry, writeZip } from './zip.mjs'
import { decryptArchiveFile, encryptArchiveFile, isEncryptedArchive } from './archive-crypto.mjs'

export const ARCHIVE_FORMAT = 'dsh-sessions-archive'
export const ARCHIVE_VERSION = 1
const ATTACHMENT_HASH_RE = /^[0-9a-f]{64}$/

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function sha256File(path) {
  return await new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('data', chunk => hash.update(chunk))
      .on('end', () => resolvePromise(hash.digest('hex')))
      .on('error', reject)
  })
}

async function readPackageVersion() {
  try {
    return JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version ?? ''
  } catch {
    return ''
  }
}

function stampOf(date) {
  return date.toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

async function listFilesRelative(root) {
  const result = []
  async function walk(dir, prefix) {
    let items
    try {
      items = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      if (item.isSymbolicLink()) continue
      const relative = prefix === '' ? item.name : `${prefix}/${item.name}`
      if (item.isDirectory()) await walk(join(dir, item.name), relative)
      else if (item.isFile()) result.push(relative)
    }
  }
  await walk(root, '')
  return result.sort()
}

async function listAllAttachmentHashes(home) {
  const root = join(home, 'attachments', 'v1', 'objects')
  const hashes = []
  let dirs = []
  try {
    dirs = await readdir(root, { withFileTypes: true })
  } catch {
    return hashes
  }
  for (const dir of dirs) {
    if (!dir.isDirectory() || !/^[0-9a-f]{2}$/.test(dir.name)) continue
    let files = []
    try {
      files = await readdir(join(root, dir.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const file of files) {
      if (file.isFile() && ATTACHMENT_HASH_RE.test(file.name) && file.name.startsWith(dir.name)) hashes.push(file.name)
    }
  }
  return hashes.sort()
}

function attachmentPathOf(home, hash) {
  return join(home, 'attachments', 'v1', 'objects', hash.slice(0, 2), hash)
}

function archiveReadme({ now, sessionCount, attachmentCount, attachmentMissing, workspaceIncluded, pluginVersion }) {
  return [
    'Архив сессий DeepSeek Harness (dsh-sessions)',
    `Создан: ${now.toISOString()}`,
    `Версия плагина: ${pluginVersion || 'неизвестна'}`,
    '',
    `Сессий: ${sessionCount}; вложений: ${attachmentCount}; workspace.json: ${workspaceIncluded ? 'да' : 'нет'}`,
    ...(attachmentMissing > 0 ? [`Вложений, которых не было на диске при экспорте: ${attachmentMissing}`] : []),
    '',
    'Что внутри:',
    '  sessions/<bucket>/<id>/session.v4.jsonl.zstd — логи сессий DSH;',
    '  attachments/v1/objects/<xx>/<sha256> — вложения, на которые ссылаются сессии;',
    '  storages/workspace.json — рабочие пространства, архив и закрепления;',
    '  manifest.json, manifest.sha256 — список файлов с SHA-256 и контрольная сумма манифеста;',
    '  README.txt — эта инструкция.',
    '',
    'Как проверить и восстановить:',
    '  dsh-sync import <этот.zip> --to <каталог DSH>            — только проверить, ничего не менять;',
    '  dsh-sync import <этот.zip> --to <каталог DSH> --apply    — восстановить отсутствующие файлы.',
    '  По умолчанию существующие файлы не перезаписываются; для замены добавьте --overwrite.',
    '  На новом ПК укажите каталог DSH (обычно ~/.dsh) или распакуйте zip вручную:',
    '  скопируйте sessions/, attachments/ и storages/workspace.json в каталог данных DSH.',
    '  После восстановления перезапустите DSH.',
    '',
    'Чего в архиве нет:',
    '  секретов, токенов и паролей; настроек плагина и журналов синхронизации;',
    '  удалённых сессий и меток удаления. Это снимок локальных данных на момент экспорта.',
    '',
    'Архив не заменяет резервную копию целиком: сохраняйте его отдельно от ПК.',
    'Формат: dsh-sessions-archive v1.',
    '',
  ].join('\n')
}

/**
 * Экспортировать локальные сессии и вложения в ZIP.
 *
 * @param {object} options
 * @param {string} options.home каталог DSH (`~/.dsh`)
 * @param {string} [options.outPath] путь .zip; по умолчанию `dsh-sync/exports/dsh-sessions-export-<время>.zip`
 * @param {string} [options.project] id проекта из настроек; иначе все сессии
 * @param {'referenced'|'all'|'none'} [options.attachments]
 * @param {Date} [options.now]
 * @param {string} [options.passphrase] непустой пароль — зашифровать ZIP (AES-256-GCM/scrypt)
 */
export async function exportSessionArchive({ home, outPath, project = '', attachments = 'referenced', now = new Date(), passphrase = '' } = {}) {
  if (typeof home !== 'string' || home === '') throw new Error('не задан каталог DSH')
  const encrypted = typeof passphrase === 'string' && passphrase !== ''
  const createdAt = now instanceof Date ? now : new Date(now)
  const mode = attachments === 'all' || attachments === 'none' ? attachments : 'referenced'
  let bucketFilter = null
  if (project !== '') {
    const config = await loadConfig(home)
    const entry = config?.projects?.[project]
    if (entry === undefined || typeof entry.path !== 'string' || entry.path === '') {
      throw new Error(`проект ${project} не найден в настройках`)
    }
    bucketFilter = projectKey(entry.path)
  }
  const allSessions = await listLocalSessions(home)
  const sessions = allSessions.filter(session => bucketFilter === null || session.bucket === bucketFilter)
  if (sessions.length === 0) throw new Error(bucketFilter === null ? 'локальных сессий для экспорта нет' : 'в выбранном проекте нет сессий')

  const payloadEntries = []
  const manifestFiles = []
  const sessionIds = []
  const referenced = new Set()
  for (const session of sessions) {
    if (typeof session.dir !== 'string' || session.dir === '') continue
    for (const relative of await listFilesRelative(session.dir)) {
      const source = join(session.dir, ...relative.split('/'))
      const name = `sessions/${session.bucket}/${session.id}/${relative}`
      assertSafeZipName(name)
      payloadEntries.push({ name, source, compress: false })
    }
    sessionIds.push(session.id)
    try {
      for (const hash of attachmentHashesOfBytes(await readFile(session.path))) referenced.add(hash)
    } catch {
      // нечитаемый лог уже попадёт в архив как файл; ссылки на вложения просто не соберём
    }
  }

  let attachmentHashes = []
  if (mode === 'referenced') attachmentHashes = [...referenced].sort()
  else if (mode === 'all') attachmentHashes = await listAllAttachmentHashes(home)
  const missingAttachments = []
  let attachmentCount = 0
  for (const hash of attachmentHashes) {
    if (!ATTACHMENT_HASH_RE.test(hash)) continue
    const source = attachmentPathOf(home, hash)
    if (!existsSync(source)) {
      missingAttachments.push(hash)
      continue
    }
    payloadEntries.push({
      name: `attachments/v1/objects/${hash.slice(0, 2)}/${hash}`,
      source,
      compress: false,
      mtime: createdAt,
    })
    attachmentCount += 1
  }

  const workspacePath = join(home, 'storages', 'workspace.json')
  const workspaceIncluded = existsSync(workspacePath)
  if (workspaceIncluded) payloadEntries.push({ name: 'storages/workspace.json', source: workspacePath, compress: true })

  const pluginVersion = await readPackageVersion()
  const readme = archiveReadme({
    now: createdAt,
    sessionCount: sessionIds.length,
    attachmentCount,
    attachmentMissing: missingAttachments.length,
    workspaceIncluded,
    pluginVersion,
  })
  const entries = [{ name: 'README.txt', data: Buffer.from(readme, 'utf8'), compress: true }, ...payloadEntries]
  let totalBytes = 0
  for (const entry of entries) {
    const raw = entry.data !== undefined ? Buffer.from(entry.data) : undefined
    const size = raw !== undefined ? raw.length : (await stat(entry.source)).size
    const hash = raw !== undefined ? sha256(raw) : await sha256File(entry.source)
    manifestFiles.push({ path: entry.name, size, sha256: hash })
    totalBytes += size
  }
  const manifest = {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    createdAt: createdAt.toISOString(),
    pluginVersion,
    attachments: mode,
    counts: {
      sessions: sessionIds.length,
      attachments: attachmentCount,
      files: manifestFiles.length,
      bytes: totalBytes,
    },
    workspaceIncluded,
    missingAttachments,
    sessionIds,
    files: manifestFiles,
  }
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  const manifestSha = sha256(manifestBytes)
  const finalEntries = [
    ...entries,
    { name: 'manifest.json', data: manifestBytes, compress: true },
    { name: 'manifest.sha256', data: Buffer.from(`${manifestSha}  manifest.json\n`, 'utf8'), compress: true },
  ]
  const finalOut = outPath === undefined || outPath === ''
    ? join(home, 'dsh-sync', 'exports', `dsh-sessions-export-${stampOf(createdAt)}.zip${encrypted ? '.enc' : ''}`)
    : resolve(String(outPath))
  await mkdir(dirname(finalOut), { recursive: true })
  let written
  if (encrypted) {
    const tempDir = await mkdtemp(join(tmpdir(), 'dsh-archive-enc-'))
    const plainZip = join(tempDir, 'archive.zip')
    try {
      await writeZip(plainZip, finalEntries)
      await encryptArchiveFile(plainZip, finalOut, passphrase)
      written = { size: (await stat(finalOut)).size }
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  } else {
    written = await writeZip(finalOut, finalEntries)
  }
  return {
    ok: true,
    path: finalOut,
    encrypted,
    archiveBytes: written.size,
    files: manifestFiles.length,
    sessions: sessionIds.length,
    attachments: attachmentCount,
    attachmentMissing: missingAttachments.length,
    workspaceIncluded,
    manifest,
  }
}

function mapPayloadToHome(targetHome, archiveName) {
  if (archiveName === 'README.txt') return null
  if (archiveName === 'storages/workspace.json') return join(targetHome, 'storages', 'workspace.json')
  if (archiveName.startsWith('sessions/') || archiveName.startsWith('attachments/')) {
    return join(targetHome, ...archiveName.split('/'))
  }
  return undefined
}

/**
 * Проверить ZIP и manifest, не меняя диск. Возвращает план восстановления.
 * Все файлы из manifest перечитываются и сверяются по SHA-256 и размеру.
 */
export async function inspectSessionArchive({ archivePath, targetHome, passphrase = '' } = {}) {
  if (typeof archivePath !== 'string' || archivePath === '') throw new Error('не задан путь к архиву')
  if (await isEncryptedArchive(archivePath)) {
    if (typeof passphrase !== 'string' || passphrase === '') {
      return {
        ok: false, encrypted: true, problems: ['архив зашифрован — нужен пароль'],
        manifest: null, files: [], targetHome: targetHome ?? '', plannedWrites: [], existing: [],
      }
    }
    const tempDir = await mkdtemp(join(tmpdir(), 'dsh-archive-inspect-'))
    const tempZip = join(tempDir, 'archive.zip')
    try {
      await decryptArchiveFile(archivePath, tempZip, passphrase)
      const result = await inspectSessionArchive({ archivePath: tempZip, targetHome })
      return { ...result, encrypted: true }
    } catch (error) {
      return {
        ok: false, encrypted: true,
        problems: [error instanceof Error ? error.message : String(error)],
        manifest: null, files: [], targetHome: targetHome ?? '', plannedWrites: [], existing: [],
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  }
  const entries = await readZipDirectory(archivePath)
  const byName = new Map()
  for (const entry of entries) {
    assertSafeZipName(entry.name)
    if (byName.has(entry.name)) throw new Error(`повторяющееся имя в архиве: ${entry.name}`)
    byName.set(entry.name, entry)
  }
  const manifestEntry = byName.get('manifest.json')
  const shaEntry = byName.get('manifest.sha256')
  if (manifestEntry === undefined || shaEntry === undefined) throw new Error('в архиве нет manifest.json или manifest.sha256 — это не архив dsh-sessions')
  const manifestBytes = await readZipEntry(archivePath, manifestEntry)
  const manifest = JSON.parse(manifestBytes.toString('utf8'))
  if (manifest?.format !== ARCHIVE_FORMAT || manifest?.version !== ARCHIVE_VERSION) {
    throw new Error(`неподдерживаемый формат архива: ${String(manifest?.format)} v${String(manifest?.version)}`)
  }
  const shaText = (await readZipEntry(archivePath, shaEntry)).toString('utf8').trim()
  const declaredManifestSha = shaText.split(/\s+/)[0] ?? ''
  const problems = []
  if (declaredManifestSha !== sha256(manifestBytes)) problems.push('SHA-256 manifest.json не совпадает с manifest.sha256')
  if (!Array.isArray(manifest.files)) throw new Error('manifest.files отсутствует или не массив')
  const listed = new Set()
  for (const record of manifest.files) {
    if (record === null || typeof record !== 'object' || typeof record.path !== 'string') {
      problems.push('в manifest есть запись без пути')
      continue
    }
    try {
      assertSafeZipName(record.path)
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
      continue
    }
    if (mapPayloadToHome(targetHome ?? '/tmp/dsh-home', record.path) === undefined) {
      problems.push(`файл вне допустимых разделов архива: ${record.path}`)
      continue
    }
    listed.add(record.path)
    const entry = byName.get(record.path)
    if (entry === undefined) {
      problems.push(`в архиве нет файла из manifest: ${record.path}`)
      continue
    }
    try {
      const raw = await readZipEntry(archivePath, entry)
      if (raw.length !== record.size) problems.push(`размер не совпадает: ${record.path}`)
      if (sha256(raw) !== record.sha256) problems.push(`SHA-256 не совпадает: ${record.path}`)
    } catch (error) {
      problems.push(`не читается ${record.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (const entry of entries) {
    if (entry.name === 'manifest.json' || entry.name === 'manifest.sha256') continue
    if (!listed.has(entry.name)) problems.push(`лишний файл вне manifest: ${entry.name}`)
  }
  const target = targetHome !== undefined && targetHome !== null && targetHome !== ''
    ? targetHome : ''
  const files = manifest.files
    .map(record => ({ record, target: target === '' ? '' : mapPayloadToHome(target, record.path) }))
    .filter(item => item.target !== null)
  const plannedWrites = []
  const existing = []
  if (target !== '') {
    for (const item of files) {
      if (existsSync(item.target)) existing.push(item.record.path)
      else plannedWrites.push(item.record.path)
    }
  }
  return {
    ok: problems.length === 0,
    problems,
    manifest,
    files: files.map(item => item.record),
    targetHome: target,
    plannedWrites,
    existing,
    payloadEntries: entries.map(entry => entry.name),
  }
}

/**
 * Восстановить архив в каталог DSH. По умолчанию (`apply:false`) только
 * проверяет и показывает план. При `apply:true` создаёт отсутствующие файлы;
 * существующие не перезаписывает, если не передан `overwrite:true`.
 */
export async function importSessionArchive({ archivePath, targetHome, apply = false, overwrite = false, passphrase = '' } = {}) {
  if (typeof targetHome !== 'string' || targetHome === '') throw new Error('не задан каталог восстановления (--to)')
  if (await isEncryptedArchive(archivePath)) {
    if (typeof passphrase !== 'string' || passphrase === '') {
      return {
        ok: false, applied: false, encrypted: true, code: 'archive/password-required', problems: [],
        message: 'Архив зашифрован — нужен пароль.',
      }
    }
    const tempDir = await mkdtemp(join(tmpdir(), 'dsh-archive-dec-'))
    const tempZip = join(tempDir, 'archive.zip')
    try {
      try {
        await decryptArchiveFile(archivePath, tempZip, passphrase)
      } catch (error) {
        return {
          ok: false, applied: false, encrypted: true, code: 'archive/bad-password',
          problems: [error instanceof Error ? error.message : String(error)],
          message: 'Не удалось расшифровать архив: неверный пароль или файл повреждён.',
        }
      }
      const result = await importSessionArchive({ archivePath: tempZip, targetHome, apply, overwrite })
      return { ...result, encrypted: true }
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  }
  const inspected = await inspectSessionArchive({ archivePath, targetHome })
  if (!inspected.ok) {
    return {
      ok: false,
      applied: false,
      problems: inspected.problems,
      message: `архив не прошёл проверку: ${inspected.problems.slice(0, 3).join('; ')}${inspected.problems.length > 3 ? ` и ещё ${inspected.problems.length - 3}` : ''}`,
      manifest: inspected.manifest,
    }
  }
  const entries = await readZipDirectory(archivePath)
  const byName = new Map(entries.map(entry => [entry.name, entry]))
  const writeList = []
  const skippedExisting = []
  let workspaceSkipped = false
  for (const record of inspected.files) {
    const target = mapPayloadToHome(targetHome, record.path)
    if (target === null || target === undefined) continue
    if (existsSync(target) && overwrite !== true) {
      skippedExisting.push(record.path)
      if (record.path === 'storages/workspace.json') workspaceSkipped = true
      continue
    }
    writeList.push({ record, target })
  }
  if (apply !== true) {
    return {
      ok: true,
      applied: false,
      dryRun: true,
      targetHome,
      manifest: inspected.manifest,
      plannedWrites: writeList.map(item => item.record.path),
      skippedExisting,
      workspaceSkipped,
      message: 'проверка пройдена; ничего не изменено — добавьте --apply для восстановления',
    }
  }
  const written = []
  try {
    for (const item of writeList) {
      const entry = byName.get(item.record.path)
      if (entry === undefined) throw new Error(`файл исчез из архива: ${item.record.path}`)
      const raw = await readZipEntry(archivePath, entry)
      if (sha256(raw) !== item.record.sha256) throw new Error(`SHA-256 изменился при чтении: ${item.record.path}`)
      await mkdir(dirname(item.target), { recursive: true })
      await writeFile(item.target, raw)
      written.push(item.record.path)
    }
  } catch (error) {
    return {
      ok: false,
      applied: true,
      targetHome,
      written,
      skippedExisting,
      message: `восстановление прервано: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  // Если workspace.json уже был, сохраняем версию из архива рядом — не
  // подменяя текущие пространства, но оставляя данные для ручного слияния.
  let workspaceAlternate = ''
  if (workspaceSkipped) {
    const fromArchive = byName.get('storages/workspace.json')
    if (fromArchive !== undefined) {
      workspaceAlternate = join(targetHome, 'storages', 'workspace.from-archive.json')
      try {
        await writeFile(workspaceAlternate, await readZipEntry(archivePath, fromArchive))
      } catch {
        workspaceAlternate = ''
      }
    }
  }
  return {
    ok: true,
    applied: true,
    targetHome,
    manifest: inspected.manifest,
    written,
    skippedExisting,
    workspaceSkipped,
    workspaceAlternate,
    message: `восстановлено файлов: ${written.length}${skippedExisting.length > 0 ? `; пропущено существующих: ${skippedExisting.length}` : ''}`,
  }
}
