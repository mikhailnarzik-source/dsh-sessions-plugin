/**
 * P1 целостности панельного удаления (delete/index.js):
 *  - метка в зеркале пишется под общим локом (lib/mirror-write.mjs), поэтому
 *    конкурентный pull с fetch+reset её не затирает;
 *  - метка пишется при любом backend, в том числе folder без `remote`;
 *  - «удалить файлы» убирает только СОЗДАННЫЕ сессией файлы, изменённые
 *    существующие исходники не трогаются, а удалённые копии — в бэкапе;
 *  - битый tombstones.json не перезаписывается молча.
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
import { withMirrorLock } from '../lib/mirror-write.mjs'
import { LOG_NAME, localSessionDir } from '../lib/store.mjs'
import { readTombstones } from '../lib/tombstones.mjs'
import { readDeletionLedger } from '../lib/deletion-ledger.mjs'
import { pull } from '../lib/sync.mjs'

function sessionLog(projectPath, id) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: Date.now(),
    cwd: projectPath,
    isSeeded: false,
    delegationDepth: 0,
  }
  return Buffer.concat([zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))])
}

function toolCall(callId, name, args) {
  return { type: 'tool/call', seq: 1, time: Date.now(), data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) } }
}

function toolResult(callId, text) {
  return {
    type: 'tool/result',
    seq: 2,
    time: Date.now(),
    data: { turn: 1, step: 1, message: { toolCallId: callId, isError: false, content: [{ type: 'text', text }] } },
  }
}

/** Результат инструмента `write` в формате DSH: конверт с Created/Updated file. */
function writeResult(kind) {
  return `<path>${kind === 'created' ? 'new' : 'old'}</path>\n<type>file</type>\n<content>\n${kind === 'created' ? 'Created file' : 'Updated file'}\n</content>`
}

async function makeEnvironment(events = []) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delete-integrity-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  const projectDir = join(root, 'project')
  await mkdir(home, { recursive: true })
  await mkdir(mirror, { recursive: true })
  await mkdir(projectDir, { recursive: true })
  const sessionId = `session-${randomUUID()}`
  const logDir = localSessionDir(home, projectDir, sessionId)
  await mkdir(logDir, { recursive: true })
  const logPath = join(logDir, LOG_NAME)
  await writeFile(logPath, sessionLog(projectDir, sessionId))
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    remote: '',
    repoDir: mirror,
    deviceId: 'device-delete',
    profile: { enabled: false },
    workspace: { enabled: false },
    projects: { alpha: { path: projectDir, title: 'alpha' } },
  }
  await saveConfig(home, config)
  return { root, home, mirror, projectDir, sessionId, logDir, logPath, config, events, sizeBytes: undefined, opened: 0 }
}

async function mountRoutes(env) {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = env.home
  const { apply } = await import('../delete/index.js')
  const routes = new Map()
  const ctx = {
    effect: () => {},
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    sessionPersistence: {
      stat: async (id) => (id === env.sessionId
        ? {
            header: { id, cwd: env.projectDir },
            location: { path: env.logPath },
            ...(Number.isFinite(env.sizeBytes) ? { sizeBytes: env.sizeBytes } : {}),
          }
        : undefined),
      open: async (id) => {
        env.opened += 1
        return {
          read: async () => ({ events: id === env.sessionId ? env.events : [] }),
          close: async () => {},
        }
      },
    },
    workspaceRegistry: {
      list: () => [],
      unpinSession: async () => true,
      unarchiveSession: async () => true,
      delete: async () => true,
    },
    get: (name) => (name === 'sessionQuery'
      ? { readTitle: async () => ({ title: 'Сессия с файлами' }) }
      : undefined),
  }
  apply(ctx)
  const call = async (path, payload) => {
    const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    }))
    return { status: response.status, body: await response.json() }
  }
  const restore = () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
  return { call, restore }
}

async function withRoutes(env, run) {
  const routes = await mountRoutes(env)
  try {
    return await run(routes)
  } finally {
    routes.restore()
  }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

/** Временно подменить ожидание лока (тесты не должны ждать 30 секунд). */
async function withLockWait(ms, run) {
  const previous = process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS
  process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS = String(ms)
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS
    else process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS = previous
  }
}

