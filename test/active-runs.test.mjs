/** Отмена ручной синхронизации действительно завершает дочерний процесс. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'

import {
  activeRunCount,
  attachRunChild,
  beginActiveRun,
  cancelActiveRuns,
  finishActiveRun,
} from '../lib/active-runs.mjs'

function within(promise, ms, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

test('cancelActiveRuns завершает уже запущенный дочерний процесс и помечает запуск отменённым', async () => {
  const run = beginActiveRun('pull')
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  })
  attachRunChild(run, child)
  const closed = new Promise(resolve => child.once('close', resolve))
  try {
    assert.equal(activeRunCount(), 1)
    const result = cancelActiveRuns('тест')
    assert.equal(result.cancelled, true)
    assert.equal(result.cancelled && result.count >= 1, true)
    assert.equal(result.killed, 1, 'процесс был жив и получил сигнал остановки')
    assert.equal(run.cancelled, true)
    await within(closed, 8000, 'дочерний процесс не завершился после отмены')
    assert.notEqual(child.exitCode, null, 'процесс завершён')
    assert.equal(activeRunCount(), 0, 'учёт запуска снят после close')
  } finally {
    finishActiveRun(run)
    if (child.exitCode === null) child.kill()
    await closed.catch(() => {})
  }
})

test('cancelActiveRuns без активных запусков честно сообщает cancelled:false', () => {
  assert.equal(activeRunCount(), 0)
  assert.deepEqual(cancelActiveRuns('тест'), { cancelled: false, count: 0, killed: 0 })
})

test('отмена до появления процесса срабатывает сразу после attachRunChild', async () => {
  const run = beginActiveRun('pull')
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  try {
    const result = cancelActiveRuns('до старта')
    assert.equal(result.cancelled, true)
    attachRunChild(run, child)
    await within(closed, 8000, 'процесс не остановлен при attach после отмены')
    finishActiveRun(run)
    assert.equal(run.cancelled, true)
  } finally {
    finishActiveRun(run)
    if (child.exitCode === null) child.kill()
    await closed.catch(() => {})
  }
})
