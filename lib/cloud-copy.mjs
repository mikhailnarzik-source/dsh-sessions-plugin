/**
 * Облачная копия локальной сессии.
 *
 * Когда сессию перевели в режим «локальная», её копия в зеркале остаётся:
 * движок синхронизации специально не удаляет такие копии, чтобы режим был
 * обещанием «данные живут только здесь» (см. session-modes.mjs). Но копия в
 * облаке — это данные, и у пользователя должно быть отдельное явное действие
 * «Удалить копию из облака»: только зеркальная копия, локальная сессия цела.
 *
 * Здесь — файловая часть действия: найти копию в зеркале, перенести её в
 * карантин 30 дней (`sessions/<проект>/_deleted/<id>/`), записать метку
 * удаления `reason=manual/by=owner`. Отправку в удалённое хранилище делает
 * host-часть (маршрут `/api/dsh-sync/session-cloud-copy`), как и у
 * восстановления: движок не должен сам решать, когда ходить в сеть.
 *
 * Отдельно — режим «локальная навсегда» (переключение облачная → локальная):
 * `makeSessionLocal` пишет объявление в зеркальный `local-only.json`, уносит
 * облачную копию в карантин с причиной `made-local` и ставит такую же метку
 * удаления. Метка `made-local` не снимается никогда (`lib/sync.mjs`), поэтому
 * копия не воскресает ни при отправке, ни при приёме. Обратное действие
 * `makeSessionCloud` снимает объявление и метку и возвращает режим «облачная».
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, basename, join } from 'node:path'
import { encodeSegment } from './format.mjs'
import {
  DELETED_AT_FILE,
  SESSION_SIDECAR_FILE,
  addTombstone,
  dropTombstone,
  isActiveTombstone,
  quarantinePath,
  readTombstones,
  tombstoneOf,
  writeTombstones,
} from './tombstones.mjs'
import { LOG_NAME, localSessionDir } from './store.mjs'
import {
  MODE_CLOUD,
  MODE_LOCAL,
  applyLocalOnlyModes,
  declareLocalOnly,
  existingSessionIds,
  idForms,
  isLocalSession,
  localOnlyIds,
  mergeLocalOnly,
  mergeLocalOnlyState,
  normalizeSessionId,
  pruneSessionModes,
  publishLocalOnly,
  readLocalOnly,
  readSessionModes,
  setSessionMode,
  undeclareLocalOnly,
  writeLocalOnly,
} from './session-modes.mjs'

/** Причина метки удаления для «убрать копию из облака»: локальная навсегда. */
export const MADE_LOCAL_REASON = 'made-local'

/** Каталог облачной копии сессии в зеркале. */
export function cloudCopyPath(repoDir, projectId, sessionId) {
  return join(repoDir, 'sessions', projectId, encodeSegment(sessionId))
}

/**
 * Реальная облачная копия сессии: новые сессии лежат под raw-uuid, старые — под
 * `session-<uuid>`. Возвращает `{ projectId, dir, name }`; `name` — реальное имя
 * каталога, чтобы карантин сохранил ту же форму id.
 */
export function findCloudCopyLocation(config, sessionId) {
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  if (repoDir === '') return undefined
  const names = []
  for (const form of idForms(sessionId)) {
    const name = encodeSegment(form)
    if (!names.includes(name)) names.push(name)
  }
  for (const projectId of Object.keys(config?.projects ?? {})) {
    for (const name of names) {
      const dir = join(repoDir, 'sessions', projectId, name)
      if (existsSync(dir)) return { projectId, dir, name }
    }
  }
  return undefined
}

/** Проект зеркала, в котором лежит копия этой сессии (или undefined). */
export function findCloudCopyProject(config, sessionId) {
  return findCloudCopyLocation(config, sessionId)?.projectId
}

