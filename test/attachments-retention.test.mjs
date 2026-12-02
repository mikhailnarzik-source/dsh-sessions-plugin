import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, utimes, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pushAttachments, pruneMirrorAttachments, attachmentCutoff, DEFAULT_ATTACHMENTS_RETENTION_DAYS } from '../lib/attachments.mjs'
import { ATTACHMENTS_RETENTION_MAX_DAYS, normalizeAttachmentsRetentionDays } from '../lib/config.mjs'

const OLD_HASH = 'a'.repeat(64)
const NEW_HASH = 'b'.repeat(64)

async function makeFixture() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-attach-retention-'))
  const repoDir = join(home, 'repo')
  const objects = join(home, 'attachments', 'v1', 'objects', 'aa')
  await mkdir(objects, { recursive: true })
  const oldFile = join(objects, OLD_HASH)
  const newFile = join(objects, NEW_HASH)
  await writeFile(oldFile, 'old')
  await writeFile(newFile, 'new')
  const oldDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000)
  const newDate = new Date(Date.now() - 60 * 60 * 1000)
  await utimes(oldFile, oldDate, oldDate)
  await utimes(newFile, newDate, newDate)
  return { home, repoDir, oldFile, newFile }
}

test('порог вложений: 30 дней по умолчанию, 0 — не хранить в облаке', () => {
  assert.equal(DEFAULT_ATTACHMENTS_RETENTION_DAYS, 30)
  assert.ok(attachmentCutoff(0) > 0, '0 дней — порог наступает сразу')
  assert.ok(attachmentCutoff(0) <= Date.now(), '0 — в облако не проходит ни один файл')
  assert.ok(attachmentCutoff(30) < Date.now())
})

test('attachmentsRetentionDays: валидация и clamp 0–3650', () => {
  assert.equal(ATTACHMENTS_RETENTION_MAX_DAYS, 3650)
  assert.equal(normalizeAttachmentsRetentionDays(0), 0, '0 — не хранить в облаке')
  assert.equal(normalizeAttachmentsRetentionDays(30), 30)
  assert.equal(normalizeAttachmentsRetentionDays('45'), 45)
  assert.equal(normalizeAttachmentsRetentionDays(3651), 3650, 'верхняя граница')
  assert.equal(normalizeAttachmentsRetentionDays(1e9), 3650)
  assert.equal(normalizeAttachmentsRetentionDays(-5), 0, 'отрицательное — 0')
  assert.equal(normalizeAttachmentsRetentionDays(12.9), 12, 'дробное усекается')
  assert.equal(normalizeAttachmentsRetentionDays(''), 30, 'пустое — дефолт')
  assert.equal(normalizeAttachmentsRetentionDays('abc'), 30, 'нечисловое — дефолт')
  assert.equal(normalizeAttachmentsRetentionDays(undefined, 7), 7, 'fallback = сохранённое значение')
  assert.equal(normalizeAttachmentsRetentionDays(null, 3651), 3650, 'fallback тоже clamp')
})

test('pushAttachments не отправляет старые вложения и убирает их из зеркала', async () => {
  const { home, repoDir } = await makeFixture()
  try {
    const first = await pushAttachments({ home, repoDir })
    assert.equal(first.added, 1, 'новое вложение отправлено')
    assert.equal(first.skippedOld, 1, 'старое пропущено')
    const mirrorOld = join(repoDir, 'attachments', 'objects', 'aa', OLD_HASH)
    await assert.rejects(stat(mirrorOld), 'старого нет в зеркале')
    const mirrorNew = join(repoDir, 'attachments', 'objects', 'aa', NEW_HASH)
    assert.equal((await stat(mirrorNew)).size, 3, 'новое на месте')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('pruneMirrorAttachments удаляет старые копии и не трогает локальные', async () => {
  const { home, repoDir, oldFile } = await makeFixture()
  try {
    const mirrorOld = join(repoDir, 'attachments', 'objects', 'aa', OLD_HASH)
    await mkdir(join(repoDir, 'attachments', 'objects', 'aa'), { recursive: true })
    await writeFile(mirrorOld, 'old')
    const dry = await pruneMirrorAttachments({ home, repoDir, dryRun: true })
    assert.equal(dry.removed, 1, 'dry-run видит одно старое вложение')
    assert.equal((await stat(mirrorOld)).size, 3, 'dry-run ничего не удалил')
    const result = await pruneMirrorAttachments({ home, repoDir })
    assert.equal(result.removed, 1)
    await assert.rejects(stat(mirrorOld), 'старая копия в зеркале удалена')
    assert.equal((await stat(oldFile)).size, 3, 'локальный оригинал на месте')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('retentionDays=0 — вложения в облако не отправляются', async () => {
  const { home, repoDir } = await makeFixture()
  try {
    const result = await pushAttachments({ home, repoDir, retentionDays: 0 })
    assert.equal(result.added, 0, 'в облако не ушло ничего')
    assert.equal(result.skippedOld, 2, 'оба вложения старше порога «сейчас»')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