test('delete: backend=folder без remote — ledger пишется, pull не возвращает сессию', async () => {
  const env = await makeEnvironment()
  try {
    await withRoutes(env, async ({ call }) => {
      const deleted = await call('/api/session-delete/delete', { sessionId: env.sessionId, confirm: 'delete' })
      assert.equal(deleted.status, 200)
      assert.equal(deleted.body.ok, true)
      assert.equal(deleted.body.markedInMirror, true, 'метка записана без remote (folder-бэкенд)')
      assert.equal(existsSync(env.logDir), false, 'локальная сессия удалена')

      const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
      assert.equal(ledger.ok, true)
      const entry = ledger.entries.get(env.sessionId.replace(/^session-/, ''))
      assert.ok(entry, 'запись ledger создана')
      assert.equal(entry.r, 'user')
      assert.equal(existsSync(join(env.mirror, 'tombstones.json')), false, 'tombstones не создаются')
    })

    // Следующий pull не возвращает удалённую сессию.
    const pulled = await pull({ home: env.home, config: env.config })
    assert.equal(pulled.imported, 0)
    assert.equal(existsSync(env.logDir), false, 'pull не воскресил сессию')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('delete: конкурентный pull с fetch+reset не теряет ledger (общий mirror-lock)', async () => {
  const env = await makeEnvironment()
  try {
    await withLockWait(5000, async () => {
      // «pull» под тем же локом: читает метки, «ходит в сеть», затем делает
      // fetch+reset (затирает рабочее дерево зеркала) и отпускает лок.
      const pullSimulation = withMirrorLock(env.home, 'sync-host', async () => {
        await sleep(250)
        // reset --hard: рабочее дерево приводится к состоянию remote (в т.ч.
        // сброс каталога deletions) — но только пока лок ещё у нас.
        await rm(join(env.mirror, 'deletions'), { recursive: true, force: true })
      })
      await sleep(30)
      await withRoutes(env, async ({ call }) => {
        const deleted = await call('/api/session-delete/delete', { sessionId: env.sessionId, confirm: 'delete' })
        assert.equal(deleted.status, 200)
        assert.equal(deleted.body.markedInMirror, true, 'метка записана после освобождения лока')
        assert.equal(deleted.body.mirrorBusy, undefined)
      })
      await pullSimulation
      const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
      assert.ok(ledger.entries.get(env.sessionId.replace(/^session-/, '')), 'ledger жив после конкурентного reset')
    })
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('delete: занятый лок — 409 и ничего не удалено (задача 48: атомарное «навсегда»)', async () => {
  const env = await makeEnvironment()
  try {
    await withLockWait(120, async () => {
      const holder = withMirrorLock(env.home, 'sync-host', () => sleep(400))
      await sleep(30)
      await withRoutes(env, async ({ call }) => {
        const deleted = await call('/api/session-delete/delete', { sessionId: env.sessionId, confirm: 'delete' })
        // Спецификация «удалить навсегда»: при busy — 409 и НИЧЕГО не удалено;
        // иначе локальная копия исчезла бы без метки и вернулась при приёме.
        assert.equal(deleted.status, 409)
        assert.equal(deleted.body.ok, false)
        assert.equal(deleted.body.busy, true)
        assert.equal(deleted.body.code, 'mirror/busy')
        assert.match(String(deleted.body.message), /занято/)
        assert.equal(existsSync(env.logDir), true, 'локальная сессия не удалена')
      })
      await holder
      const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
      assert.equal(ledger.entries.get(env.sessionId.replace(/^session-/, '')), undefined, 'ledger не записан без лока')
    })
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('delete: битый ledger — fail-closed, ничего не удалено и файл не перезаписан', async () => {
  const env = await makeEnvironment()
  try {
    const broken = '{"v":1,"id":"x"'
    await mkdir(join(env.mirror, 'deletions'), { recursive: true })
    const ledgerFile = join(env.mirror, 'deletions', 'device-delete.jsonl')
    await writeFile(ledgerFile, broken, 'utf8')
    await withRoutes(env, async ({ call }) => {
      const deleted = await call('/api/session-delete/delete', { sessionId: env.sessionId, confirm: 'delete' })
      assert.equal(deleted.body.ok, false)
      assert.equal(deleted.body.code, 'ledger/corrupt')
      assert.equal(existsSync(env.logDir), true, 'сессия не удалена при битом ledger')
      assert.equal(await readFile(ledgerFile, 'utf8'), broken, 'битый файл не тронут')
    })
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('deleteFiles: удаляются только созданные файлы, изменённые исходники остаются (без бэкапа)', async () => {
  const env = await makeEnvironment([
    toolCall('c1', 'write', { file_path: 'new.txt', content: 'created by session' }),
    toolResult('c1', writeResult('created')),
    toolCall('c2', 'edit', { file_path: 'existing.ts', old_string: 'a', new_string: 'b' }),
    toolResult('c2', 'The file C:\\work\\delete-integrity\\existing.ts has been updated successfully.'),
    toolCall('c3', 'apply_patch', {
      input: '*** Begin Patch\n*** Update File: another.ts\n@@\n-a\n+b\n*** End Patch',
    }),
    toolResult('c3', 'Success. Updated the following files:\nM another.ts'),
    toolCall('c4', 'apply_patch', {
      input: '*** Begin Patch\n*** Add File: patch-new.txt\n+hello\n*** End Patch',
    }),
    toolResult('c4', 'Success. Created files:\npatch-new.txt'),
  ])
  try {
    // Состояние проекта: два файла созданы сессией, два — существовали.
    await writeFile(join(env.projectDir, 'new.txt'), 'created by session', 'utf8')
    await writeFile(join(env.projectDir, 'patch-new.txt'), 'hello', 'utf8')
    await writeFile(join(env.projectDir, 'existing.ts'), 'changed', 'utf8')
    await writeFile(join(env.projectDir, 'another.ts'), 'b', 'utf8')

    await withRoutes(env, async ({ call }) => {
      const inspected = await call('/api/session-delete/inspect', { sessionId: env.sessionId })
      assert.equal(inspected.status, 200)
      assert.equal(inspected.body.ok, true)
      const files = inspected.body.files.map(item => item.relative).sort()
      const protectedFiles = inspected.body.protectedFiles.map(item => item.relative).sort()
      assert.deepEqual(files, ['new.txt', 'patch-new.txt'], 'к удалению — только созданные файлы')
      assert.deepEqual(protectedFiles, ['another.ts', 'existing.ts'], 'изменённые исходники — отдельно')

      const deleted = await call('/api/session-delete/delete', {
        sessionId: env.sessionId,
        confirm: 'delete',
        deleteFiles: true,
      })
      assert.equal(deleted.status, 200)
      assert.equal(deleted.body.ok, true)
      assert.equal(existsSync(env.logDir), false, 'сессия удалена')

      assert.equal(existsSync(join(env.projectDir, 'new.txt')), false, 'созданный файл удалён')
      assert.equal(existsSync(join(env.projectDir, 'patch-new.txt')), false, 'созданный патчем файл удалён')
      assert.equal(existsSync(join(env.projectDir, 'existing.ts')), true, 'изменённый исходник цел')
      assert.equal(existsSync(join(env.projectDir, 'another.ts')), true, 'изменённый патчем исходник цел')
      assert.equal(await readFile(join(env.projectDir, 'existing.ts'), 'utf8'), 'changed')

      assert.equal(deleted.body.projectFilesDeleted, 2)
      assert.equal(deleted.body.projectFilesProtected, 2)
      assert.equal(deleted.body.projectFilesBackup, undefined, 'резервная копия удалённых файлов не создаётся')
    })
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('deleteFiles: огромный лог не читается в heap host — сессия удаляется, созданные файлы не трогаются', async () => {
  const env = await makeEnvironment([
    toolCall('c1', 'write', { file_path: 'big-created.txt', content: 'created by giant session' }),
    toolResult('c1', writeResult('created')),
  ])
  env.sizeBytes = 256 * 1024 * 1024
  try {
    await writeFile(join(env.projectDir, 'big-created.txt'), 'created by giant session', 'utf8')
    await withRoutes(env, async ({ call }) => {
      const inspected = await call('/api/session-delete/inspect', { sessionId: env.sessionId })
      assert.equal(inspected.status, 200)
      assert.equal(inspected.body.ok, true)
      assert.equal(inspected.body.filesScanSkipped, true)
      assert.deepEqual(inspected.body.files, [], 'тяжёлый лог не сканируется при открытии диалога')
      assert.deepEqual(inspected.body.protectedFiles, [])
      assert.equal(env.opened, 0, 'sessionPersistence.open не вызывается для огромного лога')

      const deleted = await call('/api/session-delete/delete', {
        sessionId: env.sessionId,
        confirm: 'delete',
        deleteFiles: true,
      })
      assert.equal(deleted.status, 200)
      assert.equal(deleted.body.ok, true)
      assert.equal(deleted.body.projectFilesScanSkipped, true)
      assert.equal(deleted.body.projectFilesDeleted, 0)
      assert.equal(env.opened, 0, 'подтверждение удаления тоже не читает огромный лог')
      assert.equal(existsSync(env.logDir), false, 'сама сессия удалена')
      assert.equal(existsSync(join(env.projectDir, 'big-created.txt')), true, 'файл без доказательства происхождения оставлен')
    })
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('delete: любая запись в зеркало идёт через mirrorWrite/withMirrorLock', async () => {
  const source = await readFile(new URL('../delete/index.js', import.meta.url), 'utf8')
  assert.match(source, /import \{ withMirrorLock \} from '\.\.\/lib\/mirror-write\.mjs'/)
  assert.match(source, /withMirrorLock\(home, 'session-delete'/)
  assert.match(source, /markDeletedInMirror/)
  // Сырых вызовов записи/чтения мимо лока в функции пометки быть не должно:
  // ledger пишется внутри markDeletedInMirror под общим локом.
  assert.doesNotMatch(source, /writeTombstones\(/)
  const markStart = source.indexOf('async function markDeletedInMirror(')
  assert.ok(markStart > 0)
  const markBody = source.slice(markStart, source.indexOf('\nasync function handleDelete'))
  assert.match(markBody, /appendDeletion\(/)
  assert.match(markBody, /withMirrorLock\(home, 'session-delete'/)
})
