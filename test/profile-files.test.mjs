/**
 * Данные плагинов по объявлению `dsh.profile.files`.
 *
 * Проверяется: чтение объявлений из манифестов установленных плагинов, маппинг
 * `~/.dsh/<path>` и имя файла зеркала, стратегии слияния byId/byKey/replace и
 * лимит, секреты и машинные поля, чужие (необъявленные) файлы, пуш/план/приём
 * на временном профиле, предупреждение о fallback старого списка и приоритет
 * объявления над встроенным списком настроек того же файла.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { defaultConfig } from '../lib/config.mjs'
import { createNeutralizer } from '../lib/neutralize.mjs'
import {
  applyPendingProfile,
  declaredFileRelPath,
  declaredFileId,
  emptyDeclaredFiles,
  emptyExtras,
  legacyFileCoverage,
  mergeDeclaredFile,
  normalizeFilesDeclaration,
  planProfilePull,
  profileHashes,
  pullProfile,
  pushProfile,
  readProfilePlan,
  readProfileMirror,
  readProfileSnapshot,
  readProfileStatus,
  refreshProfilePlan,
  resolvePluginSettings,
} from '../lib/profile.mjs'

const CALENDAR_FILE = { path: 'dsh-calendar/data.json', merge: 'byId', schema: 1, limit: 2000 }

/** Манифест плагина с объявлением `dsh.profile.files`. */
function filesManifest(name, files) {
  return { name, version: '0.0.1', dsh: { profile: { files } } }
}

/** Манифест плагина с объявлением `dsh.profile.settings`. */
function settingsManifest(name, settings) {
  return { name, version: '0.0.1', dsh: { profile: { settings } } }
}

/**
 * Тестовый профиль: зависимости, манифесты установленных плагинов и файлы DSH.
 * `files` — путь от home → JSON-значение.
 */
async function makeEnv(prefix, { dependencies = {}, manifests = {}, files = {}, autoApply = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), `dsh-profile-files-${prefix}-`))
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

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

async function cleanup(...envs) {
  for (const env of envs) await rm(env.root, { recursive: true, force: true })
}

/** Три плагина из ТЗ: объявленный файл, настройки и плагин без объявлений. */
function threePlugins() {
  return {
    dependencies: { 'dsh-calendar': '^0.2.6', 'dsh-expenses': '^0.4.0', 'dsh-plain': '^1.0.0' },
    manifests: {
      'dsh-calendar': filesManifest('dsh-calendar', [CALENDAR_FILE]),
      'dsh-expenses': settingsManifest('dsh-expenses', [{ kind: 'file', file: 'dsh-expenses/rates.json', keys: ['base', 'rubPerUsd'] }]),
      'dsh-plain': { name: 'dsh-plain', version: '1.0.0' },
    },
  }
}

test('объявление файла: маппинг пути, допустимые стратегии, неверные — предупреждения', () => {
  assert.equal(declaredFileId('dsh-calendar/data.json'), 'dsh-calendar__data')
  assert.equal(declaredFileRelPath('dsh-calendar/data.json'), 'profile/files/dsh-calendar__data.json')
  assert.equal(declaredFileRelPath('nested/deep/data.json'), 'profile/files/nested__deep__data.json')

  // Массив и одно описание: нормализуются одинаково; лимит/schema сохраняются.
  const spec = {
    plugin: 'dsh-demo',
    path: 'dsh-demo/data.json',
    merge: 'byId',
    key: undefined,
    limit: 10,
    schema: 2,
  }
  assert.deepEqual(normalizeFilesDeclaration([{ path: 'dsh-demo/data.json', merge: 'byId', limit: 10, schema: 2 }], 'dsh-demo'), [spec])
  assert.deepEqual(normalizeFilesDeclaration({ path: 'dsh-demo/data.json', merge: 'byId', limit: 10, schema: 2 }, 'dsh-demo'), [spec])
  // Пустое объявление — норма, не предупреждение.
  const emptyWarnings = []
  assert.deepEqual(normalizeFilesDeclaration([], 'dsh-demo', emptyWarnings), [])
  assert.deepEqual(emptyWarnings, [])

  const warnings = []
  const specs = normalizeFilesDeclaration([
    { path: 'dsh-vault/vault.json', merge: 'replace' },
    { path: 'dsh-demo/../secret.json', merge: 'byId' },
    { path: 'C:\\Users\\nobody\\data.json', merge: 'byId' },
    { path: '/etc/data.json', merge: 'byId' },
    { path: 'dsh-demo/data.json', merge: 'nope' },
    { path: 'dsh-demo/token.json', merge: 'byId' },
    { path: '', merge: 'byId' },
  ], 'dsh-demo', warnings)
  assert.deepEqual(specs, [], 'ни одно неверное объявление не синхронизируется')
  const text = warnings.join(' ')
  assert.match(text, /vault/)
  assert.match(text, /относительным путём/)
  assert.match(text, /секрет или состояние устройства/)
  assert.match(text, /merge должен быть/)
})