/** Существующий локальный каталог сессии в любой форме id. */
function findLocalSessionDir(home, projectPaths, sessionId) {
  for (const projectPath of projectPaths) {
    for (const form of idForms(sessionId)) {
      const dir = localSessionDir(home, projectPath, form)
      if (existsSync(dir)) return dir
    }
  }
  return undefined
}

/** Файловый канон id: raw-uuid у новых сессий, normalised — у прочих. */
function canonicalDirName(sessionId) {
  const forms = idForms(sessionId)
  return encodeSegment(forms[0] ?? sessionId)
}

/** Реальное имя каталога сессии из пути. */
function localNameOf(dir, sessionId) {
  const name = basename(dir)
  return name === '' ? canonicalDirName(sessionId) : name
}

/**
 * Прочитать то, что известно об облачной копии: проект, размер, название.
 * Ничего не меняет — панель показывает подсказку «в облаке есть копия».
 */
export async function inspectCloudCopy({ home, config, sessionId, modes }) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (id === '') return { ok: false, code: 'request/invalid', message: 'нужен идентификатор сессии' }
  const sessionModes = modes ?? await readSessionModes(home ?? '')
  if (!isLocalSession(sessionModes, id)) {
    return { ok: false, code: 'not-local', message: 'сессия не в режиме «локальная»: облачная копия — её обычное состояние' }
  }
  const location = findCloudCopyLocation(config, id)
  if (location === undefined) {
    return { ok: false, code: 'no-cloud-copy', message: 'облачной копии нет: сессия уже живёт только здесь' }
  }
  const { projectId, dir } = location
  let bytes
  try {
    bytes = (await stat(join(dir, LOG_NAME))).size
  } catch {
    bytes = undefined
  }
  let title = ''
  try {
    const sidecar = JSON.parse(await readFile(join(dir, SESSION_SIDECAR_FILE), 'utf8'))
    if (typeof sidecar?.title === 'string') title = sidecar.title.trim()
  } catch {
    // описания может не быть
  }
  return { ok: true, projectId, bytes, title, path: dir }
}

/** Размер лога и название облачной копии (для карантина и меток). */
async function readCopyInfo(dir, fallbackTitle = '') {
  let bytes
  try {
    bytes = (await stat(join(dir, LOG_NAME))).size
  } catch {
    bytes = undefined
  }
  let title = typeof fallbackTitle === 'string' ? fallbackTitle.trim() : ''
  try {
    const sidecar = JSON.parse(await readFile(join(dir, SESSION_SIDECAR_FILE), 'utf8'))
    if (title === '' && typeof sidecar?.title === 'string') title = sidecar.title.trim()
  } catch {
    // описания может не быть
  }
  return { bytes, title }
}

/**
 * Перенести каталог облачной копии в 30-дневный карантин и записать причину.
 * Возвращает метку `deleted-at.json` (её же видит панель «Удалённые»).
 *
 * Если rename не удался (EACCES/EXDEV/занятый файл), копия НЕ удаляется: карантин
 * без копии — это потеря данных. Старую карантинную копию того же id переносим
 * в `.superseded-*`, а не затираем.
 */
