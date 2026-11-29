/**
 * История пополнений в профильном слое: зеркало profile/expenses-topups.json,
 * слияние по topUpId (идемпотентно, без дублей), более свежие курсы, лимит,
 * план приёма и применение в ~/.dsh/dsh-expenses/topups.json с бэкапом.
 * Пустая локальная история не должна затирать непустую зеркальную.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultConfig } from '../lib/config.mjs'
import { createNeutralizer } from '../lib/neutralize.mjs'
import {
  PROFILE_BACKUP_SUFFIX,
  PROFILE_TOPUPS_FILE,
  TOPUPS_LIMIT,
  TOPUPS_STORE,
  applyPendingProfile,
  applyTopupsMirror,
  emptyExtras,
  mergeTopUps,
  mirrorHashes,
  needsTopupsMerge,
  normalizeTopUp,
  planProfilePull,
  profileHashes,
  pullProfile,
  pushProfile,
  readLocalTopups,
  readProfileManifest,
  readProfileMirror,
  readProfileSnapshot,
  readProfileStatus,
  readTopupsMirror,
  topUpId,
  writeTopupsMirror,
} from '../lib/profile.mjs'

const PATCH = `- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: light
`

function makeNeutralizer(home) {
  return createNeutralizer({ home: homedir(), dshHome: home })
}

async function makeEnv(prefix, { autoApply = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), `dsh-profile-topups-${prefix}-`))
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'desktop')
  const mirror = join(root, 'mirror')
  await mkdir(profileDir, { recursive: true })
  await mkdir(mirror, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), PATCH)
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'profile', dsh: { profile: { bundles: [] } } }, null, 2))
  const config = { ...defaultConfig(home), backend: 'folder', deviceId: `device-${prefix}`, repoDir: mirror }
  config.profile = { enabled: true, autoApply }
  return { root, home, profileDir, mirror, config }
}

async function seedTopups(home, records) {
  await mkdir(join(home, 'dsh-expenses'), { recursive: true })
  await writeFile(join(home, 'dsh-expenses', 'topups.json'), `${JSON.stringify(records, null, 2)}\n`, 'utf8')
}

function rateSet(rubPerUsd, updatedAt) {
  return { rubPerUsd, rubPerCny: 12.5, cnyPerUsd: 6.6, updatedAt }
}

/** Запись в формате dsh-expenses; rates добавляются, только если переданы. */
function topup(at, amount, currency = 'USD', rates) {
  return { at, currency, amount, ...(rates === undefined ? {} : { rates }) }
}

async function cleanup(...roots) {
  for (const root of roots) await rm(root, { recursive: true, force: true })
}

test('пополнения: константы, детерминированный id, слияние по id без дублей', () => {
  assert.equal(PROFILE_TOPUPS_FILE, 'profile/expenses-topups.json')
  assert.equal(TOPUPS_STORE, join('dsh-expenses', 'topups.json'))
  assert.equal(TOPUPS_LIMIT, 60)

  // Id пересчитывается из at/currency/amount: чужие id и лишние поля не важны.
  const normalized = normalizeTopUp({ id: 'чужой', at: '1000', currency: 'USD', amount: '10', note: 'x' })
  assert.equal(normalized.id, 'topup:1000:USD:10')
  assert.equal(normalized.id, topUpId(1000, 'USD', 10), 'id совпадает с topUpId dsh-expenses')
  assert.deepEqual(normalized, { id: 'topup:1000:USD:10', at: 1000, currency: 'USD', amount: 10 })

  const first = topup(1000, 10, 'USD', rateSet(80, 900))
  const duplicate = topup(1000, 10, 'USD') // то же наблюдение без курсов
  const cny = topup(1000, 10, 'CNY')
  const otherAmount = topup(1000, 20, 'USD')
  const merged = mergeTopUps([[first], [duplicate, cny, otherAmount]], { limit: TOPUPS_LIMIT })
  assert.equal(merged.length, 3, 'USD 10, CNY 10 и USD 20 — разные записи, дубля нет')
  assert.deepEqual(merged.map(record => record.id).sort(), [
    'topup:1000:CNY:10',
    'topup:1000:USD:10',
    'topup:1000:USD:20',
  ])
  assert.equal(merged.find(record => record.id === 'topup:1000:USD:10').rates.rubPerUsd, 80, 'курсы копии сохранены')

  // Непригодные записи отбрасываются, неполный набор курсов не переносится.
  assert.equal(normalizeTopUp(null), undefined)
  assert.equal(normalizeTopUp({ at: 0, currency: 'USD', amount: 1 }), undefined)
  assert.equal(normalizeTopUp({ at: 100, currency: 'U', amount: 1 }), undefined)
  assert.equal(normalizeTopUp({ at: 100, currency: 'USD', amount: -1 }), undefined)
  assert.equal(normalizeTopUp({ at: 100, currency: 'USD', amount: 2, rates: { rubPerUsd: 80 } }).rates, undefined)
})

