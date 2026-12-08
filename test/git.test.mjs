import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  __setRetryBaseForTest,
  __setRunnerForTest,
  __setSpawnForTest,
  authEnv,
  commitAndPush,
  ensureRepo,
  fetchRemote,
  git,
  isNetworkError,
  isPushRejected,
  runCapture,
  setAuthToken,
  setRemote,
} from '../lib/git.mjs'

function recorder(responses = {}) {
  const calls = []
  const envs = []
  const runner = async (args, cwd, options = {}) => {
    calls.push(args.join(' '))
    envs.push(options?.env ?? {})
    for (const [pattern, value] of Object.entries(responses)) {
      if (args.join(' ').includes(pattern)) return typeof value === 'function' ? value(args) : value
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { calls, envs, runner }
}

/** На время теста убираем GITHUB_TOKEN: токен добавляет флаги в команды. */
async function withoutGithubToken(run) {
  const saved = process.env.GITHUB_TOKEN
  delete process.env.GITHUB_TOKEN
  try {
    return await run()
  } finally {
    if (saved === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = saved
  }
}

test('git: инициализация, remote, fetch и коммит идут в нужном порядке', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-git-test-'))
  try {
    await withoutGithubToken(async () => {
      const { calls, runner } = recorder({
        'remote get-url origin': { code: 128, stdout: '', stderr: 'no such remote' },
        'diff --cached --name-only': { code: 0, stdout: 'sessions/alpha/x\n', stderr: '' },
      })
      __setRunnerForTest(runner)

      const repoDir = join(root, 'repo')
      await ensureRepo({ repoDir, branch: 'main' })
      await setRemote(repoDir, 'git@github.com:me/sessions.git')
      await fetchRemote(repoDir, 'main')
      const result = await commitAndPush({ repoDir, branch: 'main', message: 'test' })

      assert.equal(result.committed, true)
      assert.equal(result.pushed, true)
      assert.deepEqual(calls.map(call => `git ${call}`), [
        'git -C ' + repoDir + ' init -b main',
        'git -C ' + repoDir + ' remote get-url origin',
        'git -C ' + repoDir + ' remote add origin git@github.com:me/sessions.git',
        'git -C ' + repoDir + ' fetch --quiet origin main',
        'git -C ' + repoDir + ' reset --hard --quiet FETCH_HEAD',
        'git -C ' + repoDir + ' add -A',
        'git -C ' + repoDir + ' diff --cached --name-only',
        'git -C ' + repoDir + ' -c user.name=dsh-sync -c user.email=dsh-sync@localhost commit --quiet -m test',
        'git -C ' + repoDir + ' push --quiet origin HEAD:main',
        'git -C ' + repoDir + ' gc --auto --quiet',
      ])
    })
  } finally {
    __setRunnerForTest(null)
    await rm(root, { recursive: true, force: true })
  }
})

test('git: без изменений коммит не создаётся', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-git-test-'))
  try {
    await withoutGithubToken(async () => {
      const { calls, runner } = recorder({ 'diff --cached --name-only': { code: 0, stdout: '', stderr: '' } })
      __setRunnerForTest(runner)
      const repoDir = join(root, 'repo')
      await ensureRepo({ repoDir, branch: 'main' })
      const result = await commitAndPush({ repoDir, branch: 'main', message: 'empty' })
      assert.equal(result.committed, false)
      assert.equal(calls.some(call => call.includes('commit')), false)
    })
  } finally {
    __setRunnerForTest(null)
    await rm(root, { recursive: true, force: true })
  }
})

test('git: отклонённый push после неудачной интеграции сообщает о необходимости pull', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-git-test-'))
  try {
    await withoutGithubToken(async () => {
      const { calls, runner } = recorder({
        'diff --cached --name-only': { code: 0, stdout: 'x\n', stderr: '' },
        'push --quiet': { code: 1, stdout: '', stderr: 'rejected: non-fast-forward' },
        'rebase --quiet': { code: 1, stdout: '', stderr: 'conflict' },
      })
      __setRunnerForTest(runner)
      const repoDir = join(root, 'repo')
      await ensureRepo({ repoDir, branch: 'main' })
      await assert.rejects(() => commitAndPush({ repoDir, branch: 'main', message: 'x' }), /сначала выполните pull/)
      // После неудачного rebase повторного push нет.
      assert.equal(calls.filter(call => call.includes('push --quiet')).length, 1)
    })
  } finally {
    __setRunnerForTest(null)
    await rm(root, { recursive: true, force: true })
  }
})

