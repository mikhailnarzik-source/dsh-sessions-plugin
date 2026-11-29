/**
 * Golden-проверка идентичности запросов облачных бэкендов (аудит 23, п.7).
 *
 * Зачем: рефакторинг «слить yandex.mjs с webdav/folder» не должен изменить ни
 * одного запроса к облаку — ни URL (путь + query), ни метода, ни заголовков,
 * ни порядка запросов. Тест поднимает настоящий локальный HTTP-сервер, который
 * притворяется REST API Яндекс.Диска и WebDAV, и пишет журнал запросов так, как
 * его видит сервер. Адрес подменяется только на транспортном уровне (fetch
 * переписывает хост на `127.0.0.1`), поэтому бэкенды работают своим кодом без
 * тестовых лазеек.
 *
 * Журнал каждого сценария лежит в `test/fixtures/cloud-golden/<сценарий>.json`
 * и снят ДО рефакторинга (1.0.97). Пересъёмка — осознанное изменение контракта:
 *
 *     $env:DSH_GOLDEN_CAPTURE='1'; node --import ./test/setup.mjs --test test/cloud-golden.test.mjs
 *
 * Сценарии детерминированы: по одному файлу, concurrency = 1, обход каталогов
 * последовательный. Поэтому журнал можно сравнивать целиком, включая порядок.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createYandexBackend } from '../lib/yandex.mjs'
import { createWebdavBackend } from '../lib/webdav.mjs'

const CAPTURE = process.env.DSH_GOLDEN_CAPTURE === '1'
const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/cloud-golden/', import.meta.url))
const YANDEX_API = 'https://cloud-api.yandex.net'
const YANDEX_API_HOST = 'cloud-api.yandex.net'
const WEBDAV_BASE = 'https://webdav.yandex.ru'
const WEBDAV_HOST = 'webdav.yandex.ru'
const WEBDAV_ROOT = '/dsh-sync'
const REL = 'sessions/p/s-1/session.v4.jsonl.zstd'
const YANDEX_TOKEN = 'golden-token'
const WEBDAV_LOGIN = 'golden-user'
const WEBDAV_PASSWORD = 'golden-pass'

/**
 * Заголовки, которые формирует код бэкендов. Служебные заголовки undici
 * (host, connection, accept-encoding…) не пишем: они зависят от версии Node,
 * а не от нашего кода.
 */
const CODE_HEADERS = ['authorization', 'content-type', 'content-length', 'depth', 'destination', 'overwrite', 'range']

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function pickHeaders(headers) {
  const picked = {}
  for (const name of CODE_HEADERS) {
    if (headers[name] !== undefined) picked[name] = String(headers[name])
  }
  return picked
}

async function readBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks)
}

/** Строка журнала: журнал пишется в `finish`, когда статус уже известен. */
function logRequest(cloud, request, response) {
  const entry = {
    method: String(request.method ?? 'GET').toUpperCase(),
    path: String(request.url ?? ''),
    host: String(request.headers['x-dsh-original-host'] ?? 'local-transfer'),
    headers: pickHeaders(request.headers),
    requestBytes: 0,
    status: 0,
  }
  response.on('finish', () => {
    entry.status = response.statusCode
    cloud.log.push(entry)
  })
  return entry
}

/**
 * Поддельное облако: REST API Яндекс.Диска и WebDAV на одном локальном порту.
 * `mode`: `ok` — обычная работа; `unauthorized` — всё отвечает 401;
 * `quota-on-put` — WebDAV PUT отвечает 507 (кончилось место).
 */
