/**
 * Проверка целостности зеркала: `session.json.logHash` (sha256 лога) против
 * фактических байтов. Тест ловит и «тот же размер, другое содержимое».
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { logHashOf, verifyMirror, formatVerifyReport } from '../lib/verify.mjs'

async function makeMirror() {
  const repoDir = await mkdtemp(join(tmpdir(), 'dsh-verify-'))
  const projectId = 'harness'
  const sessionId = 'session-' + '11111111-2222-3333-4444-555555555555'
  const dir = join(repoDir, 'sessions', projectId, sessionId)
  await mkdir(dir, { recursive: true })
  const bytes = Buffer.from('log-bytes')
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), bytes)
  await writeFile(join(dir, 'session.json'), JSON.stringify({ id: sessionId, logHash: logHashOf(bytes) }))
  return { repoDir, projectId, sessionId, dir }
}

test('целый лог проходит проверку', async () => {
  const { repoDir, projectId } = await makeMirror()
  try {
    const result = await verifyMirror({ repoDir, projectId })
    assert.equal(result.checked, 1)
    assert.equal(result.ok, 1)
    assert.deepEqual(result.mismatched, [])
    assert.match(formatVerifyReport(result), /совпало: 1/)
  } finally {
    await rm(repoDir, { recursive: true, force: true })
  }
})

test('подмена содержимого с тем же размером ловится', async () => {
  const { repoDir, projectId, dir } = await makeMirror()
  try {
    const bytes = await readFile(join(dir, 'session.v4.jsonl.zstd'))
    const corrupted = Buffer.from(bytes)
    corrupted[0] = corrupted[0] ^ 0xff
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), corrupted)
    const result = await verifyMirror({ repoDir, projectId })
    assert.equal(result.checked, 1)
    assert.equal(result.mismatched.length, 1)
    assert.match(formatVerifyReport(result), /расхождения/)
  } finally {
    await rm(repoDir, { recursive: true, force: true })
  }
})

test('старое зеркало без logHash не считается ошибкой', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'dsh-verify-'))
  const projectId = 'harness'
  const dir = join(repoDir, 'sessions', projectId, 'session-' + '66666666-7777-8888-9999-000000000000')
  await mkdir(dir, { recursive: true })
  try {
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.from('old'))
    await writeFile(join(dir, 'session.json'), JSON.stringify({ id: 'old' }))
    const result = await verifyMirror({ repoDir, projectId })
    assert.equal(result.checked, 0)
    assert.equal(result.skipped.length, 1)
    assert.equal(result.mismatched.length, 0)
  } finally {
    await rm(repoDir, { recursive: true, force: true })
  }
})
