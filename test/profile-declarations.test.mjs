/**
 * Декларативные настройки профиля: `dsh.profile.settings` из установленных
 * плагинов вместо жёсткого PLUGIN_SETTINGS.
 *
 * Проверяется: объявление file/browser задаёт путь и белый список; объявление
 * перекрывает встроенную запись; плагин без объявления получает fallback;
 * scoped-имена и относительные пути; битый package.json — предупреждение без
 * падения; кэш по mtime; форматы снимка/хешей/плана/зеркала не меняются;
 * «Входящие» используют объявление для своей отдельной единицы профиля.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { defaultConfig } from '../lib/config.mjs'
import { createNeutralizer } from '../lib/neutralize.mjs'
import {
  normalizeSettingsDeclaration,
  clearPluginSettingsCache,
  legacyFileCoverage,
  profileHashes,
  pullProfile,
  pushProfile,
  readProfileMirror,
  readProfileSnapshot,
  readProfileStatus,
  readSettingsMirror,
  refreshProfilePlan,
  resolvePluginSettings,
  settingsFileId,
  settingsRelPath,
} from '../lib/profile.mjs'

/** Манифест плагина с объявлением `dsh.profile.settings`. */
function settingsManifest(name, settings) {
  return { name, version: '0.0.1', dsh: { profile: { settings } } }
}

/**
 * Тестовый профиль: зависимости, установленные манифесты и локальные файлы DSH.
 * `dependencies` — объект имя→версия профиля, `manifests` — имя→объект или
 * строка (битый JSON), `files` — путь от home → JSON-значение.
 */
async function makeEnv(prefix, { dependencies = {}, manifests = {}, files = {}, autoApply = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), `dsh-profile-decl-${prefix}-`))
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'desktop')
  const mirror = join(root, 'mirror')
  await mkdir(profileDir, { recursive: true })
  await mkdir(mirror, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '')
  await writeFile(join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-desktop',
    dependencies,
    dsh: { profile: { bundles: [] } },
  }, null, 2)}\n`, 'utf8')
  for (const [name, manifest] of Object.entries(manifests)) {
    const dir = join(profileDir, 'node_modules', ...name.split('/'))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), typeof manifest === 'string' ? manifest : `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  }
  for (const [rel, value] of Object.entries(files)) {
    const file = join(home, rel)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  }
  const config = { ...defaultConfig(home), backend: 'folder', deviceId: `device-${prefix}`, repoDir: mirror }
  config.profile = { enabled: true, autoApply }
  return { root, home, profileDir, mirror, config }
}

function neutralizerFor(env) {
  return createNeutralizer({ home: homedir(), dshHome: env.home })
}

async function cleanup(...envs) {
  for (const env of envs) await rm(env.root, { recursive: true, force: true })
}

test('схема объявления: массив, одно описание и словарь; неверные — предупреждение', () => {
  // Одно описание: дубли и пустые ключи вычищаются, лишние типы игнорируются.
  assert.deepEqual(
    normalizeSettingsDeclaration({ kind: 'browser', keys: ['a', 'a', ' ', 5] }, 'demo'),
    [{ plugin: 'demo', kind: 'browser', file: null, keys: ['a'] }],
  )
  // Массив описаний.
  assert.deepEqual(
    normalizeSettingsDeclaration([{ kind: 'file', file: 'demo/state.json', keys: ['k'] }], 'demo'),
    [{ plugin: 'demo', kind: 'file', file: 'demo/state.json', keys: ['k'] }],
  )
  // Словарь: ключ задаёт вид настройки.
  assert.deepEqual(
    normalizeSettingsDeclaration({ browser: { keys: ['x'] }, file: { file: 'nested/state.json', keys: ['y'] } }, 'demo'),
    [
      { plugin: 'demo', kind: 'browser', file: null, keys: ['x'] },
      { plugin: 'demo', kind: 'file', file: 'nested/state.json', keys: ['y'] },
    ],
  )
  // Неверные описания не бросают исключение, а попадают в предупреждения.
  const warnings = []
  assert.deepEqual(
    normalizeSettingsDeclaration([{ kind: 'nope', keys: ['k'] }, { kind: 'file', keys: ['k'] }, { kind: 'browser', keys: [] }], 'demo', warnings),
    [],
  )
  assert.match(warnings.join(' '), /kind должен быть/)
  assert.match(warnings.join(' '), /нужен file/)
  assert.match(warnings.join(' '), /пустой список keys/)
})