async function startCloud(mode = 'ok') {
  const dirs = new Set()
  const files = new Map()
  const log = []
  const sockets = new Set()
  const cloud = { mode, dirs, files, log, base: '', async close() {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  } }

  const propfindXml = (rel) => {
    const self = rel === '' ? `${WEBDAV_ROOT}/` : `${WEBDAV_ROOT}/${rel}/`
    const rows = [`<d:response><d:href>${self}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`]
    const prefix = rel === '' ? `${WEBDAV_ROOT}/` : `${WEBDAV_ROOT}/${rel}/`
    for (const dir of dirs) {
      if (dir === WEBDAV_ROOT || !dir.startsWith(prefix)) continue
      const rest = dir.slice(prefix.length)
      if (rest === '' || rest.includes('/')) continue
      rows.push(`<d:response><d:href>${prefix}${rest}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`)
    }
    for (const [file, buffer] of files) {
      if (!file.startsWith(prefix)) continue
      const rest = file.slice(prefix.length)
      if (rest === '' || rest.includes('/')) continue
      rows.push(`<d:response><d:href>${prefix}${rest}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${buffer.length}</d:getcontentlength><d:getlastmodified>Fri, 20 Nov 2026 09:00:00 GMT</d:getlastmodified></d:prop></d:propstat></d:response>`)
    }
    return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${rows.join('')}</d:multistatus>`
  }

  const handler = async (request, response) => {
    const entry = logRequest(cloud, request, response)
    const send = (status, body, headers = {}) => {
      response.writeHead(status, headers)
      response.end(body ?? null)
    }
    try {
      if (mode === 'unauthorized') {
        request.resume()
        send(401, 'unauthorized')
        return
      }
      const url = new URL(String(request.url ?? '/'), 'http://cloud.local')
      const pathname = decodeURIComponent(url.pathname)
      const method = String(request.method ?? 'GET').toUpperCase()
      // Тело читаем у всех методов: так в журнал попадает и размер тела (в том
      // числе XML у PROPFIND), и сервер не зависает на непрочитанном stream.
      const body = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readBody(request)
      entry.requestBytes = body.length

      // --- REST API Яндекс.Диска ------------------------------------------
      if (pathname === '/v1/disk/resources' && method === 'GET') {
        const target = url.searchParams.get('path') ?? '/'
        if (!dirs.has(target) && !files.has(target)) return send(404, '{"error":"NotFound"}')
        const prefix = target === '/' ? '/' : `${target}/`
        const items = []
        for (const dir of dirs) {
          if (dir === target || !dir.startsWith(prefix)) continue
          const rest = dir.slice(prefix.length)
          if (rest === '' || rest.includes('/')) continue
          items.push({ type: 'dir', name: rest, path: dir })
        }
        for (const [file, buffer] of files) {
          if (!file.startsWith(prefix)) continue
          const rest = file.slice(prefix.length)
          if (rest === '' || rest.includes('/')) continue
          items.push({ type: 'file', name: rest, path: file, size: buffer.length, sha256: sha256(buffer) })
        }
        return send(200, JSON.stringify({ _embedded: { items } }), { 'content-type': 'application/json' })
      }
      if (pathname === '/v1/disk/resources' && method === 'PUT') {
        const target = url.searchParams.get('path')
        if (dirs.has(target) || files.has(target)) return send(409, 'exists')
        dirs.add(target)
        return send(201)
      }
      if (pathname === '/v1/disk/resources' && method === 'DELETE') {
        files.delete(url.searchParams.get('path'))
        return send(204)
      }
      if (pathname === '/v1/disk/resources/download') {
        const target = url.searchParams.get('path')
        if (!files.has(target)) return send(404, 'no file')
        return send(200, JSON.stringify({ href: `${cloud.base}/transfer/download?path=${encodeURIComponent(target)}` }), { 'content-type': 'application/json' })
      }
      if (pathname === '/v1/disk/resources/upload') {
        const target = url.searchParams.get('path')
        return send(200, JSON.stringify({ href: `${cloud.base}/transfer/upload?path=${encodeURIComponent(target)}` }), { 'content-type': 'application/json' })
      }
      if (pathname === '/transfer/download') {
        const buffer = files.get(url.searchParams.get('path'))
        if (buffer === undefined) return send(404, 'no file')
        return send(200, buffer)
      }
      if (pathname === '/transfer/upload') {
        files.set(url.searchParams.get('path'), body)
        return send(201)
      }

      // --- WebDAV ----------------------------------------------------------
      if (pathname === WEBDAV_ROOT || pathname.startsWith(`${WEBDAV_ROOT}/`)) {
        const rel = pathname === WEBDAV_ROOT || pathname === `${WEBDAV_ROOT}/`
          ? ''
          : pathname.slice(WEBDAV_ROOT.length + 1).replace(/\/+$/, '')
        const absolute = rel === '' ? WEBDAV_ROOT : `${WEBDAV_ROOT}/${rel}`
        if (method === 'PROPFIND') {
          const isDir = rel === '' || dirs.has(absolute)
          if (!isDir && !files.has(absolute)) return send(404, 'not found')
          return send(207, propfindXml(rel), { 'content-type': 'application/xml; charset=utf-8' })
        }
        if (method === 'MKCOL') {
          if (dirs.has(absolute)) return send(405)
          dirs.add(absolute)
          return send(201)
        }
        if (method === 'PUT') {
          if (mode === 'quota-on-put') return send(507, 'insufficient storage')
          files.set(absolute, body)
          return send(201)
        }
        if (method === 'GET') {
          const buffer = files.get(absolute)
          if (buffer === undefined) return send(404, 'not found')
          return send(200, buffer)
        }
        if (method === 'DELETE') {
          files.delete(absolute)
          return send(204)
        }
      }
      send(500, 'unexpected')
    } catch (error) {
      if (!response.headersSent) response.writeHead(500)
      response.end(String(error?.message ?? error))
    }
  }

  const server = createServer((request, response) => {
    handler(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.destroy()
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  cloud.base = `http://127.0.0.1:${server.address().port}`
  return cloud
}

/**
 * Подменить адрес облака на локальный сервер. Хост переписывается только для
 * двух API-хостов бэкендов; ссылки на передачу файлов (href от API) уже local.
 * Оригинальный хост попадает на сервер заголовком, чтобы журнал мог его
 * проверить, — сам бэкенд об этом заголовке не знает.
 */
function installFetch(cloud) {
  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init = {}) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw)
    if (url.hostname !== YANDEX_API_HOST && url.hostname !== WEBDAV_HOST) return realFetch(input, init)
    const headers = { ...(init.headers ?? {}), 'x-dsh-original-host': url.hostname }
    const forwarded = new URL(`${url.pathname}${url.search}`, cloud.base).href
    return realFetch(forwarded, { ...init, headers })
  }
  return () => {
    globalThis.fetch = realFetch
  }
}