async function quarantineCopy({
  config,
  projectId,
  sessionId,
  reason,
  by = 'owner',
  title = '',
  bytes,
  reasonLabel,
  renameImpl = rename,
  now = Date.now(),
  location,
}) {
  const found = location ?? findCloudCopyLocation(config, sessionId)
  const source = found ?? { projectId, dir: cloudCopyPath(config.repoDir, projectId, sessionId), name: encodeSegment(sessionId) }
  const dir = source.dir
  const target = quarantinePath(config.repoDir, projectId, sessionId, source.name)
  await mkdir(dirname(target), { recursive: true })
  if (existsSync(target)) {
    const stamp = new Date(Number.isFinite(now) ? now : Date.now()).toISOString().replace(/[:.]/g, '-')
    try {
      await renameImpl(target, `${target}.superseded-${stamp}`)
    } catch (error) {
      return {
        target,
        deletedAt: undefined,
        quarantined: false,
        code: typeof error?.code === 'string' ? error.code : 'rename-failed',
        message: 'не удалось убрать старую карантинную копию — копия оставлена на месте',
      }
    }
  }
  try {
    await renameImpl(dir, target)
  } catch (error) {
    // Копию не перенесли — не удаляем её: карантин без данных хуже ошибки.
    return {
      target,
      deletedAt: undefined,
      quarantined: false,
      code: typeof error?.code === 'string' ? error.code : 'rename-failed',
      message: `не удалось перенести копию в карантин (${typeof error?.code === 'string' ? error.code : 'rename-failed'}); копия оставлена на месте, повторите`,
    }
  }
  const deletedAt = {
    at: new Date().toISOString(),
    reason,
    reasonLabel,
    by,
    device: config.deviceId ?? 'device',
    projectId,
  }
  if (title !== '') deletedAt.title = title
  if (bytes !== undefined) deletedAt.bytes = bytes
  try {
    await writeFile(join(target, DELETED_AT_FILE), `${JSON.stringify(deletedAt)}\n`, 'utf8')
  } catch {
    // описание необязательно: метка удаления всё равно останется
  }
  return { target, deletedAt, quarantined: true, code: 'quarantined' }
}

/**
 * Поставить метку удаления с нужной причиной. `made-local` — обещание, что
 * сессия живёт только здесь: движок такую метку не снимает никогда.
 *
 * Битый `tombstones.json` не перезаписывается молча: неизвестные метки были бы
 * потеряны. Копия в зеркале к этому моменту уже в карантине, поэтому вызывающий
 * получает понятную ошибку, а починку файла делает отправка (push).
 */
async function ensureTombstone({ config, sessionId, reason, title = '', bytes, projectId, force = false, idForm }) {
  const tombstones = await readTombstones(config.repoDir)
  if (tombstones.unreadable === true) {
    throw new Error(`tombstones.json не читается (${tombstones.error ?? 'read error'}) — метка удаления не записана`)
  }
  if (tombstones.corrupt === true) {
    throw new Error(`tombstones.json повреждён (${tombstones.error ?? 'parse error'}) — метка удаления не записана, чтобы не потерять метки; выполните отправку, она сохранит бэкап и починит файл`)
  }
  // Метка ищется в обеих формах id (raw/prefixed): одна сессия — одна запись.
  const existing = tombstoneOf(tombstones, sessionId)
  const existingKey = existing === undefined ? undefined : Object.keys(tombstones.sessions).find(key => tombstones.sessions[key] === existing)
  const active = existing !== undefined && isActiveTombstone(existing)
  // Уже стоит более специфичная метка (made-local) — не понижаем её до manual.
  if (active && existing.reason === MADE_LOCAL_REASON && reason !== MADE_LOCAL_REASON) return false
  if (active && existing.reason === reason && !force) return false
  // Пишем в реальной форме сессии (raw у новых), чтобы метка «сходилась» с
  // каталогом/заголовком; существующий ключ сохраняем.
  const entryId = typeof idForm === 'string' && idForm !== '' ? idForm : (existingKey ?? sessionId)
  addTombstone(tombstones, entryId, config.deviceId ?? 'device', {
    reason,
    by: 'owner',
    title: title !== '' ? title : (existing?.title ?? ''),
    size: 1,
    bytes: bytes !== undefined ? bytes : existing?.bytes,
    projectId,
  })
  // addTombstone кладёт запись под существующий эквивалентный ключ.
  const written = await writeTombstones(config.repoDir, tombstones)
  return { written: true, backup: written.backup, wasCorrupt: written.wasCorrupt === true }
}