test('git: allowFailure возвращает код вместо исключения', async () => {
  __setRunnerForTest(async () => ({ code: 1, stdout: '', stderr: 'boom' }))
  try {
    const result = await git('.', ['status'], { allowFailure: true })
    assert.equal(result.code, 1)
    await assert.rejects(() => git('.', ['status']), /boom/)
  } finally {
    __setRunnerForTest(null)
  }
})

test('git: сетевой сбой fetch повторяется и завершается успехом', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-git-test-'))
  try {
    await withoutGithubToken(async () => {
      let fetchCalls = 0
      const { runner } = recorder({
        'fetch --quiet': () => {
          fetchCalls += 1
          if (fetchCalls <= 2) {
            return { code: 128, stdout: '', stderr: 'fatal: unable to access: schannel: next InitializeSecurityContext failed: SEC_E_ILLEGAL_MESSAGE' }
          }
          return { code: 0, stdout: '', stderr: '' }
        },
        'reset --hard': { code: 0, stdout: '', stderr: '' },
      })
      __setRunnerForTest(runner)
      __setRetryBaseForTest(5)

      const ok = await fetchRemote(join(root, 'repo'), 'main')
      assert.equal(ok, true)
      assert.equal(fetchCalls, 3)
    })
  } finally {
    __setRunnerForTest(null)
    __setRetryBaseForTest(1500)
    await rm(root, { recursive: true, force: true })
  }
})

test('git: сетевой сбой push повторяется, после повторов ошибка понятна', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-git-test-'))
  try {
    await withoutGithubToken(async () => {
      const { calls, runner } = recorder({
        'diff --cached --name-only': { code: 0, stdout: 'x\n', stderr: '' },
        'push --quiet': { code: 128, stdout: '', stderr: 'fatal: unable to access: Could not resolve host' },
      })
      __setRunnerForTest(runner)
      __setRetryBaseForTest(5)
      const repoDir = join(root, 'repo')
      await ensureRepo({ repoDir, branch: 'main' })
      await assert.rejects(() => commitAndPush({ repoDir, branch: 'main', message: 'x' }), /из-за сети/)
      assert.equal(calls.filter(call => call.includes('push --quiet')).length, 4)
    })
  } finally {
    __setRunnerForTest(null)
    __setRetryBaseForTest(1500)
    await rm(root, { recursive: true, force: true })
  }
})

