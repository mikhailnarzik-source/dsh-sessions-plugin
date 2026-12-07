/**
 * Задача 50: состав левой панели (panelVisibility) — свойство устройства.
 *
 * Панель не должна уезжать в зеркало и не должна приезжать очередью: раньше
 * panelVisibility синхронизировался профилем, и чужой pending затирал локально
 * снятые/закреплённые плагины. Проверяем все пути — снимок, зеркало, план,
 * очередь и применение — плюс локальное правило «побеждает местное».
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultConfig } from '../lib/config.mjs'
import { createNeutralizer } from '../lib/neutralize.mjs'
import {
  PANEL_LOCAL_ONLY_NOTICE,
  applyPluginSettings,
  clearPluginSettingsCache,
  planProfilePull,
  pullProfile,
  pushProfile,
  readPendingBrowserSettings,
  readProfileSnapshot,
  readProfileStatus,
  writeBrowserSettings,
} from '../lib/profile.mjs'
import { makeProfile } from '../src/client/profile.mjs'

const PANEL_KEY = 'dsh-polish:panel-visibility'
const PANEL_VALUE = { visible: ['a', 'b'], pinned: ['a'], known: ['a', 'b'] }

async function makeEnv(prefix) {
  const root = await mkdtemp(join(tmpdir(), `dsh-panel-${prefix}-`))
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'desktop')
  const mirror = join(root, 'mirror')
  await mkdir(profileDir, { recursive: true })
  await mkdir(mirror, { recursive: true })
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'profile', dependencies: {}, dsh: { profile: { bundles: [] } } }, null, 2))
  const config = { ...defaultConfig(home), backend: 'folder', deviceId: `panel-${prefix}`, repoDir: mirror }
  config.profile = { enabled: true, autoApply: false }
  clearPluginSettingsCache()
  return { root, home, profileDir, mirror, config }
}

function neutralizerFor(home) {
  return createNeutralizer({ home: homedir(), dshHome: home })
}

test('снимок профиля не содержит panelVisibility (не уезжает)', async () => {
  const env = await makeEnv('snapshot')
  try {
    await mkdir(join(env.home, 'dsh-sync'), { recursive: true })
    await writeFile(join(env.home, 'dsh-sync', 'browser-settings.json'), JSON.stringify({
      settings: {
        'dsh-polish': { enabled: true, panelVisibility: PANEL_VALUE },
        'dsh-cards': { panelVisibility: PANEL_VALUE },
      },
    }))
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env.home) })
    assert.deepEqual(snapshot.settings.settings['dsh-polish'], { enabled: true }, 'у dsh-polish остаётся только enabled')
    assert.equal(snapshot.settings.settings['dsh-cards'], undefined, 'dsh-cards целиком локальный')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('panelVisibility не попадает в зеркало и манифест, старые файлы чинятся', async () => {
  const env = await makeEnv('mirror')
  try {
    // Старое зеркало уже содержало панель — при следующей отправке её не должно остаться.
    await mkdir(join(env.mirror, 'profile', 'settings'), { recursive: true })
    await writeFile(join(env.mirror, 'profile', 'settings', 'dsh-cards.json'), JSON.stringify({ panelVisibility: PANEL_VALUE }))
    await writeFile(join(env.mirror, 'profile', 'settings', 'dsh-polish.json'), JSON.stringify({ enabled: true, panelVisibility: PANEL_VALUE }))

    await mkdir(join(env.home, 'dsh-sync'), { recursive: true })
    await writeFile(join(env.home, 'dsh-sync', 'browser-settings.json'), JSON.stringify({
      settings: { 'dsh-polish': { enabled: true, panelVisibility: PANEL_VALUE }, 'dsh-cards': { panelVisibility: PANEL_VALUE } },
    }))
    await pushProfile({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: neutralizerFor(env.home) })

    const polish = JSON.parse(await readFile(join(env.mirror, 'profile', 'settings', 'dsh-polish.json'), 'utf8'))
    assert.equal(polish.panelVisibility, undefined, 'panelVisibility не уехал')
    assert.equal(polish.enabled, true, 'enabled по-прежнему синхронизируется')
    assert.equal(existsSync(join(env.mirror, 'profile', 'settings', 'dsh-cards.json')), false, 'локальный файл dsh-cards удалён из зеркала')
    const manifest = JSON.parse(await readFile(join(env.mirror, 'profile', 'manifest.json'), 'utf8'))
    const panelEntries = Object.keys(manifest.files ?? {}).filter((file) => file.includes('dsh-cards'))
    assert.deepEqual(panelEntries, [], 'в манифесте нет файла панелей')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('план приёма не содержит panelVisibility и пишет пояснение', async () => {
  const env = await makeEnv('plan')
  try {
    await mkdir(join(env.mirror, 'profile', 'settings'), { recursive: true })
    await writeFile(join(env.mirror, 'profile', 'settings', 'dsh-polish.json'), JSON.stringify({ enabled: true, panelVisibility: PANEL_VALUE }))
    await writeFile(join(env.mirror, 'profile', 'settings', 'dsh-cards.json'), JSON.stringify({ panelVisibility: PANEL_VALUE }))
    await writeFile(join(env.mirror, 'profile', 'manifest.json'), JSON.stringify({ version: 1, device: 'x', updatedAt: new Date().toISOString(), files: {} }))

    const plan = await planProfilePull({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: neutralizerFor(env.home) })
    const panelEntries = plan.entries.filter((entry) => String(entry.file).includes('settings/dsh-polish') || String(entry.file).includes('settings/dsh-cards'))
    assert.deepEqual(panelEntries, [], 'настройки панели не попадают в план')
    assert.ok(plan.warnings.includes(PANEL_LOCAL_ONLY_NOTICE), `в плане есть пояснение: ${plan.warnings.join('; ')}`)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('приём не ставит panelVisibility в очередь для клиента', async () => {
  const envA = await makeEnv('pull-a')
  const envB = await makeEnv('pull-b')
  try {
    // Зеркало «старого» устройства: настройки панели там ещё лежат.
    await mkdir(join(envA.mirror, 'profile', 'settings'), { recursive: true })
    await writeFile(join(envA.mirror, 'profile', 'settings', 'dsh-polish.json'), JSON.stringify({ panelVisibility: PANEL_VALUE }))
    await writeFile(join(envA.mirror, 'profile', 'manifest.json'), JSON.stringify({ version: 1, device: 'old', updatedAt: new Date().toISOString(), files: {} }))
    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB.home) })
    assert.ok(pulled.warnings.includes(PANEL_LOCAL_ONLY_NOTICE), `приём объясняет причину: ${pulled.warnings.join('; ')}`)
    const pending = await readPendingBrowserSettings(envB.home)
    assert.deepEqual(pending.settings, {}, 'panelVisibility не поставлен в очередь')

    // Старая очередь уже содержала панель: чтение её отбрасывает и помечает.
    await mkdir(join(envB.home, 'dsh-sync'), { recursive: true })
    await writeFile(join(envB.home, 'dsh-sync', 'browser-settings.pending.json'), JSON.stringify({
      version: 1,
      at: new Date().toISOString(),
      settings: { 'dsh-polish': { enabled: false, panelVisibility: PANEL_VALUE } },
    }))
    const legacy = await readPendingBrowserSettings(envB.home)
    assert.deepEqual(legacy.settings['dsh-polish'], { enabled: false }, 'панель вырезана из очереди')
    assert.deepEqual(legacy.ignored, [{ plugin: 'dsh-polish', keys: ['panelVisibility'] }], 'факт игнорирования виден')
  } finally {
    await rm(envA.root, { recursive: true, force: true })
    await rm(envB.root, { recursive: true, force: true })
  }
})

test('применение игнорирует panelVisibility: ничего не пишет и предупреждает', async () => {
  const env = await makeEnv('apply')
  try {
    const result = await applyPluginSettings({
      home: env.home,
      settings: { 'dsh-polish': { enabled: true, panelVisibility: PANEL_VALUE }, 'dsh-cards': { panelVisibility: PANEL_VALUE } },
    })
    assert.equal(result.pendingBrowser, 1, 'в очередь попал только enabled')
    assert.ok(result.warnings.includes(PANEL_LOCAL_ONLY_NOTICE), 'есть предупреждение в журнал')
    const file = join(env.home, 'dsh-sync', 'browser-settings.pending.json')
    const pending = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(pending.settings['dsh-polish'], { enabled: true })
    assert.equal(pending.settings['dsh-cards'], undefined)

    // Только панель — очередь не меняется вовсе.
    const onlyPanel = await applyPluginSettings({ home: env.home, settings: { 'dsh-polish': { panelVisibility: PANEL_VALUE } } })
    assert.equal(onlyPanel.pendingBrowser, 0, 'новая запись панели не добавляется')
    assert.equal(onlyPanel.warnings.length, 1, 'игнорирование попадает в журнал')
    const after = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(after.settings['dsh-polish'], { enabled: true })
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('writeBrowserSettings не хранит panelVisibility у host-части', async () => {
  const env = await makeEnv('write')
  try {
    const written = await writeBrowserSettings(env.home, {
      'dsh-polish': { enabled: false, panelVisibility: PANEL_VALUE },
    })
    assert.deepEqual(written.settings, { 'dsh-polish': { enabled: false } })
    assert.deepEqual(written.removed, ['panelVisibility'])
    const file = JSON.parse(await readFile(join(env.home, 'dsh-sync', 'browser-settings.json'), 'utf8'))
    assert.equal(file.settings['dsh-polish'].panelVisibility, undefined)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('статус профиля объясняет, что состав панели не синхронизируется', async () => {
  const env = await makeEnv('status')
  try {
    const status = await readProfileStatus({ home: env.home, config: env.config })
    assert.equal(status.panelVisibility.synced, false)
    assert.match(status.panelVisibility.note, /состав панели не синхронизируется \(свойство устройства\)/)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

/* --- локальное правило «побеждает местное» (клиент) ------------------------ */

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
  }
}

