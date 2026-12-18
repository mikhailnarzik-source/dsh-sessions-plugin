/**
 * Автослияние метаданных сессий: название как LWW-регистр.
 *
 * Каждое устройство пишет только свой журнал `meta/<device>.json`, поэтому
 * переименования на двух устройствах не конфликтуют в git (разные файлы).
 * Слияние — по штампу (counter, at, by): counter — Lamport-часы, at — время
 * для человека, by — детерминированный tie-break. Одинаковые часы у двух
 * устройств разрешаются одинаково на всех машинах.
 *
 * Закрепление и архив DSH уже переносятся LWW-журналом workspace-global.json
 * (lib/workspace-globals.mjs); здесь их нет. Тегов в DSH 0.3.x нет — поле не
 * выдумываем. Транскрипты по-прежнему не сливаются: меняется только title.
 *
 * Локальный `dsh-sync/session-meta-state.json` — база этого устройства:
 * appliedTitles хранит название и штамп, которые устройство уже знает (после
 * публикации или применения), чтобы отличить своё переименование от чужого.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { listLocalSessions } from './store.mjs'
import { titleOfLog } from './titles.mjs'

export const SESSION_META_DIR = 'meta'
export const SESSION_META_STATE_FILE = join('dsh-sync', 'session-meta-state.json')
export const SESSION_META_VERSION = 1
const TITLE_LIMIT = 160

function cleanTitle(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, TITLE_LIMIT) : ''
}

/** Безопасное имя файла журнала: произвольный deviceId не должен давать путь. */
export function sessionMetaFileKey(deviceId) {
  const raw = String(deviceId ?? '').trim()
  if (/^[A-Za-z0-9._-]{1,80}$/.test(raw) && raw !== '.' && raw !== '..') return raw
  return `device-${createHash('sha256').update(raw === '' ? 'unknown' : raw).digest('hex').slice(0, 16)}`
}

function effectiveDeviceId(deviceId, home) {
  const raw = String(deviceId ?? '').trim()
  if (raw !== '') return raw
  return `device-${createHash('sha256').update(String(home ?? '')).digest('hex').slice(0, 12)}`
}

function normalizeStamp(value) {
  if (value === null || typeof value !== 'object') return null
  const n = Number(value.n)
  const at = Number(value.at)
  if (!Number.isFinite(n) || n <= 0) return null
  return {
    n: Math.trunc(n),
    at: Number.isFinite(at) && at > 0 ? at : 0,
    by: typeof value.by === 'string' ? value.by : '',
  }
}

/** Полный детерминированный порядок штампов: counter → at → by. */
export function compareMetaStamps(left, right) {
  const a = normalizeStamp(left)
  const b = normalizeStamp(right)
  if (a === null) return b === null ? 0 : -1
  if (b === null) return 1
  if (a.n !== b.n) return a.n < b.n ? -1 : 1
  if (a.at !== b.at) return a.at < b.at ? -1 : 1
  if (a.by === b.by) return 0
  return a.by < b.by ? -1 : 1
}

function normalizeTitleRegister(value) {
  if (value === null || typeof value !== 'object') return null
  const title = cleanTitle(value.value)
  const stamp = normalizeStamp(value.stamp)
  if (title === '' || stamp === null) return null
  return { value: title, stamp }
}

function journalPath(repoDir, deviceKey) {
  return join(repoDir, SESSION_META_DIR, `${deviceKey}.json`)
}

/** Прочитать журнал одного устройства (только чтение). */
export async function readSessionMetaJournal(repoDir, deviceKey) {
  const file = journalPath(repoDir, sessionMetaFileKey(deviceKey))
  const empty = { version: SESSION_META_VERSION, deviceId: '', clock: 0, entries: {} }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return empty
    const entries = {}
    if (parsed.entries !== null && typeof parsed.entries === 'object') {
      for (const [id, fields] of Object.entries(parsed.entries)) {
        const title = normalizeTitleRegister(fields?.title)
        if (title !== null) entries[id] = { title }
      }
    }
    return {
      version: SESSION_META_VERSION,
      deviceId: typeof parsed.deviceId === 'string' ? parsed.deviceId : '',
      clock: Math.max(0, Number(parsed.clock) || 0),
      entries,
    }
  } catch {
    return empty
  }
}

