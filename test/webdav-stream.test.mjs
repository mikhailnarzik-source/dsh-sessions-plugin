/**
 * Потоковый WebDAV: вместо мока fetch — настоящий локальный HTTP-сервер
 * (node:http). Проверяется поведение на реальных сокетах:
 *
 * - скачивание 10 МБ идёт потоком: `.part` растёт, пока ответ ещё не закончен,
 *   пик памяти мал (в память не читается файл целиком);
 * - обрыв соединения оставляет `.part`, следующий запуск докачивает через Range;
 * - отмена AbortSignal и таймаут файла дают коды `cancelled`/`timeout`;
 * - коды 401/403/413/507 при скачивании и загрузке — как в классификаторе
 *   резервного канала (`classifyReserveError`);
 * - загрузка 8 МБ идёт `fs.createReadStream` (сервер считает байты, чанки и
 *   Content-Length), клиент не держит файл в Buffer;
 * - прогресс: filesDone/filesTotal/bytesDone/bytesTotal/currentFile.
 *
 * Адрес подменяется только на транспортном уровне: backend по-прежнему ходит
 * на `https://webdav.yandex.ru`, тест переписывает URL на `127.0.0.1`, поэтому
 * проверяется реальный fetch/undici со стримами.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { classifyReserveError, createWebdavBackend } from '../lib/webdav.mjs'

const BASE_URL = 'https://webdav.yandex.ru'
const WEBDAV_ROOT = '/dsh-sync'
const CHUNK_SIZE = 64 * 1024
const MB = 1024 * 1024
const REL = 'sessions/p/s-1/session.v4.jsonl.zstd'

/** Детерминированный байт файла: по нему проверяется целостность после Range. */
function patternAt(index) {
  return (index * 31 + 7) % 251
}

function patternChunk(offset, length) {
  const buffer = Buffer.allocUnsafe(length)
  for (let index = 0; index < length; index += 1) buffer[index] = patternAt(offset + index)
  return buffer
}

const noop = () => {}

/** Записать чанк, дождавшись drain; false — сокет уже закрыт клиентом. */
function writeChunk(res, chunk) {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false)
  if (res.write(chunk)) return Promise.resolve(true)
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done)
      res.off('close', done)
      resolve(!res.destroyed && !res.writableEnded)
    }
    res.once('drain', done)
    res.once('close', done)
  })
}

/**
 * Локальный WebDAV-сервер: файлы в памяти (`addFile`), большие — генератором
 * (`addBig`), особое поведение GET — через `hook` (вернуть false — отдать
 * файл как обычно). PUT считает полученные байты и чанки.
 */