test('byId/byKey/replace: слияние и лимит', () => {
  const byId = { merge: 'byId', limit: 10 }
  const merged = mergeDeclaredFile(
    { version: 1, events: [{ id: 'a', title: 'Локальное' }, { id: 'b', title: 'Местное' }] },
    { version: 1, events: [{ id: 'a', title: 'Из зеркала' }, { id: 'c', title: 'Новое' }] },
    byId,
    'right',
  )
  assert.deepEqual(merged.events.map(event => event.id), ['a', 'b', 'c'], 'без дублей, объединение по id')
  assert.equal(merged.events[0].title, 'Из зеркала', 'приходящая запись wins при совпадении id')

  const byKey = mergeDeclaredFile(
    { rules: [{ name: 'theme', value: 'dark' }] },
    { rules: [{ name: 'theme', value: 'light' }, { name: 'lang', value: 'ru' }] },
    { merge: 'byKey', key: 'name', limit: 10 },
    'right',
  )
  assert.deepEqual(byKey.rules, [{ name: 'theme', value: 'light' }, { name: 'lang', value: 'ru' }], 'byKey сливает по указанному ключу')

  assert.deepEqual(mergeDeclaredFile({ a: 1 }, { b: 2 }, { merge: 'replace' }, 'right'), { b: 2 })
  assert.deepEqual(mergeDeclaredFile({ a: 1 }, { b: 2 }, { merge: 'replace' }, 'left'), { a: 1 })

  // Лимит: остаются самые новые записи (по времени), порядок исходный.
  const events = Array.from({ length: 5 }, (_, index) => ({ id: `e${index + 1}`, createdAt: (index + 1) * 100 }))
  const capped = mergeDeclaredFile({ events: [] }, { events }, { merge: 'byId', limit: 3 }, 'right')
  assert.deepEqual(capped.events.map(event => event.id), ['e3', 'e4', 'e5'])
})

