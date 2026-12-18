/**
 * Реестр активных дочерних синхронизаций и их отмена.
 *
 * Раньше кнопка «Отменить» останавливала только ожидание ответа в браузере:
 * дочерний процесс продолжал pull/push в фоне. Теперь host регистрирует
 * запущенный процесс здесь, а маршрут отмены действительно завершает его
 * дерево процессов. Лок синхронизации при этом освобождается штатным finally
 * либо (при аварийном завершении) считается брошенным по мёртвому pid.
 */
import { spawn } from 'node:child_process'

const active = new Set()

/** Начать отслеживаемый запуск. Возвращает токен для attach/finish. */
export function beginActiveRun(action = 'sync') {
  const run = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    action,
    cancelled: false,
    child: null,
  }
  active.add(run)
  return run
}

/** Привязать реально запущенный процесс; если отмену запросили раньше — убить. */
export function attachRunChild(run, child) {
  if (run === undefined || run === null || child === undefined || child === null) return
  run.child = child
  child.once?.('close', () => {
    if (run.child === child) run.child = null
    finishActiveRun(run)
  })
  if (run.cancelled === true) terminateProcessTree(child)
}

/** Завершить учёт запуска. */
export function finishActiveRun(run) {
  if (run !== undefined && run !== null) active.delete(run)
}

/** Сколько запусков сейчас числится активными (для диагностики/тестов). */
export function activeRunCount() {
  return active.size
}

/**
 * Отменить все активные дочерние синхронизации. Возвращает сводку для API.
 * Процесс без pid (ещё не стартовал или уже завершился) просто помечается:
 * attachRunChild убьёт его сразу после появления.
 */
export function cancelActiveRuns(reason = '') {
  const runs = [...active]
  let killed = 0
  for (const run of runs) {
    run.cancelled = true
    run.cancelReason = reason
    if (run.child !== null) {
      if (terminateProcessTree(run.child)) killed += 1
    }
  }
  return { cancelled: runs.length > 0, count: runs.length, killed }
}

/** Остановить процесс и его дочерние процессы. */
export function terminateProcessTree(child) {
  if (child === undefined || child === null) return false
  const pid = Number(child.pid)
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (child.exitCode !== null && child.exitCode !== undefined) return false
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        shell: false,
      })
      killer.on('error', () => {
        try { child.kill() } catch { /* уже завершился */ }
      })
      return true
    } catch {
      try { child.kill() } catch { /* уже завершился */ }
      return false
    }
  }
  try {
    child.kill('SIGTERM')
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* уже завершился */ }
    }, 3000)
    timer.unref?.()
    child.once?.('close', () => clearTimeout(timer))
    return true
  } catch {
    return false
  }
}
