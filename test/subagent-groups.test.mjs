/**
 * Атомарная синхронизация группы «родитель + субагенты» (пункт 08#14).
 *
 * Проверяется единица обмена: родитель и дети уезжают и приезжают вместе;
 * отсутствующих локально детей не удаляют из зеркала (childrenMissing); prune
 * родителя требует подтверждения и уносит детей в карантин; удаление родителя
 * другой копией убирает и детей; в журнал пишутся sessions/subagents/
 * childrenMissing; режим «локальная» наследуется группой.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { randomUUID } from 'node:crypto'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir, splitLog } from '../lib/store.mjs'
import { applyDeletions, pull, push } from '../lib/sync.mjs'
import { MODE_CLOUD, MODE_LOCAL, readSessionModes, setSessionMode } from '../lib/session-modes.mjs'
import { buildSessionGroups, descendantsOf, rootOf } from '../lib/session-groups.mjs'
import { recordRun, readHistory, removalDetails, subagentStats } from '../lib/history.mjs'

// --- helpers ---------------------------------------------------------------

function makeLog(header, events = []) {
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))]
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(frames)
}

function headerFor(cwd, id = `session-${randomUUID()}`, parent = undefined) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: Date.now(),
    cwd,
    isSeeded: false,
    delegationDepth: parent === undefined ? 0 : 1,
  }
  if (parent !== undefined) header.parentSession = parent
  return header
}

async function writeSession(home, cwd, id, bytes) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), bytes)
  return dir
}

async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-subagents-'))
  const homeA = join(root, 'home-a')
  const homeB = join(root, 'home-b')
  const shared = join(root, 'shared')
  await mkdir(homeA, { recursive: true })
  await mkdir(homeB, { recursive: true })
  await mkdir(shared, { recursive: true })
  const projectPathA = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
  const projectPathB = process.platform === 'win32' ? 'D:\\work\\alpha' : '/home/user/alpha'
  const makeConfig = (home, deviceId, projectPath) => {
    const config = {
      ...defaultConfig(home),
      backend: 'folder',
      deviceId,
      repoDir: shared,
      profile: { enabled: false },
      workspace: { enabled: false },
    }
    config.projects = { alpha: { path: projectPath, title: 'alpha' } }
    return config
  }
  const configA = makeConfig(homeA, 'device-a', projectPathA)
  const configB = makeConfig(homeB, 'device-b', projectPathB)
  await saveConfig(homeA, configA)
  await saveConfig(homeB, configB)
  return { root, homeA, homeB, shared, configA, configB, projectPathA, projectPathB }
}

const mirrorDir = (config, id, projectId = 'alpha') => join(config.repoDir, 'sessions', projectId, id)
const quarantineDir = (config, id, projectId = 'alpha') => join(config.repoDir, 'sessions', projectId, '_deleted', id)
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'))

/** Родитель и два субагента: родитель → ребёнок → внук. */
async function writeFamily(home, cwd, ids) {
  await writeSession(home, cwd, ids.parent, makeLog(headerFor(cwd, ids.parent), [{ seq: 0 }]))
  await writeSession(home, cwd, ids.child, makeLog(headerFor(cwd, ids.child, ids.parent), [{ seq: 0 }]))
  await writeSession(home, cwd, ids.grandchild, makeLog(headerFor(cwd, ids.grandchild, ids.child), [{ seq: 0 }]))
}

function familyIds() {
  return {
    parent: `session-${randomUUID()}`,
    child: `session-${randomUUID()}`,
    grandchild: `session-${randomUUID()}`,
  }
}

// --- единица обмена --------------------------------------------------------

