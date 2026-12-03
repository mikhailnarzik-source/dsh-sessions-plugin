/**
 * Профиль по объявлениям владельцев данных (задача 95).
 *
 * dsh-expenses объявляет свои файлы через `dsh.profile.files` (история расходов
 * и пополнения), dsh-inbox объявляет state.json через `dsh.profile.settings`.
 * dsh-sessions при этом обязан:
 *
 * - возить данные только по объявленным путям (свой файл зеркала на каждый);
 * - не читать и не писать старые единицы профиля, если владелец объявил путь
 *   (иначе данные уезжают дважды);
 * - сохранять старые единицы как fallback только для данных без объявления
 *   (задачи автоматизации лежат в ядре DSH) и предупреждать об этом;
 * - при совпадении ключа записи не откатывать более новую копию старой;
 * - соблюдать объявленный лимит не только для массивов, но и для словарей
 *   записей (`sessions.json` — словарь «id → запись»).
 *
 * Запуск: node --test test/profile-owner-declarations.test.mjs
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
  capDeclaredValue,
  legacyFileCoverage,
  mergeDeclaredFile,
  pullProfile,
  pushProfile,
  readProfileMirror,
  readProfileSnapshot,
  readProfilePlan,
  readProfileStatus,
  refreshProfilePlan,
  resolvePluginSettings,
} from '../lib/profile.mjs'

const EXPENSES_FILES = [
  { path: 'dsh-expenses/sessions.json', merge: 'byId', key: 'id', limit: 500 },
  { path: 'dsh-expenses/topups.json', merge: 'byId', key: 'id', limit: 60 },
]

const INBOX_KEYS = ['enabled', 'allowedChatIds', 'security']

/** Манифест dsh-expenses как в реальном пакете: files + settings. */
function expensesManifest(files = EXPENSES_FILES, limitOverride) {
  const declared = limitOverride === undefined ? files : files.map(item => ({ ...item, limit: limitOverride }))
  return {
    name: 'dsh-expenses',
    version: '0.4.24',
    dsh: {
      profile: {
        files: declared,
        settings: [{ kind: 'file', file: 'dsh-expenses/rates.json', keys: ['base', 'rubPerUsd'] }],
      },
    },
  }
}

/** Манифест dsh-inbox как в реальном пакете: только settings (files пустой). */
function inboxManifest() {
  return {
    name: 'dsh-inbox',
    version: '0.5.9',
    dsh: { profile: { files: [], settings: [{ kind: 'file', file: 'dsh-inbox/state.json', keys: INBOX_KEYS }] } },
  }
}

/**
 * Тестовый профиль: зависимости, манифесты установленных плагинов и файлы DSH.
 * `files` — путь от home → JSON-значение.
 */