async function withCloud(mode, run) {
  const cloud = await startCloud(mode)
  const restoreFetch = installFetch(cloud)
  const root = await mkdtemp(join(tmpdir(), 'dsh-cloud-golden-'))
  try {
    return await run({ cloud, root })
  } finally {
    restoreFetch()
    await cloud.close()
    await rm(root, { recursive: true, force: true })
  }
}

async function checkGolden(name, cloud) {
  const actual = JSON.parse(JSON.stringify(cloud.log))
  const path = join(FIXTURE_DIR, `${name}.json`)
  if (CAPTURE) {
    await mkdir(FIXTURE_DIR, { recursive: true })
    await writeFile(path, `${JSON.stringify({ scenario: name, note: 'журнал запросов сервера; снят до рефакторинга 1.0.97', requests: actual }, null, 2)}\n`, 'utf8')
    return
  }
  const expected = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(actual, expected.requests, `журнал запросов сценария «${name}» идентичен golden`)
  return actual
}

async function writeCacheFile(root, rel, content) {
  const target = join(root, ...rel.split('/'))
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content)
}

// --- Яндекс.Диск: REST -------------------------------------------------------

test('golden: yandex commit — те же URL, заголовки и порядок запросов', async () => {
  await withCloud('ok', async ({ cloud, root }) => {
    cloud.dirs.add(WEBDAV_ROOT) // корень уже есть: PUT папки ответит 409, как на реальном Диске
    const cache = join(root, 'cache')
    await writeCacheFile(cache, REL, 'лог сессии')

    const backend = createYandexBackend({ backend: 'yandex', repoDir: cache, yandexToken: YANDEX_TOKEN, yandexPath: 'dsh-sync' })
    const result = await backend.commit()

    assert.equal(result.uploaded, 1)
    assert.equal(cloud.files.get(`${WEBDAV_ROOT}/${REL}`).toString('utf8'), 'лог сессии')
    const actual = await checkGolden('yandex-commit', cloud)
    if (actual !== undefined) {
      for (const request of actual) {
        assert.ok([YANDEX_API_HOST, 'local-transfer'].includes(request.host), `хост запроса: ${request.host}`)
      }
      assert.equal(actual[0].headers.authorization, `OAuth ${YANDEX_TOKEN}`)
    }
  })
})

test('golden: yandex sync — те же URL, заголовки и порядок запросов', async () => {
  await withCloud('ok', async ({ cloud, root }) => {
    cloud.dirs.add(WEBDAV_ROOT)
    cloud.files.set(`${WEBDAV_ROOT}/projects.json`, Buffer.from('{"version":1}'))
    const cache = join(root, 'cache')

    const backend = createYandexBackend({ backend: 'yandex', repoDir: cache, yandexToken: YANDEX_TOKEN, yandexPath: 'dsh-sync' })
    await backend.sync()

    assert.equal(await readFile(join(cache, 'projects.json'), 'utf8'), '{"version":1}')
    const actual = await checkGolden('yandex-sync', cloud)
    if (actual !== undefined) assert.deepEqual(actual[0].headers.authorization, `OAuth ${YANDEX_TOKEN}`)
  })
})

test('golden: yandex 401 — один запрос и тот же текст ошибки', async () => {
  await withCloud('unauthorized', async ({ cloud, root }) => {
    const backend = createYandexBackend({ backend: 'yandex', repoDir: join(root, 'cache'), yandexToken: 'bad', yandexPath: 'dsh-sync' })
    await assert.rejects(() => backend.sync(), /не принял токен/)
    await checkGolden('yandex-401', cloud)
  })
})

// --- WebDAV ------------------------------------------------------------------

