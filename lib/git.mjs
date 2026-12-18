/**
 * Тонкая обёртка над git. Зеркало — рабочее дерево, которое считается
 * производным: перед каждой операцией оно приводится к состоянию удалённой
 * ветки, локальных коммитов там не бывает.
 *
 * Закалка сети (аудит P0-2 / P2-17):
 * - каждая операция ограничена таймаутом: обычная — 45 с, fetch/pull — 60 с,
 *   push с загрузкой файлов — 120 с; зависший git убивается вместе с деревом
 *   процессов (taskkill /T /F на Windows, сигнал группе на POSIX);
 * - сетевые сбои (schannel/TLS, таймаут, «fetch failed», обрыв соединения)
 *   у fetch и push повторяются до 3 раз с нарастающей паузой;
 * - GITHUB_TOKEN не попадает в argv: дочерний git получает его через
 *   переменные GIT_CONFIG_COUNT/GIT_CONFIG_KEY_0/GIT_CONFIG_VALUE_0
 *   (http.extraHeader) — без credential helper и без sh (все вызовы идут
 *   с shell: false). Host-процесс не мутирует process.env: токен либо живёт
 *   в памяти модуля (setAuthToken), либо приходит в env конкретного child.
 */
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { logRelation } from './plan-utils.mjs'

/** Таймаут обычной git-операции (30–60 с по аудиту). */
export const GIT_TIMEOUT_MS = 45_000
/** Fetch/pull ходит в сеть — верхняя граница диапазона. */
export const GIT_FETCH_TIMEOUT_MS = 60_000
/** Push загружает файлы — 120 с по аудиту. */
// Первый push/scrub снапшота с десятками больших логов может идти минуты.
export const GIT_PUSH_TIMEOUT_MS = 600_000

/** Сколько раз повторить сетевую ошибку (3–5 по аудиту). */
export const NETWORK_RETRIES = 3
let retryBaseMs = 1_500

const NETWORK_ERROR_RE = /schannel|ssl\b|tls\b|certificate|timed out|timeout|fetch failed|could not resolve host|connection reset|connection refused|connection closed|unable to access|operation timed out|failed to connect|early eof|unexpected disconnect|rpc failed|recv failure|send failure|network is unreachable|no route to host/i

const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// Тесты подменяют исполнителя, чтобы проверять последовательность команд на
// машине, где запуск настоящего git недоступен (например, под песочницей),
// и сам spawn — чтобы проверять таймаут и дерево процессов.
let runnerOverride = null
let spawnOverride = null

export function __setRunnerForTest(fn) {
  runnerOverride = fn
}

export function __setSpawnForTest(fn) {
  spawnOverride = fn
}

export function __setRetryBaseForTest(ms) {
  retryBaseMs = ms
}

const spawnFor = () => spawnOverride ?? spawn

/**
 * Убить процесс вместе с потомками.
 * Windows: taskkill /T /F. POSIX: сигнал группе — git запускается detached,
 * чтобы потомки попали в одну группу.
 */
function killTree(child) {
  if (typeof child?.pid !== 'number') {
    try {
      child?.kill?.('SIGKILL')
    } catch {
      // уже завершился
    }
    return
  }
  if (process.platform === 'win32') {
    const killer = spawnFor()('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      shell: false,
    })
    killer.on('error', () => {
      try {
        child.kill('SIGKILL')
      } catch {
        // уже завершился
      }
    })
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // уже завершился
    }
  }
}

/** Похоже ли на сетевой сбой, который стоит повторить. */
export function isNetworkError(result) {
  if (result?.code === -2) return true
  return NETWORK_ERROR_RE.test(`${result?.stderr ?? ''} ${result?.message ?? ''}`)
}

/**
 * Токен GitHub для git-операций.
 *
 * Значение живёт только в памяти модуля (setAuthToken): host-процесс DSH не
 * пишет секрет в process.env, иначе его унаследовали бы все дочерние процессы.
 * В дочернем процессе синхронизации setAuthToken не вызывается — там токен
 * приходит в env конкретного child и читается как fallback.
 */
let authToken

