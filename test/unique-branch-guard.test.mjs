/**
 * Защита уникальных веток при безвозвратном удалении.
 *
 * Проверяем:
 * - форк с событиями, которых нет у родителя, попадает в uniqueBranches;
 * - без флагов applyPermanentDelete останавливается (delete/unique-branch),
 *   ничего не удаляя;
 * - archiveUnique сохраняет лог и branch.json, затем удаляет форк, родитель цел;
 * - точная копия без уникальных событий удаляется как раньше, без флагов;
 * - субагент не считается веткой и не блокирует удаление.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { LOG_NAME, localSessionDir } from '../lib/store.mjs'
import { applyPermanentDelete, planPermanentDelete } from '../lib/permanent-delete.mjs'

const frameOf = (value) => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
const textEvent = (seq, time, type, text) => ({
  type,
  seq,
  time,
  data: type === 'tool/call' ? { name: text, arguments: '{}' } : { content: [{ type: 'text', text }] },
})

function logBytes(projectPath, id, { parent = '', origin = '', events = [] } = {}) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: 1_700_000_000_000,
    cwd: projectPath,
    isSeeded: parent !== '' && origin !== 'subagent',
    delegationDepth: parent === '' ? 0 : 1,
    ...(parent === '' ? {} : { parentSession: parent }),
    ...(origin === '' ? {} : { origin }),
  }
  return Buffer.concat([frameOf(header), ...events.map(frameOf)])
}

async function writeLocal(home, projectPath, id, bytes) {
  const dir = localSessionDir(home, projectPath, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
}

async function makeEnv() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-unique-branch-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  const projectDir = join(root, 'project')
  for (const dir of [home, mirror, projectDir]) await mkdir(dir, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    remote: '',
    repoDir: mirror,
    deviceId: 'device-unique',
    profile: { enabled: false },
    workspace: { enabled: false },
    attachments: false,
    autoSync: { enabled: false, version: 2 },
    projects: { alpha: { path: projectDir, title: 'alpha' } },
  }
  await saveConfig(home, config)
  return { root, home, mirror, projectDir, config }
}

const baseEvents = () => [
  textEvent(1, 1000, 'user/message', 'общий вопрос'),
  textEvent(2, 2000, 'assistant/message', 'общий ответ'),
]

test('уникальный форк: план видит его, удаление без флагов остановлено, архив сохраняет лог', async () => {
  const env = await makeEnv()
  try {
    const parent = `session-${randomUUID()}`
    const fork = `session-${randomUUID()}`
    const base = baseEvents()
    await writeLocal(env.home, env.projectDir, parent, logBytes(env.projectDir, parent, { events: base }))
    const forkEvents = [
      ...base,
      textEvent(3, 3000, 'user/message', 'уникальный вопрос ветки'),
      textEvent(4, 4000, 'assistant/message', 'уникальный ответ ветки'),
    ]
    await writeLocal(env.home, env.projectDir, fork, logBytes(env.projectDir, fork, { parent, events: forkEvents }))

    const plan = await planPermanentDelete({ home: env.home, config: env.config, ids: [fork] })
    assert.equal(plan.ok, true)
    assert.equal(plan.uniqueBranches.length, 1, 'ветка с уникальными событиями найдена')
    assert.equal(plan.uniqueBranches[0].id, fork)
    assert.equal(plan.uniqueBranches[0].events, 4)
    assert.equal(plan.uniqueBranches[0].uniqueEvents, 2)
    assert.deepEqual(plan.uniqueBranches[0].comparedWith, [parent])
    assert.match(plan.warnings.join('\n'), /уникальными событиями/)

    const blocked = await applyPermanentDelete({ home: env.home, config: env.config, ids: [fork], confirm: true, planId: plan.planId })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'delete/unique-branch')
    assert.equal(blocked.uniqueBranches.length, 1)
    assert.equal(existsSync(join(localSessionDir(env.home, env.projectDir, fork), LOG_NAME)), true, 'форк не удалён')
    assert.equal(existsSync(join(localSessionDir(env.home, env.projectDir, parent), LOG_NAME)), true, 'родитель не тронут')

    const nextPlan = await planPermanentDelete({ home: env.home, config: env.config, ids: [fork] })
    const archived = await applyPermanentDelete({
      home: env.home,
      config: env.config,
      ids: [fork],
      confirm: true,
      planId: nextPlan.planId,
      archiveUnique: true,
    })
    assert.equal(archived.ok, true, `удаление с архивом: ${archived.message ?? archived.overall}`)
    assert.ok(archived.archivedUnique?.dir, 'путь архива в отчёте')
    const branchDir = join(archived.archivedUnique.dir, fork)
    const files = await readdir(branchDir)
    assert.ok(files.includes('local.session.v4.jsonl.zstd'), 'лог ветки сохранён')
    const meta = JSON.parse(await readFile(join(branchDir, 'branch.json'), 'utf8'))
    assert.equal(meta.uniqueEvents, 2)
    assert.deepEqual(meta.comparedWith, [parent])
    assert.equal(existsSync(join(localSessionDir(env.home, env.projectDir, fork), LOG_NAME)), false, 'после архива форк удалён')
    assert.equal(existsSync(join(localSessionDir(env.home, env.projectDir, parent), LOG_NAME)), true, 'родитель остался')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('точная копия без уникальных событий удаляется без флагов', async () => {
  const env = await makeEnv()
  try {
    const parent = `session-${randomUUID()}`
    const copy = `session-${randomUUID()}`
    const events = baseEvents()
    await writeLocal(env.home, env.projectDir, parent, logBytes(env.projectDir, parent, { events }))
    await writeLocal(env.home, env.projectDir, copy, logBytes(env.projectDir, copy, { parent, events }))
    const plan = await planPermanentDelete({ home: env.home, config: env.config, ids: [copy] })
    assert.deepEqual(plan.uniqueBranches, [], 'у копии нет уникальных событий')
    const report = await applyPermanentDelete({ home: env.home, config: env.config, ids: [copy], confirm: true, planId: plan.planId })
    assert.equal(report.ok, true, `копия удаляется как раньше: ${report.message ?? report.overall}`)
    assert.equal(existsSync(join(localSessionDir(env.home, env.projectDir, copy), LOG_NAME)), false)
    assert.equal(existsSync(join(localSessionDir(env.home, env.projectDir, parent), LOG_NAME)), true)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('субагент с собственными событиями не блокирует удаление', async () => {
  const env = await makeEnv()
  try {
    const parent = `session-${randomUUID()}`
    const child = `session-${randomUUID()}`
    await writeLocal(env.home, env.projectDir, parent, logBytes(env.projectDir, parent, { events: baseEvents() }))
    const childEvents = [...baseEvents(), textEvent(3, 3000, 'assistant/message', 'работа субагента')]
    await writeLocal(env.home, env.projectDir, child, logBytes(env.projectDir, child, { parent, origin: 'subagent', events: childEvents }))
    const plan = await planPermanentDelete({ home: env.home, config: env.config, ids: [child] })
    assert.deepEqual(plan.uniqueBranches, [], 'субагент — не форк-ветка')
    const report = await applyPermanentDelete({ home: env.home, config: env.config, ids: [child], confirm: true, planId: plan.planId })
    assert.equal(report.ok, true, `субагент удаляется без блокировки: ${report.message ?? report.overall}`)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