test('снимок: объявленный файл прочитан, секреты вычищены, необъявленное не читается', async () => {
  const env = await makeEnv('snapshot', {
    ...threePlugins(),
    files: {
      'dsh-calendar/data.json': {
        version: 1,
        events: [{ id: 'e1', title: 'Встреча', createdAt: 100, token: 'SECRET', localPath: 'C:\\Users\\nobody' }],
        timer: { mode: 'idle' },
        deviceId: 'machine-calendar',
      },
      'dsh-calendar/notes.txt': 'не JSON — объявление не покрывает',
      'dsh-plain/data.json': { secret: 'PLAIN-SECRET' },
      'dsh-expenses/rates.json': { base: 'RUB', rubPerUsd: 80, deviceId: 'machine-1' },
      'dsh-expenses/sessions.json': { version: 1, sessions: { s1: { id: 's1', updatedAt: 10 } } },
    },
  })
  try {
    const declared = await resolvePluginSettings(env.profileDir)
    assert.deepEqual(declared.files.map(spec => spec.path), ['dsh-calendar/data.json'])
    assert.deepEqual(declared.skippedSettings.map(item => item.plugin), ['dsh-calendar'], 'встроенные настройки того же файла не дублируются')
    assert.equal(declared.byPlugin.has('dsh-calendar'), false)

    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    const entry = snapshot.files.entries['profile/files/dsh-calendar__data.json']
    assert.ok(entry !== undefined, 'объявленный файл попал в снимок')
    assert.equal(entry.path, 'dsh-calendar/data.json')
    assert.equal(entry.merge, 'byId')
    assert.equal(entry.limit, 2000)
    assert.deepEqual(entry.value.events.map(event => event.id), ['e1'])
    const serialized = JSON.stringify(snapshot)
    assert.equal(serialized.includes('SECRET'), false, 'секреты не попадают в снимок')
    assert.equal(serialized.includes('PLAIN-SECRET'), false, 'необъявленный файл не читается')
    assert.equal(serialized.includes('machine-calendar'), false, 'машинные поля вычищены')
    assert.equal(snapshot.files.declared, 1)
    assert.equal(snapshot.settings.settings['dsh-calendar'], undefined)

    const hashes = profileHashes(snapshot)
    assert.equal(hashes['profile/files/dsh-calendar__data.json'] !== undefined, true)
    // Старый список расходов работает fallback'ом и честно предупреждает.
    const warnings = snapshot.warnings.join(' ')
    assert.match(warnings, /устаревшим списком/)
    assert.match(warnings, /история расходов/)
  } finally {
    await cleanup(env)
  }
})

test('push: объявленный файл в зеркале, лимит соблюдён, старый список — fallback', async () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    id: `e${index + 1}`,
    title: `Событие ${index + 1}`,
    createdAt: (index + 1) * 100,
  }))
  const env = await makeEnv('push', {
    dependencies: threePlugins().dependencies,
    manifests: {
      ...threePlugins().manifests,
      'dsh-calendar': filesManifest('dsh-calendar', [{ ...CALENDAR_FILE, limit: 3 }]),
    },
    files: {
      'dsh-calendar/data.json': { version: 1, events, timer: { mode: 'idle' } },
      'dsh-plain/data.json': { payload: 'лишнее' },
      'dsh-expenses/rates.json': { base: 'RUB', rubPerUsd: 80 },
      'dsh-expenses/sessions.json': { version: 1, sessions: { s1: { id: 's1', updatedAt: 10 } } },
    },
  })
  try {
    const pushed = await pushProfile({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: neutralizerFor(env) })
    assert.equal(pushed.skipped, false)
    assert.equal(pushed.files, 1, 'в отчёте — один объявленный файл')

    const mirrorFile = await readJson(join(env.mirror, 'profile', 'files', 'dsh-calendar__data.json'))
    assert.deepEqual(mirrorFile.events.map(event => event.id), ['e3', 'e4', 'e5'], 'лимит объявления соблюдён, остались новые')
    assert.deepEqual(await readdir(join(env.mirror, 'profile', 'files')), ['dsh-calendar__data.json'], 'необъявленный файл не попал')
    assert.equal(existsSync(join(env.mirror, 'profile', 'settings', 'dsh-calendar.json')), false, 'нет второй копии по старому пути')

    // Старый фиксированный список продолжает работать (fallback на один релиз).
    assert.equal(existsSync(join(env.mirror, 'profile', 'expenses-sessions.json')), true)
    assert.equal(pushed.warnings.join(' ').includes('устаревшим списком'), true)

    const manifest = await readJson(join(env.mirror, 'profile', 'manifest.json'))
    assert.equal(manifest.files['profile/files/dsh-calendar__data.json'] !== undefined, true, 'файл попал в манифест')

    const status = await readProfileStatus({ home: env.home, config: env.config })
    assert.equal(status.extras.files, 1)
    assert.equal(status.mirror.files, 1)
    const mirror = await readProfileMirror(env.mirror, env.profileDir)
    assert.equal(mirror.present, true)
    assert.deepEqual(Object.keys(mirror.files.files), ['profile/files/dsh-calendar__data.json'])
  } finally {
    await cleanup(env)
  }
})

