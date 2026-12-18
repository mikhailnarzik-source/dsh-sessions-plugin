/**
 * Применение LWW-названий в host-части: живая сессия — через sessionTitle,
 * закрытая — через sessionPersistence.open(...,'write').
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { applySessionMetaTitles } from '../index.js'
import { LOG_NAME, localSessionDir } from '../lib/store.mjs'

const frameOf = (value) => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))

async function writeSession(root, home, id, title) {
  const projectDir = join(root, 'project')
  await mkdir(projectDir, { recursive: true })
  const dir = localSessionDir(home, projectDir, id)
  await mkdir(dir, { recursive: true })
  const header = { type: 'session', version: 4, id, createdAt: 1_700_000_000_000, cwd: projectDir, isSeeded: false, delegationDepth: 0 }
  const event = { type: 'user/message', seq: 0, time: 1_700_000_000_100, data: { content: [{ type: 'text', text: 'привет' }] } }
  const titleEvent = { type: 'session/title', seq: 1, time: 1_700_000_000_200, data: { title, messageSeqs: [], source: { kind: 'user' } } }
  await writeFile(join(dir, LOG_NAME), Buffer.concat([header, event, titleEvent].map(frameOf)))
  return { dir, path: join(dir, LOG_NAME), projectDir }
}

async function writeWinnerJournal(mirror, deviceId, id, title, n = 1) {
  await mkdir(join(mirror, 'meta'), { recursive: true })
  await writeFile(join(mirror, 'meta', `${deviceId}.json`), JSON.stringify({
    version: 1,
    deviceId,
    clock: n,
    entries: { [id]: { title: { value: title, stamp: { n, at: 1000, by: deviceId } } } },
  }))
}

test('applySessionMetaTitles: живая сессия переименовывается через sessionTitle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-meta-apply-live-'))
  try {
    const home = join(root, 'home')
    const mirror = join(root, 'mirror')
    await mkdir(home, { recursive: true })
    const id = `session-${randomUUID()}`
    const created = await writeSession(root, home, id, 'Старое')
    await writeWinnerJournal(mirror, 'device-a', id, 'Новое')
    const calls = []
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: value => value === id ? { id, live: true } : undefined }
        if (name === 'sessionTitle') return { rename: (session, title) => { calls.push({ session, title }) } }
        if (name === 'sessionPersistence') return {}
        return undefined
      },
    }
    const applied = await applySessionMetaTitles(ctx, home, { repoDir: mirror })
    assert.equal(applied, 1)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].session.live, true)
    assert.equal(calls[0].title, 'Новое')
    const state = JSON.parse(await readFile(join(home, 'dsh-sync', 'session-meta-state.json'), 'utf8'))
    assert.equal(state.appliedTitles[id].value, 'Новое')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('applySessionMetaTitles: закрытая сессия получает session/title через write-хендл', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-meta-apply-closed-'))
  try {
    const home = join(root, 'home')
    const mirror = join(root, 'mirror')
    await mkdir(home, { recursive: true })
    const id = `session-${randomUUID()}`
    const created = await writeSession(root, home, id, 'Старое')
    await writeWinnerJournal(mirror, 'device-a', id, 'Из зеркала', 2)
    const opened = []
    const appended = []
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: () => undefined }
        if (name === 'sessionTitle') return { rename: () => { throw new Error('не должна вызываться для закрытой') } }
        if (name === 'sessionPersistence') {
          return {
            stat: async () => ({ eventCount: 7 }),
            open: async (sessionId, access) => {
              opened.push({ sessionId, access })
              return {
                read: async () => ({ events: [] }),
                append: async events => { appended.push(...events) },
                flush: async () => {},
                close: async () => {},
              }
            },
          }
        }
        return undefined
      },
    }
    const applied = await applySessionMetaTitles(ctx, home, { repoDir: mirror })
    assert.equal(applied, 1)
    assert.deepEqual(opened, [{ sessionId: id, access: 'write' }])
    assert.equal(appended.length, 1)
    assert.equal(appended[0].type, 'session/title')
    assert.equal(appended[0].seq, 7, 'seq продолжает eventCount закрытой сессии')
    assert.equal(appended[0].data.title, 'Из зеркала')
    assert.equal(appended[0].data.source.kind, 'user')
    // Имитируем реальную допись в лог: DSH прочитает последнее session/title.
    await writeFile(created.path, Buffer.concat([await readFile(created.path), frameOf(appended[0])]))
    // Повторный вызов не переприменяет: база уже совпадает с победителем.
    const again = await applySessionMetaTitles(ctx, home, { repoDir: mirror })
    assert.equal(again, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