async function makeEnv(prefix, { dependencies = {}, manifests = {}, files = {}, autoApply = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), `dsh-profile-owner-${prefix}-`))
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
    await writeFile(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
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

/** Запись архива расходов dsh-expenses: `{version, sessions: {id: record}}`. */
function expenseSession(id, updatedAt, extra = {}) {
  return {
    id,
    title: `Сессия ${id}`,
    createdAt: updatedAt - 1000,
    updatedAt,
    input: 10,
    cacheHit: 20,
    output: 30,
    requests: 1,
    toolCalls: 2,
    costUsd: 0.01,
    todayInput: 5,
    todayCacheHit: 0,
    todayOutput: 0,
    todayRequests: 1,
    todayToolCalls: 0,
    todayCostUsd: 0.001,
    subagent: false,
    error: false,
    ...extra,
  }
}

/**
 * Запись пополнения в том виде, в каком её пишет dsh-expenses: `id` —
 * детерминированный `topup:<at>:<currency>:<amount>` (так файл и выглядит на
 * диске после saveTopUps/normalizeTopUp).
 */
function topUp(at, currency, amount, rates) {
  return {
    id: `topup:${Number(at)}:${currency}:${amount}`,
    at,
    currency,
    amount,
    ...(rates === undefined ? {} : { rates }),
  }
}

async function seedExpenses(home, sessions, topups) {
  await mkdir(join(home, 'dsh-expenses'), { recursive: true })
  await writeFile(join(home, 'dsh-expenses', 'sessions.json'), `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`, 'utf8')
  if (topups !== undefined) await writeFile(join(home, 'dsh-expenses', 'topups.json'), `${JSON.stringify(topups, null, 2)}\n`, 'utf8')
}

async function seedInbox(home, extra = {}) {
  await mkdir(join(home, 'dsh-inbox'), { recursive: true })
  await writeFile(join(home, 'dsh-inbox', 'state.json'), `${JSON.stringify({
    version: 5,
    offset: 100,
    enabled: true,
    botUsername: 'dsh_test_bot',
    allowedChatIds: ['111'],
    allowedUserIds: ['111'],
    ownerUserId: '111',
    ownerChatId: '',
    security: { groupsEnabled: false },
    deviceId: 'machine-id-should-not-sync',
    queue: { listener: true },
    messages: [{ chatId: '111', text: 'секретная переписка', at: '2026-11-22T08:00:00.000Z', direction: 'in' }],
    ...extra,
  }, null, 2)}\n`, 'utf8')
}

test('объявления dsh-expenses: файлы едут объявленным путём, legacy не дублируется', async () => {
  const env = await makeEnv('expenses-decl', {
    dependencies: { 'dsh-expenses': '^0.4.0' },
    manifests: { 'dsh-expenses': expensesManifest() },
    files: {
      'dsh-expenses/sessions.json': { version: 1, sessions: { s1: expenseSession('s1', 200), s2: expenseSession('s2', 100) } },
      'dsh-expenses/topups.json': [topUp(1000, 'USD', 10), topUp(2000, 'USD', 20)],
      'dsh-expenses/rates.json': { base: 'RUB', rubPerUsd: 80, deviceId: 'machine-rates' },
    },
  })
  try {
    const resolved = await resolvePluginSettings(env.profileDir)
    assert.deepEqual(resolved.files.map(spec => spec.path), ['dsh-expenses/sessions.json', 'dsh-expenses/topups.json'])
    const coverage = legacyFileCoverage(resolved.files, resolved.settingsSpecs)
    assert.equal(coverage.has('expenses'), true)
    assert.equal(coverage.has('topups'), true)
    assert.equal(coverage.has('inbox'), false)

    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    assert.equal(snapshot.extras.expenses.found, false, 'история расходов не читается старым путём')
    assert.equal(snapshot.extras.topups.found, false, 'пополнения не читаются старым путём')
    assert.deepEqual(snapshot.files.entries['profile/files/dsh-expenses__sessions.json'].value.sessions.s1.id, 's1')
    assert.deepEqual(snapshot.files.entries['profile/files/dsh-expenses__topups.json'].value.map(item => item.id), [
      'topup:1000:USD:10',
      'topup:2000:USD:20',
    ])
    assert.equal(snapshot.warnings.join(' ').includes('устаревшим списком'), false, 'для объявленных данных предупреждения нет')

    await pushProfile({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: neutralizerFor(env) })
    assert.equal(existsSync(join(env.mirror, 'profile', 'files', 'dsh-expenses__sessions.json')), true)
    assert.equal(existsSync(join(env.mirror, 'profile', 'files', 'dsh-expenses__topups.json')), true)
    assert.equal(existsSync(join(env.mirror, 'profile', 'expenses-sessions.json')), false, 'старый файл истории не пишется')
    assert.equal(existsSync(join(env.mirror, 'profile', 'expenses-topups.json')), false, 'старый файл пополнений не пишется')
    const status = await readProfileStatus({ home: env.home, config: env.config })
    assert.equal(status.extras.files, 2)
    assert.equal(status.extras.expenses, 0)
    assert.equal(status.extras.topups, 0)
  } finally {
    await cleanup(env)
  }
})

test('объявленная история расходов: при совпадении id не откатывает более новую запись', async () => {
  const envA = await makeEnv('expenses-new-a', {
    dependencies: { 'dsh-expenses': '^0.4.0' },
    manifests: { 'dsh-expenses': expensesManifest() },
    files: {
      'dsh-expenses/sessions.json': { version: 1, sessions: { s1: expenseSession('s1', 200, { title: 'Новая' }) } },
    },
  })
  const envB = await makeEnv('expenses-new-b', {
    dependencies: { 'dsh-expenses': '^0.4.0' },
    manifests: { 'dsh-expenses': expensesManifest() },
    files: {
      'dsh-expenses/sessions.json': { version: 1, sessions: { s1: expenseSession('s1', 100, { title: 'Старая' }), s3: expenseSession('s3', 50) } },
    },
  })
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    // Отправка со старой локальной копией не должна перетереть более новую запись зеркала.
    await pushProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    const mirror = await readJson(join(envA.mirror, 'profile', 'files', 'dsh-expenses__sessions.json'))
    assert.equal(mirror.sessions.s1.title, 'Новая', 'в зеркале осталась более новая запись')
    assert.equal(mirror.sessions.s1.updatedAt, 200)
    assert.deepEqual(Object.keys(mirror.sessions).sort(), ['s1', 's3'], 'истории объединены без дублей')

    // Приём на устройстве со старой копией: новая запись приезжает, локальные дополнения целы.
    envB.config.repoDir = envA.mirror
    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.skipped, false)
    const local = await readJson(join(envB.home, 'dsh-expenses', 'sessions.json'))
    assert.equal(local.sessions.s1.title, 'Новая', 'приём не откатил более новую запись')
    assert.equal(local.sessions.s3.id, 's3', 'локальная запись сохранена')
    const files = await readdir(join(envB.home, 'dsh-expenses'))
    assert.equal(files.some(name => name.includes('.before-sync-')), true, 'перед записью сделан бэкап')
  } finally {
    await cleanup(envA, envB)
  }
})

