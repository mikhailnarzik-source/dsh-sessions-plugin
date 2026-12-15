/**
 * Бэкенд Яндекс.Диска через REST API — без установленного клиента.
 *
 * Работает как «папка, которая живёт в облаке»: локальный каталог
 * (`repoDir`) служит кешем, а перед приёмом мы догружаем изменения из Диска и
 * после отправки загружаем свои. Файлы сравниваются по sha256, поэтому
 * лишнего трафика нет.
 *
 * Токен: OAuth пользователя с доступом к Диску. Берётся из настроек плагина
 * или из переменной окружения YANDEX_DISK_TOKEN.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

// Общие утилиты облачных бэкендов (аудит 23, п.7): пути, обход кеша,
// параллельность и смысл HTTP-статусов больше не дублируются здесь.
import {
  assertCloudListingSize,
  cloudStatusKind,
  localPath,
  mapLimit,
  MAX_WALK_DEPTH,
  MAX_WALK_ENTRIES,
  normalizeRootPath,
  relativeRemotePath,
  remotePath,
  safeRel,
  walkFiles,
} from './yandex-webdav.mjs'

const API_BASE = 'https://cloud-api.yandex.net/v1/disk'
const TIMEOUT_MS = 30_000
const CONCURRENCY = 4

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * Создать бэкенд Яндекс.Диска.
 * @param config поля: repoDir (локальный кеш), yandexToken, yandexPath (папка на Диске)
 */