/**
 * Удалить только облачную копию локальной сессии: карантин зеркала + метка
 * удаления manual/owner. Локальный лог и запись режима не трогаются.
 *
 * @param home каталог DSH
 * @param config конфигурация плагина (нужны repoDir, projects, deviceId)
 * @param sessionId идентификатор сессии
 * @param options.modes — уже прочитанные режимы (необязательно)
 * @param options.title — название для метки, если sidecar пуст
 * @returns {{ ok: boolean, code?: string, message?: string, projectId?, quarantined?, bytes?, title?, reason?, by? }}
 */
export async function deleteCloudCopy({ home, config, sessionId, options = {} }) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (id === '') return { ok: false, code: 'request/invalid', message: 'нужен идентификатор сессии' }
  if (typeof config?.repoDir !== 'string' || config.repoDir === '') {
    return { ok: false, code: 'no-mirror', message: 'зеркало ещё не настроено — удалять нечего' }
  }
  const modes = options.modes ?? await readSessionModes(home)
  // Режим — условие действия: пока сессия облачная, её копия в зеркале нужна.
  if (!isLocalSession(modes, id)) {
    return { ok: false, code: 'not-local', message: 'сессия снова облачная: облачную копию удалять не нужно' }
  }
  const location = findCloudCopyLocation(config, id)
  if (location === undefined) {
    return { ok: false, code: 'no-cloud-copy', message: 'облачной копии нет: сессия уже живёт только здесь' }
  }
  const { projectId, dir, name } = location
  const { bytes, title } = await readCopyInfo(dir, options.title)

  // Карантин вместо удаления: 30 дней можно вернуть кнопкой «Восстановить».
  const quarantined = await quarantineCopy({
    config,
    projectId,
    sessionId: id,
    reason: 'manual',
    by: 'owner',
    title,
    bytes,
    reasonLabel: 'удалено пользователем, локальная копия осталась',
    renameImpl: options.renameImpl,
    location: { projectId, dir, name },
  })
  if (quarantined.quarantined !== true) {
    // Копию не удалось перенести в карантин — не удаляем её и не ставим метку:
    // облачная копия осталась, действие можно безопасно повторить.
    return {
      ok: false,
      projectId,
      quarantined: false,
      code: 'quarantine/rename-failed',
      message: quarantined.message ?? 'не удалось перенести облачную копию в карантин; копия оставлена на месте',
    }
  }

  // Метка надёжнее одной папки: другая отправка не «воскресит» сессию, а
  // панель «Удалённые» покажет причину manual и автора owner.
  await ensureTombstone({ config, sessionId: id, reason: 'manual', title, bytes, projectId, idForm: name })

  return {
    ok: true,
    projectId,
    quarantined: true,
    bytes,
    title,
    reason: 'manual',
    by: 'owner',
    message: 'облачная копия удалена, локальная сессия осталась',
  }
}

// --- «локальная навсегда»: переключение режима ----------------------------

/** Домашний реестр объявлений (создаётся по требованию). */
async function readRegistries({ home, repoDir }) {
  const local = await readLocalOnly(join(home, 'dsh-sync'))
  const mirror = typeof repoDir === 'string' && repoDir !== ''
    ? await readLocalOnly(repoDir)
    : { version: 1, updatedAt: '', sessions: {} }
  return { local, mirror, data: mergeLocalOnlyState(local, mirror) }
}

/** Записать объявления в домашний реестр и (если есть) в зеркало. */
async function writeRegistries({ home, repoDir, data }) {
  await writeLocalOnly(join(home, 'dsh-sync'), data)
  if (typeof repoDir === 'string' && repoDir !== '') await writeLocalOnly(repoDir, data)
}