test('объявленный лимит: словарь сессий и массив пополнений режутся по лимиту', async () => {
  const sessions = {}
  for (let index = 0; index < 5; index += 1) sessions[`s${index}`] = expenseSession(`s${index}`, 100 + index)
  const env = await makeEnv('expenses-limit', {
    dependencies: { 'dsh-expenses': '^0.4.0' },
    manifests: {
      'dsh-expenses': expensesManifest([
        { path: 'dsh-expenses/sessions.json', merge: 'byId', key: 'id', limit: 3 },
        { path: 'dsh-expenses/topups.json', merge: 'byId', key: 'id', limit: 3 },
      ]),
    },
    files: {
      'dsh-expenses/sessions.json': { version: 1, sessions },
      'dsh-expenses/topups.json': [topUp(1000, 'USD', 1), topUp(2000, 'USD', 2), topUp(3000, 'USD', 3), topUp(4000, 'USD', 4)],
    },
  })
  try {
    await pushProfile({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: neutralizerFor(env) })
    const sessionsMirror = await readJson(join(env.mirror, 'profile', 'files', 'dsh-expenses__sessions.json'))
    assert.deepEqual(Object.keys(sessionsMirror.sessions).sort(), ['s2', 's3', 's4'], 'в словаре остались самые свежие по updatedAt')
    const topupsMirror = await readJson(join(env.mirror, 'profile', 'files', 'dsh-expenses__topups.json'))
    assert.deepEqual(topupsMirror.map(item => item.at), [2000, 3000, 4000], 'в массиве пополнений остались самые новые')
  } finally {
    await cleanup(env)
  }
})

test('объявленные пополнения: слияние по id без дублей через зеркало', async () => {
  const envA = await makeEnv('topups-decl-a', {
    dependencies: { 'dsh-expenses': '^0.4.0' },
    manifests: { 'dsh-expenses': expensesManifest() },
    files: {
      'dsh-expenses/topups.json': [topUp(1000, 'USD', 10), topUp(2000, 'USD', 20)],
    },
  })
  const envB = await makeEnv('topups-decl-b', {
    dependencies: { 'dsh-expenses': '^0.4.0' },
    manifests: { 'dsh-expenses': expensesManifest() },
    files: {
      'dsh-expenses/topups.json': [topUp(2000, 'USD', 20), topUp(3000, 'CNY', 100)],
    },
  })
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config.repoDir = envA.mirror
    await pushProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    const mirror = await readJson(join(envA.mirror, 'profile', 'files', 'dsh-expenses__topups.json'))
    assert.deepEqual(mirror.map(item => item.id).sort(), [
      'topup:1000:USD:10',
      'topup:2000:USD:20',
      'topup:3000:CNY:100',
    ], 'одно и то же пополнение не задвоилось')
  } finally {
    await cleanup(envA, envB)
  }
})