test('file-объявление: снимок и отправка берут путь и белый список плагина', async () => {
  const env = await makeEnv('file', {
    dependencies: { 'dsh-demo': '^1.0.0' },
    manifests: {
      'dsh-demo': settingsManifest('dsh-demo', [{ kind: 'file', file: 'dsh-demo/state.json', keys: ['theme', 'layout'] }]),
    },
    files: {
      'dsh-demo/state.json': { theme: 'dark', layout: 'grid', deviceId: 'machine-1', token: 'SECRET', machinePath: 'C:\\Users\\Nobody' },
    },
  })
  try {
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    assert.deepEqual(snapshot.settings.settings['dsh-demo'], { theme: 'dark', layout: 'grid' })
    assert.equal(snapshot.settings.sources['dsh-demo'], 'file')
    assert.deepEqual(snapshot.warnings, [], 'валидное объявление не даёт предупреждений')
    // Машинные поля не уезжают: работает тот же filterSettings, что и для встроенных записей.
    assert.equal(JSON.stringify(snapshot.settings).includes('SECRET'), false)

    await pushProfile({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: neutralizerFor(env) })
    const mirrored = JSON.parse(await readFile(join(env.mirror, 'profile', 'settings', 'dsh-demo.json'), 'utf8'))
    assert.deepEqual(mirrored, { theme: 'dark', layout: 'grid' })
    assert.deepEqual(await readdir(join(env.mirror, 'profile', 'settings')), ['dsh-demo.json'])
  } finally {
    await cleanup(env)
  }
})

test('file-объявление: приём пишет объявленный путь, локальные несинхронизируемые ключи целы', async () => {
  const envA = await makeEnv('file-a', {
    dependencies: { 'dsh-demo': '^1.0.0' },
    manifests: { 'dsh-demo': settingsManifest('dsh-demo', [{ kind: 'file', file: 'dsh-demo/state.json', keys: ['theme', 'layout'] }]) },
    files: { 'dsh-demo/state.json': { theme: 'dark', layout: 'grid' } },
  })
  const envB = await makeEnv('file-b', {
    dependencies: { 'dsh-demo': '^1.0.0' },
    manifests: { 'dsh-demo': settingsManifest('dsh-demo', [{ kind: 'file', file: 'dsh-demo/state.json', keys: ['theme', 'layout'] }]) },
    files: { 'dsh-demo/state.json': { theme: 'light', custom: 'keep' } },
  })
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.skipped, false)
    const applied = JSON.parse(await readFile(join(envB.home, 'dsh-demo', 'state.json'), 'utf8'))
    assert.equal(applied.theme, 'dark')
    assert.equal(applied.layout, 'grid')
    assert.equal(applied.custom, 'keep', 'локальный ключ вне объявления сохраняется')
  } finally {
    await cleanup(envA, envB)
  }
})

test('browser-объявление: значения localStorage едут по объявленному белому списку', async () => {
  const envA = await makeEnv('browser-a', {
    dependencies: { 'dsh-widget': '^2.0.0' },
    manifests: { 'dsh-widget': settingsManifest('dsh-widget', [{ kind: 'browser', keys: ['alpha'] }]) },
    files: { 'dsh-sync/browser-settings.json': { version: 1, settings: { 'dsh-widget': { alpha: 1, beta: 2 } } } },
  })
  const envB = await makeEnv('browser-b', {
    dependencies: { 'dsh-widget': '^2.0.0' },
    manifests: { 'dsh-widget': settingsManifest('dsh-widget', [{ kind: 'browser', keys: ['alpha'] }]) },
  })
  try {
    const snapshot = await readProfileSnapshot({ home: envA.home, config: envA.config, neutralizer: neutralizerFor(envA) })
    assert.deepEqual(snapshot.settings.settings['dsh-widget'], { alpha: 1 })
    assert.equal(snapshot.settings.sources['dsh-widget'], 'browser')
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    assert.deepEqual(
      JSON.parse(await readFile(join(envA.mirror, 'profile', 'settings', 'dsh-widget.json'), 'utf8')),
      { alpha: 1 },
    )
    await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    const pending = JSON.parse(await readFile(join(envB.home, 'dsh-sync', 'browser-settings.pending.json'), 'utf8'))
    assert.deepEqual(pending.settings['dsh-widget'], { alpha: 1 })
  } finally {
    await cleanup(envA, envB)
  }
})