test('пополнения: свежий rates побеждает, повторное слияние идемпотентно', () => {
  const older = topup(2000, 5, 'USD', rateSet(75, 500))
  const fresher = topup(2000, 5, 'USD', rateSet(90, 900))
  const merged = mergeTopUps([[older], [fresher]], { limit: TOPUPS_LIMIT })
  assert.equal(merged.length, 1)
  assert.equal(merged[0].rates.rubPerUsd, 90, 'более свежие курсы побеждают')

  // Старые курсы, пришедшие последними, свежие не затирают.
  assert.equal(mergeTopUps([[fresher], [older]], { limit: TOPUPS_LIMIT })[0].rates.rubPerUsd, 90)
  // Запись без rates сохранённые курсы не стирает.
  assert.equal(mergeTopUps([merged, [topup(2000, 5, 'USD')]], { limit: TOPUPS_LIMIT })[0].rates.rubPerUsd, 90)

  // Идемпотентность: повтор тех же источников ничего не меняет.
  assert.deepEqual(mergeTopUps([merged, merged], { limit: TOPUPS_LIMIT }), merged)
  assert.deepEqual(mergeTopUps([merged], { limit: TOPUPS_LIMIT }), merged)

  // «Нужно ли принимать»: новые записи и более свежие курсы — да, старые — нет.
  assert.equal(needsTopupsMerge([topup(1, 1)], [topup(1, 1)]), false)
  assert.equal(needsTopupsMerge([], [topup(1, 1)]), true)
  assert.equal(needsTopupsMerge([topup(1, 1, 'USD', rateSet(80, 10))], [topup(1, 1, 'USD', rateSet(90, 20))]), true)
  assert.equal(needsTopupsMerge([topup(1, 1, 'USD', rateSet(80, 10))], [topup(1, 1, 'USD', rateSet(90, 5))]), false)
})

test('пополнения: лимит 60 сохраняет последние по at', () => {
  const records = []
  for (let index = 0; index < TOPUPS_LIMIT + 5; index += 1) records.push(topup(1000 + index, 1, 'USD'))
  const limited = mergeTopUps([records], { limit: TOPUPS_LIMIT })
  assert.equal(limited.length, TOPUPS_LIMIT)
  assert.equal(limited[0].at, 1000 + TOPUPS_LIMIT + 4, 'сверху самое новое пополнение')
  assert.equal(limited.some(record => record.at === 1000), false, 'самое старое отброшено')
  assert.equal(limited.some(record => record.at === 1000 + TOPUPS_LIMIT - 1), true)
  // Явный лимит тоже работает.
  assert.equal(mergeTopUps([records], { limit: 5 }).length, 5)
})

