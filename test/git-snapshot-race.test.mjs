/** Snapshot-push не должен терять ни чистые изменения remote, ни хвост его лога. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { git, snapshotCommitAndPush } from '../lib/git.mjs'

async function run(cwd, args) {
  const result = await git(cwd, args)
  if (result.code !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

function makeLog(events) {
  const header = { type: 'session', version: 4, id: 'session-current', createdAt: 1, cwd: 'C:\\work', isSeeded: false, delegationDepth: 0 }
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))]
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(frames)
}

test('snapshot push: чужое изменение лога сохраняется и возвращается как конфликт', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-snapshot-race-'))
  const remote = join(root, 'remote.git')
  const a = join(root, 'a')
  const b = join(root, 'b')
  const logPath = 'sessions/current/session.v4.jsonl.zstd'
  const base = makeLog([{ type: 'text', seq: 0, data: { text: 'base' } }])
  const remoteLog = makeLog([{ type: 'text', seq: 0, data: { text: 'base' } }, { type: 'text', seq: 1, data: { text: 'remote-tail' } }])
  const localLog = makeLog([{ type: 'text', seq: 0, data: { text: 'base' } }, { type: 'text', seq: 2, data: { text: 'local-tail' } }])
  try {
    await run(root, ['init', '--bare', '--quiet', '--initial-branch=main', remote])
    await run(root, ['clone', '--quiet', remote, a])
    await mkdir(join(a, 'sessions', 'marker'), { recursive: true })
    await mkdir(join(a, 'sessions', 'current'), { recursive: true })
    await mkdir(join(a, 'sessions', 'other'), { recursive: true })
    await writeFile(join(a, 'sessions', 'marker', 'session.v4'), 'base-marker')
    await writeFile(join(a, 'sessions', 'other', 'session.v4'), 'base-other')
    await writeFile(join(a, logPath), base)
    await run(a, ['add', '-A'])
    await run(a, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'base'])
    await run(a, ['push', '--quiet', 'origin', 'main'])

    await run(root, ['clone', '--quiet', remote, b])
    await writeFile(join(b, 'sessions', 'marker', 'session.v4'), 'remote-rename')
    await writeFile(join(b, 'sessions', 'other', 'session.v4'), 'remote-other')
    await writeFile(join(b, logPath), remoteLog)
    await run(b, ['add', '-A'])
    await run(b, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'remote'])
    await run(b, ['push', '--quiet', 'origin', 'main'])

    // У a другой хвост того же лога: одновременно с remote сдвинули seq 0→2.
    await writeFile(join(a, logPath), localLog)
    const result = await snapshotCommitAndPush({ repoDir: a, branch: 'main', message: 'push from a' })

    assert.equal(await run(remote, ['show', 'main:sessions/marker/session.v4']), 'remote-rename', 'чужое чистое изменение не затёрто')
    assert.equal(await run(remote, ['show', 'main:sessions/other/session.v4']), 'remote-other', 'второе чужое изменение сохранено')
    const merged = await git(remote, ['show', `main:${logPath}`], { raw: true })
    assert.deepEqual(Buffer.from(merged.stdout), remoteLog, 'чужой хвост лога не потерян')
    assert.equal(result.logConflicts.length, 1, 'конфликт лога возвращён в отчёт')
    assert.equal(result.logConflicts[0].path, logPath)
    assert.equal(result.logConflicts[0].reason, 'divergence')
    assert.deepEqual(await readFile(join(a, logPath)), localLog, 'локальный хвост остался на диске')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