test('«Входящие»: settings-объявление синхронизирует настройки, машинные поля целы', async () => {
  const envA = await makeEnv('inbox-decl-a', {
    dependencies: { 'dsh-inbox': '^0.5.0' },
    manifests: { 'dsh-inbox': inboxManifest() },
    files: { 'dsh-inbox/state.json': {} },
  })
  const envB = await makeEnv('inbox-decl-b', {
    dependencies: { 'dsh-inbox': '^0.5.0' },
    manifests: { 'dsh-inbox': inboxManifest() },
    files: { 'dsh-inbox/state.json': {} },
  })
  try {
    await seedInbox(envA.home)
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    const settingsMirror = await readJson(join(envA.mirror, 'profile', 'settings', 'dsh-inbox.json'))
    assert.deepEqual(settingsMirror, { enabled: true, allowedChatIds: ['111'], security: { groupsEnabled: false } })
    assert.equal(existsSync(join(envA.mirror, 'profile', 'inbox-settings.json')), false, 'старая единица не пишется')

    await seedInbox(envB.home, { deviceId: 'device-b-local', offset: 7, allowedChatIds: ['222'], allowedUserIds: ['222'], ownerUserId: '222', botUsername: 'b_bot' })
    envB.config.repoDir = envA.mirror
    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.skipped, false)
    assert.equal(pulled.mode, 'auto')
    const inbox = await readJson(join(envB.home, 'dsh-inbox', 'state.json'))
    assert.deepEqual(inbox.allowedChatIds, ['111'], 'белый список приехал из зеркала')
    assert.deepEqual(inbox.security, { groupsEnabled: false })
    assert.equal(inbox.deviceId, 'device-b-local', 'машинный deviceId не затёрт')
    assert.equal(inbox.offset, 7, 'offset остался локальным')
    assert.equal(inbox.botUsername, 'b_bot', 'поле вне объявления не тронуто')
    assert.equal(Array.isArray(inbox.messages), true, 'локальная история сообщений сохранена')
    assert.equal(inbox.messages.length > 0, true)
  } finally {
    await cleanup(envA, envB)
  }
})

test('старый профиль без объявлений: fallback работает, задача-ядро предупреждает', async () => {
  const env = await makeEnv('owner-fallback', {
    dependencies: { 'dsh-expenses': '^0.4.0', 'dsh-inbox': '^0.5.0' },
    manifests: { 'dsh-expenses': { name: 'dsh-expenses', version: '0.4.23' }, 'dsh-inbox': { name: 'dsh-inbox', version: '0.5.8' } },
    files: {
      'dsh-expenses/sessions.json': { version: 1, sessions: { s1: expenseSession('s1', 100) } },
      'dsh-expenses/topups.json': [topUp(1000, 'USD', 10)],
      'dsh-inbox/state.json': {},
      'storages/schedule.json': { unit: { name: 'schedule', version: 2 }, global: null, tables: { tasks: {} } },
    },
  })
  try {
    const resolved = await resolvePluginSettings(env.profileDir)
    const coverage = legacyFileCoverage(resolved.files, resolved.settingsSpecs)
    assert.deepEqual([...coverage], [], 'объявлений нет — всё на fallback')
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: neutralizerFor(env) })
    assert.equal(snapshot.extras.expenses.found, true)
    assert.equal(snapshot.extras.topups.found, true)
    assert.equal(snapshot.extras.inbox.found, true)
    const text = snapshot.warnings.join(' ')
    assert.match(text, /устаревшим списком/)
    assert.match(text, /история расходов/)
    assert.match(text, /«Входящие»/)

    await pushProfile({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: neutralizerFor(env) })
    assert.equal(existsSync(join(env.mirror, 'profile', 'expenses-sessions.json')), true, 'старый путь истории продолжает работать')
    assert.equal(existsSync(join(env.mirror, 'profile', 'expenses-topups.json')), true)
    assert.equal(existsSync(join(env.mirror, 'profile', 'inbox-settings.json')), true)
  } finally {
    await cleanup(env)
  }
})

