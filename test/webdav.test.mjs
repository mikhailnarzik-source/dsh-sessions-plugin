import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createWebdavBackend, parsePropfind } from '../lib/webdav.mjs'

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
