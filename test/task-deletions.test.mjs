/**
 * Удалённые задачи автоматизации: список удалений, фильтрация слияния,
 * пересоздание задачи после удаления.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  detectTaskDeletions,
  filterDeletedTasks,
  mergeTaskLedgers,
  pruneTaskLedger,
  readTaskLedger,
  rememberTasks,
  writeTaskLedger,
} from '../lib/task-deletions.mjs'

const task = (id, updatedAt) => ({ record: { id }, status: 'active', updatedAt: new Date(updatedAt).toISOString() })

test('удаление определяется по пропаже из локальных задач', () => {
  const known = rememberTasks({ known: {}, deleted: {} }, { a: task('a', 1000), b: task('b', 1000) })
  const deleted = detectTaskDeletions(known, { a: task('a', 1000) })
  assert.ok(deleted.b)
  assert.equal(deleted.a, undefined)
})

test('удалённая задача не возвращается слиянием', () => {
  const tasks = { a: task('a', 1000), b: task('b', 1000) }
  const ledger = { known: {}, deleted: { b: new Date(2000).toISOString() } }
  const filtered = filterDeletedTasks(tasks, ledger)
  assert.deepEqual(Object.keys(filtered), ['a'])
})

test('пересозданная задача остаётся', () => {
  const tasks = { b: task('b', 5000) }
  const ledger = { known: {}, deleted: { b: new Date(2000).toISOString() } }
  const filtered = filterDeletedTasks(tasks, ledger)
  assert.deepEqual(Object.keys(filtered), ['b'])
})

test('списки удалений объединяются по поздней отметке', () => {
  const left = { known: {}, deleted: { a: new Date(1000).toISOString() } }
  const right = { known: {}, deleted: { a: new Date(3000).toISOString(), b: new Date(2000).toISOString() } }
  const merged = mergeTaskLedgers(left, right)
  assert.equal(merged.deleted.a, right.deleted.a)
  assert.ok(merged.deleted.b)
})

test('старые отметки выбрасываются', () => {
  const now = Date.now()
  const ledger = { known: {}, deleted: { old: new Date(now - 120 * 86_400_000).toISOString(), fresh: new Date(now).toISOString() } }
  const pruned = pruneTaskLedger(ledger, 90, now)
  assert.equal(pruned.deleted.old, undefined)
  assert.ok(pruned.deleted.fresh)
})

test('список сохраняется и читается', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-taskdel-'))
  try {
    await writeTaskLedger(home, { known: { a: '2026-01-01' }, deleted: { b: '2026-01-02' } })
    const read = await readTaskLedger(home)
    assert.equal(read.deleted.b, '2026-01-02')
    assert.equal(read.known.a, '2026-01-01')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
