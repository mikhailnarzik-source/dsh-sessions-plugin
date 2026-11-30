/**
 * Автосинхронизация: разовая миграция старых конфигов к `autoSync.version = 2`.
 *
 * Старые файлы `dsh-sync.json` писались до автоматического режима:
 * `enabled: true`, но `pullOnStart: false` и `pushOnChange: false` — то есть
 * синхронизация сама не запускалась. `loadConfig` должен один раз переписать
 * такой файл (с бэкапом), а второй и последующие вызовы — не трогать его.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { tmpdir, platform } from 'node:os'
import { join } from 'node:path'

import { AUTO_SYNC_VERSION, CONFIG_FILE, defaultConfig, loadConfig, migrateAutoSync } from '../lib/config.mjs'

const HOME = join(tmpdir(), 'dsh-sync-autosync-home')

/** Старый конфиг: режим формально включён, но автоматических действий нет. */
function legacyConfig(autoSync = {
  enabled: true,
  pullOnStart: false,
  pushOnChange: false,
  pushMinIntervalMinutes: 7,
  pullIntervalMinutes: 20,
}) {
  return {
    version: 1,
    deviceId: 'device-old',
    backend: 'git',
    repoDir: join(HOME, 'dsh-sync', 'repo'),
    remote: 'https://github.com/user/dsh-sessions.git',
    branch: 'main',
    attachments: false,
    projects: { harness: { path: join(HOME, 'work'), title: 'harness' } },
    autoSync,
  }
}

function legacyText(config = legacyConfig()) {
  return `${JSON.stringify(config, null, 2)}\n`
}

async function tempHome(prefix = 'dsh-autosync-') {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const home = join(root, 'home')
  await mkdir(home, { recursive: true })
  return { root, home, path: join(home, CONFIG_FILE) }
}

async function backupNames(home) {
  const entries = await readdir(home)
  return entries.filter(name => name.startsWith(`${CONFIG_FILE}.before-autosync-v2-`))
}

async function tmpNames(home) {
  const entries = await readdir(home)
  return entries.filter(name => name.includes('.tmp'))
}

test('A1: AUTO_SYNC_VERSION = 2, новый defaultConfig уже с версией 2', () => {
  assert.equal(AUTO_SYNC_VERSION, 2)
  const auto = defaultConfig(join(tmpdir(), 'dsh-default')).autoSync
  assert.equal(auto.version, 2)
  assert.equal(auto.enabled, true)
  assert.equal(auto.pullOnStart, true)
  assert.equal(auto.pushOnChange, true)
  assert.equal(auto.pushMinIntervalMinutes, 5)
  assert.equal(auto.pullIntervalMinutes, 15)
})

test('A2: legacy false/false → enabled, pullOnStart, pushOnChange true, интервалы сохранены', () => {
  const legacy = legacyConfig()
  const { config, changed } = migrateAutoSync(legacy)

  assert.equal(changed, true)
  assert.equal(config.autoSync.version, 2)
  assert.equal(config.autoSync.enabled, true)
  assert.equal(config.autoSync.pullOnStart, true)
  assert.equal(config.autoSync.pushOnChange, true)
  assert.equal(config.autoSync.pushMinIntervalMinutes, 7, 'пользовательский интервал отправки сохранён')
  assert.equal(config.autoSync.pullIntervalMinutes, 20, 'пользовательский интервал приёма сохранён')
  // Остальные поля конфига не потеряны.
  assert.equal(config.deviceId, 'device-old')
  assert.equal(config.remote, legacy.remote)
  assert.deepEqual(config.projects, legacy.projects)
  // Чистая функция: входной объект не меняется.
  assert.equal(legacy.autoSync.pushOnChange, false, 'вход не мутирован')
  assert.equal(legacy.autoSync.version, undefined)
  assert.notEqual(config, legacy)
  assert.notEqual(config.autoSync, legacy.autoSync)
})

test('A3: legacy без интервалов получает дефолты 5/15', () => {
  const { config, changed } = migrateAutoSync(legacyConfig({ enabled: true, pullOnStart: false, pushOnChange: false }))
  assert.equal(changed, true)
  assert.equal(config.autoSync.pushMinIntervalMinutes, 5)
  assert.equal(config.autoSync.pullIntervalMinutes, 15)
})