/** Задать токен в памяти модуля. '' / не строка — снова брать из env child. */
export function setAuthToken(token) {
  authToken = typeof token === 'string' && token.trim() !== '' ? token.trim() : undefined
}

/** Действующий токен: сначала значение модуля, затем env child-процесса. */
function currentAuthToken() {
  if (typeof authToken === 'string' && authToken !== '') return authToken
  return (process.env.GITHUB_TOKEN ?? '').trim()
}

/**
 * Окружение авторизации для дочернего git: http.extraHeader передаётся через
 * GIT_CONFIG_*, поэтому токена нет ни в argv, ни в выводе команды. Для
 * ssh-адресов переменные безвредны.
 */
export function authEnv() {
  const token = currentAuthToken()
  if (token === '') return {}
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  }
}

// Вывод git собираем через временные файлы, а не через pipe: так вызов
// одинаково работает и в обычной консоли, и под песочницей, где программы
// не могут открывать именованные каналы.
export async function runCapture(args, cwd, { timeoutMs = GIT_TIMEOUT_MS, env: extraEnv = {}, raw = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sync-git-'))
  const outPath = join(dir, 'out')
  const errPath = join(dir, 'err')
  const out = await open(outPath, 'w')
  const err = await open(errPath, 'w')
  try {
    const code = await new Promise((resolvePromise) => {
      const child = spawnFor()('git', args, {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...extraEnv },
        stdio: ['ignore', out.fd, err.fd],
        windowsHide: true,
        shell: false,
        detached: process.platform !== 'win32',
      })
      let settled = false
      const timer = setTimeout(() => {
        settled = true
        killTree(child)
        resolvePromise({ code: -2, message: `git не ответил за ${timeoutMs} мс — процесс убит по таймауту` })
      }, timeoutMs)
      child.on('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise({ code: -1, message: String(error.message) })
      })
      child.on('close', (exitCode) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise({ code: exitCode })
      })
    })
    const [stdout, stderr] = await Promise.all([readFile(outPath, raw ? undefined : 'utf8'), readFile(errPath, 'utf8')])
    return { code: code.code, stdout, stderr: code.message ?? stderr }
  } finally {
    await out.close().catch(() => {})
    await err.close().catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function git(repoDir, args, { allowFailure = false, timeoutMs = GIT_TIMEOUT_MS, retries = 0, env = {}, raw = false } = {}) {
  const runner = runnerOverride ?? runCapture
  // Авторизация — только через env (GIT_CONFIG_*), без флагов в argv.
  const fullArgs = ['-C', repoDir, ...args]
  const options = { timeoutMs, env: { ...authEnv(), ...env }, raw }
  let result = await runner(fullArgs, repoDir, options)
  for (let attempt = 0; attempt < retries && isNetworkError(result); attempt++) {
    await pause(retryBaseMs * 2 ** attempt)
    result = await runner(fullArgs, repoDir, options)
  }
  if (result.code !== 0 && !allowFailure) {
    throw new Error(`git ${args.join(' ')} → ${result.code}: ${result.stderr.trim() || result.stdout.trim()}`)
  }
  return result
}

/**
 * Маркер зеркала в корне git-каталога.
 *
 * Зеркало dsh-sync — производное рабочее дерево: перед операцией оно
 * приводится к состоянию удалённой ветки (`fetch` + `reset --hard`). Если
 * `repoDir` по ошибке указывает на чужой репозиторий с кодом, такой reset
 * сотрёт незакоммиченные изменения пользователя. Поэтому каталог, созданный
 * плагином, помечается `.dsh-sync-mirror.json`; чужой каталог без маркера
 * отвергается с понятной ошибкой, пока его не создали/не пометили явно.
 */
export const MIRROR_MARKER_FILE = '.dsh-sync-mirror.json'
/** Версия формата маркера зеркала. */
export const MIRROR_MARKER_VERSION = 1
/** Файлы/каталоги, по которым видно, что каталог — зеркало dsh-sync. */
const MIRROR_ENTRIES = [
  'sessions',
  'profile',
  'tombstones.json',
  'mirror-meta.json',
  'install-mode.json',
  'upload-progress.json',
  'remove-queue.json',
  MIRROR_MARKER_FILE,
]

/** Ошибка «каталог не безопасен как зеркало». */
export class UnsafeRepoDirError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UnsafeRepoDirError'
    this.code = 'repo/unsafe'
  }
}

