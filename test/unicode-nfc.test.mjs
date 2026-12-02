/**
 * macOS P0 S-1 (чек-лист C2/C3): Unicode NFC/NFD.
 *
 * macOS отдаёт имена из файловой системы в NFD, Windows хранит NFC. Без
 * канонизации путь проекта, id сессии и заголовок в NFD не совпадают с теми же
 * значениями в NFC: проект «не находится», ключ проекта другой, lineageKey
 * другой, локальный путь не нейтрализуется и уезжает в зеркало, NFD-каталог
 * на диске не находится по NFC-запросу.
 *
 * Проверяется (без изменения байтов логов и без переименования файлов):
 * - normalizeUnicode: NFD → NFC, защита от не-строк, идемпотентность;
 * - ключи/сравнения путей (projectKey, normalizePath, samePath, normalizePathKey);
 * - id сессий (normalizeSessionId, decodeSegment, encodeSegment);
 * - заголовки и lineage/dedupe (normalizeTitleForIdentity, computeLineageKey,
 *   computeSessionIdentity, identityIndexOf/importDecision), эмодзи;
 * - нейтрализация путей (NFD-путь под NFC-корнем получает токен);
 * - каталоги на диске: NFD-имена находятся по NFC-запросу (localSessionDir,
 *   mirrorLogPath, resolveExistingPath, listLocalSessions/listMirrorSessions,
 *   sessionsOfProject);
 * - профиль: NFD-каталог профиля находится по NFC-дому, NFD/NFC объявления
 *   одного файла — одна запись.
 *
 * Запуск: node --import ./test/setup.mjs --test test/unicode-nfc.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import {
  encodeSegment,
  normalizePath,
  normalizeUnicode,
  projectKey,
  samePath,
} from '../lib/format.mjs'
import { normalizeSessionId } from '../lib/session-modes.mjs'
import {
  computeLineageKey,
  computeSessionIdentity,
  identityIndexOf,
  importDecision,
  normalizeTitleForIdentity,
} from '../lib/catalog.mjs'
import { createNeutralizer, toLocalPath, toPortablePath } from '../lib/neutralize.mjs'
import { decodeSegment, normalizePathKey } from '../lib/owner-rules.mjs'
import { findMatchRule } from '../lib/session-rules.mjs'
import { resolvePluginSettings } from '../lib/profile.mjs'
import {
  LOG_NAME,
  listLocalSessions,
  listMirrorSessions,
  localSessionDir,
  mirrorLogPath,
  sessionsOfProject,
} from '../lib/store.mjs'
import { resolveExistingPath } from '../lib/unicode-fs.mjs'

// --- помощники --------------------------------------------------------------

const nfc = value => String(value).normalize('NFC')
const nfd = value => String(value).normalize('NFD')

// «й» раскладывается на «и» + U+0306, «ü» — на «u» + U+0308: это и есть NFD.
const CYR_NFC = 'Проект-й'
const CYR_NFD = nfd(CYR_NFC)
const UMLAUT_NFC = 'Über-Проект'
const UMLAUT_NFD = nfd(UMLAUT_NFC)

/** Старый алгоритм projectKey (до NFC): «хост» на macOS пишет NFD-каталоги. */
function rawProjectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/** Старый алгоритм encodeSegment (до NFC): каталог сессии с NFD-id. */
function rawEncodeSegment(raw) {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

function makeLog({ id, cwd, createdAt = 1_700_000_000_000, title }) {
  const frames = [frame({ type: 'session', version: 4, id, createdAt, cwd, isSeeded: false, delegationDepth: 0 })]
  if (typeof title === 'string' && title !== '') {
    frames.push(frame({ type: 'session/title', seq: 0, time: createdAt + 1, data: { title } }))
    frames.push(frame({ type: 'user/message', seq: 1, time: createdAt + 2, data: { content: [{ type: 'text', text: title }] } }))
  }
  return Buffer.concat(frames)
}

async function withTemp(name, run) {
  const root = await mkdtemp(join(tmpdir(), `dsh-nfc-${name}-`))
  try {
    return await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

// --- 1. normalizeUnicode ----------------------------------------------------

test('normalizeUnicode: NFD → NFC, не-строки не ломают нормализацию', () => {
  assert.equal(normalizeUnicode(CYR_NFD), CYR_NFC)
  assert.equal(normalizeUnicode(UMLAUT_NFD), UMLAUT_NFC)
  assert.equal(normalizeUnicode(CYR_NFC), CYR_NFC, 'уже NFC не меняется')

  // Идемпотентность: повторная нормализация не портит строку.
  assert.equal(normalizeUnicode(normalizeUnicode(CYR_NFD)), CYR_NFC)

  // Защита от не-строк: пустая строка, а не падение и не «undefined».
  for (const value of [undefined, null, 0, 42, true, { a: 1 }, [1], Symbol('s')]) {
    assert.equal(normalizeUnicode(value), '', `не-строка ${String(value)} → ''`)
  }

  // Эмодзи (суррогатные пары) не ломаются.
  assert.equal(normalizeUnicode(`${nfd('й')} 🙂🚀`), 'й 🙂🚀')
})

// --- 2. пути и ключи проектов ----------------------------------------------

test('projectKey: NFD-cwd и NFC-cwd дают один ключ проекта (круг Windows → macOS → Windows)', () => {
  const nfcKey = projectKey(`E:/posix/${CYR_NFC}`)
  assert.equal(projectKey(`E:/posix/${CYR_NFD}`), nfcKey, 'NFD-путь на macOS даёт тот же ключ')
  assert.equal(projectKey(`E:/posix/${UMLAUT_NFD}`), projectKey(`E:/posix/${UMLAUT_NFC}`))
  // Ключ остаётся путём-безопасным и разборчивым, как в формате DSH.
  assert.match(nfcKey, /^--E-posix-/)
  assert.equal(projectKey('E:/posix/Проект'), projectKey('E:\\posix\\Проект'), 'разделители дают один ключ')
  assert.throws(() => projectKey(''), /cannot encode an empty project path/)
})

test('normalizePath/samePath: NFD и NFC — один путь, E:/posix и локальные пути', () => {
  const nfcPath = `E:/posix/${CYR_NFC}`
  const nfdPath = `E:/posix/${CYR_NFD}`
  assert.equal(normalizePath(nfdPath), normalizePath(nfcPath))
  assert.equal(samePath(nfdPath, nfcPath), true)

  if (process.platform === 'win32') {
    // Windows: путь диска сравнивается без учёта регистра и с любыми слэшами.
    assert.equal(samePath(nfdPath, `e:\\posix\\${CYR_NFC}`), true)
    assert.equal(samePath('E:/posix/Проект', 'e:\\posix\\проект'), true)
  } else {
    // POSIX: регистр значим, но Unicode-эквивалентность работает.
    assert.equal(samePath(`/Users/${CYR_NFD}/dev`, `/Users/${CYR_NFC}/dev`), true)
    assert.equal(samePath(`/Users/${CYR_NFC}/dev`, `/users/${CYR_NFC}/dev`), false)
  }
  assert.equal(normalizePath(`E:/posix/${CYR_NFD}/`), normalizePath(`E:/posix/${CYR_NFC}`), 'хвостовой слэш не мешает')
})

test('normalizePathKey (owner-rules): Windows-регистр и NFD — один ключ', () => {
  assert.equal(normalizePathKey(`C:\\Users\\${CYR_NFD}\\Проект`), normalizePathKey(`c:\\users\\${CYR_NFC}\\проект`))
  assert.equal(normalizePathKey(`/Users/${CYR_NFD}/dev`), normalizePathKey(`/Users/${CYR_NFC}/dev`))
  assert.equal(normalizePathKey(`  C:\\Users\\${CYR_NFD}  `), normalizePathKey(`C:\\Users\\${CYR_NFC}`))
  assert.equal(normalizePathKey(''), '')
})

// --- 3. идентификаторы сессий ----------------------------------------------

test('session id: NFD-id и NFC-id — один id; decodeSegment канонизирует', () => {
  const idNfc = `session-тест-${CYR_NFC}`
  const idNfd = nfd(idNfc)
  assert.notEqual(idNfd, idNfc)
  assert.equal(normalizeSessionId(idNfd), normalizeSessionId(idNfc))
  assert.equal(normalizeSessionId(idNfd), idNfc)
  assert.equal(normalizeSessionId('abc'), 'session-abc', 'префикс добавляется как раньше')
  assert.equal(normalizeSessionId(''), '')

  // encodeSegment пишет канонический NFC-сегмент; декодирование — тоже NFC.
  const segment = encodeSegment(idNfd)
  assert.equal(segment, encodeSegment(idNfc))
  assert.equal(decodeSegment(segment), idNfc)
  assert.equal(normalizeSessionId(decodeSegment(segment)), normalizeSessionId(idNfd))
  // Сегмент, записанный старым кодом из NFD-id (macOS), тоже читается как NFC-id.
  assert.equal(normalizeSessionId(decodeSegment(rawEncodeSegment(idNfd))), normalizeSessionId(idNfc))
})

// --- 4. заголовки, lineage, дедупликация -----------------------------------

test('заголовок: NFD и NFC — одна линия (lineageKey), дубль находится', () => {
  const createdAt = 1_700_000_000_000
  assert.equal(normalizeTitleForIdentity(CYR_NFD), normalizeTitleForIdentity(CYR_NFC))
  assert.equal(normalizeTitleForIdentity(UMLAUT_NFD), normalizeTitleForIdentity(UMLAUT_NFC))

  const keyNfc = computeLineageKey({ createdAt, title: CYR_NFC, cwd: `E:/posix/${CYR_NFC}` })
  const keyNfd = computeLineageKey({ createdAt, title: CYR_NFD, cwd: `E:/posix/${CYR_NFD}` })
  assert.equal(keyNfd, keyNfc, 'NFD-заголовок и NFD-путь дают тот же lineageKey')

  // Разные названия по-прежнему различаются — канонизация не склеивает лишнее.
  assert.notEqual(computeLineageKey({ createdAt, title: CYR_NFC }), computeLineageKey({ createdAt, title: `${CYR_NFC} 2` }))

  // Дедупликация: индекс с NFC-линией видит копию с NFD-заголовком.
  const index = identityIndexOf([{ id: 'session-a', lineageKey: keyNfc, contentHash: '' }])
  const decision = importDecision({ index, identity: { id: 'session-b', lineageKey: keyNfd, contentHash: '' } })
  assert.equal(decision.action, 'skip')
  assert.equal(decision.reason, 'duplicate')
  assert.equal(decision.duplicateId, 'session-a')
  assert.equal(decision.match, 'lineageKey')
})

test('эмодзи и умляуты в заголовке: lineageKey и contentHash совпадают (C3)', () => {
  const titleNfc = `Отчёт 🙂 ${UMLAUT_NFC}`
  const titleNfd = `Отчёт 🙂 ${UMLAUT_NFD}`
  const createdAt = 1_700_000_000_000
  assert.equal(computeLineageKey({ createdAt, title: titleNfd }), computeLineageKey({ createdAt, title: titleNfc }))

  // Два лога одной сессии: NFC-копия (Windows) и NFD-копия (macOS).
  // Хвост событий байт-в-байт один и тот же — отличаются только путь в
  // заголовке и форма Unicode в названии.
  const logNfc = makeLog({ id: 'session-nfc', cwd: `/Users/${UMLAUT_NFC}/dev`, createdAt, title: titleNfc })
  const logNfd = makeLog({ id: 'session-nfd', cwd: `/Users/${UMLAUT_NFD}/dev`, createdAt, title: titleNfc })
  const identityNfc = computeSessionIdentity({ bytes: logNfc, projectId: 'dev' })
  const identityNfd = computeSessionIdentity({ bytes: logNfd, projectId: 'dev' })
  assert.equal(identityNfd.lineageKey, identityNfc.lineageKey, 'NFD-путь не создаёт новую линию')
  assert.equal(identityNfd.contentHash, identityNfc.contentHash, 'contentHash копий не зависит от NFD/NFC в заголовке')

  // Название из NFD-события (macOS) и NFC-события (Windows) — та же линия.
  const titleLogNfd = makeLog({ id: 'session-t-nfd', cwd: '/dev', createdAt, title: titleNfd })
  const titleLogNfc = makeLog({ id: 'session-t-nfc', cwd: '/dev', createdAt, title: titleNfc })
  const titleIdentityNfd = computeSessionIdentity({ bytes: titleLogNfd, projectId: 'dev' })
  const titleIdentityNfc = computeSessionIdentity({ bytes: titleLogNfc, projectId: 'dev' })
  assert.equal(titleIdentityNfd.title, titleNfd, 'название в sidecar сохраняется как есть')
  assert.equal(titleIdentityNfd.lineageKey, titleIdentityNfc.lineageKey, 'NFD-заголовок не создаёт новую линию')
})

test('правило по префиксу названия: NFD-заголовок совпадает с NFC-префиксом', () => {
  const prefixNfd = nfd(`Деплой-${CYR_NFC}`)
  const rules = { matches: [{ titlePrefix: prefixNfd, protect: true }] }
  // Заголовок сессии с macOS (NFD) и правило (NFC) — одно правило.
  const fromNfdTitle = findMatchRule(rules, { session: { title: nfd(`${nfd(`Деплой-${CYR_NFC}`)} — задача`) } })
  const fromNfcTitle = findMatchRule({ matches: [{ titlePrefix: nfc(prefixNfd), protect: true }] }, {
    session: { title: `Деплой-${CYR_NFC} — задача` },
  })
  assert.ok(fromNfdTitle !== undefined && fromNfcTitle !== undefined)
  assert.equal(fromNfdTitle.protect, true)
  assert.equal(fromNfcTitle.protect, true)
  // Правило по другому префиксу не срабатывает: NFC не склеивает разный текст.
  assert.equal(findMatchRule(rules, { session: { title: 'Отчёт за март' } }), undefined)
})

// --- 5. нейтрализация путей -------------------------------------------------
test('нейтрализация: NFD-путь под NFC-домом получает токен, а не уезжает в зеркало', () => {
  const homeNfc = `C:/Users/Андрей-${UMLAUT_NFC}`
  const dshNfc = `${homeNfc}/.dsh`
  // На macOS каталог приходит из FS в NFD, а настройки/зеркало — в NFC.
  const homeNfd = nfd(homeNfc)
  const dshNfd = nfd(dshNfc)
  const neutralizer = createNeutralizer({ home: homeNfc, dshHome: dshNfc })

  assert.equal(neutralizer.neutralizeText(`${dshNfd}/sessions/x`), '${DSH_HOME}/sessions/x')
  assert.equal(neutralizer.neutralizeText(`${homeNfd}/Проект-й/файл.txt`), '${HOME}/Проект-й/файл.txt')
  assert.equal(neutralizer.neutralizePath(`${homeNfd}/Проект-й`), '${HOME}/Проект-й')
  // Нейтрализованный путь канонический (NFC): зеркало одинаково на обеих ОС.
  assert.equal(toPortablePath(`${homeNfd}/Проект-й`), toPortablePath(nfc(`${homeNfd}/Проект-й`)))

  // Обратная подстановка локального пути тоже в NFC и читается одинаково.
  const localized = neutralizer.localizePath('${HOME}/Проект-й/файл.txt')
  assert.equal(toPortablePath(localized), toPortablePath(`${homeNfc}/Проект-й/файл.txt`))
  assert.equal(neutralizer.localizeText('путь: ${HOME}/x'), `путь: ${toLocalPath(homeNfc)}/x`)

  // Пользовательский текст не портится: меняется только Unicode-форма.
  assert.equal(neutralizer.neutralizeText(`Привет, ${UMLAUT_NFD}!`), `Привет, ${UMLAUT_NFC}!`)
})

// --- 6. NFD-каталоги на диске находятся по NFC-запросу ----------------------

test('локальный стор: NFD-имена на диске находятся по NFC-запросу', async () => {
  await withTemp('local', async (root) => {
    const home = join(root, 'home')
    const cwdNfd = nfd(join(root, CYR_NFD)) // «macOS» создал каталог проекта в NFD
    const cwdNfc = nfc(cwdNfd)
    const idNfc = `session-${CYR_NFC}`
    const idNfd = nfd(idNfc)

    await mkdir(cwdNfd, { recursive: true })
    // Каталог сессии записан старым кодом из NFD-пути и NFD-id (имена на диске
    // не переименовываем — плагин должен найти их NFC-запросом).
    const bucket = join(home, 'sessions', rawProjectKey(cwdNfd))
    const sessionDir = join(bucket, rawEncodeSegment(idNfd))
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, LOG_NAME), makeLog({ id: idNfd, cwd: cwdNfd }))

    const sessions = await listLocalSessions(home)
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].id, idNfc, 'id сессии из NFD-заголовка канонизирован')

    // Проект ищется по NFC-пути, хотя в заголовке NFD.
    assert.equal(sessionsOfProject(sessions, cwdNfc).length, 1)
    assert.equal(sessionsOfProject(sessions, nfc(cwdNfd)).length, 1)

    // Каталог сессии: NFC-запрос находит существующий NFD-каталог.
    const resolved = localSessionDir(home, cwdNfc, idNfc)
    assert.equal(resolved, sessionDir, 'localSessionDir вернул реальный NFD-каталог')
    // Старый NFD-каталог не переименован и не продублирован.
    assert.equal((await listLocalSessions(home)).length, 1)
  })
})