test('профиль без установленного dsh-expenses: объявленное зеркало не падает и не пишется', async () => {
  const envA = await makeEnv('owner-missing-a', {
    dependencies: { 'dsh-expenses': '^0.4.0' },
    manifests: { 'dsh-expenses': expensesManifest() },
    files: { 'dsh-expenses/sessions.json': { version: 1, sessions: { s1: expenseSession('s1', 100) } } },
  })
  const envB = await makeEnv('owner-missing-b', {
    dependencies: { 'dsh-plain': '^1.0.0' },
    manifests: { 'dsh-plain': { name: 'dsh-plain', version: '1.0.0' } },
  })
  try {
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config.repoDir = envA.mirror
    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.skipped, false)
    assert.match(pulled.warnings.join(' '), /не объявлен/)
    assert.equal(existsSync(join(envB.home, 'dsh-expenses', 'sessions.json')), false, 'чужой файл не создаётся')
    const snapshot = await readProfileSnapshot({ home: envB.home, config: envB.config, neutralizer: neutralizerFor(envB) })
    assert.deepEqual(snapshot.files.entries, {})
  } finally {
    await cleanup(envA, envB)
  }
})

test('несколько settings-файлов одного плагина: оба читаются и пишутся по своим файлам', async () => {
  // Реальный манифест dsh-expenses объявляет два файла настроек; профиль не
  // должен молча терять один из них.
  const manifest = {
    name: 'dsh-expenses',
    version: '0.4.24',
    dsh: {
      profile: {
        files: [{ path: 'dsh-expenses/sessions.json', merge: 'byId', key: 'id', limit: 500 }],
        settings: [
          { kind: 'file', file: 'dsh-expenses/rates.json', keys: ['base', 'rubPerUsd'] },
          { kind: 'file', file: 'dsh-expenses/budget.json', keys: ['version', 'enabled', 'limits', 'threshold'] },
        ],
      },
    },
  }
  const envA = await makeEnv('multi-settings-a', {
    dependencies: { 'dsh-expenses': '^0.4.0' },
    manifests: { 'dsh-expenses': manifest },
    files: {
      'dsh-expenses/rates.json': { base: 'RUB', rubPerUsd: 80, provider: 'cbr' },
      'dsh-expenses/budget.json': { version: 1, enabled: true, limits: { daily: 5 }, threshold: 0.8 },
      'dsh-expenses/sessions.json': { version: 1, sessions: { s1: expenseSession('s1', 100) } },
    },
  })
  const envB = await makeEnv('multi-settings-b', {
    dependencies: { 'dsh-expenses': '^0.4.0' },
    manifests: { 'dsh-expenses': manifest },
    files: {
      'dsh-expenses/rates.json': { base: 'USD', rubPerUsd: 70, provider: 'local' },
      'dsh-expenses/budget.json': { version: 1, enabled: false, limits: { daily: 1 }, threshold: 0.5, localOnly: 'keep' },
    },
  })
  try {
    const resolved = await resolvePluginSettings(envA.profileDir)
    const spec = resolved.byPlugin.get('dsh-expenses')
    assert.equal(spec.kind, 'file')
    assert.deepEqual(spec.files.map(item => item.file), ['dsh-expenses/rates.json', 'dsh-expenses/budget.json'])

    const snapshot = await readProfileSnapshot({ home: envA.home, config: envA.config, neutralizer: neutralizerFor(envA) })
    assert.deepEqual(snapshot.settings.settings['dsh-expenses'], {
      base: 'RUB',
      rubPerUsd: 80,
      version: 1,
      enabled: true,
      limits: { daily: 5 },
      threshold: 0.8,
    }, 'оба объявленных файла настроек прочитаны')
    assert.equal(snapshot.settings.sources['dsh-expenses'], 'file')
    assert.deepEqual(snapshot.legacyCoverage, ['expenses'], 'файлы данных покрывают legacy-единицу истории')

    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    const mirror = await readJson(join(envA.mirror, 'profile', 'settings', 'dsh-expenses.json'))
    assert.equal(mirror.base, 'RUB')
    assert.equal(mirror.enabled, true)
    assert.equal(mirror.version, 1)

    envB.config.repoDir = envA.mirror
    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envB) })
    assert.equal(pulled.skipped, false)
    const rates = await readJson(join(envB.home, 'dsh-expenses', 'rates.json'))
    assert.deepEqual(rates, { base: 'RUB', rubPerUsd: 80, provider: 'local' }, 'локальный необъявленный ключ rates сохранён')
    const budget = await readJson(join(envB.home, 'dsh-expenses', 'budget.json'))
    assert.deepEqual(budget, { version: 1, enabled: true, limits: { daily: 5 }, threshold: 0.8, localOnly: 'keep' }, 'budget пишется в свой файл, локальный ключ цел')
    const files = await readdir(join(envB.home, 'dsh-expenses'))
    assert.equal(files.filter(name => name.includes('.before-sync-')).length >= 2, true, 'бэкап перед записью каждого файла')
  } finally {
    await cleanup(envA, envB)
  }
})