export function createYandexBackend(config) {
  const token = (config.yandexToken ?? process.env.YANDEX_DISK_TOKEN ?? '').trim()
  const root = normalizeRootPath(config.yandexPath)

  const request = async (path, init = {}) => {
    if (token === '') throw new Error('не задан токен Яндекс.Диска')
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        authorization: `OAuth ${token}`,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    return response
  }

  const json = async (path) => {
    const response = await request(path)
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      // Текст ошибки остаётся Яндекс-специфичным (REST): его показывают пробы
      // и синхронизация, поэтому здесь свои формулировки, а не WebDAV-классификатор.
      const error = new Error(response.status === 401
        ? 'Яндекс.Диск не принял токен (401)'
        : `Яндекс.Диск: HTTP ${response.status} ${text.slice(0, 200)}`)
      error.status = response.status
      throw error
    }
    return response.json()
  }

  /** Все файлы Диска под корнем: rel → { size, sha256 }. */
  const listRemote = async () => {
    const files = new Map()
    // Лимиты обхода: чужой/ошибочный `yandexPath` (например, корень Диска)
    // не должен превращаться в бесконечный листинг; дерево-цикл облака —
    // в переполнение стека.
    const state = { visited: 0 }
    // Листинг намеренно не слит с WebDAV: здесь REST `resources?path=`, у
    // WebDAV — PROPFIND. Общий только обход кеша (walkFiles).
    const walk = async (remoteDir, depth = 0) => {
      if (depth > MAX_WALK_DEPTH) {
        throw new Error(`Яндекс.Диск: вложенность больше ${MAX_WALK_DEPTH} уровней под ${root} — проверьте yandexPath`)
      }
      let payload
      try {
        payload = await json(`/resources?path=${encodeURIComponent(remoteDir)}&limit=1000&sort=name`)
      } catch (error) {
        // 404 — папки ещё нет, это нормально для первой синхронизации.
        if (cloudStatusKind(error?.status) === 'not-found') return
        throw error
      }
      const items = payload?._embedded?.items ?? []
      assertCloudListingSize(items.length, 'Яндекс.Диск: листинг')
      for (const item of items) {
        state.visited += 1
        if (state.visited > MAX_WALK_ENTRIES) {
          throw new Error(`Яндекс.Диск: больше ${MAX_WALK_ENTRIES} элементов под ${root} — проверьте yandexPath`)
        }
        if (item.type === 'dir') await walk(item.path, depth + 1)
        else if (item.type === 'file') {
          const rel = safeRel(relativeRemotePath(root, item.path))
          if (rel !== '') files.set(rel, { size: item.size ?? 0, sha256: item.sha256 ?? null })
        }
      }
    }
    await walk(root)
    return files
  }

  // Создание папки намеренно не слито с WebDAV: REST `PUT resources?path=`
  // создаёт одну папку за запрос, WebDAV — MKCOL. Отличаются и коды «уже есть».
  const ensureRemoteDir = async (relDir) => {
    const parts = relDir.split('/').filter(Boolean)
    let current = root
    for (const part of parts) {
      current = `${current}/${part}`
      const response = await request(`/resources?path=${encodeURIComponent(current)}`, { method: 'PUT' })
      // 409 — папка уже есть
      if (!response.ok && response.status !== 409) {
        const text = await response.text().catch(() => '')
        throw new Error(`Яндекс.Диск: не удалось создать папку ${current} (${response.status}) ${text.slice(0, 120)}`)
      }
    }
  }

  const download = async (rel) => {
    const meta = await json(`/resources/download?path=${encodeURIComponent(remotePath(root, rel))}`)
    const response = await fetch(meta.href, { signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!response.ok) throw new Error(`Яндекс.Диск: не удалось скачать ${rel} (${response.status})`)
    const buffer = Buffer.from(await response.arrayBuffer())
    const target = localPath(config.repoDir, rel)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, buffer)
  }

  const upload = async (rel, absolute) => {
    const meta = await json(`/resources/upload?path=${encodeURIComponent(remotePath(root, rel))}&overwrite=true`)
    const buffer = await readFile(absolute)
    const response = await fetch(meta.href, { method: 'PUT', body: buffer, signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!response.ok) throw new Error(`Яндекс.Диск: не удалось загрузить ${rel} (${response.status})`)
  }

  return {
    kind: 'yandex',

    /** Диск → локальный кеш: догружаем новое и изменённое. */
    async sync() {
      const remote = await listRemote()
      const toDownload = []
      for (const [rel, meta] of remote) {
        const target = localPath(config.repoDir, rel)
        let local = null
        // Намеренно не statOrNull: здесь любая ошибка чтения кеша = «файла нет»
        // и файл просто перекачается. В folder.mjs statOrNull пробрасывает
        // не-ENOENT: там io-ошибки повторяются, это другая среда.
        try {
          local = await stat(target)
        } catch {
          local = null
        }
        if (local === null || local.size !== meta.size) toDownload.push(rel)
      }
      await mapLimit(toDownload, CONCURRENCY, (rel) => download(rel))
      return true
    },

    /** Локальный кеш → Диск: загружаем изменённое, удаляем исчезнувшее. */
    async commit() {
      const remote = await listRemote()
      const local = []
      await walkFiles(config.repoDir, config.repoDir, local)

      let uploaded = 0
      const dirs = new Set()
      for (const file of local) {
        const meta = remote.get(file.rel)
        if (meta !== undefined) {
          const buffer = await readFile(file.absolute)
          if (meta.sha256 === sha256(buffer)) continue
        }
        const dir = file.rel.split('/').slice(0, -1).join('/')
        if (dir !== '' && !dirs.has(dir)) {
          await ensureRemoteDir(dir)
          dirs.add(dir)
        }
        await upload(file.rel, file.absolute)
        uploaded += 1
      }

      let removed = 0
      if (local.length === 0 && remote.size > 0) return { committed: false, uploaded, removed: 0, warning: 'локальный кеш пуст — удаление на Диске пропущено' }
      const localSet = new Set(local.map(file => file.rel))
      for (const rel of remote.keys()) {
        if (localSet.has(rel)) continue
        const response = await request(`/resources?path=${encodeURIComponent(remotePath(root, rel))}&permanently=true`, { method: 'DELETE' })
        if (response.ok || cloudStatusKind(response.status) === 'not-found') removed += 1
      }

      return { committed: uploaded > 0 || removed > 0, uploaded, removed }
    },

    /** Жёсткое удаление файла/каталога на Диске (permanently=true, без корзины). */
    async remove(rel) {
      const clean = String(rel ?? '').replace(/^\/+/, '')
      if (clean === '' || clean.split('/').includes('..')) throw new Error('некорректный путь удаления')
      try {
        const response = await request(`/resources?path=${encodeURIComponent(remotePath(root, clean))}&permanently=true`, { method: 'DELETE' })
        if (response.ok) return { ok: true, removed: true }
        if (cloudStatusKind(response.status) === 'not-found') return { ok: true, removed: false, missing: true }
        return { ok: false, removed: false, code: 'yandex/delete-failed', status: response.status }
      } catch (error) {
        return { ok: false, removed: false, code: 'yandex/network', message: error instanceof Error ? error.message : String(error) }
      }
    },

    /** Убрать старую корзину `.trash` под корнем (best-effort). */
    async purgeTrash() {
      try {
        const response = await request(`/resources?path=${encodeURIComponent(remotePath(root, '.trash'))}&permanently=true`, { method: 'DELETE' })
        return { removed: response.ok ? 1 : 0 }
      } catch {
        return { removed: 0 }
      }
    },
  }
}

/** Проверка доступа: список корневой папки и её создание при необходимости. */
export async function probeYandex(config) {
  const backend = createYandexBackend(config)
  try {
    await backend.sync()
    return { ok: true, message: 'доступ к Яндекс.Диску подтверждён' }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}
