/**
 * P0-3: проекты «только приём» (pullOnly) и P0-4: проверка целостности после
 * приёма.
 *
 * Проверяем обещания:
 * - push не отправляет сессии в pullOnly-проект (даже если тот смотрит на тот
 *   же локальный путь) и пишет об этом в summary;
 * - pull принимает из всех проектов, кладёт сессии в один локальный bucket по
 *   пути и отдаёт их в план привязки к рабочему пространству;
 * - один writable на локальный путь — проверка конфигурации (CLI и движок);
 * - после импорта лог сверяется с logHash из зеркального session.json: битая
 *   копия не попадает в рабочий стор, уходит в карантин проверки и видна в
 *   summary.verify; без logHash проверка пропускается.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { randomUUID } from 'node:crypto'

import { canonicalCwd, defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir, splitLog } from '../lib/store.mjs'
import { pull, push } from '../lib/sync.mjs'
import { createNeutralizer } from '../lib/neutralize.mjs'
import { planWorkspace } from '../lib/workspace.mjs'
import { logHashOf, VERIFY_QUARANTINE_DIR } from '../lib/verify.mjs'

// --- helpers ---------------------------------------------------------------

function makeLog(header, events = []) {
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))]
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(frames)
}

function appendEvent(bytes, event) {
  return Buffer.concat([bytes, zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`))])
}

function headerFor(cwd, id = `session-${randomUUID()}`) {
  return { type: 'session', version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 }
}

async function writeSession(home, cwd, id, bytes) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), bytes)
  return dir
}

const mirrorLog = (config, projectId, id) => join(config.repoDir, 'sessions', projectId, id, 'session.v4.jsonl.zstd')
const localLog = (home, path, id) => join(localSessionDir(home, path, id), 'session.v4.jsonl.zstd')

const PROJECT_A = process.platform === 'win32' ? 'E:\\Work\\Harness' : '/work/harness'
const PROJECT_B = process.platform === 'win32' ? 'J:\\Harness' : '/home/user/harness'

async function makeEnvironment(prefix = 'pull-only') {
  const root = await mkdtemp(join(tmpdir(), `dsh-${prefix}-`))
  const homeA = join(root, 'home-a')
  const homeB = join(root, 'home-b')
  const shared = join(root, 'shared')
  await mkdir(homeA, { recursive: true })
  await mkdir(homeB, { recursive: true })
  await mkdir(shared, { recursive: true })
  const configA = { ...defaultConfig(homeA), backend: 'folder', deviceId: 'device-a', repoDir: shared }
  const configB = { ...defaultConfig(homeB), backend: 'folder', deviceId: 'device-b', repoDir: shared }
  return { root, homeA, homeB, shared, configA, configB }
}

async function writeWorkspaceStore(home, workspaces) {
  const tables = { workspaces: {} }
  for (const workspace of workspaces) {
    tables.workspaces[workspace.id] = {
      path: workspace.path,
      title: workspace.title,
      sessionIds: workspace.sessionIds,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-02T00:00:00.000Z',
    }
  }
  await mkdir(join(home, 'storages'), { recursive: true })
  await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, defaultWorkspaceId: 'local-default', workspaceIds: workspaces.map(workspace => workspace.id) },
    tables,
  }, null, 2))
}

function runCli(args, env = {}) {
  const cliPath = fileURLToPath(new URL('../cli.mjs', import.meta.url))
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      windowsHide: true,
      env: { ...process.env, ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

// --- push: pullOnly-проект не отправляется ---------------------------------

test('push не отправляет сессии в pullOnly-проект и пишет это в summary', async () => {
  const env = await makeEnvironment()
  try {
    const config = env.configA
    config.projects = {
      harness: { path: PROJECT_A, title: 'harness' },
      'home-alias': { path: PROJECT_A, title: 'home-alias', pullOnly: true },
    }
    await saveConfig(env.homeA, config)
    const id = `session-${randomUUID()}`
    const log = makeLog(headerFor(PROJECT_A, id), [{ type: 'text', seq: 0 }])
    await writeSession(env.homeA, PROJECT_A, id, log)

    const result = await push({ home: env.homeA, config })
    assert.equal(result.pushed, 1, 'сессия уехала в writable-проект')
    assert.deepEqual(result.pullOnlySkipped, ['home-alias'], 'pullOnly-проект пропущен явно')
    assert.equal(existsSync(mirrorLog(config, 'harness', id)), true, 'writable-зеркало получило сессию')
    assert.equal(existsSync(mirrorLog(config, 'home-alias', id)), false, 'pullOnly-проект не обойдён push')
    assert.equal(existsSync(join(config.repoDir, 'sessions', 'home-alias')), false, 'каталог pullOnly-проекта не создан')

    // Повторный push ничего не добавляет: в pullOnly-проект по-прежнему пусто.
    const second = await push({ home: env.homeA, config })
    assert.equal(second.pushed, 0, 'повторная отправка без изменений')
    assert.equal(existsSync(mirrorLog(config, 'home-alias', id)), false)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- pull: приём из всех проектов в один bucket + workspace attach ---------

test('pull принимает pullOnly-проект в тот же локальный bucket, план привязки видит все', async () => {
  const env = await makeEnvironment()
  try {
    const config = env.configB
    config.projects = {
      harness: { path: PROJECT_B, title: 'harness' },
      'home-alias': { path: PROJECT_B, title: 'home-alias', pullOnly: true },
    }
    await saveConfig(env.homeB, config)
    await writeWorkspaceStore(env.homeB, [{ id: 'ws-local', path: PROJECT_B, title: 'Harness', sessionIds: [] }])

    // Две пачки в зеркале: «своя» (harness) и «домашняя» (home-alias).
    const ownId = `session-${randomUUID()}`
    const homeId = `session-${randomUUID()}`
    const homeOtherId = `session-${randomUUID()}`
    for (const [projectId, id] of [['harness', ownId], ['home-alias', homeId], ['home-alias', homeOtherId]]) {
      const dir = join(config.repoDir, 'sessions', projectId, id)
      await mkdir(dir, { recursive: true })
      // Уникальное событие: одинаковые по содержимому сессии считались бы
      // копиями друг друга (D2-дедупликация при импорте).
      await writeFile(join(dir, 'session.v4.jsonl.zstd'), makeLog(headerFor(canonicalCwd(projectId), id), [{ type: 'text', seq: 0, text: `${projectId}/${id}` }]))
    }
    // Зеркальный план рабочих пространств: у каждого проекта свой projectId, но
    // локальный путь на этом устройстве у них один.
    await writeFile(join(config.repoDir, 'workspace.json'), JSON.stringify({
      version: 1,
      workspaces: [
        { path: canonicalCwd('harness'), projectId: 'harness', title: 'Harness', sessionIds: [ownId] },
        { path: canonicalCwd('home-alias'), projectId: 'home-alias', title: 'Дом', sessionIds: [homeId, homeOtherId] },
      ],
    }, null, 2))

    const result = await pull({ home: env.homeB, config })
    assert.equal(result.imported, 3, 'обе пачки приняты в один bucket')
    for (const id of [ownId, homeId, homeOtherId]) {
      const path = localLog(env.homeB, PROJECT_B, id)
      assert.equal(existsSync(path), true, `сессия ${id} лежит локально`)
      assert.equal(splitLog(await readFile(path)).header.cwd, PROJECT_B, 'локальный путь подставлен')
    }
    // Без logHash (старое зеркало) проверка пропускается, а не считается ошибкой.
    assert.equal(result.verify?.checked ?? 0, 0)
    assert.ok((result.verify?.skipped ?? 0) >= 3)

    const neutralizer = createNeutralizer({ home: homedir(), dshHome: env.homeB })
    const plan = await planWorkspace({ home: env.homeB, config, repoDir: config.repoDir, neutralizer })
    const pending = plan.pendingAttach.flatMap(item => item.sessionIds).sort()
    assert.deepEqual(pending, [ownId, homeId, homeOtherId].sort(), 'pendingAttach содержит все sessionIds обеих пачек')
    assert.ok(plan.pendingAttach.every(item => item.workspaceId === 'ws-local'), 'attach к существующему workspace')
    assert.deepEqual(plan.hints, [])

    // После приёма push отправляет всё только в writable-проект. ownId уже
    // лежал в зеркале с тем же хвостом — он пропускается как неизменный.
    const pushed = await push({ home: env.homeB, config })
    assert.equal(pushed.pushed, 2, 'новые для зеркала сессии уехали в writable-проект')
    for (const id of [ownId, homeId, homeOtherId]) {
      assert.equal(existsSync(mirrorLog(config, 'harness', id)), true)
      assert.equal(existsSync(mirrorLog(config, 'home-alias', id)), id === homeId || id === homeOtherId, 'в pullOnly-проект push ничего не добавил')
    }
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('одна и та же сессия из двух зеркал одного пути импортируется один раз', async () => {
  const env = await makeEnvironment()
  try {
    const config = env.configB
    config.projects = {
      harness: { path: PROJECT_B, title: 'harness' },
      'home-alias': { path: PROJECT_B, title: 'home-alias', pullOnly: true },
    }
    const id = `session-${randomUUID()}`
    for (const projectId of ['harness', 'home-alias']) {
      const dir = join(config.repoDir, 'sessions', projectId, id)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'session.v4.jsonl.zstd'), makeLog(headerFor(canonicalCwd(projectId), id), [{ type: 'text', seq: 0 }]))
    }
    const result = await pull({ home: env.homeB, config })
    assert.equal(result.imported, 1, 'вторая копия того же id не считается новым импортом')
    assert.equal(result.unchanged, 1, 'дубль по пути — unchanged, а не второй импорт')
    assert.equal(existsSync(localLog(env.homeB, PROJECT_B, id)), true)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- CLI: --pull-only, пометка в списке, валидация --------------------------

test('CLI: project add --pull-only, пометка в project list, ошибка второго writable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pull-only-cli-'))
  const home = join(root, 'home')
  await mkdir(home, { recursive: true })
  try {
    const add = await runCli(['project', 'add', 'harness', '--path', PROJECT_B], { DSH_HOME: home })
    assert.equal(add.code, 0, add.stderr)
    const alias = await runCli(['project', 'add', 'home-alias', '--path', PROJECT_B, '--pull-only'], { DSH_HOME: home })
    assert.equal(alias.code, 0, alias.stderr)
    assert.match(alias.stdout, /только приём \(pull-only\)/)

    const list = await runCli(['project', 'list'], { DSH_HOME: home })
    assert.equal(list.code, 0, list.stderr)
    assert.match(list.stdout, /harness/)
    assert.match(list.stdout, /home-alias.*только приём \(pull-only\)/)

    const config = JSON.parse(await readFile(join(home, 'dsh-sync.json'), 'utf8'))
    assert.equal(config.projects['home-alias'].pullOnly, true)
    assert.equal(config.projects.harness.pullOnly, undefined, 'нет поля = writable (обратная совместимость)')

    // Третий проект на тот же путь как writable — понятная ошибка, конфиг не сохранён.
    const clash = await runCli(['project', 'add', 'second', '--path', PROJECT_B], { DSH_HOME: home })
    assert.notEqual(clash.code, 0, 'второй writable на один путь не допускается')
    assert.match(clash.stderr, /один локальный путь/)
    const after = JSON.parse(await readFile(join(home, 'dsh-sync.json'), 'utf8'))
    assert.equal(after.projects.second, undefined, 'битая запись не сохранена')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- P0-4: проверка целостности после приёма -------------------------------

test('pull: битый лог (тот же размер, другой sha256) не импортируется, карантин и summary', async () => {
  const env = await makeEnvironment('verify-after-pull')
  try {
    env.configA.projects = { harness: { path: PROJECT_A, title: 'harness' } }
    env.configB.projects = { harness: { path: PROJECT_B, title: 'harness' } }
    const id = `session-${randomUUID()}`
    const log = makeLog(headerFor(PROJECT_A, id), [{ type: 'text', seq: 0, text: 'привет' }])
    await writeSession(env.homeA, PROJECT_A, id, log)
    await push({ home: env.homeA, config: env.configA })
    const mirrorPath = mirrorLog(env.configA, 'harness', id)
    const good = await readFile(mirrorPath)

    // Порча «того же размера»: меняем последний байт zstd-кадра, заголовок цел.
    const corrupted = Buffer.from(good)
    corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1] ^ 0xff
    assert.equal(corrupted.length, good.length)
    await writeFile(mirrorPath, corrupted)

    const result = await pull({ home: env.homeB, config: env.configB })
    assert.equal(result.imported, 0, 'повреждённый лог не считается принятым')
    assert.equal(result.updated, 0)
    assert.equal(result.verify.checked, 1)
    assert.equal(result.verify.ok, 0)
    assert.equal(result.verify.mismatchedCount, 1)
    assert.equal(result.verify.mismatched.length, 1)
    assert.equal(result.verify.mismatched[0].id, id)
    assert.equal(result.verify.mismatched[0].projectId, 'harness')
    assert.match(result.verify.warnings[0], /повреждён/)
    assert.match(String(result.warning), /повреждён/, 'предупреждение в summary')
    assert.equal(existsSync(localLog(env.homeB, PROJECT_B, id)), false, 'в рабочий стор ничего не записано')
    const quarantine = join(env.homeB, 'dsh-sync', VERIFY_QUARANTINE_DIR, 'harness', id)
    assert.equal(existsSync(join(quarantine, 'session.v4.jsonl.zstd')), true, 'копия в карантине проверки')
    assert.equal(existsSync(join(quarantine, 'verify.json')), true)
    assert.equal(result.verify.quarantined[0].dir, quarantine)
    const meta = JSON.parse(await readFile(join(quarantine, 'verify.json'), 'utf8'))
    assert.equal(meta.expected, logHashOf(good))
    assert.equal(meta.actual, logHashOf(corrupted))
    assert.equal(meta.size, good.length)

    // Целый лог приезжает: проверка проходит, карантин больше не нужен.
    await writeFile(mirrorPath, good)
    const repaired = await pull({ home: env.homeB, config: env.configB })
    assert.equal(repaired.imported, 1, 'целый лог импортирован')
    assert.equal(repaired.verify.checked, 1)
    assert.equal(repaired.verify.ok, 1)
    assert.equal(repaired.verify.mismatchedCount, 0)
    assert.equal(existsSync(localLog(env.homeB, PROJECT_B, id)), true)
    assert.deepEqual(splitLog(await readFile(localLog(env.homeB, PROJECT_B, id))).tail, splitLog(good).tail)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('pull: битое обновление не затирает здоровую локальную копию', async () => {
  const env = await makeEnvironment('verify-update')
  try {
    env.configA.projects = { harness: { path: PROJECT_A, title: 'harness' } }
    env.configB.projects = { harness: { path: PROJECT_B, title: 'harness' } }
    const id = `session-${randomUUID()}`
    const log = makeLog(headerFor(PROJECT_A, id), [{ type: 'text', seq: 0 }])
    await writeSession(env.homeA, PROJECT_A, id, log)
    await push({ home: env.homeA, config: env.configA })
    await pull({ home: env.homeB, config: env.configB })
    const localPath = localLog(env.homeB, PROJECT_B, id)
    const localBefore = await readFile(localPath)

    // Зеркало дописало событие, но session.json остался от старой версии:
    // это имитация повреждённой/неполной копии при приёме.
    const mirrorPath = mirrorLog(env.configA, 'harness', id)
    await writeFile(mirrorPath, appendEvent(await readFile(mirrorPath), { type: 'text', seq: 1 }))

    const result = await pull({ home: env.homeB, config: env.configB })
    assert.equal(result.updated, 0, 'обновление с расхождением logHash не применено')
    assert.equal(result.verify.mismatchedCount, 1)
    assert.deepEqual(await readFile(localPath), localBefore, 'здоровая локальная копия не тронута')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('pull: без logHash в зеркале проверка пропускается без ошибки', async () => {
  const env = await makeEnvironment('verify-skip')
  try {
    env.configB.projects = { harness: { path: PROJECT_B, title: 'harness' } }
    const id = `session-${randomUUID()}`
    const dir = join(env.configB.repoDir, 'sessions', 'harness', id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), makeLog(headerFor(canonicalCwd('harness'), id), [{ type: 'text', seq: 0 }]))
    await writeFile(join(dir, 'session.json'), JSON.stringify({ id, title: 'старое зеркало' }))

    const result = await pull({ home: env.homeB, config: env.configB })
    assert.equal(result.imported, 1)
    assert.equal(result.verify.checked, 0)
    assert.equal(result.verify.skipped, 1)
    assert.equal(result.verify.mismatchedCount, 0)
    assert.equal(result.warning, undefined, 'пропуск старого зеркала — не ошибка')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