test('pull: слияние byId, локальные машинные поля и правки сохраняются', async () => {
  const envA = await makeEnv('merge-a', {
    dependencies: { 'dsh-calendar': '^0.2.6' },
    manifests: { 'dsh-calendar': filesManifest('dsh-calendar', [CALENDAR_FILE]) },
    files: {
      'dsh-calendar/data.json': {
        version: 1,
        events: [
          { id: 'e1', title: 'Событие A1', createdAt: 100 },
          { id: 'e2', title: 'Событие A2', createdAt: 200 },
        ],
        timer: { mode: 'idle' },
      },
    },
  })
  const envB = await makeEnv('merge-b', {
    dependencies: { 'dsh-calendar': '^0.2.6' },
    manifests: { 'dsh-calendar': filesManifest('dsh-calendar', [CALENDAR_FILE]) },
    files: {
      'dsh-calendar/data.json': {
        version: 1,
        events: [
          { id: 'e1', title: 'Событие B1', createdAt: 100 },
          { id: 'e3', title: 'Событие B3', createdAt: 300 },
        ],
        timer: { mode: 'running' },
        deviceId: 'machine-B',
        token: 'SECRET-B',
      },
    },
  })
  try {
    // Путь этой машины в данных уезжает токеном: он не должен утечь в зеркало.
    const notePath = join(envA.home, 'dsh-calendar', 'note.txt')
    await writeFile(join(envA.home, 'dsh-calendar', 'data.json'), `${JSON.stringify({
      version: 1,
      events: [
        { id: 'e1', title: 'Событие A1', createdAt: 100, note: notePath },
        { id: 'e2', title: 'Событие A2', createdAt: 200 },
      ],
      timer: { mode: 'idle' },
    }, null, 2)}\n`, 'utf8')
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    const mirrorText = await readFile(join(envA.mirror, 'profile', 'files', 'dsh-calendar__data.json'), 'utf8')
    assert.equal(mirrorText.includes('machine-B'), false)
    assert.equal(mirrorText.includes('SECRET'), false)
    assert.equal(mirrorText.includes('${DSH_HOME}'), true, 'локальный путь в данных заменён токеном')
    assert.equal(mirrorText.includes(envA.home.replace(/\\/g, '\\\\')), false, 'путь этой машины не утёк')

    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.skipped, false)
    const applied = await readJson(join(envB.home, 'dsh-calendar', 'data.json'))
    assert.deepEqual(applied.events.map(event => event.id), ['e1', 'e3', 'e2'], 'слияние по id без дублей: локальный порядок, новые в конец')
    assert.equal(applied.events[0].title, 'Событие A1', 'новая версия записи приехала из зеркала')
    assert.equal(
      String(applied.events[0].note).replace(/\\/g, '/'),
      join(envB.home, 'dsh-calendar', 'note.txt').replace(/\\/g, '/'),
      'токен ${DSH_HOME} подставлен локальным путём этого профиля',
    )
    assert.equal(applied.deviceId, 'machine-B', 'локальное машинное поле сохранено')
    assert.equal(applied.token, 'SECRET-B', 'локальный секрет не затрагивается приёмом')
    assert.equal(applied.timer.mode, 'idle', 'скалярные значения приходят из зеркала')
    const files = await readdir(join(envB.home, 'dsh-calendar'))
    assert.equal(files.some(name => name.includes('.before-sync-')), true, 'перед записью сделан бэкап')
  } finally {
    await cleanup(envA, envB)
  }
})

