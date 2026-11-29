/**
 * Тесты общего модуля облачных бэкендов (аудит 23, п.7).
 *
 * Проверяется то, что теперь единый источник для yandex.mjs/webdav.mjs/folder.mjs:
 * - нормализация путей и URL (`normalizeRel`, `normalizeRootPath`, `remotePath`,
 *   `relativeRemotePath`, `localPath`);
 * - общий обход файлов и ограничение параллельности;
 * - смысл HTTP-статусов 401/403/404/507/429 и «квота» по тексту;
 * - контракт бэкендов: публичные экспорты модулей, capabilities, единый
 *   интерфейс H5 (`normalizeBackend`) и заглушки неподдерживаемых операций.
 *
 * e2e через настоящий локальный HTTP-сервер и golden-идентичность запросов —
 * в `test/cloud-golden.test.mjs`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CLOUD_STATUS,
  DEFAULT_SKIP_DIRS,
  cloudStatusKind,
  isQuotaText,
  localPath,
  mapLimit,
  normalizeRel,
  normalizeRootPath,
  relativeRemotePath,
  remotePath,
  statOrNull,
  walkFiles,
} from '../lib/yandex-webdav.mjs'
import * as yandexModule from '../lib/yandex.mjs'
import * as folderModule from '../lib/folder.mjs'
import * as webdavModule from '../lib/webdav.mjs'

async function makeRoot() {
  return mkdtemp(join(tmpdir(), 'dsh-yandex-webdav-'))
}

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, ...rel.split('/'))
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content)
  }
}

// --- пути и URL --------------------------------------------------------------

test('normalizeRel: «/», «\\» и пустое значение приводятся к пути зеркала', () => {
  assert.equal(normalizeRel('sessions/p/x'), 'sessions/p/x')
  assert.equal(normalizeRel('/sessions/p/x/'), 'sessions/p/x')
  assert.equal(normalizeRel('sessions\\p\\x'), 'sessions/p/x')
  assert.equal(normalizeRel(''), '')
  assert.equal(normalizeRel(null), '')
  assert.equal(normalizeRel(undefined), '')
})

test('normalizeRootPath: корень облачной папки всегда начинается со слэша', () => {
  assert.equal(normalizeRootPath('dsh-sync'), '/dsh-sync')
  assert.equal(normalizeRootPath('/dsh-sync'), '/dsh-sync')
  assert.equal(normalizeRootPath('/dsh-sync/'), '/dsh-sync')
  assert.equal(normalizeRootPath('///dsh-sync///'), '/dsh-sync')
  assert.equal(normalizeRootPath(undefined), '/dsh-sync')
  assert.equal(normalizeRootPath(null, 'backup'), '/backup')
  // Пустая строка — осознанный выбор «корень диска», её не подменяем.
  assert.equal(normalizeRootPath(''), '/')
})

test('remotePath и relativeRemotePath: сборка и разбор пути облака', () => {
  const root = '/dsh-sync'
  assert.equal(remotePath(root, 'sessions/p/x'), '/dsh-sync/sessions/p/x')
  assert.equal(remotePath(root, '/sessions/p/x/'), '/dsh-sync/sessions/p/x')
  assert.equal(remotePath('/dsh-sync///', 'projects.json'), '/dsh-sync/projects.json')
  // Кодирование — задача транспорта: в общем пути пробел и # остаются как есть.
  assert.equal(remotePath(root, 'sessions/p/имя #1.json'), '/dsh-sync/sessions/p/имя #1.json')

  assert.equal(relativeRemotePath(root, '/dsh-sync/sessions/p/x'), 'sessions/p/x')
  assert.equal(relativeRemotePath('/dsh-sync/', '/dsh-sync/sessions/p/x'), 'sessions/p/x')
  assert.equal(relativeRemotePath(root, '/dsh-sync'), '')
  assert.equal(relativeRemotePath(root, '/dsh-sync/'), '')
})

test('localPath: путь кеша из пути зеркала', () => {
  const root = join(tmpdir(), 'cache')
  assert.equal(localPath(root, 'sessions/p/x'), join(root, 'sessions', 'p', 'x'))
  assert.equal(localPath(root, '/sessions\\p\\x/'), join(root, 'sessions', 'p', 'x'))
  assert.equal(localPath(root, ''), root)
})

test('statOrNull: отсутствие файла — null, существующий — stat', async () => {
  const root = await makeRoot()
  try {
    await writeTree(root, { 'a.txt': 'a' })
    const info = await statOrNull(join(root, 'a.txt'))
    assert.equal(info.isFile(), true)
    assert.equal(info.size, 1)
    assert.equal(await statOrNull(join(root, 'нет.txt')), null)
    // ENOTDIR: родитель — файл, а не каталог.
    assert.equal(await statOrNull(join(root, 'a.txt', 'child')), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- обход и параллельность -------------------------------------------------

test('walkFiles: относительные пути через «/», служебные каталоги и фильтры', async () => {
  const root = await makeRoot()
  try {
    await writeTree(root, {
      'projects.json': '{}',
      'sessions/p/s-1/session.v4.jsonl.zstd': 'лог',
      'attachments/a.bin': 'bin',
      '.git/config': 'git',
      'node_modules/pkg/index.js': 'js',
      'sessions/p/s-1/session.v4.jsonl.zstd.part': 'part',
      'конфликт (копия).txt': 'x',
      'конфликт (копия)/inner.txt': 'x',
    })
    const all = []
    await walkFiles(root, root, all)
    const rels = all.map(item => item.rel).sort()
    assert.deepEqual(rels, [
      'attachments/a.bin',
      'projects.json',
      'sessions/p/s-1/session.v4.jsonl.zstd',
      'sessions/p/s-1/session.v4.jsonl.zstd.part',
      'конфликт (копия).txt',
      'конфликт (копия)/inner.txt',
    ])
    // `.git` и `node_modules` не обходятся, размер служебных путей не важен.
    assert.equal(rels.some(rel => rel.startsWith('.git') || rel.startsWith('node_modules')), false)
    for (const item of all) assert.equal(item.rel.includes('\\'), false)

    const webdavLike = []
    await walkFiles(root, root, webdavLike, { skipFile: entry => entry.name.endsWith('.part') })
    assert.equal(webdavLike.some(item => item.rel.endsWith('.part')), false)

    const folderLike = []
    await walkFiles(root, root, folderLike, {
      skipDir: entry => /копия/.test(entry.name),
      skipFile: entry => entry.name.endsWith('.part'),
    })
    // Конфликтная копия-каталог пропущена целиком; файл «…(копия).txt» — обычный.
    assert.equal(folderLike.some(item => item.rel.startsWith('конфликт (копия)/')), false)
    assert.equal(folderLike.some(item => item.rel.endsWith('.part')), false)
    assert.equal(folderLike.length, 4)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('walkFiles: отсутствие каталога — пусто; ошибка обхода — по режиму', async () => {
  const root = await makeRoot()
  try {
    const missing = []
    await walkFiles(join(root, 'нет-такого'), join(root, 'нет-такого'), missing)
    assert.deepEqual(missing, [])

    // Облачный кеш может отсутствовать — ошибку чтения глотаем (режим по умолчанию).
    const swallowed = []
    await walkFiles(root, root, swallowed, {
      readdir: async () => { throw new Error('нет доступа') },
    })
    assert.deepEqual(swallowed, [])

    // Папка-зеркало: io-ошибку повторили и пробрасываем наружу.
    await assert.rejects(
      () => walkFiles(root, root, [], {
        readdir: async () => { throw new Error('файл занят') },
        onReaddirError: 'throw',
      }),
      /файл занят/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('определения обхода: служебные каталоги по умолчанию — .git и node_modules', () => {
  assert.deepEqual([...DEFAULT_SKIP_DIRS].sort(), ['.git', 'node_modules'])
})

test('mapLimit: все элементы обработаны, параллельность не выше лимита', async () => {
  const items = Array.from({ length: 10 }, (_, index) => index)
  let active = 0
  let peak = 0
  const seen = []
  await mapLimit(items, 3, async (item) => {
    active += 1
    peak = Math.max(peak, active)
    seen.push(item)
    await new Promise(resolve => setTimeout(resolve, 5))
    active -= 1
  })
  assert.deepEqual(seen.sort((a, b) => a - b), items)
  assert.ok(peak <= 3, `параллельность ${peak} > 3`)

  const empty = []
  await mapLimit([], 4, async () => { empty.push(1) })
  assert.deepEqual(empty, [])

  const single = []
  await mapLimit(['a'], 8, async (item) => { single.push(item) })
  assert.deepEqual(single, ['a'])
})

// --- HTTP-статусы и квота ----------------------------------------------------

test('cloudStatusKind: 401/403/404/429/507 и прочие статусы', () => {
  assert.equal(cloudStatusKind(CLOUD_STATUS.unauthorized), 'unauthorized')
  assert.equal(cloudStatusKind(CLOUD_STATUS.forbidden), 'forbidden')
  assert.equal(cloudStatusKind(CLOUD_STATUS.notFound), 'not-found')
  assert.equal(cloudStatusKind(CLOUD_STATUS.tooManyRequests), 'quota')
  assert.equal(cloudStatusKind(CLOUD_STATUS.quota), 'quota')
  assert.equal(cloudStatusKind(500), 'server')
  assert.equal(cloudStatusKind(200), 'ok')
  assert.equal(cloudStatusKind(204), 'ok')
  assert.equal(cloudStatusKind(418), 'other')
  assert.equal(cloudStatusKind(0), 'other')
  assert.equal(cloudStatusKind(undefined), 'other')
  assert.equal(cloudStatusKind('401'), 'unauthorized')
})

test('isQuotaText: «кончилось место» узнаётся по телу ответа', () => {
  for (const text of ['507', 'insufficient storage', 'Not enough space', 'на диске недостаточно места', 'хранилище переполнено']) {
    assert.equal(isQuotaText(text), true, text)
  }
  for (const text of ['network error', '401 unauthorized', 'timeout', '']) {
    assert.equal(isQuotaText(text), false, text)
  }
})

// --- контракт публичного API ------------------------------------------------

test('публичные экспорты бэкендов не изменились', async () => {
  assert.deepEqual(Object.keys(yandexModule).sort(), ['createYandexBackend', 'probeYandex'])
  assert.deepEqual(Object.keys(folderModule).sort(), [
    'DEFAULT_CONCURRENCY',
    'IO_RETRIES',
    'createFolderBackend',
    'listFolderFiles',
    'probeFolder',
    'retryIo',
    'sameFolder',
    'transientIoError',
  ])
  assert.deepEqual(Object.keys(webdavModule).sort(), [
    'BACKEND_METHODS',
    'DEFAULT_CONCURRENCY',
    'FILE_TIMEOUT_MS',
    'LIGHT_PROBE_TIMEOUT_DEFAULT_MS',
    'LIGHT_PROBE_TIMEOUT_MAX_MS',
    'LIGHT_PROBE_TIMEOUT_MIN_MS',
    'MAX_BACKUP_FILE_BYTES',
    'QUARANTINE_DIR',
    'REMOVE_QUEUE_FILE',
    'REMOVE_QUEUE_LIMIT',
    'RESERVE_CODES',
    'RESERVE_ERROR_CODES',
    'SECONDARY_CONCURRENCY',
    'SECONDARY_FILE_TIMEOUT_MS',
    'SECONDARY_OPERATION_TIMEOUT_MS',
    'WEBDAV_CAPABILITIES',
    'backendCapabilities',
    'classifyReserveError',
    'clearRemoveQueue',
    'createWebdavBackend',
    'decodeSegment',
    'enqueueRemove',
    'lightProbeTimeoutMs',
    'normalizeBackend',
    'normalizeRel',
    'parsePropfind',
    'probeWebdav',
    'readRemoveQueue',
    'removeQueuePath',
    'reserveError',
    'reserveErrorHint',
    'unsupportedOperation',
    'writeRemoveQueue',
  ])
})

test('контракт WebDAV: методы, capabilities, таймауты — как до рефакторинга', () => {
  assert.deepEqual([...webdavModule.BACKEND_METHODS], ['list', 'sync', 'commit', 'remove', 'lightProbe'])
  assert.deepEqual({ ...webdavModule.WEBDAV_CAPABILITIES }, {
    list: true,
    sync: true,
    commit: true,
    remove: true,
    lightProbe: true,
  })
  assert.deepEqual({ ...webdavModule.RESERVE_CODES }, {
    ok: 'reserve/ok',
    unsupported: 'reserve/unsupported',
    unauthorized: 'reserve/unauthorized',
    timeout: 'reserve/timeout',
    failed: 'reserve/probe-failed',
  })

  const backend = webdavModule.createWebdavBackend({
    backend: 'webdav',
    repoDir: join(tmpdir(), 'dsh-contract-cache'),
    webdavLogin: 'user',
    webdavPassword: 'app-pass',
    webdavPath: 'dsh-sync',
  })
  assert.equal(backend.kind, 'webdav')
  assert.equal(backend.timeoutMs, webdavModule.FILE_TIMEOUT_MS)
  for (const method of ['list', 'sync', 'commit', 'remove', 'lightProbe']) {
    assert.equal(typeof backend[method], 'function', `метод ${method}`)
  }
  assert.deepEqual(webdavModule.backendCapabilities(backend), {
    list: true,
    sync: true,
    commit: true,
    remove: true,
    lightProbe: true,
  })
  const normalized = webdavModule.normalizeBackend(backend)
  assert.equal(normalized.kind, 'webdav')
  assert.equal(normalized.supports('lightProbe'), true)
})

test('контракт Яндекс.Диска: sync/commit без заявленных capabilities', async () => {
  const backend = yandexModule.createYandexBackend({
    backend: 'yandex',
    repoDir: join(tmpdir(), 'dsh-contract-yandex'),
    yandexToken: '',
    yandexPath: 'dsh-sync',
  })
  assert.equal(backend.kind, 'yandex')
  assert.equal(typeof backend.sync, 'function')
  assert.equal(typeof backend.commit, 'function')
  assert.equal(backend.capabilities, undefined)
  assert.deepEqual(webdavModule.backendCapabilities(backend), {
    list: false,
    sync: true,
    commit: true,
    remove: false,
    lightProbe: false,
  })
  // Неподдерживаемая операция — понятная ошибка reserve/unsupported, не TypeError.
  const normalized = webdavModule.normalizeBackend(backend)
  assert.equal(normalized.supports('sync'), true)
  assert.equal(normalized.supports('remove'), false)
  await assert.rejects(() => normalized.remove('x'), (error) => {
    assert.equal(error.code, webdavModule.RESERVE_CODES.unsupported)
    assert.match(error.message, /не поддерживает операцию «remove»/)
    return true
  })
})

test('контракт папки-облака: sync/commit/compare, capabilities выводятся', async () => {
  const backend = folderModule.createFolderBackend({
    repoDir: join(tmpdir(), 'dsh-contract-folder-cache'),
    folderDir: join(tmpdir(), 'dsh-contract-folder-cloud'),
  })
  assert.equal(backend.kind, 'folder')
  assert.equal(typeof backend.sync, 'function')
  assert.equal(typeof backend.commit, 'function')
  assert.equal(typeof backend.compare, 'function')
  assert.equal(backend.capabilities, undefined)
  assert.deepEqual(webdavModule.backendCapabilities(backend), {
    list: false,
    sync: true,
    commit: true,
    remove: false,
    lightProbe: false,
  })
})