/**
 * Слить журналы всех устройств. Возвращает победителя по каждому полю и
 * максимальные часы; значения не нормализуются к локальным путям.
 */
export async function readSessionMeta(repoDir) {
  const dir = join(repoDir, SESSION_META_DIR)
  const entries = {}
  let maxN = 0
  const devices = []
  let files = []
  try {
    files = (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name)
      .sort()
  } catch {
    files = []
  }
  for (const name of files) {
    let parsed
    try {
      parsed = JSON.parse(await readFile(join(dir, name), 'utf8'))
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object') continue
    if (typeof parsed.deviceId === 'string' && parsed.deviceId !== '') devices.push(parsed.deviceId)
    maxN = Math.max(maxN, Number(parsed.clock) || 0)
    const list = parsed.entries !== null && typeof parsed.entries === 'object' ? parsed.entries : {}
    for (const [id, fields] of Object.entries(list)) {
      const title = normalizeTitleRegister(fields?.title)
      if (title === null) continue
      maxN = Math.max(maxN, title.stamp.n)
      const current = entries[id]?.title
      if (current === undefined || compareMetaStamps(title.stamp, current.stamp) > 0) {
        entries[id] = { ...(entries[id] ?? {}), title }
      }
    }
  }
  return { version: SESSION_META_VERSION, entries, maxN, devices: [...new Set(devices)].sort(), files }
}

async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** Локальная база: что это устройство уже знает о названиях. */
export async function readSessionMetaState(home) {
  const file = join(home, SESSION_META_STATE_FILE)
  const empty = { version: SESSION_META_VERSION, clock: 0, appliedTitles: {}, found: false }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return empty
    const appliedTitles = {}
    if (parsed.appliedTitles !== null && typeof parsed.appliedTitles === 'object') {
      for (const [id, register] of Object.entries(parsed.appliedTitles)) {
        const normalized = normalizeTitleRegister(register)
        if (normalized !== null) appliedTitles[id] = normalized
      }
    }
    return {
      version: SESSION_META_VERSION,
      clock: Math.max(0, Number(parsed.clock) || 0),
      appliedTitles,
      found: true,
    }
  } catch {
    return empty
  }
}

async function writeSessionMetaState(home, state) {
  await writeJson(join(home, SESSION_META_STATE_FILE), {
    version: SESSION_META_VERSION,
    clock: Math.max(0, Number(state?.clock) || 0),
    appliedTitles: state?.appliedTitles ?? {},
  })
}

async function writeSessionMetaJournal(repoDir, deviceKey, journal) {
  await writeJson(journalPath(repoDir, deviceKey), {
    version: SESSION_META_VERSION,
    deviceId: journal.deviceId,
    clock: Math.max(0, Number(journal.clock) || 0),
    entries: journal.entries,
  })
}

async function localTitlesById(home) {
  const sessions = await listLocalSessions(home)
  const result = []
  for (const session of sessions) {
    if (typeof session?.id !== 'string' || session.id === '' || typeof session.path !== 'string') continue
    let title = ''
    try {
      title = cleanTitle(await titleOfLog(session.path))
    } catch {
      title = ''
    }
    result.push({ id: session.id, title, path: session.path })
  }
  return result
}

/**
 * PUSH метаданных: опубликовать локальные изменения названий в свой журнал.
 * Первое появление сессии без победителя — публикация; расхождение с уже
 * существующим победителем без локальной базы — принятие чужого значения
 * (его применит host-часть). Чужой журнал не переписывается.
 */
