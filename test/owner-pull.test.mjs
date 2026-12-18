/**
 * Правило ownerDevice: владелец ограничивает ЧУЖУЮ ЗАПИСЬ (push, удаление),
 * но не мешает читать и применять легитимные обновления владельца.
 *
 * Сценарии:
 *  - владелец дописал лог на своей машине → не-владелец принимает это обновление;
 *  - обе стороны дописали разное (развилка) → конфликт, обе ветки целы;
 *  - не-владелец пытается отправить свою версию → push пропускается (rule-owner).
 *
 * Запуск: node --import ./test/setup.mjs --test test/owner-pull.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { clearMirrorCache, localSessionDir, splitLog } from '../lib/store.mjs'
import { pull, push } from '../lib/sync.mjs'

function makeLog(header, events) {
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))]
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(frames)
}

function headerFor(cwd, id) {
  return { type: 'session', version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 }
}

async function writeSession(home, cwd, id, bytes) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), bytes)
}

async function writeRules(home, id, patch) {
  const dir = join(home, 'dsh-sync')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session-rules.json'), `${JSON.stringify({
    version: 1,
    presets: {},
    sessions: { [id]: { protect: true, forbidFork: true, ...patch } },
    matches: [],
  }, null, 2)}\n`, 'utf8')
}

async function makeEnv() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-owner-pull-'))
  const homeOwner = join(root, 'home-owner')
  const homeReader = join(root, 'home-reader')
  const shared = join(root, 'shared')
  await mkdir(homeOwner, { recursive: true })
  await mkdir(homeReader, { recursive: true })
  await mkdir(shared, { recursive: true })
  const pathOwner = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
  const pathReader = process.platform === 'win32' ? 'D:\\projects\\alpha' : '/home/user/alpha'
  const configOwner = { ...defaultConfig(homeOwner), backend: 'folder', deviceId: 'device-owner', repoDir: shared, profile: { enabled: false } }
  configOwner.projects = { alpha: { path: pathOwner, title: 'alpha' } }
  const configReader = { ...defaultConfig(homeReader), backend: 'folder', deviceId: 'device-reader', repoDir: shared, profile: { enabled: false } }
  configReader.projects = { alpha: { path: pathReader, title: 'alpha' } }
  await saveConfig(homeOwner, configOwner)
  await saveConfig(homeReader, configReader)
  return { root, homeOwner, homeReader, shared, configOwner, configReader, pathOwner, pathReader }
}

test('владелец дописал лог — не-владелец применяет обновление, без конфликта', async () => {
  const env = await makeEnv()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(env.pathOwner, id), [{ type: 'text', seq: 0 }])
    await writeSession(env.homeOwner, env.pathOwner, id, base)
    await push({ home: env.homeOwner, config: env.configOwner })

    const firstPull = await pull({ home: env.homeReader, config: env.configReader })
    assert.equal(firstPull.imported, 1, 'читатель получил базовую копию')
    await writeRules(env.homeReader, id, { ownerDevice: 'device-owner' })

    // Владелец дописал лог у себя и отправил — как в реальной работе.
    const appended = Buffer.concat([
      base,
      zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'text', seq: 1 })}\n`)),
    ])
    await writeSession(env.homeOwner, env.pathOwner, id, appended)
    const pushedOwner = await push({ home: env.homeOwner, config: env.configOwner })
    assert.equal(pushedOwner.pushed, 1, 'владелец отправил дополнение')

    const secondPull = await pull({ home: env.homeReader, config: env.configReader })
    assert.equal(secondPull.updated, 1, 'append владельца применён на читателе')
    assert.equal(secondPull.conflicts, 0, 'это не конфликт: правило владельца не блокирует чтение')

    const localFile = join(localSessionDir(env.homeReader, env.pathReader, id), 'session.v4.jsonl.zstd')
    const localTail = splitLog(await readFile(localFile)).tail
    const expectedTail = splitLog(appended).tail
    assert.deepEqual(Buffer.from(localTail), Buffer.from(expectedTail), 'в локальной копии есть новое событие владельца')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('на не-владельце развилка: конфликт, локальная ветка не затирается версией владельца', async () => {
  const env = await makeEnv()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(env.pathOwner, id), [{ type: 'text', seq: 0 }])
    await writeSession(env.homeOwner, env.pathOwner, id, base)
    await push({ home: env.homeOwner, config: env.configOwner })
    await pull({ home: env.homeReader, config: env.configReader })
    await writeRules(env.homeReader, id, { ownerDevice: 'device-owner', forbidFork: false })

    // Локально читатель дописывает своё, владелец — своё и отправляет.
    const localFile = join(localSessionDir(env.homeReader, env.pathReader, id), 'session.v4.jsonl.zstd')
    const localBefore = await readFile(localFile)
    const localNext = Buffer.concat([localBefore, zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'text', seq: 10, time: '2026-12-15T10:00:00.000Z', data: { text: 'reader branch' } })}\n`))])
    await writeFile(localFile, localNext)
    const ownerFile = join(localSessionDir(env.homeOwner, env.pathOwner, id), 'session.v4.jsonl.zstd')
    const ownerNext = Buffer.concat([await readFile(ownerFile), zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'text', seq: 20, time: '2026-12-15T10:00:00.000Z', data: { text: 'owner branch' } })}\n`))])
    await writeFile(ownerFile, ownerNext)
    const pushedOwner = await push({ home: env.homeOwner, config: env.configOwner })
    assert.equal(pushedOwner.pushed, 1, 'владелец отправил свою ветку')

    const result = await pull({ home: env.homeReader, config: env.configReader })
    assert.ok(result.conflicts >= 1, 'развилка обеих сторон — конфликт, а не молчаливая LWW-перезапись')
    assert.equal(result.updated, 0, 'версия владельца не затирает локальную ветку')
    const conflict = result.conflictDetails.find(item => item.id === id)
    assert.ok(conflict, 'конфликт сессии в отчёте')
    assert.equal(conflict.kind, 'divergence')
    const after = await readFile(localFile)
    assert.deepEqual(Buffer.from(after), Buffer.from(localNext), 'локальная ветка читателя не тронута')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('владелец видит чужое дополнение — конфликт, локальная версия цела', async () => {
  const env = await makeEnv()
  try {
    const id = `session-${randomUUID()}`
    await writeSession(env.homeOwner, env.pathOwner, id, makeLog(headerFor(env.pathOwner, id), [{ type: 'text', seq: 0 }]))
    await push({ home: env.homeOwner, config: env.configOwner })
    await pull({ home: env.homeReader, config: env.configReader })

    // Читатель без правила дописывает и отправляет — чужое изменение.
    const readerFile = join(localSessionDir(env.homeReader, env.pathReader, id), 'session.v4.jsonl.zstd')
    const readerNext = Buffer.concat([await readFile(readerFile), zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'text', seq: 5 })}\n`))])
    await writeFile(readerFile, readerNext)
    const pushedForeign = await push({ home: env.homeReader, config: env.configReader })
    assert.equal(pushedForeign.pushed, 1, 'у читателя нет правила — push прошёл')

    const ownerFile = join(localSessionDir(env.homeOwner, env.pathOwner, id), 'session.v4.jsonl.zstd')
    const ownerBefore = await readFile(ownerFile)
    await writeRules(env.homeOwner, id, { ownerDevice: 'device-owner' })
    const result = await pull({ home: env.homeOwner, config: env.configOwner })
    assert.ok(result.conflicts >= 1, 'владелец не применяет чужое изменение')
    const conflict = result.conflictDetails.find(item => item.id === id && item.kind === 'rule-owner')
    assert.ok(conflict, 'метка rule-owner')
    assert.match(conflict.message, /не владельцем/)
    const after = await readFile(ownerFile)
    assert.deepEqual(Buffer.from(after), Buffer.from(ownerBefore), 'локальная версия владельца не тронута')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('не-владелец не отправляет сессию (push пропускается правилом)', async () => {
  const env = await makeEnv()
  try {
    const id = `session-${randomUUID()}`
    const log = makeLog(headerFor(env.pathReader, id), [{ type: 'text', seq: 0 }])
    await writeSession(env.homeReader, env.pathReader, id, log)
    await writeRules(env.homeReader, id, { ownerDevice: 'device-owner' })
    const result = await push({ home: env.homeReader, config: env.configReader })
    assert.equal(result.pushed, 0, 'чужая сессия не ушла в зеркало')
    assert.ok(result.rules.ownerBlockedIds.includes(id), 'причина — rule-owner')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