test('объявление перекрывает встроенную запись: другой файл и другой белый список', async () => {
  const env = await makeEnv('override', {
    dependencies: { 'dsh-notify': '^1.0.0' },
    manifests: { 'dsh-notify': settingsManifest('dsh-notify', [{ kind: 'file', file: 'dsh-notify/custom.json', keys: ['sound'] }]) },
    files: {
      'dsh-notify/settings.json': { notifications: true, sound: false },
      'dsh-notify/custom.json': { sound: true, notifications: true },
    },
  })
  try {
    const resolved = await resolvePluginSettings(env.profileDir)
    const spec = resolved.byPlugin.get('dsh-notify')
    assert.equal(spec.file, 'dsh-notify/custom.json')
    assert.deepEqual(spec.keys, ['sound'])

    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    assert.deepEqual(snapshot.settings.settings['dsh-notify'], { sound: true }, 'читается объявленный файл, а не встроенный')
    assert.equal(snapshot.settings.settings['dsh-notify'].notifications, undefined, 'ключи вне объявления не синхронизируются')
  } finally {
    await cleanup(env)
  }
})

test('плагин без объявления: работает встроенная запись (fallback)', async () => {
  const env = await makeEnv('fallback', {
    dependencies: { 'dsh-notify': '^1.0.0' },
    manifests: { 'dsh-notify': { name: 'dsh-notify', version: '1.2.68' } },
    files: { 'dsh-notify/settings.json': { notifications: true, sound: false, deviceId: 'machine-1', token: 'SECRET' } },
  })
  try {
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    assert.equal(snapshot.settings.sources['dsh-notify'], 'file')
    assert.equal(snapshot.settings.settings['dsh-notify'].notifications, true)
    assert.equal(snapshot.settings.settings['dsh-notify'].sound, false)
    assert.equal(snapshot.settings.settings['dsh-notify'].deviceId, undefined, 'машинные поля по-прежнему отфильтрованы')
  } finally {
    await cleanup(env)
  }
})

test('битый package.json зависимости: предупреждение без падения, остальные объявления работают', async () => {
  const env = await makeEnv('broken', {
    dependencies: { 'dsh-broken': '^1.0.0', 'dsh-demo': '^1.0.0' },
    manifests: {
      'dsh-broken': '{ это не JSON',
      'dsh-demo': settingsManifest('dsh-demo', [{ kind: 'file', file: 'dsh-demo/state.json', keys: ['theme'] }]),
    },
    files: { 'dsh-demo/state.json': { theme: 'dark', deviceId: 'machine-1' } },
  })
  try {
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    const warnings = snapshot.warnings.join(' ')
    assert.match(warnings, /dsh-broken/, 'предупреждение называет плагин')
    assert.match(warnings, /не прочитано/, 'предупреждение объясняет причину')
    assert.deepEqual(snapshot.settings.settings['dsh-demo'], { theme: 'dark' }, 'валидное объявление рядом работает')

    // Отправка и статус не падают из-за одного битого манифеста.
    const pushed = await pushProfile({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: neutralizerFor(env) })
    assert.equal(pushed.skipped, false)
    const status = await readProfileStatus({ home: env.home, config: env.config })
    assert.equal(status.available, true)
  } finally {
    await cleanup(env)
  }
})

test('scoped-пакет: манифест резолвится, имя файла зеркала без слэшей', async () => {
  const scoped = '@acme/dsh-demo'
  const env = await makeEnv('scoped', {
    dependencies: { [scoped]: '^1.0.0' },
    manifests: { [scoped]: settingsManifest(scoped, [{ kind: 'file', file: 'acme/state.json', keys: ['label'] }]) },
    files: { 'acme/state.json': { label: 'abc', other: 'no' } },
  })
  try {
    assert.equal(settingsFileId(scoped), 'acme__dsh-demo')
    assert.equal(settingsRelPath(scoped), 'profile/settings/acme__dsh-demo.json')
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    assert.deepEqual(snapshot.settings.settings[scoped], { label: 'abc' })
    assert.deepEqual(profileHashes(snapshot)['profile/settings/acme__dsh-demo.json'] !== undefined, true)

    await pushProfile({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: neutralizerFor(env) })
    const file = join(env.mirror, 'profile', 'settings', 'acme__dsh-demo.json')
    assert.equal(existsSync(file), true, 'scoped-имя не создаёт вложенный каталог в зеркале')
    const mirror = await readSettingsMirror(env.mirror, (await resolvePluginSettings(env.profileDir)).byPlugin)
    assert.deepEqual(mirror.settings[scoped], { label: 'abc' })
    const profileMirror = await readProfileMirror(env.mirror, env.profileDir)
    assert.deepEqual(profileMirror.settings[scoped], { label: 'abc' })
  } finally {
    await cleanup(env)
  }
})

