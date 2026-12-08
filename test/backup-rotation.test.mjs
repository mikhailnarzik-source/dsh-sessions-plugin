/**
 * Ротация бэкапов: старые каталоги удаляются, пока общий размер не станет
 * меньше предела (gc.maxBackupGb, по умолчанию 5 ГБ).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { __backupsUsage, __rotateBackups } from '../lib/sync.mjs'

async function makeBackup(root, stamp, bytes) {
  const dir = join(root, stamp, 'harness')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session-a.zstd'), Buffer.alloc(bytes))
}

test('ротация удаляет самые старые, пока не уложится в предел', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rotate-'))
  const backups = join(root, 'backups')
  try {
    await makeBackup(backups, '2026-12-01T00-00-00-000Z', 4096)
    await makeBackup(backups, '2026-12-02T00-00-00-000Z', 4096)
    await makeBackup(backups, '2026-12-03T00-00-00-000Z', 4096)

    const before = await __backupsUsage(backups)
    assert.equal(before.dirs.length, 3)

    const removed = await __rotateBackups(backups, 8192)
    assert.equal(removed, 1, 'удалён один самый старый')

    const after = await __backupsUsage(backups)
    assert.ok(after.total <= 8192, 'общий размер в пределе')
    assert.equal(existsSync(join(backups, '2026-12-01T00-00-00-000Z')), false, 'старый удалён')
    assert.equal(existsSync(join(backups, '2026-12-03T00-00-00-000Z')), true, 'свежий остался')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('если размер в пределе — ничего не удаляется', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rotate-'))
  const backups = join(root, 'backups')
  try {
    await makeBackup(backups, '2026-12-01T00-00-00-000Z', 1024)
    const removed = await __rotateBackups(backups, 1024 * 1024)
    assert.equal(removed, 0)
    assert.equal(existsSync(join(backups, '2026-12-01T00-00-00-000Z')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
