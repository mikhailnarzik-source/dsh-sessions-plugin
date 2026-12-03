/**
 * Отключение синхронизации задач автоматизации (`profile.scheduleSync=false`).
 *
 * Задачи не читаются из локального стора, не пишутся в зеркало, не появляются
 * в плане приёма и не трогают task-deletions ledger.
 *
 * Запуск: node --import ./test/setup.mjs --test test/schedule-sync-off.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { planProfilePull, readProfileSnapshot, scheduleSyncEnabled, writeProfileMirror } from '../lib/profile.mjs'

async function makeEnv() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-schedule-off-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  const profileDir = join(home, 'profiles', 'desktop')
  await mkdir(profileDir, { recursive: true })
  await mkdir(mirror, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '')
  await writeFile(join(profileDir, 'package.json'), `${JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {}, dsh: { profile: { bundles: [] } } }, null, 2)}\n`, 'utf8')
  await mkdir(join(home, 'storages'), { recursive: true })
  const task = { id: 'schedule-test', status: 'active', record: { id: 'schedule-test', title: 'Тест' }, updatedAt: '2026-12-03T10:00:00.000Z' }
  await writeFile(join(home, 'storages', 'schedule.json'), `${JSON.stringify({ unit: { name: 'schedule', version: 2 }, global: null, tables: { tasks: { 'schedule-test': task } } }, null, 2)}\n`, 'utf8')
  return { root, home, mirror, profileDir }
}

function configFor(home, mirror, scheduleSync) {
  const config = defaultConfig(home)
  config.repoDir = mirror
  config.profile = { enabled: true, autoApply: false, scheduleSync }
  config.projects = { harness: { path: home, title: 'Harness' } }
  return config
}

test('scheduleSync=false: снимок без задач, ledger не пишется, зеркало без schedule', async () => {
  const env = await makeEnv()
  try {
    const config = configFor(env.home, env.mirror, false)
    await saveConfig(env.home, config)
    assert.equal(scheduleSyncEnabled(config), false)

    const snapshot = await readProfileSnapshot({ home: env.home, config })
    assert.deepEqual(snapshot.extras.schedule.tasks, {}, 'задачи не читаются')
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'task-deletions.json')), false, 'ledger не создаётся')

    await writeProfileMirror(env.mirror, snapshot, { device: 'test-device' })
    assert.equal(existsSync(join(env.mirror, 'profile', 'schedule.json')), false, 'задачи не уехали в зеркало')

    const plan = await planProfilePull({ home: env.home, config, repoDir: env.mirror })
    assert.equal(plan.entries.some((entry) => entry.kind === 'schedule'), false, 'в плане приёма нет задач')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('scheduleSync=true (по умолчанию): задачи по-прежнему синхронизируются', async () => {
  const env = await makeEnv()
  try {
    const config = configFor(env.home, env.mirror, true)
    await saveConfig(env.home, config)
    const snapshot = await readProfileSnapshot({ home: env.home, config })
    assert.equal(Object.keys(snapshot.extras.schedule.tasks).length, 1, 'задача прочитана')
    await writeProfileMirror(env.mirror, snapshot, { device: 'test-device' })
    const saved = JSON.parse(await readFile(join(env.mirror, 'profile', 'schedule.json'), 'utf8'))
    assert.equal(Object.keys(saved.tasks ?? {}).length, 1, 'задача в зеркале')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