test('replace: файл замещается целиком, план хранит стратегию и лимит', async () => {
  const declaration = [{ path: 'dsh-widget/state.json', merge: 'replace', limit: 10 }]
  const envA = await makeEnv('replace-a', {
    dependencies: { 'dsh-widget': '^1.0.0' },
    manifests: { 'dsh-widget': filesManifest('dsh-widget', declaration) },
    files: { 'dsh-widget/state.json': { theme: 'dark' } },
  })
  const envB = await makeEnv('replace-b', {
    dependencies: { 'dsh-widget': '^1.0.0' },
    manifests: { 'dsh-widget': filesManifest('dsh-widget', declaration) },
    files: { 'dsh-widget/state.json': { theme: 'light', localOnly: true } },
    autoApply: false,
  })
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config.repoDir = envA.mirror
    const refreshed = await refreshProfilePlan({ home: envB.home, config: envB.config, neutralizer: neutralizerFor(envB) })
    assert.equal(refreshed.pending, true)
    const plan = await readProfilePlan(envB.home)
    const entry = plan.entries.find(item => item.file === 'profile/files/dsh-widget__state.json')
    assert.ok(entry !== undefined, 'объявленный файл попал в план')
    assert.equal(entry.kind, 'file')
    assert.equal(entry.action, 'apply')
    assert.equal(entry.merge, 'replace')
    assert.equal(entry.limit, 10)
    assert.equal(entry.path, 'dsh-widget/state.json')

    const applied = await applyPendingProfile({ home: envB.home, config: envB.config, neutralizer: neutralizerFor(envB) })
    assert.equal(applied.ok, true)
    assert.deepEqual(await readJson(join(envB.home, 'dsh-widget', 'state.json')), { theme: 'dark' }, 'replace замещает файл целиком')
  } finally {
    await cleanup(envA, envB)
  }
})

test('файл в зеркале без объявления: предупреждение, локальный файл не создаётся', async () => {
  const envA = await makeEnv('undeclared-a', {
    dependencies: { 'dsh-calendar': '^0.2.6' },
    manifests: { 'dsh-calendar': filesManifest('dsh-calendar', [CALENDAR_FILE]) },
    files: { 'dsh-calendar/data.json': { version: 1, events: [{ id: 'e1', createdAt: 100 }] } },
  })
  const envB = await makeEnv('undeclared-b', {
    dependencies: { 'dsh-plain': '^1.0.0' },
    manifests: { 'dsh-plain': { name: 'dsh-plain', version: '1.0.0' } },
    autoApply: true,
  })
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config.repoDir = envA.mirror
    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.skipped, false)
    assert.match(pulled.warnings.join(' '), /не объявлен/)
    assert.equal(existsSync(join(envB.home, 'dsh-calendar', 'data.json')), false, 'чужие файлы не пишутся')
    const plan = await planProfilePull({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    const entry = plan.entries.find(item => item.file === 'profile/files/dsh-calendar__data.json')
    assert.equal(entry?.action, 'skip')
    assert.match(plan.warnings.join(' '), /не объявлен/)
  } finally {
    await cleanup(envA, envB)
  }
})

test('объявление важнее старого списка: файл расходов не синхронизируется дважды', async () => {
  const declaration = [{ path: 'dsh-expenses/sessions.json', merge: 'byId', limit: 10 }]
  const env = await makeEnv('legacy-covered', {
    dependencies: { 'dsh-expenses': '^0.4.0' },
    manifests: { 'dsh-expenses': filesManifest('dsh-expenses', declaration) },
    files: {
      'dsh-expenses/sessions.json': { version: 1, sessions: { s1: { id: 's1', updatedAt: 10 } } },
    },
  })
  try {
    const coverage = legacyFileCoverage([{ path: 'dsh-expenses/sessions.json' }])
    assert.equal(coverage.has('expenses'), true)
    assert.equal(coverage.has('inbox'), false)

    const pushed = await pushProfile({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: neutralizerFor(env) })
    assert.equal(existsSync(join(env.mirror, 'profile', 'files', 'dsh-expenses__sessions.json')), true)
    assert.equal(existsSync(join(env.mirror, 'profile', 'expenses-sessions.json')), false, 'старая единица не пишется второй раз')
    assert.equal(pushed.warnings.join(' ').includes('устаревшим списком'), false, 'для объявленного файла предупреждения нет')
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    assert.equal(snapshot.extras.expenses.found, false)
    assert.deepEqual(snapshot.legacyCoverage, ['expenses'])
  } finally {
    await cleanup(env)
  }
})