export async function pushSessionMeta({ home, repoDir, deviceId = '' } = {}) {
  const author = effectiveDeviceId(deviceId, home)
  const key = sessionMetaFileKey(author)
  const state = await readSessionMetaState(home)
  const merged = await readSessionMeta(repoDir)
  const journal = await readSessionMetaJournal(repoDir, key)
  if (journal.deviceId === '') journal.deviceId = author
  let clock = Math.max(state.clock, journal.clock, merged.maxN)
  let published = 0
  let adopted = 0
  let checked = 0
  const nextTitles = { ...state.appliedTitles }
  const locals = await localTitlesById(home)
  for (const local of locals) {
    checked += 1
    const winner = merged.entries?.[local.id]?.title ?? null
    const known = state.appliedTitles?.[local.id] ?? null
    if (local.title === '') {
      if (known !== null) nextTitles[local.id] = known
      continue
    }
    if (winner === null) {
      clock += 1
      const register = {
        value: local.title,
        stamp: { n: clock, at: Date.now(), by: author },
      }
      journal.entries[local.id] = { ...(journal.entries[local.id] ?? {}), title: register }
      journal.clock = clock
      nextTitles[local.id] = register
      published += 1
      continue
    }
    if (local.title === winner.value) {
      nextTitles[local.id] = { value: local.title, stamp: winner.stamp }
      continue
    }
    const localChanged = known !== null && known.value !== local.title
    if (localChanged) {
      clock += 1
      const register = {
        value: local.title,
        stamp: { n: clock, at: Date.now(), by: author },
      }
      journal.entries[local.id] = { ...(journal.entries[local.id] ?? {}), title: register }
      journal.clock = clock
      nextTitles[local.id] = register
      published += 1
    } else {
      // Локальный лог ещё не догнал победителя. Базу не сдвигаем: иначе
      // следующая отправка приняла бы старое локальное название за новое.
      // После применения host-часть вызовет rememberAppliedTitles.
      adopted += 1
    }
  }
  journal.clock = Math.max(clock, journal.clock)
  if (published > 0) await writeSessionMetaJournal(repoDir, key, journal)
  // Если сессии больше нет локально, её базу можно не хранить (журнал помнит).
  const localIds = new Set(locals.map(item => item.id))
  for (const id of Object.keys(nextTitles)) {
    if (!localIds.has(id)) delete nextTitles[id]
  }
  await writeSessionMetaState(home, { clock, appliedTitles: nextTitles })
  return { published, adopted, checked, clock }
}

/**
 * Какие названия надо применить локально, чтобы догнать победителя LWW.
 * Возвращает элементы с регистром-победителем; файлы не меняет.
 */
export async function titlesToApply({ home, repoDir } = {}) {
  const merged = await readSessionMeta(repoDir)
  const result = []
  for (const local of await localTitlesById(home)) {
    const winner = merged.entries?.[local.id]?.title
    if (winner === undefined || winner.value === local.title) continue
    result.push({ id: local.id, title: winner.value, path: local.path, register: winner })
  }
  return result
}

/**
 * После pull: если локальное название уже совпадает с победителем, запомнить
 * его как базу. Без этого устройство, которое только принимало изменения и
 * ни разу не делало push, приняло бы своё следующее переименование за чужое
 * и не опубликовало его.
 */
export async function reconcileSessionMetaBaselines({ home, repoDir } = {}) {
  const state = await readSessionMetaState(home)
  const merged = await readSessionMeta(repoDir)
  let updated = 0
  const titles = { ...state.appliedTitles }
  for (const local of await localTitlesById(home)) {
    const winner = merged.entries?.[local.id]?.title
    if (winner === undefined || winner.value !== local.title) continue
    const known = titles[local.id]
    if (known === undefined || known.value !== winner.value
      || known.stamp.n !== winner.stamp.n || known.stamp.at !== winner.stamp.at || known.stamp.by !== winner.stamp.by) {
      titles[local.id] = { value: winner.value, stamp: winner.stamp }
      updated += 1
    }
  }
  const clock = Math.max(state.clock, merged.maxN)
  if (updated > 0 || clock !== state.clock || !state.found) {
    await writeSessionMetaState(home, { clock, appliedTitles: titles })
  }
  return { updated, clock }
}

/** Запомнить применённые названия (после sessionTitle.rename / append). */
export async function rememberAppliedTitles(home, applied) {
  const state = await readSessionMetaState(home)
  let clock = state.clock
  const titles = { ...state.appliedTitles }
  for (const item of Array.isArray(applied) ? applied : []) {
    const id = typeof item?.id === 'string' ? item.id : ''
    const register = normalizeTitleRegister(item?.register ?? item)
    if (id === '' || register === null) continue
    titles[id] = register
    clock = Math.max(clock, register.stamp.n)
  }
  await writeSessionMetaState(home, { clock, appliedTitles: titles })
  return { clock, titles: Object.keys(titles).length }
}
