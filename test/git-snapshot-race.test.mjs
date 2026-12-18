/** Snapshot-push не должен терять чистые изменения remote, успевшего уйти вперёд. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { git, snapshotCommitAndPush } from '../lib/git.mjs'

async function run(cwd, args) {
  const result = await git(cwd, args)
  if (result.code !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

test('snapshot push: чужое переименование сохраняется, конфликт текущего лога остаётся нашим', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-snapshot-race-'))
  const remote = join(root, 'remote.git')
  const a = join(root, 'a')
  const b = join(root, 'b')
  try {
    await run(root, ['init', '--bare', '--quiet', '--initial-branch=main', remote])
    await run(root, ['clone', '--quiet', remote, a])
    await mkdir(join(a, 'sessions', 'marker'), { recursive: true })
    await mkdir(join(a, 'sessions', 'current'), { recursive: true })
    await mkdir(join(a, 'sessions', 'other'), { recursive: true })
    await writeFile(join(a, 'sessions', 'marker', 'session.v4'), 'base-marker')
    await writeFile(join(a, 'sessions', 'current', 'session.v4'), 'base-current')
    await writeFile(join(a, 'sessions', 'other', 'session.v4'), 'base-other')
    await run(a, ['add', '-A'])
    await run(a, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'base'])
    await run(a, ['push', '--quiet', 'origin', 'main'])

    await run(root, ['clone', '--quiet', remote, b])
    await writeFile(join(b, 'sessions', 'marker', 'session.v4'), 'remote-rename')
    await writeFile(join(b, 'sessions', 'current', 'session.v4'), 'remote-snapshot')
    await writeFile(join(b, 'sessions', 'other', 'session.v4'), 'remote-other')
    await run(b, ['add', '-A'])
    await run(b, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'remote'])
    await run(b, ['push', '--quiet', 'origin', 'main'])

    // Локальный снимок: marker не менялся, current — наша более свежая версия.
    await writeFile(join(a, 'sessions', 'current', 'session.v4'), 'local-update')
    await snapshotCommitAndPush({ repoDir: a, branch: 'main', message: 'push from a' })

    assert.equal(await run(remote, ['show', 'main:sessions/marker/session.v4']), 'remote-rename', 'чужое чистое изменение не затёрто')
    assert.equal(await run(remote, ['show', 'main:sessions/other/session.v4']), 'remote-other', 'второе чужое изменение сохранено')
    assert.equal(await run(remote, ['show', 'main:sessions/current/session.v4']), 'local-update', 'конфликт текущего файла разрешён нашим значением')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