test('нет объявлений: снимок не падает, emptyDeclaredFiles сохраняет формат', async () => {
  const env = await makeEnv('none', {
    dependencies: { 'dsh-plain': '^1.0.0' },
    manifests: { 'dsh-plain': { name: 'dsh-plain', version: '1.0.0', dsh: { profile: { files: [] } } } },
    files: { 'dsh-plain/data.json': { a: 1 } },
  })
  try {
    assert.deepEqual(emptyDeclaredFiles(), { entries: {}, warnings: [], declared: 0 })
    assert.deepEqual(emptyExtras().expenses, { found: false, file: '', sessions: {}, warnings: [] })
    const declared = await resolvePluginSettings(env.profileDir)
    assert.deepEqual(declared.files, [])
    assert.deepEqual(declared.warnings, [], 'пустое объявление не даёт предупреждений')
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    assert.deepEqual(snapshot.files.entries, {})
    assert.deepEqual(snapshot.warnings, [])
    const pushed = await pushProfile({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: neutralizerFor(env) })
    assert.equal(pushed.files, 0)
    assert.equal(existsSync(join(env.mirror, 'profile', 'files')), false)
  } finally {
    await cleanup(env)
  }
})

test('byId: встречные изменения сливаются без конфликта, autoApply применяет память без кнопки', async () => {
  const declaration = [{ path: 'dsh-memory/memory.json', merge: 'byId', key: 'id', limit: 100, autoApply: true }]
  const manifest = filesManifest('dsh-memory', declaration)
  const base = { version: 2, cards: [{ id: 'x', title: 'X', updatedAt: 100 }] }
  const envA = await makeEnv('memory-both-a', {
    dependencies: { 'dsh-memory': '^1.6.0' },
    manifests: { 'dsh-memory': manifest },
    files: { 'dsh-memory/memory.json': base },
    autoApply: true,
  })
  const envB = await makeEnv('memory-both-b', {
    dependencies: { 'dsh-memory': '^1.6.0' },
    manifests: { 'dsh-memory': manifest },
    files: { 'dsh-memory/memory.json': base },
    autoApply: false,
  })
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config.repoDir = envA.mirror
    const initial = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(initial.skipped, false)
    assert.equal(initial.mode, 'none', 'одинаковые данные не требуют применения')

    await writeFile(join(envA.home, 'dsh-memory', 'memory.json'), `${JSON.stringify({
      version: 2,
      cards: [...base.cards, { id: 'a', title: 'A', updatedAt: 200 }],
    }, null, 2)}\n`, 'utf8')
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    await writeFile(join(envB.home, 'dsh-memory', 'memory.json'), `${JSON.stringify({
      version: 2,
      cards: [...base.cards, { id: 'b', title: 'B', updatedAt: 200 }],
    }, null, 2)}\n`, 'utf8')

    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.conflicts, 0, 'встречные добавления byId не конфликт')
    assert.equal(pulled.mode, 'auto')
    assert.equal(pulled.pendingPlan, false, 'кнопка «Применить» не нужна')
    const merged = await readJson(join(envB.home, 'dsh-memory', 'memory.json'))
    assert.deepEqual(merged.cards.map(card => card.id).sort(), ['a', 'b', 'x'], 'сохранены обе стороны')
  } finally {
    await cleanup(envA, envB)
  }
})

