/**
 * Парольное шифрование переносимого архива: AES-256-GCM/scrypt.
 * Проверяем: ZIP шифруется целиком и не содержит открытого текста; без пароля
 * и с неверным паролем восстановление не идёт; dry-run ничего не пишет;
 * верный пароль восстанавливает сессию; подмена шифртекста/заголовка ловится
 * аутентификацией GCM. Пароль не сохраняется в файлах и ответах.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { exportSessionArchive, importSessionArchive, inspectSessionArchive } from '../lib/archive.mjs'
import { ENCRYPTED_ARCHIVE_MAGIC, isEncryptedArchive } from '../lib/archive-crypto.mjs'
import { LOG_NAME, localSessionDir } from '../lib/store.mjs'

const frameOf = (value) => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
const PASSWORD = 'правильный-пароль-∈-тест-🔐'
const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const runCli = (args, extraEnv = {}) => spawnSync(process.execPath, [CLI, ...args], {
  encoding: 'utf8',
  env: { ...process.env, ...extraEnv },
})

async function arrange() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-archive-crypto-'))
  const home = join(root, 'home')
  const targetHome = join(root, 'target')
  const projectDir = join(root, 'project')
  await mkdir(home, { recursive: true })
  await mkdir(projectDir, { recursive: true })
  const id = `session-${randomUUID()}`
  const sessionDir = localSessionDir(home, projectDir, id)
  await mkdir(sessionDir, { recursive: true })
  const header = { type: 'session', version: 4, id, createdAt: 1_700_000_000_000, cwd: projectDir, isSeeded: false, delegationDepth: 0 }
  const event = { type: 'user/message', seq: 0, time: 1_700_000_000_100, data: { content: [{ type: 'text', text: 'секретный открытый текст' }] } }
  const log = Buffer.concat([frameOf(header), frameOf(event)])
  await writeFile(join(sessionDir, LOG_NAME), log)
  await mkdir(join(home, 'storages'), { recursive: true })
  await writeFile(join(home, 'storages', 'workspace.json'), '{"workspaces":[]}\n')
  return { root, home, targetHome, projectDir, id, log }
}

test('зашифрованный архив: без пароля/с неверным не восстанавливается, с верным — проверка, dry-run и apply', async () => {
  const env = await arrange()
  try {
    const out = join(env.root, 'backup.zip.enc')
    const exported = await exportSessionArchive({ home: env.home, outPath: out, passphrase: PASSWORD })
    assert.equal(exported.ok, true)
    assert.equal(exported.encrypted, true)
    assert.equal(exported.path, out)
    assert.ok(exported.archiveBytes > 0)
    assert.equal(await isEncryptedArchive(out), true)
    const raw = await readFile(out)
    assert.ok(raw.subarray(0, ENCRYPTED_ARCHIVE_MAGIC.length).equals(ENCRYPTED_ARCHIVE_MAGIC))
    assert.equal(raw.includes(Buffer.from('секретный открытый текст')), false, 'открытого текста сообщения в шифртексте нет')
    assert.equal(raw.includes(Buffer.from(env.id)), false, 'id сессии в шифртексте не виден')
    assert.equal(raw.includes(Buffer.from(PASSWORD)), false, 'пароль не записан в файл')
    assert.equal(JSON.stringify(exported).includes(PASSWORD), false, 'пароль не попал в результат экспорта')

    const targetSession = join(localSessionDir(env.targetHome, env.projectDir, env.id), LOG_NAME)
    const noPass = await importSessionArchive({ archivePath: out, targetHome: env.targetHome })
    assert.equal(noPass.ok, false)
    assert.equal(noPass.encrypted, true)
    assert.equal(noPass.code, 'archive/password-required')
    assert.equal(existsSync(targetSession), false)

    const wrong = await importSessionArchive({ archivePath: out, targetHome: env.targetHome, passphrase: 'неверный пароль' })
    assert.equal(wrong.ok, false)
    assert.equal(wrong.encrypted, true)
    assert.equal(wrong.code, 'archive/bad-password')
    assert.match(wrong.message, /Не удалось расшифровать/)
    assert.equal(existsSync(targetSession), false)

    const inspectNoPass = await inspectSessionArchive({ archivePath: out, targetHome: env.targetHome })
    assert.equal(inspectNoPass.ok, false)
    assert.equal(inspectNoPass.encrypted, true)
    const inspect = await inspectSessionArchive({ archivePath: out, targetHome: env.targetHome, passphrase: PASSWORD })
    assert.equal(inspect.ok, true)
    assert.equal(inspect.encrypted, true)
    assert.equal(inspect.manifest.counts.sessions, 1)

    const dry = await importSessionArchive({ archivePath: out, targetHome: env.targetHome, apply: false, passphrase: PASSWORD })
    assert.equal(dry.ok, true)
    assert.equal(dry.dryRun, true)
    assert.equal(dry.encrypted, true)
    assert.equal(dry.applied, false)
    assert.ok(dry.plannedWrites.length >= 1)
    assert.equal(existsSync(targetSession), false, 'dry-run ничего не пишет')

    const applied = await importSessionArchive({ archivePath: out, targetHome: env.targetHome, apply: true, passphrase: PASSWORD })
    assert.equal(applied.ok, true)
    assert.equal(applied.applied, true)
    assert.equal(applied.encrypted, true)
    assert.ok(applied.written.length >= 1)
    assert.equal(await readFile(targetSession).then(bytes => bytes.equals(env.log)), true, 'лог восстановлен байт-в-байт')

    const resultText = JSON.stringify(applied)
    assert.equal(resultText.includes(PASSWORD), false, 'пароль не попал в результат импорта')
    const leftovers = (await readdir(tmpdir())).filter(name => name.startsWith('dsh-archive-') && name.includes('dec-'))
    assert.equal(leftovers.length, 0, 'временный расшифрованный ZIP удалён')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('зашифрованный архив: подмена шифртекста, тега и заголовка ловится, импорт не пишет файлы', async () => {
  const env = await arrange()
  try {
    const out = join(env.root, 'backup.zip.enc')
    await exportSessionArchive({ home: env.home, outPath: out, passphrase: PASSWORD })
    const original = await readFile(out)
    const targetSession = join(localSessionDir(env.targetHome, env.projectDir, env.id), LOG_NAME)

    const tamperCases = [
      ['последний байт тега', (bytes) => { const next = Buffer.from(bytes); next[next.length - 1] ^= 0x01; return next }],
      ['байт шифртекста', (bytes) => { const next = Buffer.from(bytes); next[next.length - 20] ^= 0x01; return next }],
      ['соль в заголовке', (bytes) => { const next = Buffer.from(bytes); const at = next.indexOf(Buffer.from('"salt":"')); next[at + 8] = next[at + 8] === 0x41 ? 0x42 : 0x41; return next }],
      ['байт тега', (bytes) => { const next = Buffer.from(bytes); next[next.length - 3] ^= 0x01; return next }],
    ]
    for (const [label, mutate] of tamperCases) {
      const tampered = join(env.root, `tampered-${label.replace(/\s+/g, '-')}.zip.enc`)
      await writeFile(tampered, mutate(original))
      const result = await importSessionArchive({ archivePath: tampered, targetHome: env.targetHome, apply: true, passphrase: PASSWORD })
      assert.equal(result.ok, false, `${label}: импорт должен отказать`)
      assert.equal(result.encrypted, true, `${label}: помечается как зашифрованный`)
      assert.equal(result.code, 'archive/bad-password', `${label}: код ошибки`)
      assert.equal(existsSync(targetSession), false, `${label}: ничего не записано`)
    }

    // Подмена длины заголовка не должна приводить к чтению огромного буфера.
    const badLength = Buffer.from(original)
    badLength.writeUInt32LE(0xFFFFFFFF, ENCRYPTED_ARCHIVE_MAGIC.length)
    const badLenPath = join(env.root, 'bad-length.zip.enc')
    await writeFile(badLenPath, badLength)
    const badLen = await importSessionArchive({ archivePath: badLenPath, targetHome: env.targetHome, passphrase: PASSWORD })
    assert.equal(badLen.ok, false)
    assert.equal(badLen.code, 'archive/bad-password')
    assert.equal(existsSync(targetSession), false)

    // Обрезанный файл.
    const truncated = join(env.root, 'truncated.zip.enc')
    await writeFile(truncated, original.subarray(0, original.length - 30))
    const trim = await importSessionArchive({ archivePath: truncated, targetHome: env.targetHome, passphrase: PASSWORD })
    assert.equal(trim.ok, false)
    assert.equal(trim.code, 'archive/bad-password')
    assert.equal(existsSync(targetSession), false)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('шифрование выключено по умолчанию: прежний незашифрованный ZIP импортируется как раньше', async () => {
  const env = await arrange()
  try {
    const out = join(env.root, 'plain.zip')
    const exported = await exportSessionArchive({ home: env.home, outPath: out })
    assert.equal(exported.encrypted, false)
    assert.equal(await isEncryptedArchive(out), false)
    const applied = await importSessionArchive({ archivePath: out, targetHome: env.targetHome, apply: true })
    assert.equal(applied.ok, true)
    assert.equal(applied.applied, true)
    assert.equal(applied.encrypted, undefined)
    assert.equal(existsSync(join(localSessionDir(env.targetHome, env.projectDir, env.id), LOG_NAME)), true)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('CLI: --encrypt требует DSH_ARCHIVE_PASSPHRASE, пароль не печатается; импорт без/с неверным паролем отказывает', async () => {
  const env = await arrange()
  try {
    const out = join(env.root, 'cli-encrypted.zip.enc')
    const noPass = runCli(['export', '--home', env.home, '--out', out, '--encrypt'], { DSH_ARCHIVE_PASSPHRASE: '' })
    assert.notEqual(noPass.status, 0)
    assert.match(noPass.stderr, /DSH_ARCHIVE_PASSPHRASE/)
    assert.equal(existsSync(out), false)

    const exported = runCli(['export', '--home', env.home, '--out', out, '--encrypt', '--json'], { DSH_ARCHIVE_PASSPHRASE: PASSWORD })
    assert.equal(exported.status, 0, exported.stderr)
    assert.equal(exported.stdout.includes(PASSWORD), false, 'пароль не печатается в JSON экспорта')
    const exportJson = JSON.parse(exported.stdout)
    assert.equal(exportJson.encrypted, true)
    assert.equal(exportJson.path, out)
    assert.equal(await isEncryptedArchive(out), true)

    const targetSession = join(localSessionDir(env.targetHome, env.projectDir, env.id), LOG_NAME)
    const missing = runCli(['import', out, '--to', env.targetHome, '--apply', '--json'], { DSH_ARCHIVE_PASSPHRASE: '' })
    assert.notEqual(missing.status, 0)
    assert.equal(JSON.parse(missing.stdout).code, 'archive/password-required')
    assert.equal(existsSync(targetSession), false)

    const wrong = runCli(['import', out, '--to', env.targetHome, '--apply', '--json'], { DSH_ARCHIVE_PASSPHRASE: 'неверный' })
    assert.notEqual(wrong.status, 0)
    assert.equal(JSON.parse(wrong.stdout).code, 'archive/bad-password')
    assert.equal(existsSync(targetSession), false)

    const applied = runCli(['import', out, '--to', env.targetHome, '--apply'], { DSH_ARCHIVE_PASSPHRASE: PASSWORD })
    assert.equal(applied.status, 0, applied.stderr)
    assert.equal(applied.stdout.includes(PASSWORD), false, 'пароль не печатается в выводе импорта')
    assert.match(applied.stdout, /архив зашифрован/)
    assert.equal(await readFile(targetSession).then(bytes => bytes.equals(env.log)), true)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