test('A4: version 2 не трогается — явный pushOnChange:false и enabled:false уважаются', () => {
  const legacy = legacyConfig({
    version: 2,
    enabled: false,
    pullOnStart: false,
    pushOnChange: false,
    pushMinIntervalMinutes: 3,
    pullIntervalMinutes: 9,
  })
  const { config, changed } = migrateAutoSync(legacy)
  assert.equal(changed, false, 'идемпотентно: второй раз ничего не меняется')
  assert.equal(config, legacy, 'тот же объект, без копии')
  assert.equal(config.autoSync.enabled, false, 'пользователь выключил — уважаем')
  assert.equal(config.autoSync.pushOnChange, false)
  assert.equal(config.autoSync.pullOnStart, false)
  assert.equal(config.autoSync.pushMinIntervalMinutes, 3)
  assert.equal(config.autoSync.pullIntervalMinutes, 9)
})

test('A5: нет autoSync → создаётся из дефолтов с version 2', () => {
  const bare = { version: 1, deviceId: 'device-bare', projects: {} }
  const { config, changed } = migrateAutoSync(bare)
  assert.equal(changed, true)
  assert.equal(config.autoSync.version, 2)
  assert.equal(config.autoSync.enabled, true)
  assert.equal(config.autoSync.pullOnStart, true)
  assert.equal(config.autoSync.pushOnChange, true)
  assert.equal(config.autoSync.pushMinIntervalMinutes, 5)
  assert.equal(config.autoSync.pullIntervalMinutes, 15)
  assert.equal(bare.autoSync, undefined, 'вход не мутирован')
  // Испорченное значение autoSync тоже считается отсутствующим.
  assert.equal(migrateAutoSync({ autoSync: 'нет' }).config.autoSync.version, 2)
  assert.equal(migrateAutoSync(undefined).config.autoSync.version, 2)
})

test('A11: legacy с явным enabled:false остаётся выключенным (предохранитель)', () => {
  const result = migrateAutoSync({
    autoSync: { enabled: false, pullOnStart: false, pushOnChange: false },
  })
  assert.equal(result.changed, true)
  assert.equal(result.config.autoSync.version, AUTO_SYNC_VERSION)
  assert.equal(result.config.autoSync.enabled, false, 'явное выключение не перетирается')
  assert.equal(result.config.autoSync.pullOnStart, false, 'при выключенной автосинхронизации приём не включается')
  assert.equal(result.config.autoSync.pushOnChange, false, 'при выключенной автосинхронизации отправка не включается')
})

