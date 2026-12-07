import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { acquireLock, LOCK_HEARTBEAT_MS, LOCK_STALE_MS } from '../lib/lock.mjs'

const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms))

test('лок: занятый лок не берётся, после release берётся', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-lock-'))
  try {
    const first = await acquireLock(root, 'a')
    assert.ok(first, 'первый лок взят')
    assert.equal(await acquireLock(root, 'b'), undefined, 'второй не берётся, пока первый жив')
    await first.release()
    const second = await acquireLock(root, 'b')
    assert.ok(second, 'после release лок берётся')
    await second.release()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('лок: мёртвый pid снимается сразу', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-lock-'))
  try {
    const lockDir = join(root, 'sync.lock')
    await mkdir(lockDir, { recursive: true })
    await writeFile(join(lockDir, 'owner.json'), `${JSON.stringify({ pid: 999_999_999, at: Date.now(), owner: 'dead' })}\n`, 'utf8')
    const lock = await acquireLock(root, 'alive')
    assert.ok(lock, 'лок мёртвого процесса снят')
    await lock.release()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('лок: молчание дольше порога — лок снимается автоматически', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-lock-'))
  try {
    const first = await acquireLock(root, 'a', { staleMs: 120, heartbeatMs: 60_000 })
    assert.ok(first, 'первый лок взят')
    await pause(200)
    const second = await acquireLock(root, 'b', { staleMs:120, heartbeatMs: 60_000 })
    assert.ok(second, 'замолчавший лок снят по таймауту')
    await second.release()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('лок: heartbeat держит лок живым дольше порога', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-lock-'))
  try {
    const first = await acquireLock(root, 'a', { staleMs: 150, heartbeatMs: 25 })
    assert.ok(first, 'первый лок взят')
    await pause(400)
    assert.equal(await acquireLock(root, 'b', { staleMs: 150, heartbeatMs: 25 }), undefined, 'живой лок не отбирается')
    const info = JSON.parse(await readFile(join(root, 'sync.lock', 'owner.json'), 'utf8'))
    assert.ok(Date.now() - info.at < 150, 'heartbeat обновляет время владельца')
    await first.release()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('лок: значения по умолчанию — 5 минут молчания, heartbeat раз в минуту', () => {
  assert.equal(LOCK_STALE_MS, 5 * 60_000)
  assert.equal(LOCK_HEARTBEAT_MS, 60_000)
})

// --- владелец и token -------------------------------------------------------
// Аудит 1.1.40 (engine P1-2): у лока должен быть token (pid+uuid+startedAt),
// а heartbeat/release обязаны сверять его. Иначе старый процесс после
// takeover может снять или перезаписать лок нового владельца.

const ownerPath = (dir) => join(dir, 'sync.lock', 'owner.json')

test('лок: owner.json содержит token и startedAt владельца', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-lock-'))
  try {
    const lock = await acquireLock(root, 'owner-token')
    const info = JSON.parse(await readFile(ownerPath(root), 'utf8'))
    assert.equal(typeof info.token, 'string')
    assert.ok(info.token.startsWith(`${process.pid}-`), `token начинается с pid: ${info.token}`)
    assert.ok(info.token.length > String(process.pid).length + 1, 'в токене есть уникальная часть')
    assert.equal(typeof info.startedAt, 'number')
    assert.equal(info.owner, 'owner-token')
    assert.equal(lock.token, info.token, 'хендл знает свой токен')
    await lock.release()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('лок: старый владелец после takeover не снимает и не перезаписывает новый лок', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-lock-'))
  try {
    // Первый владелец «завис»: сердцебиения нет, лок протух.
    const first = await acquireLock(root, 'old-owner', { staleMs: 60, heartbeatMs: 60_000 })
    assert.ok(first)
    await pause(120)
    // Второй процесс снимает брошенный лок и становится владельцем.
    const second = await acquireLock(root, 'new-owner', { staleMs: 60, heartbeatMs: 60_000 })
    assert.ok(second, 'новый владелец забрал брошенный лок')
    assert.notEqual(first.token, second.token, 'у нового захвата свой токен')
    const fresh = JSON.parse(await readFile(ownerPath(root), 'utf8'))
    assert.equal(fresh.token, second.token, 'owner.json принадлежит новому владельцу')

    // Старый хендл больше не владелец: release и heartbeat — no-op.
    assert.equal(await first.release(), false, 'release старого владельца ничего не удалил')
    assert.equal(existsSync(join(root, 'sync.lock')), true, 'лок нового владельца на месте')
    assert.equal(await first.heartbeat(), false, 'heartbeat старого владельца отклонён')
    const after = JSON.parse(await readFile(ownerPath(root), 'utf8'))
    assert.equal(after.token, second.token, 'запись нового владельца не перезаписана')

    // Настоящий владелец по-прежнему может снять свой лок.
    assert.equal(await second.release(), true)
    assert.equal(existsSync(join(root, 'sync.lock')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('лок: heartbeat не перезаписывает чужой свежий owner.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-lock-'))
  try {
    const lock = await acquireLock(root, 'old-owner', { staleMs: 60_000, heartbeatMs: 10 })
    assert.ok(lock)
    // Пока старый процесс жив, лок у него забрали и записали нового владельца.
    const foreign = `${JSON.stringify({ pid: process.pid, at: Date.now(), owner: 'new-owner', token: 'foreign-token', startedAt: Date.now() })}\n`
    await writeFile(ownerPath(root), foreign, 'utf8')
    await pause(80)
    const info = JSON.parse(await readFile(ownerPath(root), 'utf8'))
    assert.equal(info.token, 'foreign-token', 'heartbeat старого владельца не тронул чужую запись')
    await lock.release()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('лок: EPERM/недоступный pid считается живым, ESRCH — мёртвым', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-lock-'))
  try {
    const lockDir = join(root, 'sync.lock')
    await mkdir(lockDir, { recursive: true })
    await writeFile(ownerPath(root), `${JSON.stringify({ pid: 999_999_999, at: Date.now(), owner: 'foreign', token: 'foreign-token', startedAt: Date.now() })}\n`, 'utf8')

    const eperm = () => {
      const error = new Error('operation not permitted')
      error.code = 'EPERM'
      throw error
    }
    assert.equal(await acquireLock(root, 'me', { kill: eperm }), undefined, 'EPERM: лок живого владельца не отбираем')
    assert.equal(existsSync(lockDir), true, 'чужой лок на месте')

    const esrch = () => {
      const error = new Error('no such process')
      error.code = 'ESRCH'
      throw error
    }
    const taken = await acquireLock(root, 'me', { kill: esrch })
    assert.ok(taken, 'ESRCH: лок мёртвого процесса снят')
    await taken.release()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('лок: takeover перепроверяет владельца и не отбирает только что обновлённый лок', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-lock-'))
  try {
    const lockDir = join(root, 'sync.lock')
    await mkdir(lockDir, { recursive: true })
    const old = { pid: 999_999_999, at: Date.now() - 10 * 60_000, owner: 'reviving', token: 'reviving-token', startedAt: Date.now() - 10 * 60_000 }
    await writeFile(ownerPath(root), `${JSON.stringify(old)}\n`, 'utf8')
    // Пока acquireLock решает, что лок брошен, владелец успевает записать
    // свежий heartbeat/нового владельца: лок не должен быть снят.
    const lock = await acquireLock(root, 'me', {
      staleMs: 60_000,
      onStale: async () => {
        await writeFile(ownerPath(root), `${JSON.stringify({ ...old, at: Date.now(), token: 'reviving-token-2', owner: 'revived' })}\n`, 'utf8')
      },
    })
    assert.equal(lock, undefined, 'свежий owner.json не отбирается')
    assert.equal(existsSync(lockDir), true, 'лок на месте')
    const info = JSON.parse(await readFile(ownerPath(root), 'utf8'))
    assert.equal(info.token, 'reviving-token-2', 'запись жива')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
