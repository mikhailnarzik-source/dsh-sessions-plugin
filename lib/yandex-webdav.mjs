/**
 * Общие утилиты облачных бэкендов (аудит 23, пункт 7).
 *
 * Модуль зависит только от `node:*` и не импортирует бэкенды — поэтому циклов
 * нет: `yandex.mjs` (REST API), `webdav.mjs` (WebDAV) и `folder.mjs` (локальная
 * папка облачного клиента) берут отсюда одно и то же:
 *
 * - преобразование путей: `normalizeRel`, `normalizeRootPath`, `remotePath`,
 *   `relativeRemotePath`, `localPath`;
 * - обход локального кеша `walkFiles` и ограничение параллельности `mapLimit`;
 * - `statOrNull` — «файла нет» вместо исключения;
 * - смысл HTTP-статусов облака `cloudStatusKind`/`isQuotaText` (401/403/404/507).
 *
 * Что НЕ слито намеренно (разное поведение, а не дубль):
 *
 * - листинг облака: у Яндекса — REST `GET /v1/disk/resources?path=`, у WebDAV —
 *   `PROPFIND depth: 1`, у папки — `readdir`. Общими остаются только обход и
 *   относительные пути; протоколы разные, поэтому `listRemote` живут в бэкендах.
 * - создание папки: REST `PUT /resources?path=` против WebDAV `MKCOL`.
 * - кодирование пути: REST кодирует весь `?path=` через `encodeURIComponent`
 *   (слэши как `%2F`), WebDAV — `encodeURI` сегментов URL. `remotePath` отдаёт
 *   путь без кодирования, кодирует транспорт.
 * - повторы io-ошибок (`retryIo`) и фильтры конфликтных копий облачного клиента —
 *   только у папки (`folder.mjs`); у REST/WebDAV свои повторы сетевых ошибок.
 * - `.part` (хвост незаконченного скачивания) — только у WebDAV: это потоковое
 *   скачивание с докачкой, а не свойство облака.
 */
import { readdir, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Служебные каталоги локального кеша: в облако не отправляются ни одним бэкендом. */
export const DEFAULT_SKIP_DIRS = new Set(['.git', 'node_modules'])

/** Предел вложенности относительного пути зеркала (`sessions/p/<id>/<файл>` — 4). */
export const MAX_REL_DEPTH = 64
/** Предел вложенности обхода локального кеша каталогов. */
export const MAX_WALK_DEPTH = 64
/** Предел числа записей в обходе локального кеша (и листинге облака). */
export const MAX_WALK_ENTRIES = 200_000

/**
 * Небезопасный путь элемента зеркала: `..`, диск/абсолютный путь, слишком
 * глубокая вложенность. Код `path/unsafe` — вызывающий отличает порчу входа
 * от ошибок ввода-вывода.
 */
export class UnsafePathError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UnsafePathError'
    this.code = 'path/unsafe'
  }
}

/**
 * Безопасный относительный путь зеркала.
 *
 * Путь приходит с чужой машины (облако, зеркало, файл-метаданные): `../../x`
 * или `C:\Windows\...` не должны вывести запись/скачивание за пределы кеша.
 * Функция нормализует разделители и ведущие слэши (как `normalizeRel`), но
 * отвергает:
 * - сегменты `..` (выход из корня);
 * - сегменты с `:` (диск/поток Windows вроде `C:`), `\0` и управляющие;
 * - вложенность больше `maxDepth`.
 *
 * @param {unknown} rel путь из облака/зеркала
 * @param {{ maxDepth?: number }} [options]
 * @returns {string} нормализованный относительный путь через «/»
 * @throws {UnsafePathError}
 */
export function safeRel(rel, options = {}) {
  const maxDepth = Number.isFinite(options.maxDepth) && options.maxDepth > 0
    ? Math.trunc(options.maxDepth)
    : MAX_REL_DEPTH
  const value = String(rel ?? '').replace(/\\/g, '/')
  if (value.includes('\0')) throw new UnsafePathError('путь элемента содержит NUL')
  const parts = []
  for (const rawPart of value.split('/')) {
    if (rawPart === '' || rawPart === '.') continue
    if (rawPart === '..') throw new UnsafePathError(`путь элемента выходит из корня зеркала: ${value}`)
    // «C:», «C:file», «file:stream» — диск/поток Windows, а не имя в зеркале.
    if (/^[A-Za-z]:/.test(rawPart) || rawPart.includes(':')) {
      throw new UnsafePathError(`путь элемента похож на абсолютный/диск: ${value}`)
    }
    if (/[\u0000-\u001f]/.test(rawPart)) throw new UnsafePathError('путь элемента содержит управляющие символы')
    parts.push(rawPart)
  }
  if (parts.length > maxDepth) throw new UnsafePathError(`путь элемента слишком глубокий: ${parts.length} > ${maxDepth}`)
  return parts.join('/')
}

