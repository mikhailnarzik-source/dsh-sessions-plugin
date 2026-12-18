/**
 * Переносимый архив: export → manifest SHA-256 → проверка → import.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { exportSessionArchive, importSessionArchive, inspectSessionArchive } from '../lib/archive.mjs'
import { readZipDirectory, readZipEntry, writeZip } from '../lib/zip.mjs'
import { LOG_NAME, listLocalSessions, localSessionDir } from '../lib/store.mjs'

const frameOf = (value) => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url))

function logBytes(projectPath, id, attachmentHash) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: 1_700_000_000_000,
    cwd: projectPath,
    isSeeded: false,
    delegationDepth: 0,
  }
  const event = {
    type: 'user/message',
    seq: 1,
    time: 1_700_000_000_100,
    data: {
      content: [{ type: 'text', text: 'посмотри вложение' }],
      attachments: [{ attachmentId: `sha256:${attachmentHash}` }],
    },
  }
  return Buffer.concat([frameOf(header), frameOf(event)])
}

async function arrange() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-archive-'))
  const home = join(root, 'home')
  const projectDir = join(root, 'project')
  await mkdir(home, { recursive: true })
  await mkdir(projectDir, { recursive: true })
  const id = `session-${randomUUID()}`
  const attachmentHash = `ab${'c'.repeat(62)}`
  const unreferencedHash = `ff${'e'.repeat(62)}`
  const log = logBytes(projectDir, id, attachmentHash)
  const sessionDir = localSessionDir(home, projectDir, id)
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, LOG_NAME), log)
  const attachmentRoot = join(home, 'attachments', 'v1', 'objects')
  for (const [hash, text] of [[attachmentHash, 'вложение один'], [unreferencedHash, 'лишнее вложение']]) {
    await mkdir(join(attachmentRoot, hash.slice(0, 2)), { recursive: true })
    await writeFile(join(attachmentRoot, hash.slice(0, 2), hash), Buffer.from(text, 'utf8'))
  }
  await mkdir(join(home, 'storages'), { recursive: true })
  await writeFile(join(home, 'storages', 'workspace.json'), '{"workspaces":[{"id":"ws-1","title":"Дом"}]}\n')
  const bucket = sessionDir.slice(join(home, 'sessions').length + 1).split(/[\\/]/)[0]
  return { root, home, projectDir, id, bucket, log, attachmentHash, unreferencedHash }
}

test('zip: запись и чтение store/deflate, небезопасные имена запрещены', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-zip-'))
  try {
    const path = join(root, 'test.zip')
    const text = 'привет '.repeat(1000)
    await writeZip(path, [
      { name: 'docs/text.txt', data: text, compress: true },
      { name: 'bin/data.bin', data: Buffer.from([0, 1, 2, 255]) },
    ])
    const directory = await readZipDirectory(path)
    assert.deepEqual(directory.map(entry => entry.name), ['docs/text.txt', 'bin/data.bin'])
    assert.equal((await readZipEntry(path, directory[0])).toString('utf8'), text)
    assert.deepEqual([...await readZipEntry(path, directory[1])], [0, 1, 2, 255])
    await assert.rejects(() => writeZip(join(root, 'evil.zip'), [{ name: '../evil.txt', data: 'x' }]), /недопустим/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('export: сессии, только используемые вложения, workspace и manifest с SHA-256', async () => {
  const env = await arrange()
  try {
    const outPath = join(env.root, 'export.zip')
    const result = await exportSessionArchive({ home: env.home, outPath })
    assert.equal(result.ok, true)
    assert.equal(result.sessions, 1)
    assert.equal(result.attachments, 1, 'экспортируется только вложение из лога')
    assert.equal(result.workspaceIncluded, true)
    assert.equal(existsSync(outPath), true)
    const directory = await readZipDirectory(outPath)
    const names = directory.map(entry => entry.name)
    assert.ok(names.includes(`sessions/${env.bucket}/${env.id}/${LOG_NAME}`))
    assert.ok(names.includes(`attachments/v1/objects/${env.attachmentHash.slice(0, 2)}/${env.attachmentHash}`))
    assert.ok(!names.some(name => name.endsWith(env.unreferencedHash)), 'лишнее вложение не попало в архив')
    assert.ok(names.includes('storages/workspace.json'))
    assert.ok(names.includes('README.txt'))
    assert.ok(names.includes('manifest.json'))
    assert.ok(names.includes('manifest.sha256'))
    const manifestRaw = await readZipEntry(outPath, directory.find(entry => entry.name === 'manifest.json'))
    const manifest = JSON.parse(manifestRaw.toString('utf8'))
    assert.equal(manifest.format, 'dsh-sessions-archive')
    assert.equal(manifest.files.length, 4, 'README + лог + вложение + workspace')
    assert.equal(manifest.counts.sessions, 1)
    assert.equal(manifest.counts.attachments, 1)
    const shaRaw = (await readZipEntry(outPath, directory.find(entry => entry.name === 'manifest.sha256'))).toString('utf8')
    assert.equal(shaRaw.split(/\s+/)[0], sha256(manifestRaw), 'manifest.sha256 — хеш manifest.json')
    for (const record of manifest.files) {
      const entry = directory.find(item => item.name === record.path)
      assert.ok(entry, `файл из manifest есть в zip: ${record.path}`)
      assert.equal(sha256(await readZipEntry(outPath, entry)), record.sha256, `SHA-256 ${record.path}`)
    }
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('import: проверка без изменений, восстановление в чистый DSH и пропуск существующих', async () => {
  const env = await arrange()
  try {
    const outPath = join(env.root, 'export.zip')
    await exportSessionArchive({ home: env.home, outPath })
    const target = join(env.root, 'restored-home')
    const inspected = await inspectSessionArchive({ archivePath: outPath, targetHome: target })
    assert.equal(inspected.ok, true, inspected.problems.join('; '))
    assert.equal(inspected.plannedWrites.length, 3, 'лог + вложение + workspace')
    assert.equal(inspected.existing.length, 0)

    const dry = await importSessionArchive({ archivePath: outPath, targetHome: target, apply: false })
    assert.equal(dry.ok, true)
    assert.equal(dry.dryRun, true)
    assert.equal(existsSync(join(target, 'sessions')), false, 'без --apply ничего не создано')

    const first = await importSessionArchive({ archivePath: outPath, targetHome: target, apply: true })
    assert.equal(first.ok, true, first.message)
    assert.equal(first.written.length, 3)
    const restoredSessions = await listLocalSessions(target)
    assert.equal(restoredSessions.length, 1)
    assert.equal(restoredSessions[0].id, env.id)
    assert.deepEqual(await readFile(join(localSessionDir(target, env.projectDir, env.id), LOG_NAME)), env.log)
    assert.equal(await readFile(join(target, 'storages', 'workspace.json'), 'utf8'), '{"workspaces":[{"id":"ws-1","title":"Дом"}]}\n')

    const second = await importSessionArchive({ archivePath: outPath, targetHome: target, apply: true })
    assert.equal(second.ok, true)
    assert.equal(second.written.length, 0, 'существующие файлы не перезаписываются по умолчанию')
    assert.equal(second.skippedExisting.length, 3)
    assert.ok(second.workspaceAlternate !== '', 'версия workspace из архива сохранена рядом')
    assert.equal(await readFile(second.workspaceAlternate, 'utf8'), '{"workspaces":[{"id":"ws-1","title":"Дом"}]}\n')

    await writeFile(join(target, 'storages', 'workspace.json'), '{"workspaces":[]}\n')
    const replaced = await importSessionArchive({ archivePath: outPath, targetHome: target, apply: true, overwrite: true })
    assert.equal(replaced.ok, true)
    assert.equal(replaced.written.length, 3)
    assert.equal(await readFile(join(target, 'storages', 'workspace.json'), 'utf8'), '{"workspaces":[{"id":"ws-1","title":"Дом"}]}\n')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('import: подмена файла или manifest ловится проверкой SHA-256', async () => {
  const env = await arrange()
  try {
    const outPath = join(env.root, 'export.zip')
    await exportSessionArchive({ home: env.home, outPath })
    const directory = await readZipDirectory(outPath)
    const items = []
    for (const entry of directory) {
      let data = await readZipEntry(outPath, entry)
      if (entry.name.startsWith('attachments/')) data = Buffer.concat([data, Buffer.from('подмена')])
      items.push({ name: entry.name, data })
    }
    const tampered = join(env.root, 'tampered.zip')
    await writeZip(tampered, items)
    const target = join(env.root, 'target')
    const result = await importSessionArchive({ archivePath: tampered, targetHome: target, apply: true })
    assert.equal(result.ok, false)
    assert.match(result.message, /не прошёл проверку/)
    assert.equal(existsSync(target), false, 'при ошибке проверки ничего не записано')

    // Подмена manifest.json без обновления manifest.sha256.
    const manifestIndex = items.findIndex(item => item.name === 'manifest.json')
    items[manifestIndex] = { name: 'manifest.json', data: Buffer.from(`${items[manifestIndex].data.toString('utf8')}\n`) }
    const badManifest = join(env.root, 'bad-manifest.zip')
    await writeZip(badManifest, items)
    const second = await inspectSessionArchive({ archivePath: badManifest, targetHome: target })
    assert.equal(second.ok, false)
    assert.ok(second.problems.some(problem => /manifest\.json/.test(problem)))
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('export --no-attachments и --all-attachments', async () => {
  const env = await arrange()
  try {
    const without = join(env.root, 'without.zip')
    const none = await exportSessionArchive({ home: env.home, outPath: without, attachments: 'none' })
    assert.equal(none.attachments, 0)
    assert.ok(!(await readZipDirectory(without)).some(entry => entry.name.startsWith('attachments/')))
    const withAll = join(env.root, 'all.zip')
    const all = await exportSessionArchive({ home: env.home, outPath: withAll, attachments: 'all' })
    assert.equal(all.attachments, 2, 'оба объекта вложений')
    const names = (await readZipDirectory(withAll)).map(entry => entry.name)
    assert.ok(names.some(name => name.endsWith(env.unreferencedHash)))
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('CLI export/import: dry-run, --apply, --json и понятная ошибка на чужом файле', async () => {
  const env = await arrange()
  try {
    const outPath = join(env.root, 'cli-export.zip')
    const target = join(env.root, 'cli-target')
    const run = (args) => spawnSync(process.execPath, [CLI, ...args, '--home', env.home], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: env.home },
      windowsHide: true,
    })
    const exported = run(['export', '--out', outPath, '--json'])
    assert.equal(exported.status, 0, exported.stderr || exported.stdout)
    const exportResult = JSON.parse(exported.stdout)
    assert.equal(exportResult.ok, true)
    assert.equal(exportResult.sessions, 1)
    assert.equal(exportResult.attachments, 1)
    assert.equal(existsSync(outPath), true)

    const planned = run(['import', outPath, '--to', target])
    assert.equal(planned.status, 0, planned.stderr || planned.stdout)
    assert.match(planned.stdout, /проверка пройдена; ничего не изменено/)
    assert.equal(existsSync(target), false)

    const applied = run(['import', outPath, '--to', target, '--apply', '--json'])
    assert.equal(applied.status, 0, applied.stderr || applied.stdout)
    const applyResult = JSON.parse(applied.stdout)
    assert.equal(applyResult.ok, true)
    assert.equal(applyResult.written.length, 3)
    assert.equal((await listLocalSessions(target)).length, 1)

    const notZip = join(env.root, 'not-zip.zip')
    await writeFile(notZip, 'это не архив')
    const bad = run(['import', notZip, '--to', join(env.root, 'bad-target')])
    assert.notEqual(bad.status, 0, 'битый архив — ненулевой код')
    assert.match(bad.stderr + bad.stdout, /ZIP|архив/i)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
