/**
 * H10: запасной host-путь синхронизации (когда подходящего Node с zstd нет).
 *
 * Отдельным файлом: тест подменяет `process.execPath`/PATH/LOCALAPPDATA, чтобы
 * `resolveNodeWithZstd` не нашёл ни одного кандидата и `runSync` пошёл через
 * `runSyncInHost`. Модульный кеш `cachedNode` после этого уже не сбрасывается,
 * поэтому тест живёт в собственном процессе node --test.
 *
 * Проверяем: один запуск в запасном пути — ровно одна строка `history.jsonl`
 * с `runId`/`at`, и `last-run.json` указывает на неё.
 *
 * Запуск: node --import ./test/setup.mjs --test test/h10-host-fallback.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir } from '../lib/store.mjs'
import { readLastRun } from '../lib/history.mjs'

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

test('(г) H10: host-путь без дочернего Node — одна строка журнала и соответствующий last-run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-h10-host-'))
  const home = join(root, 'home')
  const projectPath = join(root, 'work', 'alpha')
  const repoDir = join(root, 'mirror')
  await mkdir(home, { recursive: true })
  await mkdir(projectPath, { recursive: true })
  await mkdir(repoDir, { recursive: true })

  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    repoDir,
    deviceId: 'device-h10-host',
    workspace: { enabled: false },
    autoSync: { ...defaultConfig(home).autoSync, enabled: false },
  }
  config.profile = { enabled: false, autoApply: false }
  config.projects = { alpha: { path: projectPath, title: 'alpha' } }
  await saveConfig(home, config)

  const id = `session-${randomUUID()}`
  const dir = localSessionDir(home, projectPath, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([
    frame({ type: 'session', version: 4, id, createdAt: Date.now(), cwd: projectPath, isSeeded: false, delegationDepth: 0 }),
    frame({ type: 'user/message', data: { content: [{ type: 'text', text: 'host-путь H10' }] } }),
  ]))

  // Снимаем все кандидаты `resolveNodeWithZstd`: env-путь, resourcesPath,
  // LOCALAPPDATA-рантайм DSH, `node` из PATH и process.execPath.
  const saved = {
    PATH: process.env.PATH,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    DSH_SYNC_NODE: process.env.DSH_SYNC_NODE,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
  }
  const bogus = join(root, 'no-node.exe')
  process.env.DSH_SYNC_NODE = bogus
  process.env.LOCALAPPDATA = join(root, 'no-localappdata')
  process.env.PATH = ''
  process.execPath = bogus
  process.resourcesPath = join(root, 'no-resources')

  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  let boot
  try {
    const { apply } = await import('../index.js')
    const routes = new Map()
    const cleanups = []
    apply({
      effect: (fn) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      },
      connection: { fetch: { register: (route) => routes.set(route.path, route) } },
      tools: { register: () => {} },
      get: (name) => (name === 'sessionPersistence' ? { list: async () => [] } : undefined),
    })
    boot = {
      dispose: () => {
        for (const cleanup of cleanups.splice(0)) {
          try {
            cleanup()
          } catch {
            // таймеры уже сняты
          }
        }
      },
    }
    const call = async (path, payload) => {
      const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      }))
      return { status: response.status, body: await response.json() }
    }

    const result = await call('/api/dsh-sync/run', { action: 'push' })
    assert.equal(result.body?.ok, true, `host-путь прошёл: ${result.body?.message}`)

    const rows = (await readFile(join(home, 'dsh-sync', 'history.jsonl'), 'utf8'))
      .split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
    assert.equal(rows.length, 1, 'один запуск в host-пути — одна строка журнала')
    assert.equal(rows[0].action, 'push')
    assert.equal(rows[0].mode, 'host', 'сработал именно запасной host-путь')
    assert.equal(typeof rows[0].runId, 'string', 'у host-запуска тоже есть runId')

    const last = await readLastRun(home)
    assert.notEqual(last, undefined, 'last-run записан')
    assert.equal(last.runId, rows[0].runId, 'last-run — тот же запуск, что в журнале')
    assert.equal(last.action, rows[0].action)
    assert.equal(last.at, rows[0].at, 'время запуска совпадает с последней строкой журнала')
  } finally {
    boot?.dispose()
    if (process.env.PATH !== saved.PATH) process.env.PATH = saved.PATH
    if (saved.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = saved.LOCALAPPDATA
    if (saved.DSH_SYNC_NODE === undefined) delete process.env.DSH_SYNC_NODE
    else process.env.DSH_SYNC_NODE = saved.DSH_SYNC_NODE
    process.execPath = saved.execPath
    if (saved.resourcesPath === undefined) delete process.resourcesPath
    else process.resourcesPath = saved.resourcesPath
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(root, { recursive: true, force: true })
  }
})