/** Прочитать маркер зеркала или null. */
export function readMirrorMarker(repoDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(repoDir, MIRROR_MARKER_FILE), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** Записать маркер зеркала (best-effort: без него каталог будет отвергнут). */
export async function writeMirrorMarker(repoDir, extra = {}) {
  const file = join(repoDir, MIRROR_MARKER_FILE)
  const payload = { version: MIRROR_MARKER_VERSION, kind: 'dsh-sync-mirror', at: new Date().toISOString(), ...extra }
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return file
}

/**
 * Проверить каталог зеркала и подготовить его: создать/инициализировать
 * собственный каталог либо отвергнуть чужой git-репозиторий без маркера.
 *
 * @returns {Promise<{ ok: true, created?: boolean, adopted?: boolean }>}
 * @throws {UnsafeRepoDirError}
 */
export async function assertSafeRepoDir(repoDir, options = {}) {
  const branch = typeof options.branch === 'string' && options.branch !== '' ? options.branch : 'main'
  const target = resolve(String(repoDir ?? ''))
  if (!existsSync(target)) {
    await mkdir(target, { recursive: true })
    await git(target, ['init', '-b', branch])
    await writeMirrorMarker(target)
    return { ok: true, created: true }
  }
  let info
  try {
    info = await stat(target)
  } catch {
    info = undefined
  }
  if (info === undefined || !info.isDirectory()) {
    throw new UnsafeRepoDirError(`repoDir ${target} — не каталог: выберите отдельную папку для зеркала dsh-sync`)
  }
  // Свой каталог: маркер уже есть — трогать нечего.
  if (readMirrorMarker(target) !== null) return { ok: true }

  const entries = await readdir(target)
  const visible = entries.filter(name => name !== '.git')
  const hasGit = existsSync(join(target, '.git'))
  if (visible.length === 0) {
    // Пустая папка (или пустая с .git): это наш новый каталог, помечаем.
    if (!hasGit) await git(target, ['init', '-b', branch])
    await writeMirrorMarker(target)
    return { ok: true, created: !hasGit, adopted: hasGit }
  }
  const looksLikeMirror = MIRROR_ENTRIES.some(name => visible.includes(name))
  if (looksLikeMirror) {
    // Старое зеркало без маркера: помечаем, как есть, ничего не инициализируя.
    if (!hasGit) await git(target, ['init', '-b', branch])
    await writeMirrorMarker(target)
    return { ok: true, adopted: true }
  }
  // Чужой каталог: не инициализируем и не перезаписываем.
  let dirty = false
  if (hasGit) {
    try {
      dirty = await hasChanges(target)
    } catch {
      dirty = false
    }
  }
  const where = hasGit ? 'чужой git-репозиторий' : 'непустой каталог'
  throw new UnsafeRepoDirError(
    `repoDir ${target} — ${where} без маркера зеркала dsh-sync`
    + `${dirty ? ' (есть незакоммиченные изменения)' : ''}: `
    + 'выберите отдельную папку для зеркала (например ~/.dsh/dsh-sync/repo) — '
    + 'перезапись fetch+reset --hard уничтожила бы файлы этого каталога.',
  )
}

export async function ensureRepo({ repoDir, branch = 'main' }) {
  return assertSafeRepoDir(repoDir, { branch })
}

export async function setRemote(repoDir, remote) {
  const current = await git(repoDir, ['remote', 'get-url', 'origin'], { allowFailure: true })
  if (current.code === 0) {
    if (current.stdout.trim() !== remote) await git(repoDir, ['remote', 'set-url', 'origin', remote])
    return
  }
  await git(repoDir, ['remote', 'add', 'origin', remote])
}

/** Состояние удалённой ветки; false — если ветки/римоута ещё нет. */
export async function fetchRemote(repoDir, branch) {
  const fetched = await git(repoDir, ['fetch', '--quiet', 'origin', branch], {
    allowFailure: true,
    timeoutMs: GIT_FETCH_TIMEOUT_MS,
    retries: NETWORK_RETRIES,
  })
  if (fetched.code !== 0) return false
  const reset = await git(repoDir, ['reset', '--hard', '--quiet', 'FETCH_HEAD'], { allowFailure: true })
  return reset.code === 0
}

export async function hasChanges(repoDir) {
  const status = await git(repoDir, ['status', '--porcelain'])
  return status.stdout.trim() !== ''
}

/**
 * Закоммитить и отправить изменения.
 *
 * Проверяем не «есть ли изменения в рабочем дереве», а «есть ли что-то в
 * индексе после `add -A`: на Windows `status` показывает файлы из-за разницы
 * переводов строк, а после нормализации коммитить нечего — тогда коммит падал
 * с «nothing to commit».
 */
/** Сколько ждать, пока активный git-процесс отпустит index.lock (мс). */
export const INDEX_LOCK_WAIT_MS = 5_000
/** Лок старше этого возраста считается брошенным (мс). */
export const INDEX_LOCK_STALE_MS = 60_000

/**
 * Разобраться с чужим index.lock: свежий — подождать до INDEX_LOCK_WAIT_MS,
 * брошенный (старше INDEX_LOCK_STALE_MS) — удалить. Возвращает true, если лок снят.
 */
export async function recoverIndexLock(repoDir, errorText, options = {}) {
  const message = typeof errorText === 'string' ? errorText : ''
  if (!/index\.lock/i.test(message) || !/File exists/i.test(message)) return false
  const lockPath = join(repoDir, '.git', 'index.lock')
  const waitMs = options.waitMs ?? INDEX_LOCK_WAIT_MS
  const staleMs = options.staleMs ?? INDEX_LOCK_STALE_MS
  const deadline = Date.now() + waitMs
  while (true) {
    let info
    try {
      info = await stat(lockPath)
    } catch {
      return true
    }
    if (Date.now() - info.mtimeMs > staleMs) {
      try {
        await unlink(lockPath)
        return true
      } catch {
        return false
      }
    }
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, 250))
  }
}