test('merge byId: словарь записей и лимит работают по ключу id', () => {
  // Словарь «id → запись» сливается по id, более новый updatedAt побеждает.
  const merged = mergeDeclaredFile(
    { version: 1, sessions: { s1: expenseSession('s1', 100, { title: 'Старая' }) } },
    { version: 1, sessions: { s1: expenseSession('s1', 200, { title: 'Новая' }), s2: expenseSession('s2', 300) } },
    { merge: 'byId', key: 'id', limit: 10 },
    'right',
  )
  assert.deepEqual(Object.keys(merged.sessions).sort(), ['s1', 's2'])
  assert.equal(merged.sessions.s1.title, 'Новая')
  // Обратное направление не откатывает новую запись.
  const kept = mergeDeclaredFile(
    { version: 1, sessions: { s1: expenseSession('s1', 200, { title: 'Новая' }) } },
    { version: 1, sessions: { s1: expenseSession('s1', 100, { title: 'Старая' }) } },
    { merge: 'byId', key: 'id', limit: 10 },
    'right',
  )
  assert.equal(kept.sessions.s1.title, 'Новая')

  const capped = capDeclaredValue({ version: 1, sessions: { a: { id: 'a', updatedAt: 1 }, b: { id: 'b', updatedAt: 2 }, c: { id: 'c', updatedAt: 3 } } }, { limit: 2 })
  assert.deepEqual(Object.keys(capped.sessions), ['b', 'c'], 'в словаре остались две самые новые записи')
})

test('план приёма по объявлениям: файлы владельцев в плане, legacy — нет', async () => {
  const envA = await makeEnv('owner-plan-a', {
    dependencies: { 'dsh-expenses': '^0.4.0', 'dsh-inbox': '^0.5.0' },
    manifests: { 'dsh-expenses': expensesManifest(), 'dsh-inbox': inboxManifest() },
    files: {
      'dsh-expenses/sessions.json': { version: 1, sessions: { s1: expenseSession('s1', 100) } },
      'dsh-inbox/state.json': {},
    },
  })
  const envB = await makeEnv('owner-plan-b', {
    dependencies: { 'dsh-expenses': '^0.4.0', 'dsh-inbox': '^0.5.0' },
    manifests: { 'dsh-expenses': expensesManifest(), 'dsh-inbox': inboxManifest() },
    files: { 'dsh-inbox/state.json': {} },
    autoApply: false,
  })
  try {
    await seedExpenses(envA.home, { s1: expenseSession('s1', 100) })
    await seedInbox(envA.home)
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: neutralizerFor(envA) })
    envB.config.repoDir = envA.mirror
    const refreshed = await refreshProfilePlan({ home: envB.home, config: envB.config, neutralizer: neutralizerFor(envB) })
    assert.equal(refreshed.pending, true)
    const plan = await readProfilePlan(envB.home)
    const files = plan.entries.map(entry => entry.file)
    assert.equal(files.includes('profile/files/dsh-expenses__sessions.json'), true, 'объявленный файл истории в плане')
    assert.equal(files.includes('profile/settings/dsh-inbox.json'), true, 'настройки «Входящих» в плане')
    assert.equal(files.includes('profile/expenses-sessions.json'), false, 'старая единица истории не в плане')
    assert.equal(files.includes('profile/inbox-settings.json'), false, 'старая единица «Входящих» не в плане')
    assert.equal(plan.conflicts.length, 0)
    const mirror = await readProfileMirror(envA.mirror, envB.profileDir)
    assert.equal(mirror.files.present, true)
  } finally {
    await cleanup(envA, envB)
  }
})