/**
 * Локальный путь элемента кеша: `localPath(repoDir, 'sessions/p/x')`.
 *
 * Относительный путь проверяется `safeRel`, а результат дополнительно
 * сверяется с корнем: даже если правило выше пропустит что-то платформенное,
 * файл не окажется за пределами `repoDir`.
 */
export function localPath(root, rel) {
  const safe = safeRel(rel)
  const base = resolve(String(root))
  const target = resolve(base, ...safe.split('/').filter(Boolean))
  const relCheck = relative(base, target)
  if (relCheck !== '' && (relCheck.startsWith('..') || isAbsolute(relCheck))) {
    throw new UnsafePathError(`путь элемента выходит за пределы кеша: ${rel}`)
  }
  return target
}

/** Смысл HTTP-статуса облака — общий для REST и WebDAV. */
export const CLOUD_STATUS = Object.freeze({
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  tooManyRequests: 429,
  quota: 507,
})

/** Текст ошибки про кончившееся место: Яндекс отдаёт это и в теле ответа. */
const QUOTA_PATTERN = /507|quota|insufficient storage|not enough space|места на диске|недостаточно места|переполнен/i

/**
 * Путь элемента зеркала: без ведущих и хвостовых слэшей, всегда через «/».
 * Терпит обратные слэши Windows и `null`.
 */