test('пополнения: запись в зеркало, манифест, хеши и статус профиля', async () => {
  const env = await makeEnv('mirror', { autoApply: true })
  try {
    await seedTopups(env.home, [topup(3000, 7, 'USD', rateSet(81, 2950)), topup(2000, 3, 'CNY')])
    const snapshot = await readProfileSnapshot({ home: env.home, config: env.config, neutralizer: makeNeutralizer(env.home) })
    assert.equal(snapshot.extras.topups.found, true)
    assert.equal(snapshot.extras.topups.topups.length, 2)
    assert.deepEqual(emptyExtras().topups, { found: false, file: '', topups: [], warnings: [] })
    assert.equal(typeof profileHashes(snapshot)[PROFILE_TOPUPS_FILE], 'string')

    const pushed = await pushProfile({ home: env.home, config: env.config, repoDir: env.mirror, neutralizer: makeNeutralizer(env.home) })
    assert.equal(pushed.skipped, false)
    assert.equal(pushed.extras.topups, 2)

    const raw = JSON.parse(await readFile(join(env.mirror, PROFILE_TOPUPS_FILE), 'utf8'))
    assert.equal(raw.version, 1)
    assert.equal(Array.isArray(raw.topups), true)
    assert.equal(raw.topups.length, 2)
    assert.equal(raw.topups[0].at, 3000, 'в зеркале новые сверху')

    const mirror = await readProfileMirror(env.mirror)
    assert.equal(mirror.topups.present, true)
    assert.equal(mirror.topups.topups.length, 2)
    assert.equal(mirror.present, true)
    assert.equal(typeof mirrorHashes(mirror)[PROFILE_TOPUPS_FILE], 'string')

    // Манифест описывает новый файл: sha256 и размер совпадают с содержимым.
    const manifest = await readProfileManifest(env.mirror)
    const bytes = await readFile(join(env.mirror, PROFILE_TOPUPS_FILE))
    assert.deepEqual(manifest.files[PROFILE_TOPUPS_FILE], {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    })

    const status = await readProfileStatus({ home: env.home, config: env.config })
    assert.equal(status.extras.topups, 2)
    assert.equal(status.mirror.topups, 2)

    // Запись в зеркало обрезает историю по лимиту.
    const many = []
    for (let index = 0; index < TOPUPS_LIMIT + 3; index += 1) many.push(topup(4000 + index, 1, 'USD'))
    const written = await writeTopupsMirror(env.mirror, many)
    assert.equal(written.written, TOPUPS_LIMIT)
    assert.equal((await readTopupsMirror(env.mirror)).topups.length, TOPUPS_LIMIT)
  } finally {
    await cleanup(env.root)
  }
})

test('пополнения: пустая локальная история не затирает зеркальную', async () => {
  const envA = await makeEnv('keep-a', { autoApply: true })
  const envB = await makeEnv('keep-b', { autoApply: true })
  try {
    await seedTopups(envA.home, [topup(5000, 11, 'USD', rateSet(82, 4900))])
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: makeNeutralizer(envA.home) })
    assert.equal((await readTopupsMirror(envA.mirror)).topups.length, 1)

    // B никогда не пополнял: локального файла нет вовсе.
    assert.equal((await readLocalTopups({ home: envB.home })).found, false)
    envB.config = { ...envB.config, repoDir: envA.mirror }
    const pushed = await pushProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: makeNeutralizer(envB.home) })
    assert.equal(pushed.skipped, false)
    assert.equal(pushed.extras.topups, 1, 'в отчёте отправки — запись из зеркала, не пусто')

    const mirror = await readTopupsMirror(envA.mirror)
    assert.equal(mirror.topups.length, 1, 'зеркальная история сохранена')
    assert.equal(mirror.topups[0].amount, 11)

    // Пустой локальный файл ([]) ведёт себя так же.
    await seedTopups(envB.home, [])
    await pushProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: makeNeutralizer(envB.home) })
    assert.equal((await readTopupsMirror(envA.mirror)).topups.length, 1)
  } finally {
    await cleanup(envA.root, envB.root)
  }
})

