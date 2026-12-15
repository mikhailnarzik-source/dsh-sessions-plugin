/**
 * CLI задачи 48:
 *  - `dsh-sync delete <id>` без `--confirm` — только план, ничего не меняется;
 *  - `dsh-sync delete <id> --confirm --json` — удаляет «везде», пишет журнал;
 *  - `dsh-sync secondary prune [--confirm]` — лишние каталоги резерва;
 *  - без id — подсказка и код выхода 2.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { LOG_NAME, localSessionDir } from '../lib/store.mjs'

const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url))

function logBytes(projectPath, id, { parent = '' } = {}) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: Date.now(),
    cwd: projectPath,
    isSeeded: false,
    delegationDepth: parent === '' ? 0 : 1,
    ...(parent === '' ? {} : { parentSession: parent }),
  }
  return Buffer.concat([
    zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`)),
    zstdCompressSync(Buffer.from(`${JSON.stringify({ seq: 0 })}\n`)),
  ])
}

async function writeCopy(dir, bytes) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

async function makeHome() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cli-delete-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  const replica = join(root, 'replica')
  const project = join(root, 'project')
  for (const dir of [home, mirror, replica, project]) await mkdir(dir, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    remote: '',
    repoDir: mirror,
    deviceId: 'device-cli-delete',
    profile: { enabled: false },
    workspace: { enabled: false },
    projects: { alpha: { path: project, title: 'alpha' } },
    secondary: { enabled: true, backend: 'folder', repoDir: replica },
  }
  await saveConfig(home, config)
  const run = (args) => spawnSync(process.execPath, [CLI, ...args, '--home', home], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home },
    windowsHide: true,
  })
  const cleanup = () => rm(root, { recursive: true, force: true })
  return { root, home, mirror, replica, project, config, run, cleanup }
}

test('CLI delete: без --confirm — план, копии целы; с --confirm --json — удалено везде', async () => {
  const env = await makeHome()
  try {
    const id = `session-${randomUUID()}`
    const bytes = logBytes(env.project, id)
    const localDir = await writeCopy(localSessionDir(env.home, env.project, id), bytes)
    const mirrorDir = await writeCopy(join(env.mirror, 'sessions', 'alpha', id), bytes)
    const mirrorDeleted = await writeCopy(join(env.mirror, 'sessions', 'alpha', '_deleted', id), bytes)
    const replicaDir = await writeCopy(join(env.replica, 'sessions', 'alpha', id), bytes)

    const plan = env.run(['delete', id])
    assert.equal(plan.status, 0, plan.stderr)
    assert.match(plan.stdout, /план, а не действие/)
    assert.match(plan.stdout, /к удалению навсегда/)
    assert.match(plan.stdout, /история коммитов/)
    for (const dir of [localDir, mirrorDir, mirrorDeleted, replicaDir]) assert.ok(existsSync(dir), `dry-run не удалил ${dir}`)

    const applied = env.run(['delete', id, '--confirm', '--json'])
    assert.equal(applied.status, 0, applied.stderr)
    const report = JSON.parse(applied.stdout)
    assert.equal(report.ok, true)
    assert.ok(report.removed >= 4, `удалены все копии (${report.removed})`)
    assert.ok(report.removedBytes > 0)
    for (const dir of [localDir, mirrorDir, mirrorDeleted, replicaDir]) assert.equal(existsSync(dir), false, `копия удалена: ${dir}`)
    assert.equal(report.git.rewritten, false)
    // След удаления — только скрытый ledger (другие устройства не вернут сессию).
    const ledger = JSON.parse((await readFile(join(env.mirror, 'deletions', 'device-cli-delete.jsonl'), 'utf8')).trim().split('\n')[0])
    assert.equal(ledger.id, id.replace(/^session-/, ''))
    assert.equal(ledger.r, 'user')
    assert.equal(existsSync(join(env.mirror, 'tombstones.json')), false, 'tombstones больше не создаются')
    // Журнал destructive-действий и общий журнал запусков.
    const journal = (await readFile(join(env.home, 'dsh-sync', 'delete-everywhere.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(journal[0].status, 'started')
    assert.equal(journal[0].deviceId, 'device-cli-delete')
    assert.equal(journal[journal.length - 1].status, 'done')
    const history = (await readFile(join(env.home, 'dsh-sync', 'history.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(history.some(row => row.action === 'delete-everywhere'))
  } finally {
    await env.cleanup()
  }
})

test('CLI delete: группа — родитель тянет субагента, один вызов', async () => {
  const env = await makeHome()
  try {
    const parent = `session-${randomUUID()}`
    const child = `session-${randomUUID()}`
    const localChild = await writeCopy(localSessionDir(env.home, env.project, child), logBytes(env.project, child, { parent }))
    await writeCopy(localSessionDir(env.home, env.project, parent), logBytes(env.project, parent))
    await writeCopy(join(env.mirror, 'sessions', 'alpha', child), logBytes(env.project, child, { parent }))
    await writeCopy(join(env.mirror, 'sessions', 'alpha', parent), logBytes(env.project, parent))
    const result = env.run(['delete', parent, '--confirm', '--json'])
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, true)
    assert.deepEqual([...report.removedIds].sort(), [parent, child].sort())
    assert.equal(existsSync(localChild), false, 'субагент удалён вместе с родителем')
    const lines = (await readFile(join(env.mirror, 'deletions', 'device-cli-delete.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(lines.find(entry => entry.id === child.replace(/^session-/, ''))?.r, 'cascade')
  } finally {
    await env.cleanup()
  }
})

test('CLI secondary prune: dry-run показывает лишние каталоги, --confirm удаляет с байтами', async () => {
  const env = await makeHome()
  try {
    const keep = `session-${randomUUID()}`
    const extra = `session-${randomUUID()}`
    await writeCopy(join(env.mirror, 'sessions', 'alpha', keep), logBytes(env.project, keep))
    const keepDir = await writeCopy(join(env.replica, 'sessions', 'alpha', keep), logBytes(env.project, keep))
    const extraDir = await writeCopy(join(env.replica, 'sessions', 'alpha', extra), logBytes(env.project, extra))

    const dry = env.run(['secondary', 'prune'])
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /план, а не действие/)
    assert.match(dry.stdout, /лишних каталогов: 1/)
    assert.match(dry.stdout, new RegExp(extra))
    assert.ok(existsSync(extraDir), 'dry-run не удалил')

    const refused = env.run(['secondary', 'prune', '--confirm', '--json'])
    assert.equal(refused.status, 1)
    assert.equal(JSON.parse(refused.stdout).code, 'only-replica-required', 'без явного флага единственная копия не удаляется')
    assert.ok(existsSync(extraDir), 'единственная копия осталась')

    const applied = env.run(['secondary', 'prune', '--confirm', '--allow-only-copy', '--json'])
    assert.equal(applied.status, 0, applied.stderr)
    const report = JSON.parse(applied.stdout)
    assert.equal(report.ok, true)
    assert.equal(report.removed, 1)
    assert.ok(report.removedBytes > 0)
    assert.equal(existsSync(extraDir), false, 'лишний каталог удалён')
    assert.ok(existsSync(keepDir), 'живая копия осталась')
  } finally {
    await env.cleanup()
  }
})

test('CLI delete без id: подсказка и код 2', async () => {
  const env = await makeHome()
  try {
    const run = env.run(['delete'])
    assert.equal(run.status, 2)
    assert.match(run.stdout, /использование: dsh-sync delete/)
  } finally {
    await env.cleanup()
  }
})
