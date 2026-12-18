import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createWebdavBackend, parsePropfind } from '../lib/webdav.mjs'
import { uploadProgressPath } from '../lib/progress.mjs'

/** Поддельный WebDAV: дерево в памяти, ответы PROPFIND в формате Яндекса. */
function fakeWebdav() {
  const files = new Map() // '/dsh-sync/a/b' -> Buffer
  const dirs = new Set(['/dsh-sync'])

  const handler = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = (init.method ?? 'GET').toUpperCase()
    const path = decodeURIComponent(parsed.pathname)

    if (!String(init.headers?.authorization ?? '').startsWith('Basic ')) {
      return new Response('unauthorized', { status: 401 })
    }
    const decoded = Buffer.from(String(init.headers.authorization).slice(6), 'base64').toString('utf8')
    if (decoded !== 'user:app-pass') return new Response('unauthorized', { status: 401 })

    if (method === 'PROPFIND') {
      const target = path.replace(/\/+$/, '') || '/'
      if (!dirs.has(target)) return new Response('not found', { status: 404 })
      const prefix = target === '/' ? '/' : `${target}/`
      const parts = ['<d:response><d:href>/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>']
      // сам каталог
      parts.push(`<d:response><d:href>${target}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`)
      for (const dir of dirs) {
        if (dir === target || !dir.startsWith(prefix)) continue
        if (dir.slice(prefix.length).includes('/')) continue
        parts.push(`<d:response><d:href>${dir}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`)
      }
      for (const [file, buffer] of files) {
        if (!file.startsWith(prefix)) continue
        if (file.slice(prefix.length).includes('/')) continue
        parts.push(`<d:response><d:href>${file}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${buffer.length}</d:getcontentlength><d:getlastmodified>Fri, 20 Nov 2026 09:00:00 GMT</d:getlastmodified></d:prop></d:propstat></d:response>`)
      }
      return new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${parts.join('')}</d:multistatus>`, { status: 207 })
    }

    if (method === 'PUT') {
      // Загрузка потоковая: тело может быть Readable, а не Buffer.
      const chunks = []
      if (init.body !== undefined && init.body !== null) {
        if (typeof init.body === 'string' || Buffer.isBuffer(init.body)) chunks.push(Buffer.from(init.body))
        else for await (const chunk of init.body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      files.set(path, Buffer.concat(chunks))
      return new Response(null, { status: 201 })
    }

    if (method === 'GET') {
      const buffer = files.get(path)
      if (buffer === undefined) return new Response('not found', { status: 404 })
      return new Response(buffer, { status: 200 })
    }

    if (method === 'MKCOL') {
      const target = path.replace(/\/+$/, '')
      if (dirs.has(target)) return new Response(null, { status: 405 })
      dirs.add(target)
      return new Response(null, { status: 201 })
    }

    if (method === 'DELETE') {
      files.delete(path)
      return new Response(null, { status: 204 })
    }

    return new Response('unexpected', { status: 500 })
  }

  return { dirs, files, handler }
}

test('разбор PROPFIND: файлы, каталоги и корень', () => {
  const xml = '<d:multistatus xmlns:d="DAV:">' +
    '<d:response><d:href>/dsh-sync/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>' +
    '<d:response><d:href>/dsh-sync/a.txt</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>12</d:getcontentlength></d:prop></d:propstat></d:response>' +
    '</d:multistatus>'
  const items = parsePropfind(xml, '/dsh-sync')
  assert.equal(items.length, 1)
  assert.equal(items[0].href, '/dsh-sync/a.txt')
  assert.equal(items[0].size, 12)
})

test('WebDAV переносит файлы и удаляет исчезнувшие', async () => {
  const disk = fakeWebdav()
  globalThis.fetch = disk.handler

  const root = await mkdtemp(join(tmpdir(), 'dsh-webdav-'))
  const cacheA = join(root, 'a')
  const cacheB = join(root, 'b')
  try {
    const base = { backend: 'webdav', webdavLogin: 'user', webdavPassword: 'app-pass', webdavPath: 'dsh-sync' }

    await mkdir(join(cacheA, 'sessions', 'p', 'session-1'), { recursive: true })
    await writeFile(join(cacheA, 'sessions', 'p', 'session-1', 'session.v4.jsonl.zstd'), 'лог')
    await writeFile(join(cacheA, 'projects.json'), '{}')

    const backendA = createWebdavBackend({ ...base, repoDir: cacheA })
    const uploaded = await backendA.commit()
    assert.equal(uploaded.uploaded, 2)
    assert.ok(disk.files.has('/dsh-sync/sessions/p/session-1/session.v4.jsonl.zstd'))

    const backendB = createWebdavBackend({ ...base, repoDir: cacheB })
    await backendB.sync()
    assert.equal(await readFile(join(cacheB, 'sessions', 'p', 'session-1', 'session.v4.jsonl.zstd'), 'utf8'), 'лог')

    await rm(join(cacheA, 'sessions', 'p', 'session-1'), { recursive: true, force: true })
    const removed = await backendA.commit()
    assert.ok(removed.removed >= 1)
    assert.equal(disk.files.has('/dsh-sync/sessions/p/session-1/session.v4.jsonl.zstd'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
    delete globalThis.fetch
  }
})

test('неверный пароль приложения даёт понятную ошибку без повторов', async () => {
  const disk = fakeWebdav()
  let calls = 0
  globalThis.fetch = async (url, init) => {
    calls += 1
    return disk.handler(url, init)
  }
  const root = await mkdtemp(join(tmpdir(), 'dsh-webdav-'))
  try {
    const backend = createWebdavBackend({ backend: 'webdav', repoDir: root, webdavLogin: 'user', webdavPassword: 'bad', webdavPath: 'dsh-sync' })
    await assert.rejects(() => backend.sync(), /не принял логин или пароль/)
    assert.equal(calls, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
    delete globalThis.fetch
  }
})

test('WebDAV повторяет запрос при сетевом сбое (fetch failed) и доводит до конца', async () => {
  const disk = fakeWebdav()
  let calls = 0
  globalThis.fetch = async (url, init) => {
    calls += 1
    if (calls <= 2) throw new TypeError('fetch failed')
    return disk.handler(url, init)
  }
  const root = await mkdtemp(join(tmpdir(), 'dsh-webdav-'))
  try {
    const backend = createWebdavBackend(
      { backend: 'webdav', repoDir: root, webdavLogin: 'user', webdavPassword: 'app-pass', webdavPath: 'dsh-sync' },
      { retryBaseMs: 5 },
    )
    await backend.sync()
    assert.equal(calls, 3)
  } finally {
    await rm(root, { recursive: true, force: true })
    delete globalThis.fetch
  }
})

test('WebDAV повторяет загрузку при обрыве TLS (schannel) и загружает файл', async () => {
  const disk = fakeWebdav()
  let calls = 0
  globalThis.fetch = async (url, init) => {
    calls += 1
    if (calls === 1) throw new TypeError('fetch failed', { cause: new Error('schannel: next InitializeSecurityContext failed') })
    return disk.handler(url, init)
  }
  const root = await mkdtemp(join(tmpdir(), 'dsh-webdav-'))
  const cache = join(root, 'a')
  try {
    await mkdir(join(cache, 'sessions', 'p', 's-1'), { recursive: true })
    await writeFile(join(cache, 'sessions', 'p', 's-1', 'session.v4.jsonl.zstd'), 'лог')
    const backend = createWebdavBackend(
      { backend: 'webdav', repoDir: cache, webdavLogin: 'user', webdavPassword: 'app-pass', webdavPath: 'dsh-sync' },
      { retryBaseMs: 5 },
    )
    const result = await backend.commit()
    assert.equal(result.uploaded, 1)
    assert.ok(disk.files.has('/dsh-sync/sessions/p/s-1/session.v4.jsonl.zstd'))
    assert.ok(calls > 1, 'сетевой сбой повторялся')
  } finally {
    await rm(root, { recursive: true, force: true })
    delete globalThis.fetch
  }
})

test('WebDAV: 429 включает устойчивый интервал и не ждёт 10 секунд', async () => {
  const disk = fakeWebdav()
  let calls = 0
  globalThis.fetch = async (url, init) => {
    calls += 1
    if (calls === 1) return new Response('rate limit', { status: 429 })
    return disk.handler(url, init)
  }
  const root = await mkdtemp(join(tmpdir(), 'dsh-webdav-'))
  try {
    const backend = createWebdavBackend(
      { backend: 'webdav', repoDir: root, webdavLogin: 'user', webdavPassword: 'app-pass', webdavPath: 'dsh-sync' },
      { retryBaseMs: 1, rateLimitedGapMs: 30 },
    )
    const started = Date.now()
    const result = await backend.sync()
    const elapsed = Date.now() - started
    assert.equal(result.ok, true)
    assert.ok(calls >= 2, 'после 429 был повтор')
    assert.ok(elapsed < 1000, `пауза после 429 не должна быть 10 секунд (было ${elapsed} мс)`)
  } finally {
    await rm(root, { recursive: true, force: true })
    delete globalThis.fetch
  }
})

test('WebDAV: листинг сообщает прогресс по каталогам до появления filesTotal', async () => {
  const disk = fakeWebdav()
  globalThis.fetch = disk.handler
  const root = await mkdtemp(join(tmpdir(), 'dsh-webdav-'))
  const cacheA = join(root, 'a')
  const cacheB = join(root, 'b')
  try {
    const base = { backend: 'webdav', webdavLogin: 'user', webdavPassword: 'app-pass', webdavPath: 'dsh-sync' }
    await mkdir(join(cacheA, 'sessions', 'p', 's-1'), { recursive: true })
    await writeFile(join(cacheA, 'sessions', 'p', 's-1', 'session.v4.jsonl.zstd'), 'лог')
    await writeFile(join(cacheA, 'projects.json'), '{}')
    await createWebdavBackend({ ...base, repoDir: cacheA }).commit()

    const snapshots = []
    await createWebdavBackend({ ...base, repoDir: cacheB }).sync({
      onProgress: (snapshot) => snapshots.push({ ...snapshot }),
    })
    const listing = snapshots.filter(snapshot => snapshot.phase === 'listing')
    assert.ok(listing.length >= 2, 'прогресс обновлялся во время обхода каталогов')
    assert.ok(listing.some(snapshot => snapshot.filesTotal === 0 && snapshot.directoriesDone > 0), 'видны проверенные папки до итогового filesTotal')
    assert.ok(snapshots.some(snapshot => snapshot.phase === 'download' && snapshot.filesTotal === 2), 'после листинга известны файлы')
  } finally {
    await rm(root, { recursive: true, force: true })
    delete globalThis.fetch
  }
})

test('WebDAV: прерванный листинг продолжается с сохранённого каталога, а готовый переиспользуется', async () => {
  const disk = fakeWebdav()
  const root = await mkdtemp(join(tmpdir(), 'dsh-webdav-resume-'))
  const cache = join(root, 'replica-webdav')
  const base = { backend: 'webdav', repoDir: cache, webdavLogin: 'user', webdavPassword: 'app-pass', webdavPath: 'dsh-sync' }
  const options = { retryBaseMs: 1, rateLimitedGapMs: 1 }
  const seen = []
  let hangOnCall = 0
  let listingCalls = 0
  globalThis.fetch = async (url, init = {}) => {
    const path = decodeURIComponent(new URL(url).pathname)
    const method = String(init.method ?? 'GET').toUpperCase()
    if (method === 'PROPFIND') {
      listingCalls += 1
      seen.push(path)
      if (hangOnCall > 0 && listingCalls === hangOnCall) {
        return new Promise((resolve, reject) => {
          const signal = init.signal
          if (signal?.aborted === true) return reject(signal.reason)
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
    }
    return disk.handler(url, init)
  }
  try {
    // В облаке три каталога с файлами — обход идёт в глубину: root, a, b, c.
    for (const name of ['a', 'b', 'c']) {
      await mkdir(join(root, 'cloud', name), { recursive: true })
      await writeFile(join(root, 'cloud', name, `${name}.json`), `{"name":"${name}"}`)
    }
    const uploader = createWebdavBackend({ ...base, repoDir: join(root, 'cloud') }, options)
    await uploader.commit()
    disk.dirs.add('/dsh-sync/a')
    disk.dirs.add('/dsh-sync/b')
    disk.dirs.add('/dsh-sync/c')
    for (const name of ['a', 'b', 'c']) {
      const data = await readFile(join(root, 'cloud', name, `${name}.json`))
      disk.files.set(`/dsh-sync/${name}/${name}.json`, data)
    }
    // commit тоже ходил в PROPFIND — считаем только запросы полной сверки.
    listingCalls = 0
    seen.length = 0

    // Первый запуск: root и a пройдены, на b запрос зависает до таймаута.
    hangOnCall = 3
    const first = createWebdavBackend(base, options)
    await assert.rejects(first.sync({ resumeListing: true, operationTimeoutMs: 180, fileTimeoutMs: 5_000 }), (error) => {
      assert.equal(error.code, 'timeout')
      return true
    })
    assert.deepEqual(seen, ['/dsh-sync/', '/dsh-sync/a/', '/dsh-sync/b/'])
    assert.ok((await readdir(cache)).includes('.dsh-webdav-listing.json'), 'прогресс листинга сохранён в кеше')

    // Второй запуск (новый экземпляр бэкенда): root и a уже не запрашиваются.
    hangOnCall = 0
    listingCalls = 0
    seen.length = 0
    const second = createWebdavBackend(base, options)
    const result = await second.sync({ resumeListing: true, operationTimeoutMs: 10_000, fileTimeoutMs: 5_000 })
    assert.equal(result.ok, true)
    assert.equal(result.totals.files, 3)
    assert.equal(result.totals.downloaded, 3)
    assert.deepEqual(seen, ['/dsh-sync/b/', '/dsh-sync/c/'], 'повторный обход начинается с необработанного каталога')
    assert.ok(result.progress.directoriesDone >= 4)

    // Третий запуск: листинг уже завершён — ни одного PROPFIND, файлы пропущены.
    listingCalls = 0
    seen.length = 0
    const third = createWebdavBackend(base, options)
    const reused = await third.sync({ resumeListing: true, operationTimeoutMs: 10_000, fileTimeoutMs: 5_000 })
    assert.equal(reused.ok, true)
    assert.equal(reused.totals.skipped, 3)
    assert.deepEqual(seen, [], 'завершённый листинг не перечитывается облако заново')

    // Служебный файл листинга не уезжает в облако как файл зеркала.
    const committed = await third.commit()
    assert.equal(committed.uploaded, 0)
    assert.equal(disk.files.has('/dsh-sync/.dsh-webdav-listing.json'), false)
    await third.clearListingCheckpoint()
    assert.equal((await readdir(cache)).includes('.dsh-webdav-listing.json'), false, 'после успешной сверки checkpoint очищается')
  } finally {
    await rm(root, { recursive: true, force: true })
    delete globalThis.fetch
  }
})

test('WebDAV: правка файла того же размера выгружается, неизменный файл — нет', async () => {
  const disk = fakeWebdav()
  globalThis.fetch = disk.handler
  const root = await mkdtemp(join(tmpdir(), 'dsh-webdav-same-size-'))
  const cache = join(root, 'replica-webdav')
  const file = join(cache, 'attachments', 'a.bin')
  const rel = 'attachments/a.bin'
  const target = `/dsh-sync/${rel}`
  try {
    await mkdir(join(cache, 'attachments'), { recursive: true })
    await writeFile(file, 'AAAA')
    const base = { backend: 'webdav', repoDir: cache, webdavLogin: 'user', webdavPassword: 'app-pass', webdavPath: 'dsh-sync' }
    const backend = createWebdavBackend({ ...base, retryBaseMs: 1 })
    const first = await backend.commit()
    assert.equal(first.uploaded, 1)
    assert.equal(disk.files.get(target).toString('utf8'), 'AAAA')

    await writeFile(file, 'BBBB')
    const changed = await backend.commit()
    assert.equal(changed.uploaded, 1, 'правка того же размера выгружается')
    assert.equal(disk.files.get(target).toString('utf8'), 'BBBB')
    assert.equal((await backend.commit()).uploaded, 0, 'без изменений файл повторно не грузится')

    // Старая числовая запись прогресса: изменённый локальный файл новее облачной копии.
    const progress = JSON.parse(await readFile(uploadProgressPath(cache), 'utf8'))
    progress.files[rel] = 4
    await writeFile(uploadProgressPath(cache), JSON.stringify(progress))
    await writeFile(file, 'CCCC')
    await utimes(file, new Date(), new Date(Date.now() + 5000))
    const legacy = await backend.commit()
    assert.equal(legacy.uploaded, 1, 'старая запись прогресса не скрывает изменённый файл')
    assert.equal(disk.files.get(target).toString('utf8'), 'CCCC')
  } finally {
    await rm(root, { recursive: true, force: true })
    delete globalThis.fetch
  }
})
