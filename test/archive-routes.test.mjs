/**
 * Панель «Архив и восстановление»: host-маршруты экспорта и импорта.
 * Проверяем: экспорт создаёт ZIP и не перезаписывает существующий файл;
 * импорт без apply — только план и ничего не пишет; apply пишет отсутствующие
 * файлы в текущий dshHome, оставляет существующий workspace.json и кладёт
 * версию из архива рядом; ошибочные пути дают понятный ok:false.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { apply } from '../index.js'
import { LOG_NAME, localSessionDir } from '../lib/store.mjs'

const EXPORT_PATH = '/api/dsh-sync/archive/export'
const IMPORT_PATH = '/api/dsh-sync/archive/import'
const frameOf = (value) => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))

async function arrangeHome(root, name, { withSession = true } = {}) {
  const home = join(root, name)
  const projectDir = join(root, 'project')
  await mkdir(join(home, 'storages'), { recursive: true })
  await writeFile(join(home, 'storages', 'workspace.json'), '{"workspaces":[{"id":"ws-current"}]}\n')
  let id = ''
  let sessionDir = ''
  if (withSession) {
    id = `session-${randomUUID()}`
    sessionDir = localSessionDir(home, projectDir, id)
    await mkdir(sessionDir, { recursive: true })
    const header = { type: 'session', version: 4, id, createdAt: 1_700_000_000_000, cwd: projectDir, isSeeded: false, delegationDepth: 0 }
    const event = { type: 'user/message', seq: 0, time: 1_700_000_000_100, data: { content: [{ type: 'text', text: 'привет' }] } }
    await writeFile(join(sessionDir, LOG_NAME), Buffer.concat([frameOf(header), frameOf(event)]))
  }
  return { home, projectDir, id, sessionDir }
}

async function call(route, path, payload) {
  const response = await route.fetch(new Request(`http://local${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }))
  return { status: response.status, body: await response.json() }
}

test('архив из панели: экспорт, dry-run, восстановление без перезаписи workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-archive-routes-'))
  const previous = process.env.DSH_HOME
  const cleanups = []
  try {
    const source = await arrangeHome(root, 'source')
    process.env.DSH_HOME = source.home
    const routes = new Map()
    apply({
      effect: (fn) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      },
      connection: { fetch: { register: (route) => routes.set(route.path, route) } },
      tools: { register: () => {} },
    })
    const exportRoute = routes.get(EXPORT_PATH)
    const importRoute = routes.get(IMPORT_PATH)
    assert.ok(exportRoute, 'маршрут экспорта зарегистрирован')
    assert.ok(importRoute, 'маршрут импорта зарегистрирован')

    const out = join(root, 'out.zip')
    const exported = await call(exportRoute, EXPORT_PATH, { outPath: out })
    assert.equal(exported.status, 200)
    assert.equal(exported.body.ok, true)
    assert.equal(exported.body.path, out)
    assert.equal(exported.body.sessions, 1)
    assert.ok(exported.body.archiveBytes > 0)
    assert.equal(existsSync(out), true)

    const again = await call(exportRoute, EXPORT_PATH, { outPath: out })
    assert.equal(again.status, 409, 'существующий файл не перезаписывается')
    assert.equal(again.body.ok, false)
    assert.equal(again.body.code, 'archive/exists')

    const defaultExport = await call(exportRoute, EXPORT_PATH, {})
    assert.equal(defaultExport.status, 200)
    assert.equal(defaultExport.body.ok, true)
    assert.ok(defaultExport.body.path.startsWith(join(source.home, 'dsh-sync', 'exports')), 'без пути архив ложится в dsh-sync/exports')
    assert.equal(existsSync(defaultExport.body.path), true)

    const empty = await call(importRoute, IMPORT_PATH, { archivePath: '' })
    assert.equal(empty.status, 400)
    assert.equal(empty.body.ok, false)
    const missing = await call(importRoute, IMPORT_PATH, { archivePath: join(root, 'нет-такого.zip') })
    assert.equal(missing.status, 400)
    assert.equal(missing.body.ok, false)

    // Восстановление в другое (чистое) устройство с уже существующим workspace.
    const target = await arrangeHome(root, 'target', { withSession: false })
    const targetWorkspace = join(target.home, 'storages', 'workspace.json')
    const currentWorkspace = '{"workspaces":[{"id":"ws-current"}]}\n'
    process.env.DSH_HOME = target.home
    const dry = await call(importRoute, IMPORT_PATH, { archivePath: out, apply: false })
    assert.equal(dry.status, 200)
    assert.equal(dry.body.ok, true)
    assert.equal(dry.body.dryRun, true)
    assert.equal(dry.body.applied, false)
    assert.ok(dry.body.plannedWrites >= 1, 'план содержит сессию')
    assert.ok(dry.body.skippedExisting >= 1, 'workspace уже существует и пропускается')
    assert.equal(dry.body.workspaceSkipped, true)
    assert.equal(dry.body.written, 0)
    assert.equal(existsSync(localSessionDir(target.home, target.projectDir, source.id)), false, 'dry-run ничего не пишет')
    assert.equal(await readFile(targetWorkspace, 'utf8'), currentWorkspace)

    const applied = await call(importRoute, IMPORT_PATH, { archivePath: out, apply: true })
    assert.equal(applied.status, 200)
    assert.equal(applied.body.ok, true)
    assert.equal(applied.body.applied, true)
    assert.ok(applied.body.written >= 1, 'сессия записана')
    assert.equal(applied.body.workspaceSkipped, true)
    assert.equal(existsSync(join(localSessionDir(target.home, target.projectDir, source.id), LOG_NAME)), true)
    assert.equal(await readFile(targetWorkspace, 'utf8'), currentWorkspace, 'текущий workspace не перезаписан')
    assert.equal(existsSync(join(target.home, 'storages', 'workspace.from-archive.json')), true, 'версия из архива лежит рядом')
    assert.equal(typeof applied.body.workspaceAlternate, 'string')
    assert.ok(applied.body.workspaceAlternate !== '')
  } finally {
    process.env.DSH_HOME = previous
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch {
        // очистка таймеров не должна ронять тест
      }
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('архив из панели: пароль шифрует экспорт; без пароля и с неверным импорт отказывает, с верным — восстанавливает', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-archive-routes-enc-'))
  const previous = process.env.DSH_HOME
  const cleanups = []
  const password = 'пароль-для-теста-маршрута'
  try {
    const source = await arrangeHome(root, 'source')
    process.env.DSH_HOME = source.home
    const routes = new Map()
    apply({
      effect: (fn) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      },
      connection: { fetch: { register: (route) => routes.set(route.path, route) } },
      tools: { register: () => {} },
    })
    const exportRoute = routes.get(EXPORT_PATH)
    const importRoute = routes.get(IMPORT_PATH)
    const out = join(root, 'secret.zip.enc')
    const exported = await call(exportRoute, EXPORT_PATH, { outPath: out, passphrase: password })
    assert.equal(exported.status, 200)
    assert.equal(exported.body.ok, true)
    assert.equal(exported.body.encrypted, true)
    assert.ok(exported.body.path.endsWith('.zip.enc'))
    assert.equal(JSON.stringify(exported.body).includes(password), false, 'пароль не возвращается в ответе')

    const target = await arrangeHome(root, 'target', { withSession: false })
    process.env.DSH_HOME = target.home
    const sessionTarget = localSessionDir(target.home, target.projectDir, source.id)
    const noPass = await call(importRoute, IMPORT_PATH, { archivePath: out, apply: false })
    assert.equal(noPass.status, 200)
    assert.equal(noPass.body.ok, false)
    assert.equal(noPass.body.encrypted, true)
    assert.equal(noPass.body.code, 'archive/password-required')
    assert.equal(existsSync(sessionTarget), false)

    const wrong = await call(importRoute, IMPORT_PATH, { archivePath: out, apply: true, passphrase: 'неверный' })
    assert.equal(wrong.body.ok, false)
    assert.equal(wrong.body.encrypted, true)
    assert.equal(wrong.body.code, 'archive/bad-password')
    assert.equal(existsSync(sessionTarget), false)

    const dry = await call(importRoute, IMPORT_PATH, { archivePath: out, apply: false, passphrase: password })
    assert.equal(dry.body.ok, true)
    assert.equal(dry.body.dryRun, true)
    assert.equal(dry.body.encrypted, true)
    assert.ok(dry.body.plannedWrites >= 1)
    assert.equal(existsSync(sessionTarget), false)
    assert.equal(JSON.stringify(dry.body).includes(password), false, 'пароль не возвращается в ответе проверки')

    const applied = await call(importRoute, IMPORT_PATH, { archivePath: out, apply: true, passphrase: password })
    assert.equal(applied.body.ok, true)
    assert.equal(applied.body.applied, true)
    assert.equal(applied.body.encrypted, true)
    assert.ok(applied.body.written >= 1)
    assert.equal(existsSync(join(sessionTarget, LOG_NAME)), true)
    assert.equal(JSON.stringify(applied.body).includes(password), false, 'пароль не возвращается в ответе импорта')
  } finally {
    process.env.DSH_HOME = previous
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch {
        // очистка таймеров
      }
    }
    await rm(root, { recursive: true, force: true })
  }
})