test('относительный вложенный путь file: читается от DSH_HOME, неверные описания — предупреждения', async () => {
  const env = await makeEnv('nested', {
    dependencies: { 'dsh-nested': '^1.0.0' },
    manifests: {
      'dsh-nested': settingsManifest('dsh-nested', [
        { kind: 'file', file: 'nested/deep/settings.json', keys: ['a'] },
        { kind: 'nope', keys: ['x'] },
        { kind: 'browser' },
      ]),
    },
    files: { 'nested/deep/settings.json': { a: 42, b: 7 } },
  })
  try {
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    assert.deepEqual(snapshot.settings.settings['dsh-nested'], { a: 42 })
    const warnings = snapshot.warnings.join(' ')
    assert.match(warnings, /dsh-nested/)
    assert.match(warnings, /kind должен быть/)
    assert.match(warnings, /пустой список keys/)
  } finally {
    await cleanup(env)
  }
})

test('кэш объявлений обновляется по mtime манифеста', async () => {
  clearPluginSettingsCache()
  const env = await makeEnv('cache', {
    dependencies: { 'dsh-cache': '^1.0.0' },
    manifests: { 'dsh-cache': settingsManifest('dsh-cache', [{ kind: 'file', file: 'dsh-cache/state.json', keys: ['a'] }]) },
    files: { 'dsh-cache/state.json': { a: 1, b: 2 } },
  })
  try {
    const first = await resolvePluginSettings(env.profileDir)
    assert.deepEqual(first.byPlugin.get('dsh-cache').keys, ['a'])
    // Переустановка плагина: манифест меняется, mtime сдвигается вперёд.
    const manifestFile = join(env.profileDir, 'node_modules', 'dsh-cache', 'package.json')
    await writeFile(manifestFile, `${JSON.stringify(settingsManifest('dsh-cache', [{ kind: 'file', file: 'dsh-cache/state.json', keys: ['b'] }]), null, 2)}\n`, 'utf8')
    const future = new Date(Date.now() + 5000)
    await utimes(manifestFile, future, future)
    const second = await resolvePluginSettings(env.profileDir)
    assert.deepEqual(second.byPlugin.get('dsh-cache').keys, ['b'], 'кэш сброшен по mtime')
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    assert.deepEqual(snapshot.settings.settings['dsh-cache'], { b: 2 })
  } finally {
    await cleanup(env)
  }
})

test('форматы снимка, хешей и плана не меняются при объявлениях', async () => {
  const envA = await makeEnv('format-a', {
    dependencies: { 'dsh-demo': '^1.0.0' },
    manifests: { 'dsh-demo': settingsManifest('dsh-demo', [{ kind: 'file', file: 'dsh-demo/state.json', keys: ['theme'] }]) },
    files: { 'dsh-demo/state.json': { theme: 'dark' } },
  })
  const envB = await makeEnv('format-b', {
    dependencies: { 'dsh-demo': '^1.0.0' },
    manifests: { 'dsh-demo': settingsManifest('dsh-demo', [{ kind: 'file', file: 'dsh-demo/state.json', keys: ['theme'] }]) },
    autoApply: false,
  })
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    // Набор единиц хешей прежний, только путь настроек берётся из объявления.
    const snapshotA = await readProfileSnapshot({ home: envA.home, config: envA.config, neutralizer: neutralizerFor(envA) })
    assert.deepEqual(Object.keys(profileHashes(snapshotA)).sort(), [
      'profile/bundles.json',
      'profile/cordis.patch.yml',
      'profile/expenses-sessions.json',
      'profile/expenses-topups.json',
      'profile/inbox-settings.json',
      'profile/schedule.json',
      'profile/settings/dsh-demo.json',
    ])
    // refreshProfilePlan берёт зеркало из настроек, как в живом DSH.
    envB.config.repoDir = envA.mirror
    const refreshed = await refreshProfilePlan({ home: envB.home, config: envB.config, neutralizer: neutralizerFor(envB) })
    assert.equal(refreshed.pending, true)
    const plan = JSON.parse(await readFile(join(envB.home, 'dsh-sync', 'profile-plan.json'), 'utf8'))
    assert.deepEqual(Object.keys(plan).sort(), ['at', 'conflicts', 'entries', 'manifest', 'repoDir', 'source', 'version', 'warnings'])
    const settingsEntry = plan.entries.find(entry => entry.file === 'profile/settings/dsh-demo.json')
    assert.ok(settingsEntry !== undefined, 'настройки объявленного плагина попали в план')
    assert.deepEqual(Object.keys(settingsEntry).sort(), ['action', 'bytes', 'file', 'kind', 'plugin', 'remoteHash'])
    assert.equal(settingsEntry.kind, 'settings')
    assert.equal(settingsEntry.plugin, 'dsh-demo')
    assert.equal(settingsEntry.action, 'apply')
  } finally {
    await cleanup(envA, envB)
  }
})

