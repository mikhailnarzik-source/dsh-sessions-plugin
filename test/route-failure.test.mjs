/**
 * Graceful degradation host-части: сбой регистрации маршрута (например,
 * дубликат пути) не валит host и виден в статусе.
 *
 * Проверяем:
 * - apply() не бросает исключение, когда ctx.connection.fetch.register падает
 *   на одном маршруте: остальные маршруты и инструменты регистрируются;
 * - ошибка регистрации попадает в `dsh-sync/plugin-status.json` (поле failures);
 * - /diagnostics показывает «ошибки регистрации» — по ним видно причину;
 * - /state продолжает отвечать (host-часть жива).
 *
 * Запуск: node --import ./test/setup.mjs --test test/route-failure.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

const BROKEN_PATH = '/api/dsh-sync/conflicts'

async function waitForFile(file, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return false
}

test('дубликат маршрута: host не падает, остальные маршруты живы, сбой виден в статусе', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-route-failure-'))
  const home = join(root, 'home')
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const routes = new Map()
  const tools = new Map()
  const cleanups = []
  const registrationAttempts = []
  try {
    apply({
      effect: (fn) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      },
      connection: {
        fetch: {
          register: (route) => {
            registrationAttempts.push(route.path)
            if (route.path === BROKEN_PATH) {
              // Так падает повторная регистрация уже занятого маршрута.
              throw new Error(`route already registered: ${route.path}`)
            }
            routes.set(route.path, route)
          },
        },
      },
      tools: { register: tool => tools.set(tool.name, tool) },
    })

    // apply() доработал до конца: сбой одного маршрута — область отказа, а не
    // падение host-части. Остальные маршруты и инструменты живы.
    assert.ok(registrationAttempts.includes(BROKEN_PATH), 'сбойный маршрут пытались зарегистрировать')
    assert.equal(routes.has(BROKEN_PATH), false, 'сбойный маршрут не зарегистрирован')
    for (const path of ['/api/dsh-sync/state', '/api/dsh-sync/run', '/api/dsh-sync/conflicts/resolve', '/api/dsh-sync/diagnostics']) {
      assert.ok(routes.has(path), `маршрут ${path} зарегистрирован, несмотря на сбой соседа`)
    }
    assert.deepEqual([...tools.keys()].sort(), ['sync_run', 'sync_status'], 'инструменты зарегистрированы')

    // /state отвечает: host-часть рабочая.
    const stateResponse = await routes.get('/api/dsh-sync/state').fetch(new Request('http://local/api/dsh-sync/state', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }))
    assert.equal(stateResponse.status, 200)
    const state = await stateResponse.json()
    assert.equal(typeof state.ok, 'boolean')

    // Ошибка регистрации записана в plugin-status.json.
    const statusFile = join(home, 'dsh-sync', 'plugin-status.json')
    assert.equal(await waitForFile(statusFile), true, 'plugin-status.json записан')
    const status = JSON.parse(await readFile(statusFile, 'utf8'))
    assert.equal(status.applied, true, 'apply отмечен как выполненный')
    assert.ok(Array.isArray(status.failures), 'поле failures есть')
    assert.ok(
      status.failures.some(line => line.includes('conflicts') && line.includes('already registered')),
      `сбой регистрации в failures: ${JSON.stringify(status.failures)}`,
    )

    // Диагностика показывает ошибку регистрации человеку.
    const diagResponse = await routes.get('/api/dsh-sync/diagnostics').fetch(new Request('http://local/api/dsh-sync/diagnostics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }))
    assert.equal(diagResponse.status, 200)
    const diag = await diagResponse.json()
    assert.equal(diag.ok, true, 'диагностика собрана')
    const text = String(diag.report ?? diag.message ?? '')
    assert.match(text, /ошибки регистрации/, 'диагностика показывает раздел ошибок регистрации')
    assert.match(text, /conflicts/, 'в диагностике виден проблемный маршрут')
  } finally {
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup()
      } catch {
        // маршруты уже сняты
      }
    }
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(root, { recursive: true, force: true })
  }
})
