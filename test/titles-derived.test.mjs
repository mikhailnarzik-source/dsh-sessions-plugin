/**
 * M12-B: производные имена субагентов в списках сессий.
 *
 * Правило: служебный промпт вместо названия («Ты работаешь в…», «Ты — …»,
 * «Ты выполняешь…»), пустое название или fallback («Без названия») заменяются
 * читаемым «Родитель · задача N» / «субагент N · дата» с titleSource='derived'.
 * Настоящие названия не перетираются.
 *
 * Запуск: node --import ./test/setup.mjs --test test/titles-derived.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { clearTitleCache, deriveSubagentTitle, deriveSubagentTitles, UNTITLED } from '../lib/titles.mjs'
import { writeCatalog } from '../lib/catalog.mjs'
import { localSessionDir } from '../lib/store.mjs'

// --- helpers ---------------------------------------------------------------

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

function makeLog(header, events = []) {
  return Buffer.concat([frame(header), ...events.map(frame)])
}

function headerFor(cwd, id, parentSession) {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt: Date.now(),
    cwd,
    ...(typeof parentSession === 'string' && parentSession !== '' ? { parentSession } : {}),
  }
}

function titleEvent(title) {
  return { type: 'session/title', seq: 3, time: Date.now(), data: { title, messageSeqs: [], source: { kind: 'user' } } }
}

function userEvent(text) {
  return { type: 'user/message', data: { content: [{ type: 'text', text }] } }
}

async function writeLocalLog(home, projectPath, id, events, parentSession) {
  const dir = localSessionDir(home, projectPath, id)
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'session.v4.jsonl.zstd')
  await writeFile(path, makeLog(headerFor(projectPath, id, parentSession), events))
  return path
}

async function bootPlugin({ ctx = {}, home }) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const { apply, invalidateSessionStates } = await import('../index.js')
  invalidateSessionStates()
  clearTitleCache()
  const routes = new Map()
  const cleanups = []
  const effective = {
    ...ctx,
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    tools: { register: () => {} },
    get: ctx.get ?? (() => undefined),
  }
  apply(effective)
  return {
    call: async (path, payload, method = 'POST') => {
      const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(method === 'GET' ? {} : { body: JSON.stringify(payload ?? {}) }),
      }))
      return { status: response.status, body: await response.json() }
    },
    dispose: () => {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch {
          // таймеры уже сняты
        }
      }
    },
    restoreHome: () => {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    },
  }
}

const PARENT_TITLE = 'Диалог про отпуск'

// --- 4 кейса правила -------------------------------------------------------

test('производные имена: настоящее название не перетирается', () => {
  assert.equal(deriveSubagentTitle({
    title: 'Задача для субагента',
    firstMessage: 'Ты работаешь в E:\\work (проект). Возьми задачу.',
    parentTitle: PARENT_TITLE,
    siblingIndex: 0,
    createdAt: '2026-11-29T10:00:00.000Z',
  }), undefined, 'осмысленное название остаётся как есть')
})

test('производные имена: fallback + родитель → «Родитель · задача 2»', () => {
  assert.deepEqual(
    deriveSubagentTitle({ title: UNTITLED, parentTitle: PARENT_TITLE, siblingIndex: 1, createdAt: '2026-11-29T10:00:00.000Z' }),
    { title: `${PARENT_TITLE} · задача 2`, titleSource: 'derived' },
    'номер — siblingIndex + 1, родитель сохраняется',
  )
})

test('производные имена: без родителя → «субагент 3 · дата»', () => {
  assert.deepEqual(
    deriveSubagentTitle({ title: '', siblingIndex: 2, createdAt: '2026-11-29T10:00:00.000Z' }),
    { title: 'субагент 3 · 2026-11-29', titleSource: 'derived' },
    'дата из createdAt в формате YYYY-MM-DD',
  )
})

test('производные имена: «Ты работаешь в…» вместо названия → производное', () => {
  const derived = deriveSubagentTitle({
    title: 'Ты работаешь в E:\\DeepSeek Harness (Windows). Проверь сборку.',
    parentTitle: PARENT_TITLE,
    siblingIndex: 0,
    createdAt: '2026-11-29T10:00:00.000Z',
  })
  assert.deepEqual(derived, { title: `${PARENT_TITLE} · задача 1`, titleSource: 'derived' })
  assert.equal(deriveSubagentTitle({ title: 'Ты — субагент, тебе поручено…', parentTitle: PARENT_TITLE }).title, `${PARENT_TITLE} · задача 1`)
  assert.equal(deriveSubagentTitle({ title: 'Ты выполняешь задачу 4', parentTitle: PARENT_TITLE }).title, `${PARENT_TITLE} · задача 1`)
})

// --- список: нумерация детей, сироты, корневые «Без названия» ---------------

test('deriveSubagentTitles: дети нумеруются по createdAt, корневые не трогаются', () => {
  const entries = [
    { id: 'session-parent', title: PARENT_TITLE },
    { id: 'session-child-b', title: UNTITLED, parentSession: 'session-parent', createdAt: 2_000 },
    { id: 'session-child-a', title: 'Ты работаешь в E:\\work (проект). Возьми задачу.', parentSession: 'session-parent', createdAt: 1_000 },
    { id: 'session-named-child', title: 'Своё имя', parentSession: 'session-parent', createdAt: 5_000 },
    { id: 'session-root-empty', title: UNTITLED, createdAt: 500 },
    { id: 'session-orphan', title: 'Ты работаешь в E:\\work (проект). Возьми задачу.', createdAt: 1_000 },
  ]
  const derived = deriveSubagentTitles(entries)
  assert.equal(derived.get('session-child-a').title, `${PARENT_TITLE} · задача 1`, 'первый по createdAt')
  assert.equal(derived.get('session-child-b').title, `${PARENT_TITLE} · задача 2`, 'второй по createdAt')
  assert.equal(derived.get('session-named-child'), undefined, 'настоящее название не перетирается')
  assert.equal(derived.get('session-root-empty'), undefined, 'безымянная корневая не становится «субагентом»')
  assert.match(derived.get('session-orphan').title, /^субагент 1 · \d{4}-\d{2}-\d{2}$/, 'сирота без родителя — номер и дата')
  assert.equal(derived.get('session-orphan').titleSource, 'derived')
})

// --- состояние: titleSource и отсутствие «Ты работаешь в…» ------------------

test('/sessions: субагенты под родителем получают производные имена и titleSource=derived', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-titles-derived-'))
  const home = join(root, 'home')
  const projectPath = join(root, 'project')
  await mkdir(home, { recursive: true })
  await mkdir(projectPath, { recursive: true })
  let boot
  try {
    const config = { ...defaultConfig(home), backend: 'folder', deviceId: 'device-titles', repoDir: join(root, 'mirror'), profile: { enabled: false }, workspace: { enabled: false } }
    config.projects = { alpha: { path: projectPath, title: 'alpha' } }
    config.autoSync = { enabled: false, version: 2 }
    await saveConfig(home, config)

    const parentId = `session-${randomUUID()}`
    const childA = `session-${randomUUID()}`
    const childB = `session-${randomUUID()}`
    const orphanId = `session-${randomUUID()}`
    const plainId = `session-${randomUUID()}`
    const prompt = 'Ты работаешь в E:\\work (проект). Возьми задачу из очереди.'
    const paths = {
      parent: await writeLocalLog(home, projectPath, parentId, [userEvent('отпуск'), titleEvent(PARENT_TITLE)]),
      childA: await writeLocalLog(home, projectPath, childA, [userEvent(prompt)], parentId),
      childB: await writeLocalLog(home, projectPath, childB, [userEvent(prompt)], parentId),
      orphan: await writeLocalLog(home, projectPath, orphanId, [userEvent(prompt)], `session-${randomUUID()}`),
      plain: await writeLocalLog(home, projectPath, plainId, [userEvent('обычный диалог без названия')]),
    }
    const snapshot = (id, path, parentSession, title) => ({
      header: { id, cwd: projectPath, ...(parentSession === undefined ? {} : { parentSession }) },
      location: { path },
      sizeBytes: 10,
      ...(title === undefined ? {} : { title }),
    })
    const snapshots = [
      snapshot(parentId, paths.parent, undefined, ''),
      snapshot(childA, paths.childA, parentId, prompt),
      snapshot(childB, paths.childB, parentId, prompt),
      snapshot(orphanId, paths.orphan, `session-${randomUUID()}`, prompt),
      snapshot(plainId, paths.plain, undefined, ''),
    ]
    boot = await bootPlugin({
      home,
      ctx: { get: (name) => (name === 'sessionPersistence' ? { list: async () => snapshots } : undefined) },
    })
    const listed = await boot.call('/api/dsh-sync/sessions', {})
    assert.equal(listed.status, 200)
    assert.equal(listed.body.ok, true)
    const rows = new Map(listed.body.sessions.map(session => [session.id, session]))

    assert.equal(rows.get(parentId).title, PARENT_TITLE, 'название родителя из лога')
    assert.notEqual(rows.get(parentId).titleSource, 'derived')

    const derivedA = rows.get(childA)
    const derivedB = rows.get(childB)
    assert.equal(derivedA.titleSource, 'derived', 'в состоянии titleSource=derived')
    assert.equal(derivedB.titleSource, 'derived')
    assert.match(derivedA.title, new RegExp(`^${PARENT_TITLE} · задача \\d$`), 'ребёнок под родителем')
    assert.match(derivedB.title, new RegExp(`^${PARENT_TITLE} · задача \\d$`))
    assert.notEqual(derivedA.title, derivedB.title, 'номера детей не совпадают')
    const numbers = [derivedA.title, derivedB.title]
      .map(title => Number(/· задача (\d+)$/.exec(title)?.[1]))
      .sort((left, right) => left - right)
    assert.deepEqual(numbers, [1, 2], 'дети пронумерованы 1 и 2')

    const orphan = rows.get(orphanId)
    assert.equal(orphan.titleSource, 'derived')
    assert.match(orphan.title, /^субагент \d+ · \d{4}-\d{2}-\d{2}$/, 'сирота — номер и дата')

    assert.equal(rows.get(plainId).title, UNTITLED, 'безымянная корневая сессия осталась «Без названия»')
    assert.equal(rows.get(plainId).titleSource, 'fallback')

    for (const row of listed.body.sessions) {
      assert.doesNotMatch(row.title, /^Ты работаешь в/iu, `в списке нет служебного промпта: ${row.title}`)
    }
    assert.deepEqual(
      new Set(listed.body.sessions.map(session => session.groupId)),
      new Set([parentId, orphanId, plainId]),
      'структура групп не менялась: дети остаются под родителем',
    )
  } finally {
    boot?.dispose(); boot?.restoreHome(); clearTitleCache()
    await rm(root, { recursive: true, force: true })
  }
})

// --- каталог зеркала: index.md для человека --------------------------------

test('writeCatalog: в index.md субагент подписан производным именем', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-titles-catalog-'))
  try {
    const repoDir = join(root, 'mirror')
    const projectId = 'alpha'
    const projectPath = join(root, 'project')
    const parentId = `session-${randomUUID()}`
    const childId = `session-${randomUUID()}`
    for (const [id, events, parentSession] of [
      [parentId, [userEvent(PARENT_TITLE), titleEvent(PARENT_TITLE)], ''],
      [childId, [userEvent('Ты работаешь в E:\\work (проект). Возьми задачу 2.')], parentId],
    ]) {
      const dir = join(repoDir, 'sessions', projectId, id)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'session.v4.jsonl.zstd'), makeLog(headerFor(projectPath, id, parentSession), events))
    }
    await writeCatalog(repoDir, new Map([[projectId, [{ id: parentId, changed: true }, { id: childId, changed: true }]]]), { projectPath })
    const index = await readFile(join(repoDir, 'sessions', projectId, 'index.md'), 'utf8')
    assert.match(index, new RegExp(`${PARENT_TITLE} · задача 1`), 'в оглавлении — производное имя')
    assert.doesNotMatch(index, /Ты работаешь в/iu, 'служебного промпта в оглавлении нет')
    const sidecar = JSON.parse(await readFile(join(repoDir, 'sessions', projectId, childId, 'session.json'), 'utf8'))
    assert.match(sidecar.title, /^Ты работаешь в/iu, 'session.json хранит исходное название, а не производное')
    assert.doesNotMatch(sidecar.title, /· задача/u, 'производное имя в файлы зеркала не попадает')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- task-58: актуальное название сессии в правилах -------------------------

test('/sessions и «Правила»: живое название DSH сильнее сохранённого в логе, правило не переписывается', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-titles-live-'))
  const home = join(root, 'home')
  const projectPath = join(root, 'project')
  await mkdir(home, { recursive: true })
  await mkdir(projectPath, { recursive: true })
  let boot
  try {
    const config = {
      ...defaultConfig(home),
      backend: 'folder',
      deviceId: 'device-live-title',
      repoDir: join(root, 'mirror'),
      profile: { enabled: false },
      workspace: { enabled: false },
    }
    config.projects = { alpha: { path: projectPath, title: 'alpha' } }
    config.autoSync = { enabled: false, version: 2 }
    await saveConfig(home, config)

    const id = `session-${randomUUID()}`
    // В логе на диске осталось прежнее имя: сессию переименовали в левой панели
    // уже после последней записи, а DSH знает актуальное название в памяти.
    const path = await writeLocalLog(home, projectPath, id, [
      userEvent('синхронизация через GitHub'),
      titleEvent('Синхронизация сессий через GitHub'),
    ])
    await mkdir(join(home, 'dsh-sync'), { recursive: true })
    await writeFile(join(home, 'dsh-sync', 'session-rules.json'), JSON.stringify({
      version: 1,
      updatedAt: '2026-11-29T19:09:43.150Z',
      presets: {},
      sessions: { [id]: { protect: true, updatedAt: '2026-11-29T19:09:43.150Z' } },
      matches: [],
    }), 'utf8')

    // Живая сессия DSH и её последнее событие session/title из памяти.
    const liveSession = { id }
    boot = await bootPlugin({
      home,
      ctx: {
        get: (name) => {
          if (name === 'sessionPersistence') {
            return { list: async () => [{ header: { id, cwd: projectPath }, location: { path }, sizeBytes: 10 }] }
          }
          if (name === 'sessions') return { get: (sessionId) => (sessionId === id ? liveSession : undefined) }
          if (name === 'sessionTitle') return { get: (session) => (session === liveSession ? { title: 'DSH HOME' } : undefined) }
          return undefined
        },
      },
    })

    const listed = await boot.call('/api/dsh-sync/sessions', {})
    assert.equal(listed.status, 200, JSON.stringify(listed.body))
    const sessionRow = listed.body.sessions.find((session) => session.id === id)
    assert.equal(sessionRow.title, 'DSH HOME', 'снимок /sessions показывает актуальное имя')
    assert.equal(sessionRow.titleSource, 'session', 'источник — живое состояние DSH')

    const rules = await boot.call('/api/dsh-sync/session-rules', {}, 'GET')
    assert.equal(rules.status, 200, JSON.stringify(rules.body))
    const ruleRow = rules.body.sessions.find((row) => row.id === id)
    assert.ok(ruleRow, 'сессия с правилом есть в сводке')
    assert.equal(ruleRow.title, 'DSH HOME', 'панель «Правила» резолвит название по id из актуального снимка')

    // Правило не переписано: сохранённого title в нём нет, файл прежний.
    const saved = JSON.parse(await readFile(join(home, 'dsh-sync', 'session-rules.json'), 'utf8'))
    assert.equal(saved.sessions[id].protect, true)
    assert.equal(saved.sessions[id].title, undefined, 'правило не хранит название сессии')
  } finally {
    boot?.dispose()
    boot?.restoreHome()
    clearTitleCache()
    await rm(root, { recursive: true, force: true })
  }
})