test('«Входящие»: объявление settings покрывает legacy-единицу, двойной отправки нет', async () => {
  const declared = await makeEnv('inbox-declared', {
    dependencies: { 'dsh-inbox': '^0.5.0' },
    manifests: {
      'dsh-inbox': settingsManifest('dsh-inbox', [{
        kind: 'file',
        file: 'dsh-inbox/state.json',
        keys: ['enabled', 'allowedChatIds', 'security'],
      }]),
    },
    files: {
      'dsh-inbox/state.json': {
        enabled: true,
        allowedChatIds: ['111'],
        security: { groupsEnabled: false },
        botUsername: 'dsh_test_bot',
        deviceId: 'machine-id-should-not-sync',
        offset: 42,
        messages: [{ text: 'секретная переписка' }],
      },
    },
  })
  try {
    const resolved = await resolvePluginSettings(declared.profileDir)
    // «Входящие» стали обычной объявленной настройкой: отдельной единицы больше нет.
    assert.equal(resolved.inbox, undefined)
    assert.equal(resolved.byPlugin.get('dsh-inbox')?.file, 'dsh-inbox/state.json')
    assert.deepEqual(resolved.byPlugin.get('dsh-inbox')?.keys, ['enabled', 'allowedChatIds', 'security'])
    // settings-объявление state.json покрывает старую единицу — fallback не нужен.
    const coverage = legacyFileCoverage(resolved.files, resolved.settingsSpecs)
    assert.equal(coverage.has('inbox'), true)
    assert.equal(coverage.has('expenses'), false)

    const snapshot = await readProfileSnapshot({ home: declared.home, config: declared.config, neutralizer: neutralizerFor(declared) })
    assert.deepEqual(snapshot.settings.settings['dsh-inbox'], {
      enabled: true,
      allowedChatIds: ['111'],
      security: { groupsEnabled: false },
    }, 'поля вне объявления (botUsername) не синхронизируются')
    assert.equal(snapshot.extras.inbox.found, false, 'legacy-единица не читается второй раз')
    assert.deepEqual(snapshot.extras.inbox.settings, {})

    await pushProfile({ home: declared.home, config: declared.config, repoDir: declared.mirror, neutralizer: neutralizerFor(declared) })
    const settingsMirror = JSON.parse(await readFile(join(declared.mirror, 'profile', 'settings', 'dsh-inbox.json'), 'utf8'))
    assert.deepEqual(settingsMirror, {
      enabled: true,
      allowedChatIds: ['111'],
      security: { groupsEnabled: false },
    })
    assert.equal(existsSync(join(declared.mirror, 'profile', 'inbox-settings.json')), false, 'старый файл не пишется второй раз')
    const pushedText = await readFile(join(declared.mirror, 'profile', 'settings', 'dsh-inbox.json'), 'utf8')
    assert.equal(pushedText.includes('machine-id-should-not-sync'), false, 'deviceId не уезжает')
    assert.equal(pushedText.includes('секретная переписка'), false, 'история сообщений не уезжает')
    assert.equal(pushedText.includes('"offset"'), false, 'offset не уезжает')
  } finally {
    await cleanup(declared)
  }
})

test('«Входящие» без объявления: встроенный белый список (fallback)', async () => {
  const env = await makeEnv('inbox-fallback', {
    dependencies: { 'dsh-inbox': '^0.5.0' },
    manifests: { 'dsh-inbox': { name: 'dsh-inbox', version: '0.5.6' } },
    files: {
      'dsh-inbox/state.json': {
        enabled: true,
        allowedChatIds: ['111'],
        botUsername: 'dsh_test_bot',
        deviceId: 'machine-id-should-not-sync',
      },
    },
  })
  try {
    const resolved = await resolvePluginSettings(env.profileDir)
    assert.equal(resolved.inbox, undefined, 'отдельной единицы нет — только obъявление или встроенный fallback')
    assert.equal(legacyFileCoverage(resolved.files, resolved.settingsSpecs).has('inbox'), false)
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    assert.equal(snapshot.extras.inbox.settings.botUsername, 'dsh_test_bot', 'встроенный белый список включает botUsername')
    assert.equal(snapshot.extras.inbox.settings.deviceId, undefined)
    assert.match(snapshot.warnings.join(' '), /устаревшим списком/, 'fallback честно предупреждает')
  } finally {
    await cleanup(env)
  }
})