function makeClient() {
  return makeProfile({ h: () => null, React: { useState: () => [], useEffect: () => {} }, S: {}, refreshSessionStates: async () => {} })
}

test('клиент не отправляет panelVisibility в host-часть', () => {
  const storage = makeStorage({
    [PANEL_KEY]: JSON.stringify(PANEL_VALUE),
    'dsh-polish:enabled': '1',
  })
  const previous = globalThis.localStorage
  globalThis.localStorage = storage
  try {
    const snapshot = makeClient().readBrowserSettingsSnapshot()
    assert.deepEqual(snapshot, { 'dsh-polish': { enabled: true } }, 'панель не уезжает, enabled остаётся')
  } finally {
    globalThis.localStorage = previous
  }
})

test('локальное снятие панели не затирается чужим pending', () => {
  // Локально панель b снята: visible только a, хотя known знает обе.
  const local = { visible: ['a'], pinned: [], known: ['a', 'b'] }
  const storage = makeStorage({ [PANEL_KEY]: JSON.stringify(local) })
  const previous = globalThis.localStorage
  globalThis.localStorage = storage
  try {
    makeClient().applyBrowserSettings({
      'dsh-polish': { enabled: true, panelVisibility: { visible: ['a', 'b'], pinned: [], known: ['a', 'b'] } },
    })
    assert.deepEqual(JSON.parse(storage.getItem(PANEL_KEY)), local, 'состав панели не изменился')
    assert.equal(storage.getItem('dsh-polish:enabled'), '1', 'остальные настройки применились')
  } finally {
    globalThis.localStorage = previous
  }
})

test('применение очереди не добавляет панели, которых нет локально', () => {
  const local = { visible: ['a'], pinned: [], known: ['a'] }
  const storage = makeStorage({ [PANEL_KEY]: JSON.stringify(local) })
  const previous = globalThis.localStorage
  globalThis.localStorage = storage
  try {
    makeClient().applyBrowserSettings({
      'dsh-polish': { panelVisibility: { visible: ['a', 'b', 'c'], pinned: ['b', 'c'], known: ['a', 'b', 'c'] } },
    })
    const stored = JSON.parse(storage.getItem(PANEL_KEY))
    assert.deepEqual(stored.known, ['a'], 'новые панели не добавлены')
    assert.deepEqual(stored.visible, ['a'])
  } finally {
    globalThis.localStorage = previous
  }
})

test('пустой локальный состав остаётся «все панели», pending его не создаёт', () => {
  const storage = makeStorage()
  const previous = globalThis.localStorage
  globalThis.localStorage = storage
  try {
    makeClient().applyBrowserSettings({ 'dsh-polish': { panelVisibility: PANEL_VALUE } })
    assert.equal(storage.getItem(PANEL_KEY), null, 'пустое состояние = все известные панели видимы')
  } finally {
    globalThis.localStorage = previous
  }
})