test('зеркало: NFD-каталог сессии находится по NFC-id', async () => {
  await withTemp('mirror', async (root) => {
    const repoDir = join(root, 'repo')
    const projectId = 'dev'
    const idNfc = `session-${CYR_NFC}`
    const idNfd = nfd(idNfc)
    const dir = join(repoDir, 'sessions', projectId, rawEncodeSegment(idNfd))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, LOG_NAME), makeLog({ id: idNfd, cwd: `/Users/${CYR_NFD}/dev` }))

    assert.equal(mirrorLogPath(repoDir, projectId, idNfc), join(dir, LOG_NAME), 'mirrorLogPath нашёл NFD-каталог')
    assert.equal(resolveExistingPath(join(repoDir, 'sessions', projectId, encodeSegment(idNfc))), dir)

    // Список зеркала: id из NFD-заголовка канонизирован, NFD-каталог прочитан.
    const listed = await listMirrorSessions(repoDir, projectId, { bytes: false })
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, idNfc)
    assert.equal(listed[0].cwd, `/Users/${CYR_NFD}/dev`, 'cwd остаётся как в логе (байты не меняем)')
  })
})

test('resolveExistingPath: точное совпадение не трогается, NFD — находится', async () => {
  await withTemp('resolver', async (root) => {
    const exact = join(root, 'exact')
    await mkdir(exact, { recursive: true })
    assert.equal(resolveExistingPath(exact), exact)

    const dirNfd = join(root, CYR_NFD)
    await mkdir(dirNfd, { recursive: true })
    // APFS/HFS+ могут вернуть имя в другой нормализации — сравниваем в NFC.
    assert.equal(nfc(resolveExistingPath(join(root, CYR_NFC))), nfc(dirNfd))
    // Вложенный путь: каждый сегмент разрешается отдельно.
    const deepNfd = join(dirNfd, UMLAUT_NFD)
    await mkdir(deepNfd, { recursive: true })
    assert.equal(nfc(resolveExistingPath(join(root, CYR_NFC, UMLAUT_NFC))), nfc(deepNfd))

    // Несуществующий путь возвращается как есть (для записи нового каталога).
    const missing = join(root, 'нет-такого')
    assert.equal(resolveExistingPath(missing), missing)
    assert.equal(resolveExistingPath(''), '')
    assert.equal(resolveExistingPath(undefined), undefined)
  })
})

