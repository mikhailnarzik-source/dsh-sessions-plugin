/**
 * Модельные тесты синхронизации на трёх устройствах.
 *
 * Детерминированный генератор гоняет create / append (единственный писатель
 * сообщений) / rename / push / pull / delete; после удаления проверяет, что
 * вернувшееся офлайн-устройство не воскрешает сессию ни push, ни pull.
 * Инварианты: после сходимости на всех устройствах и в зеркале ровно живые
 * сессии; сообщения совпадают с моделью; названия совпадают с LWW-победителем;
 * нет конфликтов и дублей. Restore после permanent-delete в плагине не
 * поддерживается намеренно — проверяется именно отсутствие воскрешения.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir, LOG_NAME, splitLog, listLocalSessions, listMirrorSessions } from '../lib/store.mjs'
import { frameSlices, decodeFrame } from '../lib/frames.mjs'
import { applyDeletions, pull, push } from '../lib/sync.mjs'
import { readConflicts } from '../lib/conflicts.mjs'
import { titleOfLog } from '../lib/titles.mjs'
import { readSessionMeta, rememberAppliedTitles, titlesToApply } from '../lib/session-meta.mjs'

const PROJECT = 'alpha'
const PROJECT_PATH = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'

function mulberry32(seed) {
  let value = seed >>> 0
  return () => {
    value = (value + 0x6D2B79F5) >>> 0
    let t = value
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const frameOf = (value) => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))

function logLines(bytes) {
  const { tail, plain } = splitLog(bytes)
  if (plain) return tail.toString('utf8').split('\n').filter(line => line.trim() !== '')
  const lines = []
  for (const [start, end] of frameSlices(tail)) lines.push(...decodeFrame(tail, start, end).split('\n').filter(line => line.trim() !== ''))
  return lines
}

function eventsOf(bytes) {
  const result = []
  for (const line of logLines(bytes)) {
    try {
      result.push(JSON.parse(line))
    } catch {
      // незавершённый хвост не считаем событием
    }
  }
  return result
}

function messagesOf(bytes) {
  const texts = []
  for (const event of eventsOf(bytes)) {
    if (event?.type !== 'user/message') continue
    const blocks = Array.isArray(event.data?.content) ? event.data.content : []
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text !== '') {
        texts.push(block.text)
        break
      }
    }
  }
  return texts
}

async function appendEvent(path, type, data) {
  const current = await readFile(path)
  const lastSeq = eventsOf(current).reduce((max, event) => Math.max(max, Number(event?.seq) || 0), -1)
  const event = { type, seq: lastSeq + 1, time: Date.now(), data }
  await writeFile(path, Buffer.concat([current, frameOf(event)]))
}

async function createDevice(root, name) {
  const home = join(root, `home-${name}`)
  await mkdir(home, { recursive: true })
  const config = { ...defaultConfig(home), backend: 'folder', deviceId: `device-${name}`, repoDir: join(root, 'shared') }
  config.projects = { [PROJECT]: { path: PROJECT_PATH, title: PROJECT } }
  config.profile = { enabled: false }
  config.workspace = { enabled: false }
  config.attachments = false
  config.autoSync = { enabled: false, version: 2 }
  await saveConfig(home, config)
  return { name, home, config, pathOf: id => join(localSessionDir(home, PROJECT_PATH, id), LOG_NAME) }
}

async function applyMergedTitles(device, shared) {
  const pending = await titlesToApply({ home: device.home, repoDir: shared })
  for (const item of pending) {
    await appendEvent(item.path, 'session/title', { title: item.title, messageSeqs: [], source: { kind: 'user' } })
  }
  if (pending.length > 0) await rememberAppliedTitles(device.home, pending)
  return pending.length
}

async function syncPush(device, shared) {
  const result = await push({ home: device.home, config: device.config, prune: false })
  assert.equal((result.errors ?? []).length, 0, `push ${device.name}: ${JSON.stringify(result.errors ?? [])}`)
  await applyMergedTitles(device, shared)
  return result
}

async function syncPull(device, shared) {
  const result = await pull({ home: device.home, config: device.config })
  assert.equal((result.errors ?? []).length, 0, `pull ${device.name}: ${JSON.stringify(result.errors ?? [])}`)
  await applyMergedTitles(device, shared)
  const inbox = await readConflicts(device.home)
  assert.equal(inbox.items.length, 0, `pull ${device.name} не должен создавать конфликты: ${JSON.stringify(inbox.items.slice(0, 2))}`)
  return result
}

async function writeInitial(device, id, title) {
  const dir = localSessionDir(device.home, PROJECT_PATH, id)
  await mkdir(dir, { recursive: true })
  const header = { type: 'session', version: 4, id, createdAt: Date.now(), cwd: PROJECT_PATH, isSeeded: false, delegationDepth: 0 }
  const first = { type: 'user/message', seq: 0, time: Date.now(), data: { content: [{ type: 'text', text: 'm0' }] } }
  const titleEvent = { type: 'session/title', seq: 1, time: Date.now(), data: { title, messageSeqs: [], source: { kind: 'user' } } }
  await writeFile(device.pathOf(id), Buffer.concat([header, first, titleEvent].map(frameOf)))
}

for (const seed of [0xC0FFEE, 0x5EED1234]) {
  test(`модель 3 устройств: seed ${seed} — create/append/rename/delete, без потерь, дублей и воскрешения`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sync-model-'))
    try {
      const shared = join(root, 'shared')
      await mkdir(shared, { recursive: true })
      const devices = [await createDevice(root, 'a'), await createDevice(root, 'b'), await createDevice(root, 'c')]
      const random = mulberry32(seed)
      const pickInt = bound => Math.floor(random() * bound)
      const model = new Map()
      let messageCounter = 1
      let titleCounter = 0
      for (let step = 0; step < 70; step += 1) {
        const device = devices[pickInt(devices.length)]
        const alive = [...model.entries()].filter(([, entry]) => entry.alive)
        const roll = random()
        if (roll < 0.12 && alive.length < 7) {
          const id = `session-${randomUUID()}`
          const title = `Старт ${titleCounter++}`
          await writeInitial(device, id, title)
          model.set(id, { messages: ['m0'], allowedTitles: new Set([title]), alive: true, mirrorKnown: false, writer: device })
        } else if (roll < 0.28 && alive.length > 0) {
          const [id, entry] = alive[pickInt(alive.length)]
          if (existsSync(entry.writer.pathOf(id))) {
            const message = `m${messageCounter++}`
            await appendEvent(entry.writer.pathOf(id), 'user/message', { content: [{ type: 'text', text: message }] })
            entry.messages.push(message)
          }
        } else if (roll < 0.46 && alive.length > 0) {
          const [id, entry] = alive[pickInt(alive.length)]
          const candidates = devices.filter(item => existsSync(item.pathOf(id)))
          if (candidates.length > 0) {
            const target = candidates[pickInt(candidates.length)]
            const title = `Выбор ${titleCounter++} (${target.name})`
            await appendEvent(target.pathOf(id), 'session/title', { title, messageSeqs: [], source: { kind: 'user' } })
            entry.allowedTitles.add(title)
          }
        } else if (roll < 0.62) {
          await syncPush(device, shared)
          for (const [id, entry] of alive) if (existsSync(device.pathOf(id))) entry.mirrorKnown = true
        } else if (roll < 0.84) {
          await syncPull(device, shared)
        } else if (roll < 0.95 && alive.length > 0) {
          const [id, entry] = alive[pickInt(alive.length)]
          if (entry.mirrorKnown && existsSync(device.pathOf(id))) {
            await rm(localSessionDir(device.home, PROJECT_PATH, id), { recursive: true, force: true })
            const deleted = await applyDeletions({ home: device.home, config: device.config, confirm: true })
            if (deleted.removedIds?.includes(id) || deleted.removed === 1) {
              entry.alive = false
              entry.deletedAt = step
            }
          }
        } else if (alive.length > 0) {
          // «Вернувшийся» узел: сессию удалили на другом устройстве, а здесь
          // осталась старая локальная копия. Push не должен воскрешать её,
          // последующий pull — убрать копию.
          const deleted = [...model.entries()].filter(([, entry]) => !entry.alive)
          if (deleted.length > 0) {
            const [id] = deleted[pickInt(deleted.length)]
            const stale = devices.filter(item => existsSync(item.pathOf(id)))
            if (stale.length > 0) {
              const target = stale[pickInt(stale.length)]
              await syncPush(target, shared)
              assert.equal(existsSync(join(shared, 'sessions', PROJECT, id, LOG_NAME)), false, 'push офлайн-копии не воскрешает удалённую сессию')
              await syncPull(target, shared)
              assert.equal(existsSync(target.pathOf(id)), false, 'pull убирает локальную копию удалённой сессии')
            }
          }
        }
      }

      // Сходимость: два круга push/pull по всем устройствам с применением LWW.
      for (let round = 0; round < 2; round += 1) {
        for (const device of devices) await syncPush(device, shared)
        for (const device of devices) await syncPull(device, shared)
      }

      const merged = await readSessionMeta(shared)
      const aliveIds = [...model.entries()].filter(([, entry]) => entry.alive).map(([id]) => id).sort()
      const deadIds = [...model.entries()].filter(([, entry]) => !entry.alive).map(([id]) => id)
      const mirrorIds = (await listMirrorSessions(shared, PROJECT)).map(session => session.id).sort()
      assert.deepEqual(mirrorIds, aliveIds, 'в зеркале ровно живые сессии, без дублей и воскрешения')
      for (const device of devices) {
        const local = await listLocalSessions(device.home)
        assert.deepEqual(local.map(session => session.id).sort(), aliveIds, `${device.name}: локально ровно живые сессии`)
        for (const [id, entry] of model.entries()) {
          const inbox = await readConflicts(device.home)
          assert.equal(inbox.items.length, 0, `${device.name}: конфликтов нет`)
          if (!entry.alive) {
            assert.equal(existsSync(device.pathOf(id)), false, `${device.name}: удалённая сессия отсутствует`)
            continue
          }
          const bytes = await readFile(device.pathOf(id))
          assert.deepEqual(messagesOf(bytes), entry.messages, `${device.name}/${id}: сообщения не потеряны и не задвоены`)
          const title = await titleOfLog(device.pathOf(id))
          const winner = merged.entries[id]?.title?.value
          assert.equal(title, winner, `${device.name}/${id}: название совпало с LWW-победителем`)
          assert.equal(entry.allowedTitles.has(winner), true, `${device.name}/${id}: победитель — одно из назначенных названий`)
        }
      }
      for (const id of deadIds) {
        assert.equal(existsSync(join(shared, 'sessions', PROJECT, id, LOG_NAME)), false, `удалённая ${id} не в зеркале`)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