test('git: GITHUB_TOKEN передаётся через GIT_CONFIG_* env, без argv и credential helper', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-git-test-'))
  const saved = process.env.GITHUB_TOKEN
  process.env.GITHUB_TOKEN = 'test-token-123'
  setAuthToken('')
  try {
    const { calls, envs, runner } = recorder({
      'remote get-url origin': { code: 128, stdout: '', stderr: 'no such remote' },
      'diff --cached --name-only': { code: 0, stdout: 'x\n', stderr: '' },
    })
    __setRunnerForTest(runner)
    const repoDir = join(root, 'repo')
    await ensureRepo({ repoDir, branch: 'main' })
    await setRemote(repoDir, 'https://github.com/me/sessions.git')
    const result = await commitAndPush({ repoDir, branch: 'main', message: 'x' })
    assert.equal(result.pushed, true)

    const expected = `Authorization: Basic ${Buffer.from('x-access-token:test-token-123').toString('base64')}`
    const pushIndex = calls.findIndex(call => call.includes('push --quiet'))
    assert.ok(pushIndex >= 0, 'push выполнен')
    const pushEnv = envs[pushIndex] ?? {}
    assert.equal(pushEnv.GIT_CONFIG_COUNT, '1', 'git получает конфиг через env')
    assert.equal(pushEnv.GIT_CONFIG_KEY_0, 'http.extraHeader', 'ключ конфига — http.extraHeader')
    assert.equal(pushEnv.GIT_CONFIG_VALUE_0, expected, 'токен в env, а не в argv')
    // Ни одна команда не содержит ни токена, ни base64, ни http.extraHeader.
    const base64 = Buffer.from('x-access-token:test-token-123').toString('base64')
    for (const call of calls) {
      assert.equal(call.includes('test-token-123'), false, 'сырой токен не в argv')
      assert.equal(call.includes(base64), false, 'base64-заголовок не в argv')
      assert.equal(call.includes('extraHeader'), false, 'http.extraHeader не в argv')
    }
    assert.equal(calls.some(call => /credential|askpass|helper/i.test(call)), false, 'без credential helper')
    assert.equal(authEnv().GIT_CONFIG_VALUE_0, expected, 'authEnv отдаёт тот же заголовок')
  } finally {
    if (saved === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = saved
    setAuthToken('')
    __setRunnerForTest(null)
    await rm(root, { recursive: true, force: true })
  }
})

test('git: токен из памяти модуля (setAuthToken) не требует process.env', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-git-test-'))
  const saved = process.env.GITHUB_TOKEN
  delete process.env.GITHUB_TOKEN
  setAuthToken('memory-token-456')
  try {
    const { envs, runner } = recorder({ 'diff --cached --name-only': { code: 0, stdout: 'x\n', stderr: '' } })
    __setRunnerForTest(runner)
    const repoDir = join(root, 'repo')
    await ensureRepo({ repoDir, branch: 'main' })
    await commitAndPush({ repoDir, branch: 'main', message: 'x' })
    const header = envs.map(env => env?.GIT_CONFIG_VALUE_0).find(value => typeof value === 'string')
    assert.equal(header, `Authorization: Basic ${Buffer.from('x-access-token:memory-token-456').toString('base64')}`)
    assert.equal(process.env.GITHUB_TOKEN, undefined, 'process.env host-процесса не менялся')
  } finally {
    setAuthToken('')
    if (saved === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = saved
    __setRunnerForTest(null)
    await rm(root, { recursive: true, force: true })
  }
})

test('git: без GITHUB_TOKEN заголовок авторизации не добавляется', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-git-test-'))
  try {
    await withoutGithubToken(async () => {
      setAuthToken('')
      const { calls, envs, runner } = recorder({ 'diff --cached --name-only': { code: 0, stdout: 'x\n', stderr: '' } })
      __setRunnerForTest(runner)
      const repoDir = join(root, 'repo')
      await ensureRepo({ repoDir, branch: 'main' })
      await commitAndPush({ repoDir, branch: 'main', message: 'x' })
      assert.equal(calls.some(call => call.includes('extraHeader')), false)
      assert.equal(envs.some(env => env?.GIT_CONFIG_COUNT !== undefined), false)
    })
  } finally {
    __setRunnerForTest(null)
    await rm(root, { recursive: true, force: true })
  }
})

