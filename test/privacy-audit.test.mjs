/**
 * Аудит приватности: что лежит в зеркале, ловим ли секреты в профиле и не
 * светим ли значения секретов в отчёте.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { auditPrivacy, redactRemoteAddress } from '../lib/privacy-audit.mjs'
import { defaultConfig, saveConfig } from '../lib/config.mjs'

const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const fakeVault = {
  version: 1,
  kdf: 'scrypt',
  salt: 'c2FsdC1zYWx0',
  iv: 'aXYtYWJjZGVm',
  tag: 'dGFn',
  updatedAt: '2026-12-18T00:00:00.000Z',
  data: 'bm90LWEtcmVhbC12YXVsdA==',
}

async function arrange({ withMirror = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-privacy-'))
  const home = join(root, 'home')
  const mirror = join(home, 'dsh-sync', 'repo')
  await mkdir(home, { recursive: true })
  const config = defaultConfig(home)
  config.remote = 'https://github.com/example/private-sessions.git'
  config.attachments = true
  await saveConfig(home, config)
  if (withMirror) {
    await mkdir(join(mirror, 'sessions', '--proj--', 'session-1'), { recursive: true })
    await writeFile(join(mirror, 'sessions', '--proj--', 'session-1', 'session.v4.jsonl.zstd'), Buffer.from('zstd-frame'))
    await mkdir(join(mirror, 'attachments', 'objects', 'aa'), { recursive: true })
    await writeFile(join(mirror, 'attachments', 'objects', 'aa', `aa${'b'.repeat(62)}`), Buffer.from('attachment-bytes'))
    await mkdir(join(mirror, 'profile', 'settings'), { recursive: true })
    await writeFile(join(mirror, 'profile', 'settings', 'dsh-notify.json'), '{"notifications":false}\n')
    await mkdir(join(mirror, 'profile', 'files'), { recursive: true })
    await writeFile(join(mirror, 'profile', 'files', 'dsh-memory__memory.json'), '{"version":2,"cards":[]}\n')
    await writeFile(join(mirror, 'vault.json'), `${JSON.stringify(fakeVault)}\n`)
    await writeFile(join(mirror, 'README.md'), 'Зеркало dsh-sessions. Полная переписка сессий и вложения.\n')
  }
  return { root, home, mirror, config, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('чистое зеркало: секретов нет, vault зашифрован, счётчики и предупреждения честные', async () => {
  const env = await arrange()
  try {
    await writeFile(join(env.mirror, 'profile', 'files', 'example.txt'), 'Пример URL: https://user:token@host/repo — не настоящий секрет.\n')
    const report = await auditPrivacy({ home: env.home })
    assert.equal(report.ok, true, JSON.stringify(report.findings))
    assert.deepEqual(report.findings, [])
    assert.equal(report.mirror.exists, true)
    assert.equal(report.counts.sessionFiles, 1)
    assert.equal(report.counts.attachmentFiles, 1)
    assert.equal(report.counts.profileFiles, 3)
    assert.equal(report.layers.attachments, true)
    assert.equal(report.layers.profile, true)
    assert.ok(report.notes.some(note => /vault\.json.*зашифрован/.test(note)), 'зашифрованный vault отмечен')
    assert.ok(report.warnings.some(warning => /sessions\/ и attachments\/ не сканируется/.test(warning)), 'граница проверки названа')
    assert.equal(report.findings.some(finding => finding.code === 'secret-file'), false)
  } finally {
    await env.cleanup()
  }
})

test('утечки в профиле и локальные секреты: находки без печати значений, remote очищается', async () => {
  const env = await arrange()
  try {
    const githubToken = `ghp_${'A'.repeat(36)}`
    const localSecret = 'local-secret-value-987654321'
    await writeFile(join(env.mirror, 'profile', 'settings', 'dsh-leak.json'), JSON.stringify({ token: githubToken, password: 'plain-password-123' }))
    await writeFile(join(env.mirror, 'profile', 'browser-secrets.env'), `GITHUB_TOKEN=${githubToken}\n`)
    await writeFile(join(env.mirror, 'profile', 'files', 'leak.txt'), `секрет из настройки: ${localSecret}\n`)
    await writeFile(join(env.mirror, 'vault.json'), '{"version":1,"data":"plaintext"}\n')
    env.config.yandexToken = localSecret
    env.config.remote = 'https://user:remote-password-42@github.com/example/private-sessions.git?token=query-secret'
    env.config.secondary = { backend: 'git', remote: 'https://user:backup-password-43@github.com/example/backup.git' }
    await saveConfig(env.home, env.config)
    const report = await auditPrivacy({ home: env.home })
    assert.equal(report.ok, false)
    const byCode = new Map(report.findings.map(finding => [finding.code, finding]))
    for (const code of ['secret-file', 'github-token', 'plain-secret-field', 'local-secret-value', 'vault-not-encrypted']) {
      assert.ok(byCode.has(code), `найдена проблема ${code}`)
    }
    assert.match(byCode.get('secret-file').path, /browser-secrets\.env$/)
    assert.match(byCode.get('local-secret-value').path, /profile\/files\/leak\.txt$/)
    const serialized = JSON.stringify(report)
    for (const secret of [githubToken, localSecret, 'remote-password-42', 'backup-password-43', 'query-secret', 'plain-password-123']) {
      assert.equal(serialized.includes(secret), false, 'значение секрета не попало в отчёт')
    }
    assert.equal(report.mirror.label, 'Git: https://github.com/example/private-sessions.git')
    assert.equal(report.secondary.label, 'Git: https://github.com/example/backup.git')
    assert.ok(report.warnings.some(warning => /логин\/пароль/.test(warning)), 'remote с паролем отмечен предупреждением')
    assert.ok(report.checkedLocalSecretValues >= 3, 'локальные секреты и пароли из URL сверены')
  } finally {
    await env.cleanup()
  }
})

test('зеркала ещё нет: аудит не падает и не пугает ложной утечкой', async () => {
  const env = await arrange({ withMirror: false })
  try {
    const report = await auditPrivacy({ home: env.home })
    assert.equal(report.ok, true)
    assert.equal(report.mirror.exists, false)
    assert.equal(report.counts.totalFiles, 0)
    assert.ok(report.warnings.some(warning => /зеркало ещё не создано/.test(warning)))
  } finally {
    await env.cleanup()
  }
})

test('redactRemoteAddress убирает userinfo, query и hash, но не ломает scp-адрес', () => {
  assert.equal(redactRemoteAddress('https://u:secret@github.com/o/r.git?x=1#frag'), 'https://github.com/o/r.git')
  assert.equal(redactRemoteAddress('git@github.com:o/r.git'), 'git@github.com:o/r.git')
  assert.equal(redactRemoteAddress(''), '')
})

test('CLI privacy: --json отдаёт отчёт без значений секретов, при находках код 1', async () => {
  const env = await arrange()
  try {
    const githubToken = `ghp_${'B'.repeat(36)}`
    await writeFile(join(env.mirror, 'profile', 'browser-secrets.env'), `GITHUB_TOKEN=${githubToken}\n`)
    const run = (args) => spawnSync(process.execPath, [CLI, ...args, '--home', env.home], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: env.home },
      windowsHide: true,
    })
    const text = run(['privacy'])
    assert.equal(text.status, 1, text.stderr || text.stdout)
    assert.match(text.stdout, /Аудит приватности dsh-sessions/)
    assert.match(text.stdout, /найдено проблем/)
    assert.equal(text.stdout.includes(githubToken), false)
    const json = run(['privacy', '--json'])
    assert.equal(json.status, 1)
    const report = JSON.parse(json.stdout)
    assert.equal(report.ok, false)
    assert.ok(report.findings.some(finding => finding.code === 'secret-file'))
    assert.equal(json.stdout.includes(githubToken), false)
  } finally {
    await env.cleanup()
  }
})