export function normalizeRel(rel) {
  return String(rel ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

/**
 * Корень облачной папки в виде URL-пути: `'dsh-sync'` → `'/dsh-sync'`,
 * `'/dsh-sync/'` → `'/dsh-sync'`. Пустая строка остаётся корнем `/` — так же,
 * как раньше в yandex.mjs/webdav.mjs (намеренно не подменяем её значением по
 * умолчанию: пустой `*Path` в настройках — это выбор пользователя).
 */
export function normalizeRootPath(path, fallback = 'dsh-sync') {
  const source = path === undefined || path === null ? fallback : String(path)
  return `/${source.replace(/^\/+|\/+$/g, '')}`
}

/**
 * URL-путь элемента облака: `/dsh-sync/sessions/p/s-1/log`.
 * Кодирование — задача транспорта (REST кодирует `?path=`, WebDAV — `encodeURI`).
 */
export function remotePath(root, rel) {
  const base = String(root ?? '').replace(/\/+$/, '')
  return `${base}/${normalizeRel(rel)}`.replace(/\/{2,}/g, '/')
}

/** Обратное к `remotePath`: путь облака → путь относительно корня зеркала. */
export function relativeRemotePath(root, remote) {
  const base = String(root ?? '').replace(/\/+$/, '')
  const value = String(remote ?? '')
  if (base === '') return value.replace(/^\/+/, '')
  // Сам корень (с хвостовым слэшем и без) — пустой относительный путь.
  if (value === base || value === `${base}/`) return ''
  const prefix = `${base}/`
  // Как и прежний `replace`, путь не под корнем отдаём без ведущих слэшей.
  return value.startsWith(prefix) ? value.slice(prefix.length) : value.replace(/^\/+/, '')
}

/** `stat` или `null`, если файла нет. Прочие ошибки (EACCES, EBUSY…) — наружу. */
export async function statOrNull(path) {
  try {
    return await stat(path)
  }
  catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

/**
 * Обойти файлы каталога и сложить в `out` пары `{ absolute, rel }`, где `rel`
 * всегда через «/». Общий обход для облачных бэкендов и папки-зеркала.
 *
 * @param dir каталог
 * @param base корень, относительно которого считается `rel`
 * @param out массив, куда складываются файлы
 * @param options:
 *   - `skipDirs` — Set имён каталогов (по умолчанию `.git`, `node_modules`);
 *   - `skipDir(entry)` — дополнительный фильтр каталогов (конфликтные копии);
 *   - `skipFile(entry)` — фильтр файлов (`.part`, временные файлы клиента);
 *   - `readdir` — своя реализация чтения каталога (у папки — с повторами io);
 *   - `onReaddirError` — `'skip'` (по умолчанию: кеша может не быть) или
 *     `'throw'` (локальная папка: ошибку повторили и пробрасываем).
 */
export async function walkFiles(dir, base, out, options = {}) {
  const skipDirs = options.skipDirs ?? DEFAULT_SKIP_DIRS
  const readdirImpl = options.readdir ?? readdir
  const onReaddirError = options.onReaddirError ?? 'skip'
  const maxDepth = Number.isFinite(options.maxDepth) && options.maxDepth >= 0
    ? Math.trunc(options.maxDepth)
    : MAX_WALK_DEPTH
  const maxEntries = Number.isFinite(options.maxEntries) && options.maxEntries > 0
    ? Math.trunc(options.maxEntries)
    : MAX_WALK_ENTRIES
  // Лимит посещённых записей на весь обход: общий счётчик во всех уровнях
  // рекурсии. Защищает от дерева-цикла (junction/symlink) и от чужой папки,
  // в которую случайно указали как в зеркало.
  const state = options.state ?? { visited: 0 }
  const depth = Number.isFinite(options.depth) ? Math.trunc(options.depth) : 0
  if (depth > maxDepth) {
    throw new UnsafePathError(`обход кеша: вложенность больше ${maxDepth} уровней (возможен цикл)`)
  }
  let entries
  try {
    entries = await readdirImpl(dir, { withFileTypes: true })
  }
  catch (error) {
    if (onReaddirError === 'throw') throw error
    // Облачный кеш мог ещё не создаться (первая синхронизация) — это не сбой.
    return
  }
  const nested = { ...options, state, depth: depth + 1 }
  for (const entry of entries) {
    state.visited += 1
    if (state.visited > maxEntries) {
      throw new UnsafePathError(`обход кеша: больше ${maxEntries} записей — проверьте, что repoDir указывает на зеркало`)
    }
    const absolute = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue
      if (typeof options.skipDir === 'function' && options.skipDir(entry)) continue
      // Те же опции на всех уровнях: фильтры не должны «терять» глубину.
      await walkFiles(absolute, base, out, nested)
      continue
    }
    if (!entry.isFile()) continue
    if (typeof options.skipFile === 'function' && options.skipFile(entry)) continue
    out.push({ absolute, rel: relative(base, absolute).split(sep).join('/') })
  }
}

/**
 * Проверить размер листинга облака: ответ сервера не должен быть безграничным.
 * @param {number} count сколько элементов пришло
 * @param {string} [label] что листали — для сообщения
 */
export function assertCloudListingSize(count, label = 'листинг облака') {
  if (!(Number(count) <= MAX_WALK_ENTRIES)) {
    throw new UnsafePathError(`${label}: больше ${MAX_WALK_ENTRIES} элементов — проверьте путь облачной папки (возможно, указан корень Диска)`)
  }
}

/**
 * Ограничить параллельность: не больше `limit` одновременных вызовов `worker`.
 * Общая замена трёх одинаковых реализаций (yandex/webdav/folder).
 */
export async function mapLimit(items, limit, worker) {
  const queue = [...items]
  const workers = Math.max(1, Math.min(Number(limit) || 1, queue.length))
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const item = queue.shift()
        if (item === undefined) return
        await worker(item)
      }
    }),
  )
}

/**
 * Смысл HTTP-статуса: `unauthorized` (401), `forbidden` (403), `not-found`
 * (404), `quota` (507 — место, 429 — лимит запросов, для резерва это одна
 * подсказка), `server` (5xx), `ok` (2xx), `other`.
 */
export function cloudStatusKind(status) {
  const code = Number(status)
  if (!Number.isFinite(code) || code <= 0) return 'other'
  if (code === CLOUD_STATUS.unauthorized) return 'unauthorized'
  if (code === CLOUD_STATUS.forbidden) return 'forbidden'
  if (code === CLOUD_STATUS.notFound) return 'not-found'
  if (code === CLOUD_STATUS.quota || code === CLOUD_STATUS.tooManyRequests) return 'quota'
  if (code >= 500) return 'server'
  if (code >= 200 && code < 300) return 'ok'
  return 'other'
}

/** Текст ошибки похож на «в облаке кончилось место» (507/quota/переполнен). */
export function isQuotaText(text) {
  return QUOTA_PATTERN.test(String(text ?? ''))
}