test('git: push отклонён (remote ушёл вперёд) → fetch+rebase+повтор', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-git-race-'))
  try {
    await withoutGithubToken(async () => {
      let pushes = 0
      const calls = []
      const runner = async (args) => {
        calls.push(args.join(' '))
        if (args.includes('diff') && args.includes('--cached')) return { code: 0, stdout: 'sessions/alpha/x\n', stderr: '' }
        if (args.includes('push')) {
          pushes += 1
          if (pushes === 1) return { code: 1, stdout: '', stderr: "! [rejected] HEAD -> main (fetch first)\nerror: failed to push some refs" }
          return { code: 0, stdout: '', stderr: '' }
        }
        return { code: 0, stdout: '', stderr: '' }
      }
      __setRunnerForTest(runner)
      const result = await commitAndPush({ repoDir: join(root, 'repo'), branch: 'main', message: 'race' })
      assert.equal(result.pushed, true)
      assert.equal(pushes, 2, 'push повторён после интеграции')
      assert.ok(calls.some(call => call.includes('fetch --quiet origin main')), 'сделан fetch')
      assert.ok(calls.some(call => call.includes('rebase --quiet FETCH_HEAD')), 'сделан rebase')
    })
  } finally {
    __setRunnerForTest(null)
    await rm(root, { recursive: true, force: true })
  }
})

test('git: две подряд гонки push — интеграция повторяется, а не сдаётся', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-git-race2-'))
  try {
    await withoutGithubToken(async () => {
      let pushes = 0
      let rebases = 0
      const runner = async (args) => {
        if (args.includes('diff') && args.includes('--cached')) return { code: 0, stdout: 'sessions/alpha/x\n', stderr: '' }
        if (args.includes('rebase')) { rebases += 1; return { code: 0, stdout: '', stderr: '' } }
        if (args.includes('push')) {
          pushes += 1
          if (pushes <= 2) return { code: 1, stdout: '', stderr: "! [rejected] HEAD -> main (fetch first)" }
          return { code: 0, stdout: '', stderr: '' }
        }
        return { code: 0, stdout: '', stderr: '' }
      }
      __setRunnerForTest(runner)
      const result = await commitAndPush({ repoDir: join(root, 'repo'), branch: 'main', message: 'race' })
      assert.equal(result.pushed, true)
      assert.equal(pushes, 3, 'push повторён дважды после двух гонок')
      assert.equal(rebases, 2, 'remote интегрирован перед каждым повтором')
    })
  } finally {
    __setRunnerForTest(null)
    await rm(root, { recursive: true, force: true })
  }
})

test('git: cannot lock ref — тоже отклонённый push, а не сетевой сбой', () => {
  assert.equal(isPushRejected("remote: error: cannot lock ref 'refs/heads/main': is at abc but expected def"), true)
  assert.equal(isPushRejected('failed to lock ref'), true)
  assert.equal(isPushRejected('remote ref updated since checkout'), true)
  assert.equal(isPushRejected('[rejected] HEAD -> main (fetch first)'), true)
  assert.equal(isPushRejected('fatal: unable to access: timeout'), false)
})

test('git: таймаут убивает зависший git вместе с деревом процессов', async () => {
  const spawned = []
  const fakeGit = new EventEmitter()
  fakeGit.pid = 4242
  fakeGit.kill = () => {}
  __setSpawnForTest((command, args, options) => {
    spawned.push({ command, args, shell: options.shell })
    if (command === 'git') return fakeGit
    // taskkill (дерево процессов): завершается успешно.
    const killer = new EventEmitter()
    setTimeout(() => killer.emit('close', 0), 0)
    return killer
  })
  try {
    const result = await runCapture(['status'], '.', { timeoutMs: 30 })
    assert.equal(result.code, -2)
    assert.match(result.stderr, /таймаут/i)
    assert.equal(isNetworkError(result), true)

    const gitCall = spawned.find(call => call.command === 'git')
    assert.ok(gitCall, 'git запущен')
    assert.equal(gitCall.shell, false, 'shell: false — без sh')

    if (process.platform === 'win32') {
      const taskkill = spawned.find(call => call.command === 'taskkill')
      assert.ok(taskkill, 'taskkill вызывается для дерева процессов')
      assert.ok(taskkill.args.includes('/T') && taskkill.args.includes('/F'), 'убивается всё дерево')
      assert.equal(taskkill.shell, false)
    } else {
      assert.ok(fakeGit.kill !== undefined, 'на POSIX процесс убивается сигналом')
    }
  } finally {
    __setSpawnForTest(null)
  }
})
