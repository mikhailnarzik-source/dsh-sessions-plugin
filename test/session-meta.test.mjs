/**
 * Автослияние названий: LWW по устройствам, без конфликта транскриптов.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { compareMetaStamps, pushSessionMeta, readSessionMeta, reconcileSessionMetaBaselines, rememberAppliedTitles, sessionMetaFileKey, titlesToApply } from '../lib/session-meta.mjs'
import { logRelation, semanticEvents } from '../lib/plan-utils.mjs'
import { LOG_NAME, localSessionDir } from '../lib/store.mjs'

const frameOf = (value) => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))

function makeLog(id, projectDir, titles, messages = ['первое сообщение']) {
  const frames = [{
    type: 'session', version: 4, id, createdAt: 1_700_000_000_000, cwd: projectDir,
    isSeeded: false, delegationDepth: 0,
  }]
  let seq = 0
  for (const text of messages) {
    frames.push({ type: 'user/message', seq: seq++, time: 1_700_000_000_100 + seq, data: { content: [{ type: 'text', text }] } })
  }
  for (const [index, title] of titles.entries()) {
    frames.push({
      type: 'session/title', seq: 100 + index, time: 1_700_000_000_500 + index,
      data: { title, messageSeqs: [], source: { kind: 'user' } },
    })
  }
  return Buffer.concat(frames.map(frameOf))
}

async function arrangeSession(root, home, { id, title, messages, projectDir }) {
  await mkdir(projectDir, { recursive: true })
  const dir = localSessionDir(home, projectDir, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), makeLog(id, projectDir, title ? [title] : [], messages))
  return join(dir, LOG_NAME)
}

test('logRelation и semanticEvents: разное название — не развилка транскрипта', () => {
  const id = `session-${randomUUID()}`
  const projectDir = join(tmpdir(), 'meta-project')
  const a = makeLog(id, projectDir, ['Название A'])
  const b = makeLog(id, projectDir, ['Название B'])
  const c = makeLog(id, projectDir, ['Название C'], ['первое сообщение', 'второе сообщение'])
  const events = semanticEvents(a)
  assert.equal(events.some(event => event.includes('session/title')), false, 'session/title исключён из semanticEvents')
  assert.equal(logRelation(a, b), 'same', 'одинаковый транскрипт с разными title — same')
  assert.equal(logRelation(a, c), 'cloudAhead', 'лишнее сообщение всё ещё даёт развилку')
  const branch = makeLog(id, projectDir, ['D'], ['другое сообщение'])
  assert.equal(logRelation(a, branch), 'conflicts', 'настоящая развилка не подавлена')
})

test('LWW: сравнение штампов детерминировано — counter, at, by', () => {
  assert.equal(compareMetaStamps({ n: 1, at: 10, by: 'b' }, { n: 1, at: 10, by: 'a' }) > 0, true)
  assert.equal(compareMetaStamps({ n: 2, at: 1, by: 'a' }, { n: 1, at: 999, by: 'z' }) > 0, true)
  assert.equal(compareMetaStamps({ n: 1, at: 9, by: 'a' }, { n: 1, at: 10, by: 'z' }) < 0, true)
  assert.equal(compareMetaStamps(null, { n: 1, at: 1, by: 'a' }) < 0, true)
})

test('readSessionMeta: журналы двух устройств сливаются, побеждает штамп, чужой файл не трогаем', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-meta-merge-'))
  try {
    const mirror = join(root, 'mirror')
    await mkdir(join(mirror, 'meta'), { recursive: true })
    const id = 'session-shared'
    await writeFile(join(mirror, 'meta', 'device-a.json'), JSON.stringify({
      version: 1, deviceId: 'device-a', clock: 1, entries: { [id]: { title: { value: 'От A', stamp: { n: 1, at: 100, by: 'device-a' } } } },
    }))
    await writeFile(join(mirror, 'meta', 'device-b.json'), JSON.stringify({
      version: 1, deviceId: 'device-b', clock: 2, entries: { [id]: { title: { value: 'От B', stamp: { n: 2, at: 50, by: 'device-b' } } } },
    }))
    const merged = await readSessionMeta(mirror)
    assert.equal(merged.entries[id].title.value, 'От B')
    assert.equal(merged.entries[id].title.stamp.by, 'device-b')
    assert.equal(merged.maxN, 2)
    assert.deepEqual(merged.devices, ['device-a', 'device-b'])
    const rawA = await readFile(join(mirror, 'meta', 'device-a.json'), 'utf8')
    assert.match(rawA, /От A/, 'журнал другого устройства не переписан')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pushSessionMeta: первая публикация, принятие чужого победителя, локальное переименование', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-meta-push-'))
  try {
    const id = `session-${randomUUID()}`
    const projectDir = join(root, 'project')
    const mirror = join(root, 'mirror')
    const homeA = join(root, 'home-a')
    const homeB = join(root, 'home-b')
    await mkdir(homeA, { recursive: true })
    await mkdir(homeB, { recursive: true })
    const logA = await arrangeSession(root, homeA, { id, title: 'Первое', projectDir })
    const logB = await arrangeSession(root, homeB, { id, title: 'Второе', projectDir })

    const first = await pushSessionMeta({ home: homeA, repoDir: mirror, deviceId: 'device-a' })
    assert.equal(first.published, 1)
    assert.equal(first.adopted, 0)
    assert.ok(existsSync(join(mirror, 'meta', 'device-a.json')))
    assert.equal((await readSessionMeta(mirror)).entries[id].title.value, 'Первое')

    // B до первого pull не знает о журнале A: его первое название — тоже
    // публикация. Затем A забирает журнал B; побеждает старший штамп.
    const mirrorB = join(root, 'mirror-b')
    const bFirst = await pushSessionMeta({ home: homeB, repoDir: mirrorB, deviceId: 'device-b' })
    assert.equal(bFirst.published, 1)
    await mkdir(join(mirror, 'meta'), { recursive: true })
    const bJournal = await readFile(join(mirrorB, 'meta', 'device-b.json'), 'utf8')
    await writeFile(join(mirror, 'meta', 'device-b.json'), bJournal)
    const merged = await readSessionMeta(mirror)
    const winner = merged.entries[id].title
    const bLocal = makeLog(id, projectDir, ['Второе'])
    const pendingB = await titlesToApply({ home: homeB, repoDir: mirror })
    if (winner.value === 'Первое') {
      assert.equal(pendingB.length, 1, 'B должен применить победившее название A')
      assert.equal(pendingB[0].title, 'Первое')
      await rememberAppliedTitles(homeB, pendingB)
      // Имитируем применение: B дописывает title A в лог и больше не публикует.
      await writeFile(logB, Buffer.concat([await readFile(logB), frameOf({
        type: 'session/title', seq: 101, time: Date.now(), data: { title: 'Первое', messageSeqs: [], source: { kind: 'user' } },
      })]))
      const bAfterApply = await pushSessionMeta({ home: homeB, repoDir: mirror, deviceId: 'device-b' })
      assert.equal(bAfterApply.published, 0, 'применённое чужое название не публикуется как своё')
    } else {
      assert.equal(bLocal.length > 0, true)
      const pendingA = await titlesToApply({ home: homeA, repoDir: mirror })
      assert.equal(pendingA[0].title, 'Второе')
      await rememberAppliedTitles(homeA, pendingA)
      await writeFile(logA, Buffer.concat([await readFile(logA), frameOf({
        type: 'session/title', seq: 101, time: Date.now(), data: { title: 'Второе', messageSeqs: [], source: { kind: 'user' } },
      })]))
      const aAfterApply = await pushSessionMeta({ home: homeA, repoDir: mirror, deviceId: 'device-a' })
      assert.equal(aAfterApply.published, 0)
    }

    // Локальное переименование после известной базы — новый штамп и победа.
    const homeC = join(root, 'home-c')
    await mkdir(homeC, { recursive: true })
    const idC = `session-${randomUUID()}`
    await arrangeSession(root, homeC, { id: idC, title: 'Исходное', projectDir })
    await pushSessionMeta({ home: homeC, repoDir: mirror, deviceId: 'device-c' })
    const cLog = join(localSessionDir(homeC, projectDir, idC), LOG_NAME)
    await writeFile(cLog, Buffer.concat([await readFile(cLog), frameOf({
      type: 'session/title', seq: 101, time: Date.now(), data: { title: 'Новое', messageSeqs: [], source: { kind: 'user' } },
    })]))
    const renamed = await pushSessionMeta({ home: homeC, repoDir: mirror, deviceId: 'device-c' })
    assert.equal(renamed.published, 1)
    assert.equal((await readSessionMeta(mirror)).entries[idC].title.value, 'Новое')
    const state = JSON.parse(await readFile(join(homeC, 'dsh-sync', 'session-meta-state.json'), 'utf8'))
    assert.equal(state.appliedTitles[idC].value, 'Новое')
    assert.ok(state.appliedTitles[idC].stamp.n > 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sessionMetaFileKey: deviceId с путём не превращается в путь', () => {
  assert.equal(sessionMetaFileKey('device-a'), 'device-a')
  const evil = sessionMetaFileKey('../../evil')
  assert.match(evil, /^device-[0-9a-f]{16}$/)
  assert.equal(evil.includes('/'), false)
})

test('после pull база фиксируется: устройство, которое только принимало, публикует своё переименование', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-meta-baseline-'))
  try {
    const id = `session-${randomUUID()}`
    const projectDir = join(root, 'project')
    const mirror = join(root, 'mirror')
    const homeA = join(root, 'home-a')
    const homeB = join(root, 'home-b')
    await mkdir(homeA, { recursive: true })
    await mkdir(homeB, { recursive: true })
    const logB = await arrangeSession(root, homeB, { id, title: 'Исходное', projectDir })
    // B получил ту же сессию и то же название из зеркала (pull-эквивалент).
    await pushSessionMeta({ home: homeB, repoDir: mirror, deviceId: 'device-b' })
    const before = await readSessionMetaStateForTest(homeB)
    assert.equal(before.appliedTitles[id].value, 'Исходное')
    // Устройство A публикует новое название, B принимает его pull-ом.
    await arrangeSession(root, homeA, { id, title: 'От A', projectDir })
    const mirrorA = join(root, 'mirror-a')
    await pushSessionMeta({ home: homeA, repoDir: mirrorA, deviceId: 'device-a' })
    await mkdir(join(mirror, 'meta'), { recursive: true })
    await writeFile(join(mirror, 'meta', 'device-a.json'), await readFile(join(mirrorA, 'meta', 'device-a.json')))
    await writeFile(logB, makeLog(id, projectDir, ['От A']))
    const reconciled = await reconcileSessionMetaBaselines({ home: homeB, repoDir: mirror })
    assert.equal(reconciled.updated, 1)
    const state = await readSessionMetaStateForTest(homeB)
    assert.equal(state.appliedTitles[id].value, 'От A')
    // Теперь B локально переименовывает — это должно стать новой публикацией.
    await writeFile(logB, Buffer.concat([await readFile(logB), frameOf({
      type: 'session/title', seq: 101, time: Date.now(), data: { title: 'От B', messageSeqs: [], source: { kind: 'user' } },
    })]))
    const pushed = await pushSessionMeta({ home: homeB, repoDir: mirror, deviceId: 'device-b' })
    assert.equal(pushed.published, 1, 'после pull база есть, переименование B публикуется')
    assert.equal((await readSessionMeta(mirror)).entries[id].title.value, 'От B')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function readSessionMetaStateForTest(home) {
  const raw = await readFile(join(home, 'dsh-sync', 'session-meta-state.json'), 'utf8')
  return JSON.parse(raw)
}
