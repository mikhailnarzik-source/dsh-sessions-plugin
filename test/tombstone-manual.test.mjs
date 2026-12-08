/**
 * Явное удаление владельца не снимается более новой копией.
 *
 * Раньше метка `manual/owner` снималась, если приезжала сессия новее метки —
 * так восстановление из архива (sessions.rar) возвращало удалённое. Теперь такая
 * метка блокирует импорт, пока её не снимут явно (`dsh-sync restore`).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { canDropTombstone, tombstoneBlocksSession } from '../lib/sync.mjs'

const mark = (reason, by, at) => ({ at: new Date(at).toISOString(), reason, by, device: 'device-test' })

test('manual/owner блокирует даже более новую сессию', () => {
  const tomb = mark('manual', 'owner', 1000)
  assert.equal(tombstoneBlocksSession(tomb, 5000), true)
  assert.equal(canDropTombstone(tomb, 5000), false)
})

test('автоматическая метка снимается более новой сессией', () => {
  const tomb = mark('prune', 'sync', 1000)
  assert.equal(tombstoneBlocksSession(tomb, 5000), false)
  assert.equal(canDropTombstone(tomb, 5000), true)
})

test('снятая метка не блокирует', () => {
  const tomb = mark('restored', 'owner', 1000)
  assert.equal(tombstoneBlocksSession(tomb, 5000), false)
})

test('made-local блокирует навсегда', () => {
  const tomb = mark('made-local', 'owner', 1000)
  assert.equal(tombstoneBlocksSession(tomb, 5000), true)
})