test('golden: webdav commit — те же URL, заголовки и порядок запросов', async () => {
  await withCloud('ok', async ({ cloud, root }) => {
    const cache = join(root, 'cache')
    await writeCacheFile(cache, REL, 'лог')
    const backend = createWebdavBackend({
      backend: 'webdav',
      repoDir: cache,
      webdavLogin: WEBDAV_LOGIN,
      webdavPassword: WEBDAV_PASSWORD,
      webdavPath: 'dsh-sync',
      concurrency: 1,
    }, { retryBaseMs: 5 })

    const result = await backend.commit()
    assert.equal(result.uploaded, 1)
    assert.equal(cloud.files.get(`${WEBDAV_ROOT}/${REL}`).toString('utf8'), 'лог')
    const actual = await checkGolden('webdav-commit', cloud)
    if (actual !== undefined) {
      const authorization = `Basic ${Buffer.from(`${WEBDAV_LOGIN}:${WEBDAV_PASSWORD}`).toString('base64')}`
      for (const request of actual) {
        assert.equal(request.host, WEBDAV_HOST)
        assert.deepEqual(request.headers.authorization, authorization)
      }
    }
  })
})

test('golden: webdav sync — те же URL, заголовки и порядок запросов', async () => {
  await withCloud('ok', async ({ cloud, root }) => {
    cloud.dirs.add(WEBDAV_ROOT)
    cloud.files.set(`${WEBDAV_ROOT}/projects.json`, Buffer.from('{"version":1}'))
    const cache = join(root, 'cache')
    const backend = createWebdavBackend({
      backend: 'webdav',
      repoDir: cache,
      webdavLogin: WEBDAV_LOGIN,
      webdavPassword: WEBDAV_PASSWORD,
      webdavPath: 'dsh-sync',
      concurrency: 1,
    }, { retryBaseMs: 5 })

    await backend.sync()
    assert.equal(await readFile(join(cache, 'projects.json'), 'utf8'), '{"version":1}')
    await checkGolden('webdav-sync', cloud)
  })
})

test('golden: webdav 401 — один запрос и тот же текст ошибки', async () => {
  await withCloud('unauthorized', async ({ cloud, root }) => {
    const backend = createWebdavBackend({
      backend: 'webdav',
      repoDir: join(root, 'cache'),
      webdavLogin: WEBDAV_LOGIN,
      webdavPassword: 'bad',
      webdavPath: 'dsh-sync',
    }, { retryBaseMs: 5 })
    await assert.rejects(() => backend.sync(), /не принял логин или пароль/)
    await checkGolden('webdav-401', cloud)
  })
})

test('golden: webdav 507 — квота доезжает тем же запросом', async () => {
  await withCloud('quota-on-put', async ({ cloud, root }) => {
    cloud.dirs.add(WEBDAV_ROOT)
    const cache = join(root, 'cache')
    await writeCacheFile(cache, 'projects.json', '{}')
    const backend = createWebdavBackend({
      backend: 'webdav',
      repoDir: cache,
      webdavLogin: WEBDAV_LOGIN,
      webdavPassword: WEBDAV_PASSWORD,
      webdavPath: 'dsh-sync',
      concurrency: 1,
    }, { retryBaseMs: 5 })

    await assert.rejects(() => backend.commit(), /507|место|квот/i)
    assert.equal(existsSync(join(cache, 'projects.json')), true)
    await checkGolden('webdav-quota', cloud)
  })
})

// --- e2e через настоящий локальный HTTP-сервер -------------------------------

test('e2e локальный http: webdav commit → sync переносит файлы между кешами', async () => {
  await withCloud('ok', async ({ cloud, root }) => {
    const base = {
      backend: 'webdav',
      webdavLogin: WEBDAV_LOGIN,
      webdavPassword: WEBDAV_PASSWORD,
      webdavPath: 'dsh-sync',
      concurrency: 2,
    }
    const cacheA = join(root, 'cache-a')
    const cacheB = join(root, 'cache-b')
    await writeCacheFile(cacheA, REL, 'лог сессии over http')
    await writeCacheFile(cacheA, 'projects.json', '{"version":1}')

    const backendA = createWebdavBackend({ ...base, repoDir: cacheA }, { retryBaseMs: 5 })
    const committed = await backendA.commit()
    assert.equal(committed.uploaded, 2)
    assert.equal(cloud.files.get(`${WEBDAV_ROOT}/${REL}`).toString('utf8'), 'лог сессии over http')

    const backendB = createWebdavBackend({ ...base, repoDir: cacheB }, { retryBaseMs: 5 })
    await backendB.sync()
    assert.equal(await readFile(join(cacheB, ...REL.split('/')), 'utf8'), 'лог сессии over http')
    assert.equal(await readFile(join(cacheB, 'projects.json'), 'utf8'), '{"version":1}')

    // Удалённый файл уезжает и из облака при следующем commit кеша A.
    await rm(join(cacheA, 'projects.json'))
    const after = await backendA.commit()
    assert.equal(after.removed, 1)
    assert.equal(cloud.files.has(`${WEBDAV_ROOT}/projects.json`), false)
  })
})