test('A6: loadConfig на legacy-файле — перезапись, бэкап, UTF-8 без BOM, pretty JSON', async () => {
  const { root, home, path } = await tempHome()
  try {
    const original = legacyText()
    await writeFile(path, original, 'utf8')

    const loaded = await loadConfig(home)
    assert.equal(loaded.autoSync.version, 2)
    assert.equal(loaded.autoSync.enabled, true)
    assert.equal(loaded.autoSync.pullOnStart, true)
    assert.equal(loaded.autoSync.pushOnChange, true)
    assert.equal(loaded.autoSync.pushMinIntervalMinutes, 7)
    assert.equal(loaded.autoSync.pullIntervalMinutes, 20)
    assert.equal(loaded.deviceId, 'device-old', 'остальные поля сохранились')

    // Бэкап рядом, содержимое — побайтно прежний файл.
    const backups = await backupNames(home)
    assert.equal(backups.length, 1, 'один бэкап на миграцию')
    assert.match(backups[0], /^dsh-sync\.json\.before-autosync-v2-[\w-]+Z?$/)
    const backupBytes = await readFile(join(home, backups[0]))
    assert.deepEqual(backupBytes, Buffer.from(original, 'utf8'), 'бэкап — точная копия legacy-файла')

    // Новый файл: UTF-8 без BOM, pretty JSON 2 пробела, перевод строки в конце.
    const bytes = await readFile(path)
    assert.notEqual(bytes[0], 0xef, 'нет BOM')
    const text = bytes.toString('utf8')
    assert.ok(text.endsWith('\n'), 'файл заканчивается переводом строки')
    assert.equal(text, `${JSON.stringify(JSON.parse(text), null, 2)}\n`, 'pretty JSON 2 пробела')
    assert.match(text, /^ {2}"version": 1,$/m, 'отступ 2 пробела')
    assert.doesNotMatch(text, /\t/, 'без табов')
    assert.equal(JSON.parse(text).autoSync.version, 2)
    assert.deepEqual(await tmpNames(home), [], 'временные файлы не остались')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('A7: повторный loadConfig не пишет файл, не делает бэкап и не меняет mtime', async () => {
  const { root, home, path } = await tempHome()
  try {
    await writeFile(path, legacyText(), 'utf8')
    const first = await loadConfig(home)
    const firstStat = await stat(path)
    const firstText = await readFile(path, 'utf8')

    await sleep(40)
    const second = await loadConfig(home)
    const secondStat = await stat(path)

    assert.equal(second.autoSync.version, 2)
    assert.deepEqual(second.autoSync, first.autoSync, 'та же миграция, без дрейфа')
    assert.equal(secondStat.mtimeMs, firstStat.mtimeMs, 'mtime не изменился — файл не перезаписан')
    assert.equal(await readFile(path, 'utf8'), firstText, 'содержимое прежнее')
    assert.equal((await backupNames(home)).length, 1, 'второй бэкап не создан')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('A8: файл уже version 2 — loadConfig ничего не пишет и бэкап не делает', async () => {
  const { root, home, path } = await tempHome()
  try {
    const migrated = legacyConfig({ version: 2, enabled: false, pullOnStart: false, pushOnChange: false })
    await writeFile(path, legacyText(migrated), 'utf8')
    const before = await stat(path)

    await sleep(40)
    const loaded = await loadConfig(home)
    const after = await stat(path)

    assert.equal(loaded.autoSync.version, 2)
    assert.equal(loaded.autoSync.pushOnChange, false, 'пользовательский отказ уважается')
    assert.equal(loaded.autoSync.enabled, false)
    assert.equal(after.mtimeMs, before.mtimeMs, 'файл не перезаписан')
    assert.deepEqual(await backupNames(home), [], 'бэкапа нет — миграция не нужна')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('A9: битый и BOM-конфиг — не падение; битый файл не перезаписывается', async () => {
  const { root, home, path } = await tempHome()
  try {
    await writeFile(path, '{ это не json', 'utf8')
    const broken = await loadConfig(home)
    assert.equal(broken.autoSync.version, 2, 'битый JSON → дефолт, а не исключение')
    assert.equal(broken.autoSync.pullOnStart, true)
    assert.match(broken.deviceId, /^device-/)
    assert.equal(await readFile(path, 'utf8'), '{ это не json', 'битый файл не тронут')
  } finally {
    await rm(root, { recursive: true, force: true })
  }

  const bom = await tempHome('dsh-autosync-bom-')
  try {
    // Старый конфиг с BOM (например, сохранён редактором) — читается и мигрирует.
    const original = legacyText()
    await writeFile(bom.path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(original, 'utf8')]))
    const loaded = await loadConfig(bom.home)
    assert.equal(loaded.autoSync.version, 2)
    const bytes = await readFile(bom.path)
    assert.notEqual(bytes[0], 0xef, 'после перезаписи BOM нет')
    assert.equal(JSON.parse(bytes.toString('utf8')).autoSync.pullOnStart, true)
  } finally {
    await rm(bom.root, { recursive: true, force: true })
  }
})

test('A10: конфиг недоступен — мигрированный config возвращается без падения', async () => {
  // Недоступный домашний каталог: путь лежит «внутри» обычного файла.
  const root = await mkdtemp(join(tmpdir(), 'dsh-autosync-blocked-'))
  try {
    const blocker = join(root, 'blocked')
    await writeFile(blocker, 'не каталог', 'utf8')
    const home = join(blocker, 'home')
    const config = await loadConfig(home)
    assert.equal(config.autoSync.version, 2, 'дефолт вместо падения')
    assert.equal(config.autoSync.pushOnChange, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }

  // Файл настроек только для чтения: миграция в памяти, без исключения.
  const ro = await tempHome('dsh-autosync-ro-')
  try {
    await writeFile(ro.path, legacyText(), 'utf8')
    try {
      if (platform() === 'win32') await chmod(ro.path, 0o444)
      else await chmod(ro.home, 0o500)
      const loaded = await loadConfig(ro.home)
      assert.equal(loaded.autoSync.version, 2)
      assert.equal(loaded.autoSync.enabled, true)
      assert.equal(loaded.autoSync.pullOnStart, true)
      assert.equal(loaded.autoSync.pushOnChange, true)
    } finally {
      if (platform() === 'win32') await chmod(ro.path, 0o666).catch(() => {})
      else await chmod(ro.home, 0o700).catch(() => {})
    }
  } finally {
    await rm(ro.root, { recursive: true, force: true })
  }
})