/**
 * «Убрать копию из облака»: сессия становится локальной навсегда.
 *
 * Один шаг делает всё, что должно пережить pull, reset и перезапуск:
 * 1) режим `local` в `session-modes.json` (это устройство);
 * 2) объявление в зеркальном `local-only.json` (все устройства);
 * 3) облачная копия — в карантин `_deleted` с причиной `made-local`;
 * 4) метка удаления `made-local` — движок её не снимает никогда.
 *
 * Сеть не трогается: коммит и отправку делает host-часть, при офлайне операция
 * уходит в очередь (`lib/outbox.mjs`).
 *
 * @returns {{ ok: boolean, code?, message?, sessionId?, mode?, declared?, quarantined?, projectId?, bytes?, title?, declarations? }}
 */
export async function makeSessionLocal({ home, config, sessionId, options = {} }) {
  const id = normalizeSessionId(sessionId)
  if (id === '') return { ok: false, code: 'request/invalid', message: 'нужен идентификатор сессии' }
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  // Устаревший запрос из UI (после падения/восстановления) может прийти с id
  // сессии, которой уже нет ни локально, ни в зеркале. Такой id не должен
  // создавать объявление, метку и фантомный режим «локальная».
  const projectPaths = Object.values(config?.projects ?? {})
    .map((entry) => entry?.path)
    .filter((path) => typeof path === 'string' && path !== '')
  // Новые сессии хранятся под raw-uuid: ищем локальную копию и облачную в обеих
  // формах, иначе raw-сессия не находится и «сделать локальной» не работает.
  const localDir = findLocalSessionDir(home, projectPaths, id)
  const location = findCloudCopyLocation(config, id)
  if (localDir === undefined && location === undefined) {
    return { ok: false, code: 'session/not-found', sessionId: id, message: 'сессия не найдена ни локально, ни в зеркале — режим и объявление не созданы' }
  }
  // Реальная форма id — имя каталога, в котором живёт сессия (raw у новых).
  const realForm = location?.name ?? (localDir === undefined ? canonicalDirName(id) : localNameOf(localDir, id))
  // Режим устройства ставим всегда: даже без зеркала это осмысленное действие.
  const modeResult = await setSessionMode(home, [id], MODE_LOCAL)
  if (repoDir === '') {
    return {
      ok: true,
      sessionId: id,
      idForm: realForm,
      mode: MODE_LOCAL,
      declared: false,
      quarantined: false,
      changed: modeResult.changed,
      message: 'сессия локальная; зеркало не настроено — объявлять нечего',
    }
  }

  const { data } = await readRegistries({ home, repoDir })
  // Объявление — в реальной форме сессии: её и увидит другое устройство.
  const declaration = declareLocalOnly(data, realForm, {
    declaredBy: typeof options.declaredBy === 'string' && options.declaredBy !== ''
      ? options.declaredBy
      : (config?.deviceId ?? 'device'),
    at: options.at,
  })
  await writeRegistries({ home, repoDir, data })

  let quarantined = false
  let bytes
  let title = typeof options.title === 'string' ? options.title.trim() : ''
  if (location !== undefined) {
    const info = await readCopyInfo(location.dir, title)
    bytes = info.bytes
    title = info.title
    const moved = await quarantineCopy({
      config,
      projectId: location.projectId,
      sessionId: id,
      reason: MADE_LOCAL_REASON,
      by: 'owner',
      title,
      bytes,
      reasonLabel: 'переведена в локальные: копия убрана из облака',
      renameImpl: options.renameImpl,
      location,
    })
    if (moved.quarantined !== true) {
      // Копия осталась в зеркале: метку made-local не ставим (иначе копия
      // висела бы «удалённой» без карантина), сообщаем и оставляем повтор.
      return {
        ok: false,
        sessionId: id,
        idForm: realForm,
        mode: MODE_LOCAL,
        declared: declaration.declared === true,
        code: 'quarantine/rename-failed',
        message: `${moved.message ?? 'не удалось убрать облачную копию в карантин'}; сессия переведена в локальные, копия осталась в зеркале — повторите действие`,
      }
    }
    quarantined = true
  }
  // Метка нужна и без копии: иначе чужое устройство вернуло бы сессию в облако.
  await ensureTombstone({
    config,
    sessionId: id,
    reason: MADE_LOCAL_REASON,
    title,
    bytes,
    projectId: location?.projectId,
    idForm: realForm,
  })

  return {
    ok: true,
    sessionId: id,
    idForm: realForm,
    mode: MODE_LOCAL,
    declared: declaration.declared === true,
    declaration: declaration.entry,
    quarantined,
    ...(location !== undefined ? { projectId: location.projectId } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
    ...(title !== '' ? { title } : {}),
    changed: modeResult.changed,
    declarations: localOnlyIds(data).length,
    message: quarantined
      ? 'сессия локальная навсегда: облачная копия убрана в карантин'
      : 'сессия локальная навсегда: облачной копии не было',
  }
}

/**
 * «Сделать облачной»: снять объявление и метку `made-local`, вернуть режим
 * `cloud`. Отправку делает host-часть (обычный push): после снятия обещания
 * сессия снова участвует в обмене.
 */
export async function makeSessionCloud({ home, config, sessionId }) {
  const id = normalizeSessionId(sessionId)
  if (id === '') return { ok: false, code: 'request/invalid', message: 'нужен идентификатор сессии' }
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  const { local, mirror, data } = await readRegistries({ home, repoDir })
  const removedHome = undeclareLocalOnly(local, id)
  const removedMirror = undeclareLocalOnly(mirror, id)
  const merged = mergeLocalOnly(local, mirror)
  undeclareLocalOnly(merged, id)
  await writeLocalOnly(join(home, 'dsh-sync'), merged)
  if (repoDir !== '') await writeLocalOnly(repoDir, merged)

  const modeResult = await setSessionMode(home, [id], MODE_CLOUD)

  // Снимаем только своё обещание: чужие причины удаления не трогаем.
  let tombstoneDropped = false
  if (repoDir !== '') {
    const tombstones = await readTombstones(repoDir)
    const existing = tombstoneOf(tombstones, id)
    if (existing !== undefined && existing.reason === MADE_LOCAL_REASON) {
      tombstoneDropped = dropTombstone(tombstones, id)
      if (tombstoneDropped) await writeTombstones(repoDir, tombstones)
    }
  }

  return {
    ok: true,
    sessionId: id,
    mode: MODE_CLOUD,
    undeclared: removedHome || removedMirror || data?.sessions?.[id] !== undefined,
    tombstoneDropped,
    changed: modeResult.changed,
    message: 'сессия снова облачная: объявление снято, копия отправится при синхронизации',
  }
}

/**
 * Что предлагает миграция: локальные сессии, у которых в зеркале осталась
 * копия. Это следы прежних версий: режим «локальная» уже стоял, а копию в
 * облаке ещё не убрали.
 *
 * @returns {{ ok: boolean, count: number, sessions: Array<{id, projectId, bytes?, title, declared}> }}
 */
export async function localOnlyMigrationCandidates({ home, config }) {
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  if (repoDir === '') return { ok: true, count: 0, sessions: [] }
  const { data } = await readRegistries({ home, repoDir })
  const modes = await readSessionModes(home)
  const declared = new Set(localOnlyIds(data))
  const ids = new Set(declared)
  for (const [id, mode] of Object.entries(modes.sessions ?? {})) {
    if (mode === MODE_LOCAL) ids.add(normalizeSessionId(id))
  }
  const sessions = []
  for (const id of [...ids].sort()) {
    const location = findCloudCopyLocation(config, id)
    if (location === undefined) continue
    const info = await readCopyInfo(location.dir)
    sessions.push({
      id,
      projectId: location.projectId,
      ...(info.bytes !== undefined ? { bytes: info.bytes } : {}),
      title: info.title,
      declared: declared.has(id),
    })
  }
  return { ok: true, count: sessions.length, sessions }
}

/** Прочитать объявления «локальная навсегда» (домашний реестр + зеркало). */
export async function localOnlyState({ home, config }) {
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  const { data } = await readRegistries({ home, repoDir })
  return { ...data, ids: localOnlyIds(data) }
}

/**
 * Привести зеркало в согласие с объявлениями «локальная навсегда»:
 * - опубликовать объявления (домашний реестр → зеркало), чтобы reset не терял их;
 * - записать локальный режим всем объявленным (push/pull его уже пропускают);
 * - убрать в карантин копии, которые вернуло чужое устройство (made-local);
 * - убедиться, что метка `made-local` стоит.
 *
 * Идемпотентна: повторный вызов ничего не меняет и не создаёт дублей.
 */
export async function enforceLocalOnly({ home, config, modes }) {
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  const published = await publishLocalOnly({ home, repoDir })
  const declared = localOnlyIds(published.data)
  const existingIds = await existingSessionIds(home)
  const modeResult = await applyLocalOnlyModes(home, declared, { modes, existingIds })
  // Фантомные режимы (ids, которых давно нет в сторе) чистим при каждой
  // синхронизации: иначе счётчик «локальных» в панели завышен.
  const prunedModes = await pruneSessionModes(home, { modes: modeResult.modes, existingIds })
  let removed = 0
  let tombstoneAdded = 0
  let repoChanged = published.repoChanged
  const removedIds = []
  let staleTombstonesRemoved = 0
  if (repoDir !== '') {
    // Осиротевшие made-local: объявления уже нет, а метка осталась (её могло
    // вернуть старое устройство из своего устаревшего домашнего реестра).
    // Если в зеркале лежит сама облачная копия, обещание не действует —
    // убираем метку, чтобы она не блокировала импорт навсегда.
    const tombstones = await readTombstones(repoDir)
    if (tombstones.unreadable !== true && tombstones.corrupt !== true) {
      const declaredSet = new Set(declared)
      let dirty = false
      for (const [id, mark] of Object.entries(tombstones.sessions ?? {})) {
        if (mark?.reason !== MADE_LOCAL_REASON) continue
        if (declaredSet.has(normalizeSessionId(id))) continue
        if (findCloudCopyLocation(config, id) === undefined) continue
        if (dropTombstone(tombstones, id)) {
          dirty = true
          staleTombstonesRemoved += 1
        }
      }
      if (dirty) {
        await writeTombstones(repoDir, tombstones)
        repoChanged = true
      }
    }
  }
  for (const id of declared) {
    let location
    let bytes
    let title = ''
    if (repoDir !== '') {
      location = findCloudCopyLocation(config, id)
      if (location !== undefined) {
        const info = await readCopyInfo(location.dir)
        bytes = info.bytes
        title = info.title
        const moved = await quarantineCopy({
          config,
          projectId: location.projectId,
          sessionId: id,
          reason: MADE_LOCAL_REASON,
          by: 'owner',
          title,
          bytes,
          reasonLabel: 'переведена в локальные: копия убрана из облака',
          location,
        })
        // Копия могла остаться на месте (rename не прошёл): тогда не считаем
        // её убранной и не ставим метку — повтор при следующей синхронизации.
        if (moved.quarantined === true) {
          removed += 1
          removedIds.push(id)
          repoChanged = true
        } else {
          continue
        }
      }
      if (await ensureTombstone({
        config,
        sessionId: id,
        reason: MADE_LOCAL_REASON,
        title,
        bytes,
        projectId: location?.projectId,
        idForm: location?.name,
      })) {
        tombstoneAdded += 1
        repoChanged = true
      }
    }
  }
  return {
    ok: true,
    declarations: declared.length,
    declaredIds: declared.slice(0, 100),
    removed,
    removedIds,
    tombstoneAdded,
    staleTombstonesRemoved,
    modesChanged: modeResult.changed.length,
    changed: published.changed || repoChanged || modeResult.changed.length > 0,
    repoChanged,
  }
}
