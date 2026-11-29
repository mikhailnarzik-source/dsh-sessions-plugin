import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { titleOfLog, titleOfLogBytes, resolveSessionTitle } from '../lib/titles.mjs'

function frame(events) {
  return zstdCompressSync(Buffer.from(events.map((event) => JSON.stringify(event)).join('\n') + '\n'))
}

function titleEvent(title) {
  return { type: 'session/title', seq: 1, data: { title } }
}

test('titleOfLogBytes берёт последнее событие session/title', () => {
  const bytes = frame([titleEvent('Первое сообщение'), titleEvent('Настоящее название')])
  assert.equal(titleOfLogBytes(bytes), 'Настоящее название')
})

test('titleOfLog находит позднее переименование в хвосте большого лога', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-title-tail-'))
  try {
    const path = join(dir, 'session.v4.jsonl.zstd')
    const big = Buffer.concat([
      frame([titleEvent('Черновик')]),
      frame([{ type: 'message', data: { text: 'x'.repeat(200_000) } }]),
      frame([titleEvent('Финальное название')]),
      frame([{ type: 'message', data: { text: 'y'.repeat(400_000) } }]),
    ])
    await writeFile(path, big)
    assert.equal(await titleOfLog(path), 'Финальное название')
    const resolved = await resolveSessionTitle({ id: 'session-test', title: 'Черновик', path })
    assert.equal(resolved.title, 'Финальное название')
    assert.equal(resolved.titleSource, 'log')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('titleOfLog: переименование глубже первых 2 МБ окна не теряется', async () => {
  // Регресс task-58: окно хвоста читалось только первыми 2 МБ, и если
  // переименование лежало глубже, возвращалось старое название из начала лога.
  // Лог > 2 МБ, чтобы включился поиск по хвосту; несжимаемый заполнитель
  // ставит переименование далеко от начала.
  const dir = await mkdtemp(join(tmpdir(), 'dsh-title-deep-'))
  try {
    const path = join(dir, 'session.v4.jsonl.zstd')
    const noise = randomBytes(3_500_000).toString('base64')
    const big = Buffer.concat([
      frame([titleEvent('Синхронизация сессий через GitHub')]),
      frame([{ type: 'message', data: { text: noise } }]),
      frame([titleEvent('DSH HOME')]),
      frame([{ type: 'message', data: { text: 'z'.repeat(500_000) } }]),
    ])
    await writeFile(path, big)
    assert.ok(big.length > 2 * 1024 * 1024, 'лог больше префикса, нужен поиск по хвосту')
    assert.equal(await titleOfLog(path), 'DSH HOME', 'последнее событие session/title в хвосте')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveSessionTitle: preferGiven ставит живое название DSH сильнее лога', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-title-live-'))
  try {
    const path = join(dir, 'session.v4.jsonl.zstd')
    await writeFile(path, frame([titleEvent('Синхронизация сессий через GitHub')]))
    const live = await resolveSessionTitle({ id: 'session-live', title: 'DSH HOME', path, preferGiven: true })
    assert.equal(live.title, 'DSH HOME', 'название из живого состояния DSH')
    assert.equal(live.titleSource, 'session')
    const logged = await resolveSessionTitle({ id: 'session-live', title: 'DSH HOME', path })
    assert.equal(logged.title, 'Синхронизация сессий через GitHub', 'без preferGiven лог остаётся сильнее')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