test('autoApply у файла: применяется только помеченный файл, остальные ждут кнопки', async () => {
  const memoryDecl = [{ path: 'dsh-memory/memory.json', merge: 'byId', key: 'id', autoApply: true }]
  const notesDecl = [{ path: 'dsh-notes/notes.json', merge: 'byId', key: 'id' }]
  const setup = prefix => makeEnv(prefix, {
    dependencies: { 'dsh-memory': '^1.6.0', 'dsh-notes': '^1.0.0' },
    manifests: {
      'dsh-memory': filesManifest('dsh-memory', memoryDecl),
      'dsh-notes': filesManifest('dsh-notes', notesDecl),
    },
    files: {
      'dsh-memory/memory.json': { version: 2, cards: [{ id: 'x', updatedAt: 100 }] },
      'dsh-notes/notes.json': { version: 1, notes: [{ id: 'n0', text: 'base', updatedAt: 100 }] },
    },
    autoApply: false,
  })
  const envA = await setup('scoped-a')
  const envB = await setup('scoped-b')
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config.repoDir = envA.mirror
    await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })

    await writeFile(join(envA.home, 'dsh-memory', 'memory.json'), `${JSON.stringify({ version: 2, cards: [{ id: 'x', updatedAt: 100 }, { id: 'a', updatedAt: 200 }] }, null, 2)}\n`, 'utf8')
    await writeFile(join(envA.home, 'dsh-notes', 'notes.json'), `${JSON.stringify({ version: 1, notes: [{ id: 'n0', text: 'base', updatedAt: 100 }, { id: 'na', text: 'from A', updatedAt: 200 }] }, null, 2)}\n`, 'utf8')
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    await writeFile(join(envB.home, 'dsh-memory', 'memory.json'), `${JSON.stringify({ version: 2, cards: [{ id: 'x', updatedAt: 100 }, { id: 'b', updatedAt: 200 }] }, null, 2)}\n`, 'utf8')
    await writeFile(join(envB.home, 'dsh-notes', 'notes.json'), `${JSON.stringify({ version: 1, notes: [{ id: 'n0', text: 'base', updatedAt: 100 }, { id: 'nb', text: 'from B', updatedAt: 200 }] }, null, 2)}\n`, 'utf8')

    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.mode, 'auto')
    assert.equal(pulled.pendingPlan, true, 'непомеченный файл остаётся в плане')
    const memory = await readJson(join(envB.home, 'dsh-memory', 'memory.json'))
    assert.deepEqual(memory.cards.map(card => card.id).sort(), ['a', 'b', 'x'], 'autoApply слил память сразу')
    const notes = await readJson(join(envB.home, 'dsh-notes', 'notes.json'))
    assert.deepEqual(notes.notes.map(note => note.id).sort(), ['n0', 'nb'], 'непомеченный файл не тронут до кнопки')
    const plan = await readProfilePlan(envB.home)
    assert.equal(plan.present, true)
    assert.deepEqual(plan.entries.map(entry => entry.file), ['profile/files/dsh-notes__notes.json'], 'в плане остался только ручной файл')
  } finally {
    await cleanup(envA, envB)
  }
})

test('файл объявлен плагином, но отсутствует локально: план применяет его и создаёт файл', async () => {
  const declaration = [
    { path: 'dsh-memory/memory.json', merge: 'byId', key: 'id', limit: 10000, autoApply: true },
    { path: 'dsh-memory/skills.json', merge: 'byId', key: 'id', limit: 200, autoApply: true },
  ]
  const manifest = filesManifest('dsh-memory', declaration)
  const envA = await makeEnv('missing-local-a', {
    dependencies: { 'dsh-memory': '^1.6.0' },
    manifests: { 'dsh-memory': manifest },
    files: {
      'dsh-memory/skills.json': { version: 1, skills: [{ id: 'memory-verification', revision: 'rev1' }] },
    },
    autoApply: false,
  })
  // На новом устройстве плагин установлен и объявляет файлы, но skills.json
  // ещё ни разу не создавался локально.
  const envB = await makeEnv('missing-local-b', {
    dependencies: { 'dsh-memory': '^1.6.0' },
    manifests: { 'dsh-memory': manifest },
    autoApply: true,
  })
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    const plan = await planProfilePull({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    const entry = plan.entries.find(item => item.file === 'profile/files/dsh-memory__skills.json')
    assert.ok(entry !== undefined, 'объявленный, но отсутствующий локально файл попал в план')
    assert.equal(entry.action, 'apply')
    assert.equal(entry.plugin, 'dsh-memory')
    assert.equal(entry.autoApply, true)
    assert.equal(plan.warnings.join(' ').includes('не объявлен'), false, 'это не чужой файл')
    assert.equal(existsSync(join(envB.home, 'dsh-memory', 'skills.json')), false, 'до применения файла ещё нет')

    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.conflicts, 0)
    const applied = await readJson(join(envB.home, 'dsh-memory', 'skills.json'))
    assert.deepEqual(applied.skills.map(skill => skill.id), ['memory-verification'])
  } finally {
    await cleanup(envA, envB)
  }
})