export async function commitAndPush({ repoDir, branch, message, name = 'dsh-sync', email = 'dsh-sync@localhost' }) {
  await git(repoDir, ['add', '-A'])
  const staged = await git(repoDir, ['diff', '--cached', '--name-only'])
  if (staged.stdout.trim() === '') return { committed: false, pushed: false }

  let commit = await git(repoDir, ['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '--quiet', '-m', message], { allowFailure: true })
  if (commit.code !== 0) {
    let text = `${commit.stdout}${commit.stderr}`
    // Гонка с внешним изменением: коммитить больше нечего — это не ошибка.
    if (/nothing to commit|no changes added/i.test(text)) {
      return { committed: false, pushed: false }
    }
    // Чужой git оставил index.lock (параллельная синхронизация или падение):
    // брошенный лок снимаем, свежий — ждём и повторяем commit один раз.
    if (!(await recoverIndexLock(repoDir, text))) {
      throw new Error(`git commit → ${commit.code}: ${text.trim()}`)
    }
    commit = await git(repoDir, ['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '--quiet', '-m', message], { allowFailure: true })
    text = `${commit.stdout}${commit.stderr}`
    if (commit.code !== 0) {
      throw new Error(`git commit → ${commit.code}: ${text.trim()}`)
    }
  }

  const pushed = await git(repoDir, ['push', '--quiet', 'origin', `HEAD:${branch}`], {
    allowFailure: true,
    timeoutMs: GIT_PUSH_TIMEOUT_MS,
    retries: NETWORK_RETRIES,
  })
  let finalPush = pushed
  // Гонка двух устройств может повториться: work успевает запушить ещё раз,
  // пока мы делаем fetch+rebase. Пробуем до трёх раз, каждый раз заново
  // интегрируя свежий remote; после этого отдаём понятную ошибку.
  for (let attempt = 0; finalPush.code !== 0 && attempt < 3; attempt += 1) {
    const rejectionText = `${finalPush.stderr ?? ''}${finalPush.stdout ?? ''}`
    if (isNetworkError(finalPush) || !isPushRejected(rejectionText)) break
    const integrated = await integrateRemoteForPush(repoDir, branch)
    if (!integrated) break
    finalPush = await git(repoDir, ['push', '--quiet', 'origin', `HEAD:${branch}`], {
      allowFailure: true,
      timeoutMs: GIT_PUSH_TIMEOUT_MS,
      retries: NETWORK_RETRIES,
    })
  }
  if (finalPush.code !== 0) {
    if (isNetworkError(finalPush)) {
      throw new Error(`git push не удался из-за сети (после ${NETWORK_RETRIES} повторов): ${finalPush.stderr.trim() || finalPush.stdout.trim()}`)
    }
    throw new Error(`git push отклонён: ${finalPush.stderr.trim()} (сначала выполните pull)`)
  }

  // Держим pack компактным: история накапливает версии бинарных логов.
  await git(repoDir, ['gc', '--auto', '--quiet'], { allowFailure: true })
  return { committed: true, pushed: true }
}

/**
 * Snapshot-отправка: каждый push собирает актуальное дерево и создаёт
 * orphan-коммит без родителей, затем отправляет его `--force-with-lease`.
 *
 * Старая история ветки перестаёт быть достижимой из ветки; после успешного
 * push локальный reflog очищается и выполняется `git gc --prune=now`.
 * При lease-конфликте (другое устройство успело запушить) remote-дерево
 * объединяется с нашим через `git merge-tree --write-tree` (база — прежний
 * HEAD, т.е. состояние, из которого собрано рабочее дерево), и попытка
 * повторяется. Если merge дал конфликт — используем наше дерево (удаление
 * сильнее) и всё равно не затираем чужие файлы без попытки union.
 */
export async function snapshotCommitAndPush({
  repoDir,
  branch = 'main',
  message,
  name = 'dsh-sync',
  email = 'dsh-sync@localhost',
  retries = 3,
  // Явное разрешение конфликта (acceptLocalVersion/prune) сохраняет прежнюю
  // политику «наше дерево сильнее». Обычный push при расхождении лога одной
  // сессии берёт версию из зеркала и возвращает конфликт в отчёт, чтобы не
  // отбросить чужой хвост событий.
  logConflictPolicy = 'theirs',
} = {}) {
  const authorEnv = {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  }
  const headResult = await git(repoDir, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true })
  const previousHead = headResult.code === 0 ? headResult.stdout.trim() : ''
  const workTree = async () => {
    const indexFile = join(tmpdir(), `dsh-sync-index-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    const env = { GIT_INDEX_FILE: indexFile }
    try {
      if (previousHead !== '') await git(repoDir, ['read-tree', previousHead], { allowFailure: true, env })
      await git(repoDir, ['add', '-A', '--', '.'], { env, timeoutMs: GIT_PUSH_TIMEOUT_MS })
      const tree = await git(repoDir, ['write-tree'], { env })
      return tree.stdout.trim()
    } finally {
      await rm(indexFile, { force: true }).catch(() => {})
    }
  }
  const treeOf = async (rev) => {
    const result = await git(repoDir, ['rev-parse', `${rev}^{tree}`], { allowFailure: true })
    return result.code === 0 ? result.stdout.trim() : ''
  }
  const workTreeSha = await workTree()
  let tree = workTreeSha
  let lastError = ''
  let currentLocal = previousHead
  let logConflicts = []
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    // Свежее состояние remote: expected — ровно то, что мы видели до push.
    const fetched = await git(repoDir, ['fetch', '--quiet', 'origin', branch], {
      allowFailure: true,
      timeoutMs: GIT_FETCH_TIMEOUT_MS,
      retries: 1,
    })
    const remoteHeadResult = fetched.code === 0
      ? await git(repoDir, ['rev-parse', '--verify', 'FETCH_HEAD'], { allowFailure: true })
      : { code: 1, stdout: '' }
    const remoteHead = remoteHeadResult.code === 0 ? remoteHeadResult.stdout.trim() : ''
    if (remoteHead !== '') {
      const remoteTree = await treeOf(remoteHead)
      if (remoteTree === workTreeSha) {
        // Деревья совпали: отправлять нечего, история уже актуальна.
        return { committed: false, pushed: false, unchanged: true }
      }
      if (previousHead !== '' && previousHead !== remoteHead) {
        // remote ушёл вперёд, пока мы собирали снимок (например, второе
        // устройство успело переименовать сессию). Трёхстороннее слияние
        // сохраняет чистые чужие изменения; только конфликтующие файлы
        // остаются нашими (прежняя политика «удаление сильнее»).
        const merged = await mergeTreeKeepingOursOnConflict(repoDir, previousHead, workTreeSha, remoteHead, { logConflictPolicy })
        tree = merged.tree
        logConflicts = merged.logConflicts
      }
    }
    const messageText = String(message ?? 'dsh-sync: snapshot')
    // Обычная синхронизация — инкрементальный коммит с родителем (быстро, без
    // перезагрузки всего дерева). Orphan-снимок (scrub истории) нужен только
    // при удалении/миграции: тогда старые объекты не должны быть достижимы.
    const scrub = /удален|удалён|snapshot|миграц|scrub|cleanup/i.test(messageText)
    const parent = !scrub ? (remoteHead || previousHead) : ''
    const commitArgs = ['commit-tree', tree]
    if (parent !== '') commitArgs.push('-p', parent)
    commitArgs.push('-m', messageText)
    const commitResult = await git(repoDir, commitArgs, {
      allowFailure: true,
      env: authorEnv,
    })
    if (commitResult.code !== 0) throw new Error(`git commit-tree → ${commitResult.code}: ${commitResult.stderr.trim()}`)
    const newCommit = commitResult.stdout.trim()
    const update = await git(repoDir, ['update-ref', `refs/heads/${branch}`, newCommit, currentLocal || ''], { allowFailure: true })
    if (update.code !== 0) {
      lastError = `${update.stderr}${update.stdout}`.trim()
      continue
    }
    currentLocal = newCommit
    // Индекс приводим к новому дереву; рабочее дерево не трогаем.
    await git(repoDir, ['reset', '--quiet', '--mixed', newCommit], { allowFailure: true })
    const lease = `--force-with-lease=refs/heads/${branch}:${remoteHead}`
    const pushed = await git(repoDir, ['push', '--quiet', lease, 'origin', `${newCommit}:refs/heads/${branch}`], {
      allowFailure: true,
      timeoutMs: GIT_PUSH_TIMEOUT_MS,
      retries: attempt === 0 ? NETWORK_RETRIES : 0,
    })
    if (pushed.code === 0) {
      // Локальная история больше не достижима из ветки — вычищаем объекты.
      await git(repoDir, ['reflog', 'expire', '--expire=now', '--all'], { allowFailure: true, timeoutMs: GIT_PUSH_TIMEOUT_MS })
      await git(repoDir, ['gc', '--prune=now', '--quiet'], { allowFailure: true, timeoutMs: GIT_PUSH_TIMEOUT_MS })
      return { committed: true, pushed: true, commit: newCommit, attempts: attempt + 1, logConflicts }
    }
    lastError = `${pushed.stderr}${pushed.stdout}`.trim()
    if (!isPushRejected(lastError)) break
    await pause(retryBaseMs * 2 ** attempt)
  }
  throw new Error(`git push (snapshot) отклонён: ${lastError.slice(0, 400)}`)
}

/**
 * Трёхстороннее слияние деревьев без изменения рабочего дерева.
 * Чистые изменения remote сохраняются; unmerged-пути разрешаются версией
 * `ours` (если наш файл удалён — удалением). Возвращает наше дерево, если
 * git не смог построить слияние.
 */
async function mergeTreeKeepingOursOnConflict(repoDir, base, ours, theirs, { logConflictPolicy = 'theirs' } = {}) {
  const indexFile = join(tmpdir(), `dsh-sync-merge-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  const env = { GIT_INDEX_FILE: indexFile }
  const logConflicts = []
  try {
    const read = await git(repoDir, ['read-tree', '-m', base, ours, theirs], { allowFailure: true, env })
    if (read.code !== 0) return { tree: ours, logConflicts }
    const unmerged = await git(repoDir, ['ls-files', '-u', '-z'], { allowFailure: true, env })
    if (unmerged.code !== 0) return { tree: ours, logConflicts }
    const paths = [...new Set(
      unmerged.stdout.split('\0')
        .filter(Boolean)
        .map(line => line.slice(line.indexOf('\t') + 1)),
    )]
    const pick = async (rev, path) => {
      const entry = await git(repoDir, ['ls-tree', '-z', rev, '--', path], { allowFailure: true })
      const record = entry.stdout.split('\0').find(Boolean) ?? ''
      const match = record.match(/^(\d+) \w+ ([0-9a-f]+)\t/)
      if (entry.code === 0 && match) {
        await git(repoDir, ['update-index', '--add', '--cacheinfo', `${match[1]},${match[2]},${path}`], { env })
      } else {
        await git(repoDir, ['update-index', '--force-remove', '--', path], { env })
      }
    }
    const blob = async (rev, path) => {
      const result = await git(repoDir, ['show', `${rev}:${path}`], { allowFailure: true, raw: true })
      if (result.code !== 0) return null
      return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout, 'utf8')
    }
    for (const path of paths) {
      // Конфликт одного лога сессии: не затираем молча ни локальный, ни чужой
      // хвост. Обычный push сохраняет версию зеркала и сообщает о конфликте;
      // явное «принять локальную»/prune по-прежнему выбирает нашу версию.
      if (logConflictPolicy !== 'ours' && /^sessions\//.test(path) && /\/session[^/]*\.jsonl(?:\.zstd)?$/i.test(path)) {
        const oursBytes = await blob(ours, path)
        const theirsBytes = await blob(theirs, path)
        if (oursBytes !== null && theirsBytes !== null) {
          const relation = logRelation(oursBytes, theirsBytes)
          if (relation === 'localAhead' || relation === 'same') {
            await pick(ours, path)
          } else {
            await pick(theirs, path)
            if (relation === 'conflicts') logConflicts.push({ path, reason: 'divergence' })
          }
        } else if (theirsBytes !== null) {
          await pick(theirs, path)
          logConflicts.push({ path, reason: 'remote-kept' })
        } else if (oursBytes !== null) {
          await pick(ours, path)
          logConflicts.push({ path, reason: 'local-kept' })
        } else {
          await pick(ours, path)
        }
        continue
      }
      await pick(ours, path)
    }
    const written = await git(repoDir, ['write-tree'], { allowFailure: true, env })
    return { tree: written.code === 0 ? written.stdout.trim() : ours, logConflicts }
  } finally {
    await rm(indexFile, { force: true }).catch(() => {})
  }
}

/** Push отклонён из-за ушедшего вперёд remote (не сеть/авторизация)? */
export function isPushRejected(text) {
  // `[rejected]` и `cannot lock ref` — обе формы гонки двух push: во второй
  // remote-ссылка меняется между fetch и push. Обе лечатся fetch+rebase+retry.
  return /\[rejected\]|cannot lock ref|failed to lock|remote ref updated|stale info|fetch first|non-fast-forward|Updates were rejected|failed to push/i.test(String(text ?? ''))
}

/**
 * Подтянуть коммиты remote и переложить локальный коммит поверх них.
 * Возвращает false при конфликте/ошибке, не оставляя репозиторий в rebase.
 */
async function integrateRemoteForPush(repoDir, branch) {
  const fetched = await git(repoDir, ['fetch', '--quiet', 'origin', branch], {
    allowFailure: true,
    retries: NETWORK_RETRIES,
  })
  if (fetched.code !== 0) return false
  const rebased = await git(repoDir, ['rebase', '--quiet', 'FETCH_HEAD'], { allowFailure: true })
  if (rebased.code !== 0) {
    await git(repoDir, ['rebase', '--abort'], { allowFailure: true })
    return false
  }
  return true
}