// --- 7. профиль -------------------------------------------------------------

test('профиль: NFD-каталог профиля находится по NFC-дому (isInside)', async () => {
  await withTemp('profile-root', async (root) => {
    const homeNfd = nfd(join(root, `Дом-${CYR_NFC}`))
    const homeNfc = nfc(homeNfd)
    const profileDirNfd = join(homeNfd, 'profiles', 'desktop')
    await mkdir(profileDirNfd, { recursive: true })

    const { resolveProfileDir } = await import('../lib/profile.mjs')
    // DSH_HOME пришёл в NFC (настройки), каталог на диске — NFD (FS macOS).
    const fromEnv = resolveProfileDir(homeNfc, {}, { DSH_PROFILE_DIR: nfc(profileDirNfd) })
    assert.equal(nfc(fromEnv), nfc(profileDirNfd), 'каталог профиля найден по NFC-пути')
    assert.equal(nfc(resolveProfileDir(homeNfc, {}, { DSH_PROFILE_DIR: nfc(profileDirNfd) })), nfc(profileDirNfd))
  })
})

test('профиль: объявления NFD/NFC одного файла — одна запись (sameRelativePath)', async () => {
  await withTemp('profile-files', async (root) => {
    const home = join(root, 'home')
    const profileDir = join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'cordis.patch.yml'), '')
    await writeFile(join(profileDir, 'package.json'), `${JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'dsh-demo': '^1.0.0' },
      dsh: { profile: { bundles: [] } },
    }, null, 2)}\n`, 'utf8')
    const pluginDir = join(profileDir, 'node_modules', 'dsh-demo')
    await mkdir(pluginDir, { recursive: true })
    await writeFile(join(pluginDir, 'package.json'), `${JSON.stringify({
      name: 'dsh-demo',
      version: '1.0.0',
      dsh: {
        profile: {
          settings: [{ kind: 'file', file: `dsh-demo/${CYR_NFD}.json`, keys: ['value'] }],
          files: [{ path: `dsh-demo/${CYR_NFC}.json`, merge: 'replace' }],
        },
      },
    }, null, 2)}\n`, 'utf8')

    const resolved = await resolvePluginSettings(profileDir)
    // Файл объявлен через dsh.profile.files — старая запись настроек не дублируется.
    assert.deepEqual(resolved.skippedSettings, [{ plugin: 'dsh-demo', file: `dsh-demo/${CYR_NFD}.json` }])
  })
})