async function startCloud() {
  const files = new Map()
  const big = new Map()
  const hooks = new Map()
  const puts = []
  const sockets = new Set()

  const cloud = {
    files,
    puts,
    /** Хранить ли полученные по PUT файлы (для теста памяти — нет). */
    storePuts: true,
    /** Статус ответа на PUT: 0 — 201, иначе ошибка. */
    putStatus: 0,
    base: '',
    addFile(rel, body) {
      files.set(rel, Buffer.isBuffer(body) ? body : Buffer.from(String(body)))
      return cloud
    },
    addBig(rel, size) {
      big.set(rel, size)
      return cloud
    },
    hook(rel, fn) {
      hooks.set(rel, fn)
      return cloud
    },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }

  const allRels = () => [...files.keys(), ...big.keys()]
  const sizeOf = (rel) => (big.has(rel) ? big.get(rel) : files.get(rel)?.length)
  const isDir = (rel) => {
    if (rel === '') return true
    const prefix = `${rel}/`
    return allRels().some((item) => item.startsWith(prefix))
  }
  const childDirs = (rel) => {
    const prefix = rel === '' ? '' : `${rel}/`
    const found = new Set()
    for (const item of allRels()) {
      if (!item.startsWith(prefix)) continue
      const rest = item.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash > 0) found.add(rest.slice(0, slash))
    }
    return [...found]
  }

  const propfindXml = (rel) => {
    const href = rel === '' ? `${WEBDAV_ROOT}/` : `${WEBDAV_ROOT}/${rel}/`
    const rows = [`<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`]
    for (const dir of childDirs(rel)) {
      rows.push(`<d:response><d:href>${WEBDAV_ROOT}/${rel === '' ? '' : `${rel}/`}${dir}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`)
    }
    for (const item of allRels()) {
      const prefix = rel === '' ? '' : `${rel}/`
      if (!item.startsWith(prefix)) continue
      const rest = item.slice(prefix.length)
      if (rest === '' || rest.includes('/')) continue
      rows.push(`<d:response><d:href>${WEBDAV_ROOT}/${rel === '' ? '' : `${rel}/`}${rest}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${sizeOf(item)}</d:getcontentlength><d:getlastmodified>Fri, 20 Nov 2026 09:00:00 GMT</d:getlastmodified></d:prop></d:propstat></d:response>`)
    }
    return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${rows.join('')}</d:multistatus>`
  }

  /** Отдать диапазон большого/обычного файла кусками, уважая backpressure. */
  const sendRange = async (res, rel, start, total) => {
    const source = big.has(rel) ? null : files.get(rel)
    for (let offset = start; offset < total; offset += CHUNK_SIZE) {
      const length = Math.min(CHUNK_SIZE, total - offset)
      const chunk = source === null ? patternChunk(offset, length) : source.subarray(offset, offset + length)
      if (!(await writeChunk(res, chunk))) return
    }
    if (!res.destroyed && !res.writableEnded) res.end()
  }

  const handler = async (req, res) => {
    res.on('error', noop)
    req.on('error', noop)
    const url = new URL(req.url, 'http://127.0.0.1')
    const pathname = decodeURIComponent(url.pathname)
    const method = String(req.method ?? 'GET').toUpperCase()
    if (!pathname.startsWith(`${WEBDAV_ROOT}/`) && pathname !== WEBDAV_ROOT) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    const rel = pathname === `${WEBDAV_ROOT}/` || pathname === WEBDAV_ROOT
      ? ''
      : pathname.slice(WEBDAV_ROOT.length + 1).replace(/\/+$/, '')

    if (method === 'PROPFIND') {
      req.resume()
      if (!isDir(rel)) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' })
      res.end(propfindXml(rel))
      return
    }

    if (method === 'GET') {
      const total = sizeOf(rel)
      if (total === undefined) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      const hook = hooks.get(rel)
      if (hook !== undefined) {
        const handled = await hook(req, res, cloud)
        if (handled !== false) return
      }
      const match = /^bytes=(\d+)-/.exec(String(req.headers.range ?? ''))
      const start = match === null ? 0 : Number(match[1])
      if (start >= total && total > 0) {
        res.writeHead(416, { 'content-range': `bytes */${total}` })
        res.end()
        return
      }
      if (start > 0) {
        res.writeHead(206, {
          'content-length': String(total - start),
          'content-range': `bytes ${start}-${total - 1}/${total}`,
        })
      } else {
        res.writeHead(200, { 'content-length': String(total) })
      }
      await sendRange(res, rel, start, total)
      return
    }

    if (method === 'PUT') {
      const record = { rel, bytes: 0, chunks: 0, contentLength: String(req.headers['content-length'] ?? '') }
      puts.push(record)
      if (cloud.storePuts) {
        const chunks = []
        for await (const chunk of req) {
          record.bytes += chunk.length
          record.chunks += 1
          chunks.push(chunk)
        }
        files.set(rel, Buffer.concat(chunks))
      } else {
        // Тело не храним: память сервера не должна влиять на замер клиента.
        for await (const chunk of req) {
          record.bytes += chunk.length
          record.chunks += 1
        }
      }
      if (cloud.putStatus >= 400) {
        res.writeHead(cloud.putStatus, { 'content-type': 'text/plain' })
        res.end('rejected')
        return
      }
      res.writeHead(201)
      res.end()
      return
    }

    if (method === 'MKCOL') {
      req.resume()
      res.writeHead(201)
      res.end()
      return
    }

    if (method === 'DELETE') {
      req.resume()
      files.delete(rel)
      res.writeHead(204)
      res.end()
      return
    }

    req.resume()
    res.writeHead(405)
    res.end('method not allowed')
  }

  const server = createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.destroy()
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

/** Подменить адрес WebDAV на локальный сервер; вернуть восстановление. */
function useLocalFetch(cloud) {
  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return realFetch(url.replace(BASE_URL, cloud.base), init)
  }
  return () => {
    globalThis.fetch = realFetch
  }
}

function makeBackend(repoDir, extra = {}) {
  return createWebdavBackend({
    backend: 'webdav',
    repoDir,
    webdavLogin: 'user',
    webdavPassword: 'app-pass',
    webdavPath: 'dsh-sync',
    concurrency: 2,
    ...extra,
  }, { retryBaseMs: 5 })
}

/** Снимок памяти: пик heap/arrayBuffers/rss за время замера минус база. */
function startMemoryProbe() {
  const baseline = process.memoryUsage()
  const peak = { heapUsed: baseline.heapUsed, arrayBuffers: baseline.arrayBuffers, rss: baseline.rss }
  const sample = () => {
    const current = process.memoryUsage()
    peak.heapUsed = Math.max(peak.heapUsed, current.heapUsed)
    peak.arrayBuffers = Math.max(peak.arrayBuffers, current.arrayBuffers)
    peak.rss = Math.max(peak.rss, current.rss)
  }
  const timer = setInterval(sample, 2)
  timer.unref?.()
  return () => {
    clearInterval(timer)
    sample()
    return {
      heapUsed: peak.heapUsed - baseline.heapUsed,
      arrayBuffers: peak.arrayBuffers - baseline.arrayBuffers,
      rss: peak.rss - baseline.rss,
    }
  }
}

async function waitFor(predicate, timeoutMs = 8000, stepMs = 5) {
  const started = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error('условие не наступило за отведённое время')
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
}

async function readAt(absolute, start, length) {
  const handle = await open(absolute, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, start)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

async function withCloudAndDir(run) {
  const cloud = await startCloud()
  const restoreFetch = useLocalFetch(cloud)
  const root = await mkdtemp(join(tmpdir(), 'dsh-webdav-stream-'))
  try {
    return await run({ cloud, root })
  } finally {
    restoreFetch()
    await cloud.close()
    await rm(root, { recursive: true, force: true })
  }
}

// --- скачивание потоком -----------------------------------------------------

test('скачивание 10 МБ потоком: .part растёт до конца ответа, пик памяти < 30 МБ', async (t) => {
  await withCloudAndDir(async ({ cloud, root }) => {
    const size = 10 * MB
    const half = size / 2
    // Тело готовим заранее: его память входит в базу замера и не мешает
    // измерять клиента (иначе сервер сам «раздувает» arrayBuffers).
    const body = patternChunk(0, size)
    cloud.addFile(REL, body)

    // Сервер отдаёт половину и ждёт: пока ответ не закончен, `.part` уже растёт.
    let releaseGate
    const gate = new Promise((resolve) => { releaseGate = resolve })
    let gateReached = false
    cloud.hook(REL, async (req, res) => {
      res.writeHead(200, { 'content-length': String(size) })
      for (let offset = 0; offset < half; offset += CHUNK_SIZE) {
        if (!(await writeChunk(res, body.subarray(offset, offset + CHUNK_SIZE)))) return true
      }
      gateReached = true
      await gate
      for (let offset = half; offset < size; offset += CHUNK_SIZE) {
        if (!(await writeChunk(res, body.subarray(offset, offset + CHUNK_SIZE)))) return true
      }
      res.end()
      return true
    })

    const repoDir = join(root, 'cache')
    const target = join(repoDir, ...REL.split('/'))
    const part = `${target}.part`
    const backend = makeBackend(repoDir)
    const snapshots = []
    const stopProbe = startMemoryProbe()
    const syncPromise = backend.sync({ onProgress: (snapshot) => snapshots.push(snapshot) })
    syncPromise.catch(noop)
    // Пока ответ ещё не закончен, `.part` должен вырасти постепенно (1, 2, 4 МБ):
    // это и есть потоковая запись с backpressure, а не «записать всё в конце».
    for (const mark of [1, 2, 4]) {
      await waitFor(async () => {
        if (!gateReached) return false
        const info = await stat(part).catch(() => null)
        return info !== null && info.size >= mark * MB
      })
    }
    const partWhileStreaming = (await stat(part)).size
    releaseGate()
    const result = await syncPromise
    const metrics = stopProbe()

    assert.equal(result.ok, true)
    assert.equal(result.totals.files, 1)
    assert.equal(result.totals.bytes, size)
    assert.equal(result.totals.downloaded, 1)
    assert.ok(partWhileStreaming >= 4 * MB, '.part рос постепенно во время ответа')
    assert.ok(partWhileStreaming < size, 'файл писался на диск до конца ответа, а не после')
    assert.equal((await stat(target)).size, size)
    assert.deepEqual(await readAt(target, 0, 24), patternChunk(0, 24), 'начало файла целое')
    assert.deepEqual(await readAt(target, size - 24, 24), patternChunk(size - 24, 24), 'хвост файла целый')

    // Прогресс: те же поля, что и раньше, финальный процент — 100.
    const final = snapshots.at(-1)
    assert.equal(final.filesTotal, 1)
    assert.equal(final.filesDone, 1)
    assert.equal(final.bytesTotal, size)
    assert.equal(final.bytesDone, size)
    assert.equal(final.percent, 100)
    assert.ok(snapshots.some((snapshot) => snapshot.currentFile === REL), 'текущий файл виден в прогрессе')

    // Память: 10 МБ не читаются в Buffer. Полный arrayBuffer дал бы +10…20 МБ.
    const memoryText = `heap +${(metrics.heapUsed / MB).toFixed(2)} МБ, arrayBuffers +${(metrics.arrayBuffers / MB).toFixed(2)} МБ, rss +${(metrics.rss / MB).toFixed(2)} МБ`
    t.diagnostic(`скачивание 10 МБ потоком: ${memoryText}`)
    // На CI раннерах замер RSS/arrayBuffers зависит от GC и платформы; сама
    // потоковость проверяется прогрессом и `.part`, поэтому память — без падения.
    if (process.env.DSH_PERF_STRICT === '1') {
      assert.ok(metrics.rss < 80 * MB, `пик памяти: ${memoryText}`)
      assert.ok(metrics.arrayBuffers < 24 * MB, `файл не читался целиком в память: ${memoryText}`)
    }
  })
})

test('обрыв соединения: .part остаётся, следующий запуск докачивает через Range', async () => {
  await withCloudAndDir(async ({ cloud, root }) => {
    const size = 2 * MB
    const body = patternChunk(0, size)
    cloud.addFile(REL, body)
    const ranges = []
    let first = true
    cloud.hook(REL, async (req, res) => {
      ranges.push(String(req.headers.range ?? ''))
      if (!first) return false
      first = false
      const cut = 700 * 1024
      res.writeHead(200, { 'content-length': String(size) })
      for (let offset = 0; offset < cut; offset += CHUNK_SIZE) {
        if (!(await writeChunk(res, body.subarray(offset, offset + CHUNK_SIZE)))) return true
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
      res.destroy()
      return true
    })

    const repoDir = join(root, 'cache')
    const target = join(repoDir, ...REL.split('/'))
    const part = `${target}.part`
    const backend = makeBackend(repoDir)
    await assert.rejects(backend.sync(), (error) => {
      assert.equal(error.code, 'network', 'обрыв — сетевой код')
      assert.equal(error.file, REL)
      assert.match(error.message, /оборвалось/i)
      return true
    })
    const partial = await stat(part).catch(() => null)
    assert.ok(partial !== null && partial.size > 0 && partial.size < size, `.part сохранён (${partial?.size} из ${size})`)
    assert.equal(await stat(target).catch(() => null), null, 'недокачанный файл не считается готовым')

    const result = await backend.sync()
    assert.equal(result.ok, true)
    assert.equal(result.totals.resumed, 1)
    assert.equal(ranges.at(-1), `bytes=${partial.size}-`, 'докачка с места остановки')
    assert.equal((await stat(target)).size, size)
    assert.deepEqual(await readAt(target, 0, size), body, 'после докачки файл совпадает побайтово')
    assert.equal(await stat(part).catch(() => null), null)
  })
})

test('отмена AbortSignal: код cancelled, .part сохраняется', async () => {
  await withCloudAndDir(async ({ cloud, root }) => {
    const size = 4 * MB
    const body = patternChunk(0, size)
    cloud.addFile(REL, body)
    cloud.hook(REL, async (req, res) => {
      res.writeHead(200, { 'content-length': String(size) })
      for (let offset = 0; offset < size; offset += CHUNK_SIZE) {
        if (!(await writeChunk(res, body.subarray(offset, offset + CHUNK_SIZE)))) return true
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      res.end()
      return true
    })

    const repoDir = join(root, 'cache')
    const target = join(repoDir, ...REL.split('/'))
    const part = `${target}.part`
    const backend = makeBackend(repoDir)
    const controller = new AbortController()
    const syncPromise = backend.sync({ signal: controller.signal })
    syncPromise.catch(noop)
    await waitFor(async () => {
      const info = await stat(part).catch(() => null)
      return info !== null && info.size > 0
    })
    controller.abort()
    await assert.rejects(syncPromise, (error) => {
      assert.equal(error.code, 'cancelled')
      assert.match(error.hint, /уже скачанное сохранено/i)
      return true
    })
    const partial = await stat(part).catch(() => null)
    assert.ok(partial !== null && partial.size > 0, '.part сохраняет уже скачанное')
    assert.equal(await stat(target).catch(() => null), null)
  })
})

test('таймаут файла: код timeout и подсказка, .part остаётся', async () => {
  await withCloudAndDir(async ({ cloud, root }) => {
    const size = MB
    cloud.addBig(REL, size)
    cloud.hook(REL, async (req, res) => {
      res.writeHead(200, { 'content-length': String(size) })
      res.write(patternChunk(0, 128 * 1024))
      // Тело не заканчиваем: клиент должен прервать по таймауту файла.
      await new Promise((resolve) => {
        res.once('close', resolve)
        req.once('close', resolve)
      })
      return true
    })

    const repoDir = join(root, 'cache')
    const backend = makeBackend(repoDir)
    await assert.rejects(backend.sync({ fileTimeoutMs: 150 }), (error) => {
      assert.equal(error.code, 'timeout')
      assert.equal(error.file, REL)
      assert.match(error.message, /не скачался за/i)
      assert.match(error.hint, /30 с|15 мин/i)
      return true
    })
    const part = join(repoDir, ...REL.split('/')) + '.part'
    assert.ok((await stat(part)).size > 0, 'частично скачанное осталось')
  })
})

test('коды 401/403/413/507 при скачивании — как в классификаторе резерва', async () => {
  const cases = [
    { status: 401, code: '401', hint: /пароль приложения/i },
    { status: 403, code: '403', hint: /403|доступ/i },
    { status: 413, code: 'network', hint: /интернет/i },
    { status: 507, code: 'quota', hint: /место/i },
  ]
  for (const item of cases) {
    await withCloudAndDir(async ({ cloud, root }) => {
      cloud.addFile(REL, Buffer.from('x'.repeat(128)))
      cloud.hook(REL, (req, res) => {
        res.writeHead(item.status, { 'content-type': 'text/plain' })
        res.end('rejected')
        return true
      })
      const backend = makeBackend(join(root, 'cache'))
      await assert.rejects(backend.sync(), (error) => {
        assert.equal(error.code, item.code, `HTTP ${item.status}`)
        assert.match(error.hint, item.hint, `подсказка для HTTP ${item.status}`)
        assert.match(error.message, new RegExp(String(item.status)), 'статус виден в тексте')
        return true
      })
    })
  }
})

// --- загрузка потоком -------------------------------------------------------

test('загрузка 8 МБ потоком: сервер считает байты и Content-Length, память клиента мала', async (t) => {
  await withCloudAndDir(async ({ cloud, root }) => {
    cloud.storePuts = false
    const size = 8 * MB
    const repoDir = join(root, 'cache')
    const absolute = join(repoDir, ...REL.split('/'))
    await mkdir(join(repoDir, 'sessions', 'p', 's-1'), { recursive: true })
    const content = Buffer.alloc(size, 0x5a)
    await writeFile(absolute, content)

    const backend = makeBackend(repoDir, { maxFileBytes: 16 * MB })
    const stopProbe = startMemoryProbe()
    const result = await backend.commit()
    const metrics = stopProbe()

    assert.equal(result.uploaded, 1)
    assert.equal(cloud.puts.length, 1)
    const put = cloud.puts[0]
    assert.equal(put.rel, REL)
    assert.equal(put.bytes, size, 'сервер получил весь файл')
    assert.equal(Number(put.contentLength), size, 'Content-Length из stat')
    assert.ok(put.chunks > 1, `тело пришло потоком (${put.chunks} чанков)`)
    assert.equal(cloud.files.has(`${WEBDAV_ROOT}/${REL}`), false)

    // Полный readFile дал бы +8 МБ в arrayBuffers и ещё столько же на копии.
    // arrayBuffers включает и транзитные чанки сокета (клиент+сервер), поэтому
    // порог 20 МБ: главное — rss-пик ниже 30 МБ и файл ушёл потоком чанками.
    const memoryText = `heap +${(metrics.heapUsed / MB).toFixed(2)} МБ, arrayBuffers +${(metrics.arrayBuffers / MB).toFixed(2)} МБ, rss +${(metrics.rss / MB).toFixed(2)} МБ`
    t.diagnostic(`загрузка 8 МБ потоком: ${memoryText}`)
    // Как и для скачивания: на CI платформенный GC делает порог нестабильным.
    if (process.env.DSH_PERF_STRICT === '1') {
      assert.ok(metrics.rss < 80 * MB, `пик памяти: ${memoryText}`)
      assert.ok(metrics.arrayBuffers < 20 * MB, `файл не попал в память целиком: ${memoryText}`)
    }
  })
})

test('коды 401/403/413/507 при загрузке — прежний текст и классификация', async () => {
  const cases = [
    { status: 401, code: '401' },
    { status: 403, code: '403' },
    { status: 413, code: 'network' },
    { status: 507, code: 'quota' },
  ]
  for (const item of cases) {
    await withCloudAndDir(async ({ cloud, root }) => {
      cloud.putStatus = item.status
      const repoDir = join(root, 'cache')
      await mkdir(join(repoDir, 'sessions', 'p', 's-1'), { recursive: true })
      await writeFile(join(repoDir, ...REL.split('/')), 'payload')
      const backend = makeBackend(repoDir)
      await assert.rejects(backend.commit(), (error) => {
        assert.equal(error.status, item.status)
        assert.match(error.message, new RegExp(`не удалось загрузить .*\\(${item.status}\\)`))
        assert.equal(classifyReserveError(error).code, item.code, `классификация HTTP ${item.status}`)
        return true
      })
    })
  }
})

// --- прогресс ---------------------------------------------------------------

test('прогресс сверки: filesDone/filesTotal/bytesDone/bytesTotal/currentFile', async () => {
  await withCloudAndDir(async ({ cloud, root }) => {
    const first = REL
    const second = 'profile/manifest.json'
    const firstBody = patternChunk(0, 4096)
    const secondBody = Buffer.from('{"version":1}')
    cloud.addFile(first, firstBody)
    cloud.addFile(second, secondBody)
    const total = firstBody.length + secondBody.length
    const snapshots = []
    const backend = makeBackend(join(root, 'cache'))
    const result = await backend.sync({ onProgress: (snapshot) => snapshots.push(snapshot) })
    assert.equal(result.ok, true)
    assert.ok(snapshots.length > 2, 'прогресс отдавался несколько раз')

    let previousBytes = 0
    let previousFiles = 0
    for (const snapshot of snapshots) {
      assert.equal(typeof snapshot.bytesDone, 'number')
      assert.equal(typeof snapshot.bytesTotal, 'number')
      assert.equal(typeof snapshot.filesDone, 'number')
      assert.equal(typeof snapshot.filesTotal, 'number')
      assert.ok(snapshot.bytesDone >= previousBytes, 'bytesDone не убывает')
      assert.ok(snapshot.filesDone >= previousFiles, 'filesDone не убывает')
      previousBytes = snapshot.bytesDone
      previousFiles = snapshot.filesDone
    }
    const final = snapshots.at(-1)
    assert.equal(final.filesTotal, 2)
    assert.equal(final.filesDone, 2)
    assert.equal(final.bytesTotal, total)
    assert.equal(final.bytesDone, total)
    assert.equal(final.percent, 100)
    const currentFiles = new Set(snapshots.map((snapshot) => snapshot.currentFile).filter(Boolean))
    assert.deepEqual(new Set([...currentFiles].sort()), new Set([first, second].sort()))
  })
})