test('пополнения: план приёма и применение в topups.json с бэкапом', async () => {
  const envA = await makeEnv('pull-a', { autoApply: true })
  const envB = await makeEnv('pull-b', { autoApply: false })
  try {
    await seedTopups(envA.home, [topup(6000, 5, 'USD', rateSet(80, 5900)), topup(5500, 2, 'CNY')])
    await pushProfile({ home: envA.home, config: envA.config, repoDir: envA.mirror, neutralizer: makeNeutralizer(envA.home) })
    await seedTopups(envB.home, [topup(4000, 9, 'USD')])
    // В жизни у обоих устройств одно зеркало (репозиторий/папка облака).
    envB.config = { ...envB.config, repoDir: envA.mirror }

    const neB = makeNeutralizer(envB.home)
    const plan = await planProfilePull({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neB })
    const entry = plan.entries.find(item => item.file === PROFILE_TOPUPS_FILE)
    assert.ok(entry, 'план содержит пополнения')
    assert.equal(entry.kind, 'topups')
    assert.equal(entry.action, 'apply')
    assert.match(String(entry.reason), /пополнени/)

    const pulled = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neB })
    assert.equal(pulled.pendingPlan, true, 'ручной режим: план ждёт применения')
    assert.equal(pulled.applied, 0)
    const before = JSON.parse(await readFile(join(envB.home, TOPUPS_STORE), 'utf8'))
    assert.equal(before.length, 1, 'до применения локальный файл не тронут')

    const applied = await applyPendingProfile({ home: envB.home, config: envB.config, neutralizer: neB })
    assert.equal(applied.ok, true)
    assert.equal(applied.applied, 1)
    assert.equal(applied.details[0].kind, 'topups')
    assert.equal(applied.details[0].added, 2)
    assert.equal(typeof applied.details[0].backup, 'string', 'перед записью сделан бэкап')

    const local = await readLocalTopups({ home: envB.home })
    assert.equal(local.topups.length, 3, 'объединение: две из зеркала и своя')
    assert.equal(local.topups.some(record => record.id === topUpId(4000, 'USD', 9)), true, 'своя запись сохранена')
    assert.equal(local.topups.some(record => record.id === topUpId(6000, 'USD', 5)), true)
    assert.equal(local.topups.find(record => record.at === 6000).rates.rubPerUsd, 80, 'курсы приехали')

    const files = await readdir(join(envB.home, 'dsh-expenses'))
    assert.equal(files.some(name => name.includes(PROFILE_BACKUP_SUFFIX)), true, 'бэкап topups.json рядом с файлом')

    // Файл в формате dsh-expenses: обычный массив, новые сверху.
    const raw = JSON.parse(await readFile(join(envB.home, TOPUPS_STORE), 'utf8'))
    assert.equal(Array.isArray(raw), true)
    assert.equal(raw[0].at, 6000)

    // План израсходован; повторный приём не требует пополнений заново.
    const again = await pullProfile({ home: envB.home, config: envB.config, repoDir: envA.mirror, neutralizer: neB })
    assert.equal(again.pendingPlan, false)
    assert.equal(again.plan.entries.some(item => item.kind === 'topups' && item.action === 'apply'), false)
  } finally {
    await cleanup(envA.root, envB.root)
  }
})

test('пополнения: повторное применение идемпотентно и не плодит бэкапы', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-profile-topups-apply-'))
  const home = join(root, 'home')
  try {
    await mkdir(home, { recursive: true })
    await seedTopups(home, [topup(1000, 1, 'USD')])
    const remote = [topup(1000, 1, 'USD', rateSet(80, 900)), topup(2000, 2, 'CNY')]

    const first = await applyTopupsMirror({ home, topups: remote })
    assert.equal(first.ok, true)
    assert.equal(first.added, 1)
    assert.equal(first.updated, 1, 'курсы своей записи обновлены')
    assert.equal(typeof first.backup, 'string')

    const second = await applyTopupsMirror({ home, topups: remote })
    assert.equal(second.changed, 0, 'повторное применение ничего не меняет')
    assert.equal(second.backup, undefined, 'лишний бэкап не создаётся')
    const backups = (await readdir(join(home, 'dsh-expenses'))).filter(name => name.includes(PROFILE_BACKUP_SUFFIX))
    assert.equal(backups.length, 1)

    const local = await readLocalTopups({ home })
    assert.equal(local.topups.length, 2)
    assert.equal(local.topups.find(record => record.at === 1000).rates.rubPerUsd, 80)
  } finally {
    await cleanup(root)
  }
})
