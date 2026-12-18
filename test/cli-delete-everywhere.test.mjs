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
