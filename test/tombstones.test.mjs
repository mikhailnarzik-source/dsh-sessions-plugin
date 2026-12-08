import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { applyDeletions, pull, push } from '../lib/sync.mjs'
import { LOG_NAME, localSessionDir } from '../lib/store.mjs'
import { addTombstone, mergeMissingTombstones, readTombstones, restoreTombstones, snapshotActiveTombstones, writeTombstones } from '../lib/tombstones.mjs'

function sessionBytes(projectPath, id) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: Date.now(),
    cwd: projectPath,
    isSeeded: false,
    delegationDepth: 0,
  }
  return Buffer.concat([
    zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`)),
    zstdCompressSync(Buffer.from(`${JSON.stringify({ seq: 0, text: 'привет' })}\n`)),
  ])
}

async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-tomb-'))
  const project = join(root, 'project')
  await mkdir(project, { recursive: true })
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' })

  const config = (suffix) => ({
    backend: 'git',
    branch: 'main',
    remote,
    repoDir: join(root, `mirror-${suffix}`),
    deviceId: `device-${suffix}`,
    attachments: false,
    projects: { p: { id: 'p', title: 'p', path: project } },
  })

  return { root, project, configA: config('a'), configB: config('b') }
}

async function writeSession(home, projectPath, id) {
  const dir = localSessionDir(home, projectPath, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), sessionBytes(projectPath, id))
  return dir
}

test('удаление сессии доезжает до другого устройства через надгробие', async () => {
  const env = await makeEnvironment()
  const homeA = join(env.root, 'home-a')
  const homeB = join(env.root, 'home-b')
  const id = `session-${randomUUID()}`

  try {
    // Устройство A создаёт сессию и отправляет её.
    await writeSession(homeA, env.project, id)
    await push({ home: homeA, config: env.configA })
    assert.ok(existsSync(join(env.configA.repoDir, 'sessions', 'p', id)), 'сессия в зеркале')

    // Устройство B принимает её.
    const firstPull = await pull({ home: homeB, config: env.configB })
    assert.equal(firstPull.imported, 1)
    const dirB = localSessionDir(homeB, env.project, id)
    assert.ok(existsSync(dirB), 'сессия приехала на B')

    // A удаляет сессию и отправляет — из зеркала она уходит в карантин,
    // отметка остаётся. Единственная известная сессия — больше 20%: нужна
    // подтверждённая отправка.
    await rm(localSessionDir(homeA, env.project, id), { recursive: true, force: true })
    const blocked = await push({ home: homeA, config: env.configA })
    assert.equal(blocked.removed, 0)
    assert.ok(blocked.requireConfirmation, 'удаление ждёт подтверждения')

    const removed = await applyDeletions({ home: homeA, config: env.configA, confirm: true })
    assert.equal(removed.removed, 1)
    assert.equal(existsSync(join(env.configA.repoDir, 'sessions', 'p', id)), false, 'из зеркала удалена')
    assert.equal(existsSync(join(env.configA.repoDir, 'sessions', 'p', '_deleted', id, 'session.v4.jsonl.zstd')), true, 'карантин на месте')

    const tomb = JSON.parse(await readFile(join(env.configA.repoDir, 'tombstones.json'), 'utf8'))
    assert.ok(tomb.sessions[id], 'надгробие записано')

    // B принимает изменения — сессия исчезает, но копия остаётся в архиве.
    const secondPull = await pull({ home: homeB, config: env.configB })
    assert.equal(secondPull.deleted, 1)
    assert.deepEqual(secondPull.deletedIds, [id])
    assert.equal(existsSync(dirB), false, 'на B сессия удалена')

    const deletedRoot = join(homeB, 'dsh-sync', 'deleted')
    assert.ok(existsSync(deletedRoot), 'каталог архива создан')
    const stamps = (await import('node:fs')).readdirSync(deletedRoot)
    assert.ok(stamps.length > 0, 'есть отметка времени архива')
    assert.ok(existsSync(join(deletedRoot, stamps[0], id)), 'копия сохранена в архиве')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('manual/owner не снимается даже при autoRestore', async () => {
  const env = await makeEnvironment()
  env.configA.deletions = { ...(env.configA.deletions ?? {}), autoRestore: true }
  const homeA = join(env.root, 'home-a')
  const id = `session-${randomUUID()}`

  try {
    const dir = await writeSession(homeA, env.project, id)
    await push({ home: homeA, config: env.configA })
    await rm(dir, { recursive: true, force: true })
    await applyDeletions({ home: homeA, config: env.configA, confirm: true })

    // Сессия «восстановлена» на устройстве и снова уходит в зеркало.
    await writeSession(homeA, env.project, id)
    await push({ home: homeA, config: env.configA })

    const tomb = JSON.parse(await readFile(join(env.configA.repoDir, 'tombstones.json'), 'utf8'))
    assert.ok(tomb.sessions[id], 'явное удаление владельца не снимается')
    assert.equal(tomb.sessions[id].reason, 'manual')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('автоматическая метка (prune) снимается при autoRestore', async () => {
  const env = await makeEnvironment()
  env.configA.deletions = { ...(env.configA.deletions ?? {}), autoRestore: true }
  const homeA = join(env.root, 'home-a')
  const id = `session-${randomUUID()}`

  try {
    const dir = await writeSession(homeA, env.project, id)
    await push({ home: homeA, config: env.configA })
    await rm(dir, { recursive: true, force: true })

    // Автоматическая чистка (prune/sync), а не решение владельца.
    const data = await readTombstones(env.configA.repoDir)
    addTombstone(data, id, 'device-a', { reason: 'prune', by: 'sync' })
    await writeTombstones(env.configA.repoDir, data)

    await writeSession(homeA, env.project, id)
    await push({ home: homeA, config: env.configA })

    const tomb = JSON.parse(await readFile(join(env.configA.repoDir, 'tombstones.json'), 'utf8'))
    assert.equal(tomb.sessions[id], undefined, 'автоматическая метка снята')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- P1: целостность tombstones.json ---------------------------------------

/** Обрезанный (недописанный) tombstones.json: так выглядит сбой посреди записи. */
function truncatedTombstones(id = 'session-a') {
  return `{\n  "version": 2,\n  "sessions": {\n    "${id}": {\n      "at": "2026-12-01T00:00:00.000Z",\n      "reason": "manual",\n      "by": "owner"\n    }\n  }\n`
}

test('readTombstones: обрезанный JSON — corrupt, отсутствие файла — missing, а не «пусто»', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tombstones-read-'))
  try {
    const repoDir = join(root, 'mirror')
    await mkdir(repoDir, { recursive: true })
    const broken = truncatedTombstones()
    await writeFile(join(repoDir, 'tombstones.json'), broken, 'utf8')

    const corrupt = await readTombstones(repoDir)
    assert.equal(corrupt.corrupt, true, 'битый файл распознан как corrupt')
    assert.equal(corrupt.missing, false)
    assert.deepEqual(corrupt.sessions, {}, 'битые метки не выдаются за пустой набор молча')
    assert.match(String(corrupt.error), /tombstones\.json/)
    assert.equal(await readFile(join(repoDir, 'tombstones.json'), 'utf8'), broken, 'чтение не перезаписывает файл')

    const missing = await readTombstones(join(root, 'no-mirror'))
    assert.equal(missing.corrupt, false)
    assert.equal(missing.missing, true, 'ENOENT отличается от parse-error')

    // Файл есть, но не читается (например, каталог вместо файла).
    const weird = join(root, 'weird')
    await mkdir(join(weird, 'tombstones.json'), { recursive: true })
    const unreadable = await readTombstones(weird)
    assert.equal(unreadable.unreadable, true, 'ошибка чтения не считается «пусто»')
    assert.equal(unreadable.corrupt, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('writeTombstones: атомарно, с бэкапом; исправление битого файла не теряет новые метки', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tombstones-write-'))
  try {
    const repoDir = join(root, 'mirror')
    const home = join(root, 'home')
    const first = { sessions: {} }
    addTombstone(first, 'session-a', 'device-1', { reason: 'manual', by: 'owner' })
    await writeTombstones(repoDir, first)
    assert.equal(existsSync(join(repoDir, 'tombstones.json')), true)

    const second = await readTombstones(repoDir)
    addTombstone(second, 'session-b', 'device-1', { reason: 'prune', by: 'sync' })
    const written = await writeTombstones(repoDir, second, { home })
    assert.equal(written.wasCorrupt, false)
    assert.ok(written.backup.startsWith(join(home, 'dsh-sync', 'backups')), 'бэкап лежит вне зеркала')
    const backupText = await readFile(written.backup, 'utf8')
    assert.ok(backupText.includes('session-a'), 'бэкап — предыдущая версия')
    assert.equal(backupText.includes('session-b'), false)

    const after = await readTombstones(repoDir)
    assert.ok(after.sessions['session-a'] && after.sessions['session-b'], 'обе метки целы')
    const tmpFiles = (await readdir(repoDir)).filter(name => name.endsWith('.tmp'))
    assert.deepEqual(tmpFiles, [], 'временных файлов после записи нет')

    // Битый файл: запись поверх него снимает бэкап и помечает wasCorrupt.
    await writeFile(join(repoDir, 'tombstones.json'), truncatedTombstones('session-old'), 'utf8')
    assert.equal((await readTombstones(repoDir)).corrupt, true)
    const fresh = { sessions: {} }
    addTombstone(fresh, 'session-c', 'device-1', { reason: 'manual' })
    const repaired = await writeTombstones(repoDir, fresh, { home })
    assert.equal(repaired.wasCorrupt, true, 'перезапись битого файла помечена')
    assert.match(repaired.backup, /corrupt/, 'копия битого файла сохранена отдельно')
    assert.equal(await readFile(repaired.backup, 'utf8'), truncatedTombstones('session-old'))
    const afterRepair = await readTombstones(repoDir)
    assert.equal(afterRepair.corrupt, false)
    assert.ok(afterRepair.sessions['session-c'], 'после восстановления метки целы')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('writeTombstones: ошибка записи/бэкапа не теряет старый файл', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tombstones-fail-'))
  try {
    const repoDir = join(root, 'mirror')
    const data = { sessions: {} }
    addTombstone(data, 'session-a', 'device-1', { reason: 'manual' })
    await writeTombstones(repoDir, data)

    // Бэкап невозможен: по пути бэкапа лежит файл, каталог не создать.
    const blocker = join(root, 'blocker')
    await writeFile(blocker, 'not a dir', 'utf8')
    const next = await readTombstones(repoDir)
    addTombstone(next, 'session-b', 'device-1', { reason: 'manual' })
    await assert.rejects(
      writeTombstones(repoDir, next, { backupDir: join(blocker, 'tombstones') }),
      /бэкап|tombstones/i,
    )
    const kept = await readTombstones(repoDir)
    assert.ok(kept.sessions['session-a'], 'старая метка цела после сбоя записи')
    assert.equal(kept.sessions['session-b'], undefined, 'незаписанная метка не появилась частично')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('push: битый tombstones.json не коммитится — в зеркале валидный файл, копия в бэкапе', async () => {
  const env = await makeEnvironment()
  const homeA = join(env.root, 'home-a')
  const broken = truncatedTombstones('session-broken')
  try {
    await mkdir(env.configA.repoDir, { recursive: true })
    execFileSync('git', ['init', '-b', 'main', env.configA.repoDir], { stdio: 'ignore' })
    await writeFile(join(env.configA.repoDir, 'tombstones.json'), broken, 'utf8')

    const summary = await push({ home: homeA, config: env.configA })
    assert.equal(summary.tombstonesWereCorrupt, true, 'отправка знает о битом файле')
    assert.ok(summary.tombstonesBackup, 'бэкап битого файла сохранён')
    assert.equal(await readFile(summary.tombstonesBackup, 'utf8'), broken, 'бэкап содержит исходные байты')

    // Закоммиченный файл — валидный JSON, а не исходный мусор.
    const committed = execFileSync('git', ['-C', env.configA.repoDir, 'show', 'HEAD:tombstones.json'], { encoding: 'utf8' })
    const parsed = JSON.parse(committed)
    assert.equal(typeof parsed.sessions, 'object')
    assert.equal(committed.includes('session-broken'), false, 'битые метки не утащены в коммит')
    assert.equal((await readTombstones(env.configA.repoDir)).corrupt, false, 'рабочий файл после push валиден')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('pull: битый tombstones.json заменяется валидным с бэкапом и предупреждением', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tombstones-pull-corrupt-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  const project = join(root, 'project')
  const broken = truncatedTombstones('session-broken')
  try {
    await mkdir(home, { recursive: true })
    await mkdir(mirror, { recursive: true })
    await mkdir(project, { recursive: true })
    await writeFile(join(mirror, 'tombstones.json'), broken, 'utf8')
    const config = {
      backend: 'folder',
      branch: 'main',
      remote: '',
      repoDir: mirror,
      deviceId: 'device-pull',
      attachments: false,
      projects: { p: { id: 'p', title: 'p', path: project } },
      profile: { enabled: false },
      workspace: { enabled: false },
    }
    const summary = await pull({ home, config })
    assert.equal(summary.tombstonesWereCorrupt, true, 'приём знает о битом файле')
    assert.ok(summary.tombstonesBackup, 'бэкап сохранён')
    assert.equal(await readFile(summary.tombstonesBackup, 'utf8'), broken, 'бэкап — исходный битый текст')
    assert.match(String(summary.warning), /повреждён/)
    const repaired = await readTombstones(mirror)
    assert.equal(repaired.corrupt, false, 'после pull файл валиден')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('applyDeletions: битый tombstones.json — удаления не применяются и не перезаписывают файл', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tombstones-delete-corrupt-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  const broken = truncatedTombstones('session-broken')
  try {
    await mkdir(home, { recursive: true })
    await mkdir(mirror, { recursive: true })
    await writeFile(join(mirror, 'tombstones.json'), broken, 'utf8')
    const config = {
      backend: 'folder',
      branch: 'main',
      remote: '',
      repoDir: mirror,
      deviceId: 'device-delete',
      attachments: false,
      projects: { p: { id: 'p', title: 'p', path: join(root, 'project') } },
      profile: { enabled: false },
      workspace: { enabled: false },
    }
    const result = await applyDeletions({ home, config, confirm: true })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'tombstones/corrupt')
    assert.equal(result.removed, 0)
    assert.equal(await readFile(join(mirror, 'tombstones.json'), 'utf8'), broken, 'битый файл не тронут')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('restoreTombstones: ошибка записи метки возвращается, а не глотается', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tombstones-restore-fail-'))
  const mirror = join(root, 'mirror')
  const id = `session-${randomUUID()}`
  const previousHome = process.env.DSH_HOME
  try {
    // Карантинная копия, которую нужно вернуть.
    const quarantine = join(mirror, 'sessions', 'p', '_deleted', id)
    await mkdir(quarantine, { recursive: true })
    await writeFile(join(quarantine, LOG_NAME), sessionBytes(join(root, 'project'), id))
    const data = { sessions: {} }
    addTombstone(data, id, 'device-1', { reason: 'manual' })
    await writeTombstones(mirror, data)

    // DSH_HOME — файл: бэкап tombstones.json сделать нельзя, запись обязана
    // провалиться заметно, а не молча потерять метку.
    const homeFile = join(root, 'home-file')
    await writeFile(homeFile, 'not a directory', 'utf8')
    process.env.DSH_HOME = homeFile

    const result = await restoreTombstones({ repoDir: mirror, projects: { p: { path: join(root, 'project') } } })
    assert.equal(result.restored.length, 1, 'копия из карантина возвращена')
    assert.equal(result.ok, false, 'результат честно неуспешен')
    assert.match(String(result.writeError), /бэкап/i)
    assert.ok(result.failed.some(item => item.id === id), 'неудача попала в failed')

    const kept = await readTombstones(mirror)
    assert.equal(kept.sessions[id]?.reason, 'manual', 'метка удаления не потеряна: повтор восстановит')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(root, { recursive: true, force: true })
  }
})

test('старое зеркало без метки не стирает закоммиченное удаление', () => {
  const manual = { at: new Date(Date.now() - 60 * 60_000).toISOString(), device: 'd', reason: 'manual', by: 'owner' }
  const restored = { at: new Date().toISOString(), device: 'd', reason: 'restored', by: 'owner' }
  const data = { sessions: { 'session-old': manual, 'session-returned': restored, 'session-fresh': manual } }
  const snapshot = snapshotActiveTombstones(data)
  assert.deepEqual(Object.keys(snapshot).sort(), ['session-fresh', 'session-old'], 'restored не входит в снимок')
  // Чужое/старое зеркало: метки old нет, fresh есть другая, returned восстановлена.
  const remote = { sessions: { 'session-fresh': { ...manual, device: 'other' }, 'session-returned': restored } }
  const merged = mergeMissingTombstones(remote, snapshot)
  assert.equal(merged, 1, 'вернулась только отсутствующая активная метка')
  assert.equal(remote.sessions['session-old']?.reason, 'manual', 'старое удаление сохранено')
  assert.equal(remote.sessions['session-fresh']?.device, 'other', 'существующая метка не перезаписана')
  assert.equal(remote.sessions['session-returned']?.reason, 'restored', 'явное восстановление побеждает')
})