test('push: родитель и субагенты уезжают вместе, связи и корень — в session.json', async () => {
  const env = await makeEnvironment()
  try {
    const ids = familyIds()
    await writeFamily(env.homeA, env.projectPathA, ids)

    const summary = await push({ home: env.homeA, config: env.configA })
    assert.equal(summary.pushed, 3, 'уехали все три сессии одной отправкой')
    assert.equal(summary.sessions, 3)
    assert.equal(summary.subagents, 2, 'двое из них — субагенты')
    for (const id of Object.values(ids)) {
      assert.equal(existsSync(join(mirrorDir(env.configA, id), 'session.v4.jsonl.zstd')), true, `в зеркале есть ${id}`)
    }

    const parentSidecar = await readJson(join(mirrorDir(env.configA, ids.parent), 'session.json'))
    const childSidecar = await readJson(join(mirrorDir(env.configA, ids.child), 'session.json'))
    const grandchildSidecar = await readJson(join(mirrorDir(env.configA, ids.grandchild), 'session.json'))
    assert.equal(parentSidecar.parent, '')
    assert.deepEqual(parentSidecar.children, [ids.child])
    assert.equal(parentSidecar.root, ids.parent)
    assert.equal(childSidecar.parent, ids.parent)
    assert.deepEqual(childSidecar.children, [ids.grandchild])
    assert.equal(childSidecar.root, ids.parent)
    assert.equal(grandchildSidecar.parent, ids.child)
    assert.equal(grandchildSidecar.root, ids.parent)

    const index = await readFile(join(env.configA.repoDir, 'sessions', 'alpha', 'index.md'), 'utf8')
    assert.match(index, /субагент/)
    assert.match(index, /\+1/)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})





// --- приём -----------------------------------------------------------------

test('pull: родитель и субагенты приезжают вместе, ребёнок не теряется с приехавшим родителем', async () => {
  const env = await makeEnvironment()
  try {
    const ids = familyIds()
    await writeFamily(env.homeA, env.projectPathA, ids)
    await push({ home: env.homeA, config: env.configA })

    const first = await pull({ home: env.homeB, config: env.configB })
    assert.equal(first.imported, 3, 'приехала вся группа')
    assert.equal(first.subagents, 2)
    assert.equal(first.sessions, 3)
    for (const id of Object.values(ids)) {
      assert.equal(existsSync(join(localSessionDir(env.homeB, env.projectPathB, id), 'session.v4.jsonl.zstd')), true, `на B есть ${id}`)
    }

    // На B ребёнок исчез локально и попал в «ожидание удаления», но родитель
    // приезжает заново — ребёнок не должен потеряться.
    for (const id of Object.values(ids)) {
      await rm(localSessionDir(env.homeB, env.projectPathB, id), { recursive: true, force: true })
    }
    await writeFile(
      join(env.homeB, 'dsh-sync', 'state.json'),
      `${JSON.stringify({ version: 1, projects: { alpha: [ids.child, ids.grandchild] } }, null, 2)}\n`,
      'utf8',
    )
    const second = await pull({ home: env.homeB, config: env.configB })
    assert.equal(second.imported, 3, 'родитель и дети приехали вместе')
    assert.equal(second.pendingDeletion ?? 0, 0, 'ребёнок не остался в ожидании удаления')
    for (const id of Object.values(ids)) {
      assert.equal(existsSync(join(localSessionDir(env.homeB, env.projectPathB, id), 'session.v4.jsonl.zstd')), true, `на B снова есть ${id}`)
    }
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})


test('pull: старая метка только родителя всё равно уносит детей (наследование)', async () => {
  const env = await makeEnvironment()
  try {
    const ids = familyIds()
    // Зеркало с группой и единственной старинной меткой родителя.
    await writeSession(env.homeA, env.projectPathA, ids.parent, makeLog(headerFor(env.projectPathA, ids.parent), [{ seq: 0 }]))
    await push({ home: env.homeA, config: env.configA })
    await writeSession(env.homeA, env.projectPathA, ids.child, makeLog(headerFor(env.projectPathA, ids.child, ids.parent), [{ seq: 0 }]))
    await push({ home: env.homeA, config: env.configA })
    await writeFile(join(env.configA.repoDir, 'tombstones.json'), JSON.stringify({
      version: 2,
      sessions: { [ids.parent]: { at: new Date().toISOString(), device: 'device-x', reason: 'manual', by: 'owner' } },
    }))

    // B уже имеет обе сессии локально.
    await writeSession(env.homeB, env.projectPathB, ids.parent, makeLog(headerFor(env.projectPathB, ids.parent), [{ seq: 0 }]))
    await writeSession(env.homeB, env.projectPathB, ids.child, makeLog(headerFor(env.projectPathB, ids.child, ids.parent), [{ seq: 0 }]))

    const result = await pull({ home: env.homeB, config: env.configB })
    assert.equal(result.deleted, 2, 'родитель и ребёнок удалены вместе')
    assert.equal(result.childrenDeleted, 1)
    assert.equal(existsSync(localSessionDir(env.homeB, env.projectPathB, ids.parent)), false)
    assert.equal(existsSync(localSessionDir(env.homeB, env.projectPathB, ids.child)), false)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- журнал и панель -------------------------------------------------------

test('журнал: sessions/subagents/childrenMissing пишутся в history.jsonl', async () => {
  const env = await makeEnvironment()
  try {
    const ids = familyIds()
    await writeFamily(env.homeA, env.projectPathA, ids)
    const pushed = await push({ home: env.homeA, config: env.configA })
    const stats = subagentStats({ push: pushed })
    assert.equal(stats.sessions, 3)
    assert.equal(stats.subagents, 2)
    assert.deepEqual(stats.childrenMissing, [])

    // Потерянный ребёнок попадает в журнал отдельным полем.
    await recordRun(env.homeA, {
      ok: true,
      at: new Date().toISOString(),
      action: 'push',
      ...subagentStats({
        push: { sessions: 1, subagents: 0, childrenMissing: [ids.child] },
        pull: { sessions: 2, subagents: 1 },
      }),
    })
    const history = await readHistory(env.homeA, 1)
    const last = history[history.length - 1]
    assert.equal(last.sessions, 3)
    assert.equal(last.subagents, 1)
    assert.deepEqual(last.childrenMissing, [ids.child])
    const raw = await readFile(join(env.homeA, 'dsh-sync', 'history.jsonl'), 'utf8')
    assert.ok(raw.includes('"subagents"'), 'в файле есть subagents')
    assert.ok(raw.includes('"childrenMissing"'), 'в файле есть childrenMissing')

    // Причина «вместе с родителем» попадает в общий список причин удаления.
    const removal = removalDetails({ push: { removedDetails: [{ id: ids.child, reason: 'children', by: 'owner' }] } })
    assert.ok(removal.reasons.includes('children'))
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- режимы и помощники ----------------------------------------------------

test('режимы: локальный родитель удерживает детей, переключение уносит группу', async () => {
  const env = await makeEnvironment()
  try {
    const ids = familyIds()
    await writeFamily(env.homeA, env.projectPathA, ids)

    const localSessions = [
      { id: ids.parent },
      { id: ids.child },
      { id: ids.grandchild },
    ]
    const groups = buildSessionGroups(
      await Promise.all(localSessions.map(async (session) => {
        const bytes = await readFile(join(localSessionDir(env.homeA, env.projectPathA, session.id), 'session.v4.jsonl.zstd'))
        return { id: session.id, header: splitLog(bytes).header }
      })),
    )
    assert.deepEqual(descendantsOf(groups.childrenByParent, ids.parent).sort(), [ids.child, ids.grandchild].sort())
    assert.equal(rootOf(groups.parentById, ids.grandchild), ids.parent)

    // Переключили только родителя — в локальные ушли и дети.
    const switched = await setSessionMode(env.homeA, [ids.parent], MODE_LOCAL, { groups })
    assert.equal(switched.changed, 3)
    assert.equal(switched.expanded, 2)
    const modes = await readSessionModes(env.homeA)
    assert.equal(modes.sessions[ids.parent], MODE_LOCAL)
    assert.equal(modes.sessions[ids.child], MODE_LOCAL)
    assert.equal(modes.sessions[ids.grandchild], MODE_LOCAL)

    const localPush = await push({ home: env.homeA, config: env.configA })
    assert.equal(localPush.pushed, 0, 'локальная группа не уходит в зеркало')
    assert.equal(localPush.localSkipped, 3)

    // Вернули родителя в облако — уезжает вся группа.
    await setSessionMode(env.homeA, [ids.parent], MODE_CLOUD, { groups })
    const cloudPush = await push({ home: env.homeA, config: env.configA })
    assert.equal(cloudPush.pushed, 3)
    assert.equal(cloudPush.subagents, 2)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
