/**
 * Дымовой прогон host-части плагина без запуска DSH: подменяем ctx, вызываем
 * apply, дёргаем зарегистрированные маршруты и инструменты.
 *
 * Запуск: node test/plugin-smoke.mjs
 */
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const home = await mkdtemp(join(tmpdir(), 'dsh-sync-plugin-'))
process.env.DSH_HOME = home

const { apply, name, inject } = await import('../index.js')

const routes = new Map()
const tools = new Map()
const ctx = {
  effect: (fn) => { fn() },
  connection: { fetch: { register: (route) => routes.set(route.path, route) } },
  tools: { register: (tool) => tools.set(tool.name, tool) },
}

assert.equal(name, 'dsh-sync')
assert.deepEqual(inject, ['connection', 'tools', 'sessionPersistence', 'workspaceRegistry'])
apply(ctx)

assert.deepEqual([...routes.keys()].sort(), ['/api/dsh-sync/ack-update', '/api/dsh-sync/blank-quarantine', '/api/dsh-sync/browser-settings', '/api/dsh-sync/config', '/api/dsh-sync/conflicts', '/api/dsh-sync/conflicts/resolve', '/api/dsh-sync/create-repo', '/api/dsh-sync/delete-everywhere', '/api/dsh-sync/diagnostics', '/api/dsh-sync/duplicates', '/api/dsh-sync/duplicates/quarantine', '/api/dsh-sync/gc', '/api/dsh-sync/local-only-migration', '/api/dsh-sync/metrics', '/api/dsh-sync/notifications', '/api/dsh-sync/onboarding', '/api/dsh-sync/plan', '/api/dsh-sync/profile', '/api/dsh-sync/profile/apply', '/api/dsh-sync/prune', '/api/dsh-sync/restore', '/api/dsh-sync/rules/owners', '/api/dsh-sync/run', '/api/dsh-sync/secondary-init', '/api/dsh-sync/secondary-init/cancel', '/api/dsh-sync/secondary-init/status', '/api/dsh-sync/secondary-probe', '/api/dsh-sync/secondary-prune', '/api/dsh-sync/session-cloud-copy', '/api/dsh-sync/session-mode', '/api/dsh-sync/session-rules', '/api/dsh-sync/session-rules/verify', '/api/dsh-sync/sessions', '/api/dsh-sync/state', '/api/dsh-sync/tombstones', '/api/dsh-sync/update', '/api/dsh-sync/update/apply', '/api/dsh-sync/yandex-check', '/api/session-delete/delete', '/api/session-delete/inspect'])
assert.deepEqual([...tools.keys()].sort(), ['sync_run', 'sync_status'])

const call = async (path, payload) => {
  const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  }))
  return { status: response.status, body: await response.json() }
}

// 1. пустая конфигурация
const empty = await call('/api/dsh-sync/state', {})
assert.equal(empty.body.ok, true)
assert.equal(empty.body.ready, false)
assert.equal(empty.body.checks.length, 4)

// 2. сохранение настроек
const projectPath = join(home, 'project')
await mkdir(projectPath, { recursive: true })
const saved = await call('/api/dsh-sync/config', {
  remote: 'https://example.invalid/sessions.git',
  projectPath,
  projectId: 'Harness Test',
  attachments: true,
})
assert.equal(saved.body.ok, true)
assert.equal(saved.body.config.projectId, 'harness-test')
assert.equal(saved.body.config.projectPath, projectPath)
assert.equal(saved.body.config.attachments, true)

// 3. повторное чтение видит сохранённое
const again = await call('/api/dsh-sync/state', {})
assert.equal(again.body.config.remote, 'https://example.invalid/sessions.git')
assert.equal(again.body.config.projectId, 'harness-test')

// 4. инструменты отвечают текстом
const statusText = await tools.get('sync_status').execute({})
assert.match(statusText, /устройство/)
assert.match(statusText, /проект: harness-test/)

// 5. run без доступного remote возвращает ok:false с сообщением, а не падает
const run = await call('/api/dsh-sync/run', { action: 'pull' })
assert.equal(run.status, 200)
assert.equal(typeof run.body.ok, 'boolean')
assert.equal(typeof run.body.message, 'string')

// 5а. «Проверить»: план семи корзин, только чтение; удаление без подтверждения
// маршрут отклоняет с понятным кодом. Формат полей — контракт с карточкой
// «Проверить» и CLI (аудит 23, п. 6: движок плана тот же, что у push/pull).
const PLAN_BUCKETS = ['onlyLocal', 'onlyCloud', 'same', 'localAhead', 'cloudAhead', 'conflicts', 'duplicates']
const lastRunFile = join(home, 'dsh-sync', 'last-run.json')
const lastRunBefore = existsSync(lastRunFile) ? await readFile(lastRunFile, 'utf8') : ''
const planCall = await call('/api/dsh-sync/plan', {})
assert.equal(planCall.status, 200)
assert.equal(planCall.body.ok, true)
assert.equal(planCall.body.readOnly, true, 'план помечен как read-only')
assert.equal(planCall.body.action, 'plan')
assert.ok(['child', 'host'].includes(planCall.body.mode), `режим построения плана: ${planCall.body.mode}`)
assert.equal(typeof planCall.body.counts, 'object', 'корзины плана пришли')
assert.deepEqual(Object.keys(planCall.body.counts), PLAN_BUCKETS, 'все семь корзин в ответе host')
assert.deepEqual(Object.keys(planCall.body.sizes), PLAN_BUCKETS)
assert.deepEqual(Object.keys(planCall.body.buckets), PLAN_BUCKETS)
// 1.1.14: «к отправке» не включает pull-only. Здесь pull-only-проектов нет,
// поэтому pushCounts совпадает с общими локальными корзинами, а вклад — пуст.
assert.deepEqual(Object.keys(planCall.body.pushCounts), PLAN_BUCKETS, 'pushCounts пришли в ответ /plan')
assert.deepEqual(Object.keys(planCall.body.pushSizes), PLAN_BUCKETS)
assert.deepEqual(Object.keys(planCall.body.pullOnlyCounts), PLAN_BUCKETS)
assert.ok(Array.isArray(planCall.body.pullOnlyProjects), 'pullOnlyProjects — массив')
assert.equal(planCall.body.pushCounts.onlyLocal, planCall.body.counts.onlyLocal, 'без pull-only счёт тот же')
assert.equal(planCall.body.pushCounts.localAhead, planCall.body.counts.localAhead)
assert.equal(planCall.body.pushCounts.onlyCloud, 0, 'приём — не отправка')
assert.equal(planCall.body.pullOnlyProjects.length, 0)
assert.equal(planCall.body.pullOnlyCounts.onlyLocal, 0)
assert.ok(Array.isArray(planCall.body.deletions), 'список удалений — массив')
assert.equal(typeof planCall.body.deletionCount, 'number')
assert.ok(Array.isArray(planCall.body.deletionIds))
assert.equal(typeof planCall.body.duplicates, 'object', 'подробности дублей пришли')
assert.equal(typeof planCall.body.duplicateCount, 'number')
assert.ok(Array.isArray(planCall.body.projects), 'проекты плана пришли')
assert.ok(Array.isArray(planCall.body.warnings))
assert.match(planCall.body.message, /ничего не изменено/)
const lastRunAfter = existsSync(lastRunFile) ? await readFile(lastRunFile, 'utf8') : ''
assert.equal(lastRunAfter, lastRunBefore, 'план не меняет журнал запусков')
const pruneNoConfirm = await call('/api/dsh-sync/prune', {})
assert.equal(pruneNoConfirm.status, 409, 'без confirm:true маршрут просит подтверждение')
assert.equal(pruneNoConfirm.body.code, 'confirm-required')
assert.match(pruneNoConfirm.body.message, /подтвержд/)

// 6. битое тело запроса не ломает маршрут
const bad = await routes.get('/api/dsh-sync/config').fetch(new Request('http://local/api/dsh-sync/config', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: '{not json',
}))
assert.equal(bad.status, 200)
assert.equal((await bad.json()).ok, true)

// 7. внешний плагин: обнаружение по сервису и делегирование
const calls = []
const externalService = {
  async pull() { calls.push('pull') },
  async push() { calls.push('push') },
}
const externalRoutes = new Map()
apply({
  effect: (fn) => { fn() },
  connection: { fetch: { register: route => externalRoutes.set(route.path, route) } },
  tools: { register: () => {} },
  get: (serviceName) => (serviceName === 'session-sync' ? externalService : undefined),
})
const callExternal = async (path, payload) => {
  const response = await externalRoutes.get(path).fetch(new Request(`http://local${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  }))
  return response.json()
}

const externalState = await callExternal('/api/dsh-sync/state', {})
assert.equal(externalState.external.found, true)
assert.equal(externalState.external.callable, true)
assert.equal(externalState.external.name, 'session-sync')
assert.equal(externalState.mode, 'external')

const externalRun = await callExternal('/api/dsh-sync/run', { action: 'sync' })
assert.equal(externalRun.ok, true)
assert.equal(externalRun.mode, 'external')
assert.deepEqual(calls, ['pull', 'push'])
assert.match(externalRun.message, /через session-sync/)

// 8. выключенный приоритет внешнего плагина возвращает встроенный движок
await callExternal('/api/dsh-sync/config', {
  remote: 'https://example.invalid/sessions.git',
  projectPath,
  projectId: 'harness-test',
  attachments: true,
  useExternal: false,
})
calls.length = 0
const builtinAgain = await callExternal('/api/dsh-sync/state', {})
assert.equal(builtinAgain.mode, 'builtin')
assert.equal(builtinAgain.preferExternal, false)

// 9. внешний плагин, установленный, но без сервиса: найден по профилю
await mkdir(join(home, 'profiles', 'desktop'), { recursive: true })
await writeFile(join(home, 'profiles', 'desktop', 'package.json'), JSON.stringify({
  name: 'profile',
  dependencies: { 'dsh-session-sync': '^0.2.32' },
  dsh: { profile: { bundles: ['dsh-session-sync'] } },
}))
await writeFile(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), `- insert:\n    - id: session-sync\n      name: dsh-session-sync\n      config:\n        remote: git@github.com:me/sessions.git\n`)
const profileRoutes = new Map()
apply({ effect: (fn) => { fn() }, connection: { fetch: { register: route => profileRoutes.set(route.path, route) } }, tools: { register: () => {} } })
const profileState = await (await profileRoutes.get('/api/dsh-sync/state').fetch(new Request('http://local/api', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: '{}',
}))).json()
assert.equal(profileState.external.found, true)
assert.equal(profileState.external.callable, false)
assert.equal(profileState.external.name, 'dsh-session-sync')
assert.equal(profileState.external.configured, true)
assert.equal(profileState.mode, 'builtin')

// 10. создание репозитория без токена возвращает понятную причину
const noToken = await call('/api/dsh-sync/create-repo', {})
assert.equal(noToken.body.ok, false)
assert.equal(noToken.body.code, 'no-token')

// 11. диагностика собирается без внешних сервисов
const diagnostics = await call('/api/dsh-sync/diagnostics', {})
assert.equal(diagnostics.body.ok, true)
assert.match(diagnostics.body.report, /диагностика/i)

// 12. состояние сессий для индикаторов
const states = await call('/api/dsh-sync/sessions', {})
assert.equal(states.body.ok, true)
assert.equal(typeof states.body.states, 'object')

// 12b. «Удалённые»: пустой список и отказ восстановления без id
const deleted = await call('/api/dsh-sync/tombstones', {})
assert.equal(deleted.body.ok, true)
assert.equal(deleted.body.quarantineDays, 30)
assert.equal(Array.isArray(deleted.body.sessions), true)
assert.equal(deleted.body.count, 0)
const restoreWithoutId = await call('/api/dsh-sync/restore', {})
assert.equal(restoreWithoutId.status, 400, 'без id и all:true — ошибка запроса')

// 13. проверка доступа к Диску без токена отвечает понятной ошибкой
const yandexProbe = await call('/api/dsh-sync/yandex-check', { backend: 'webdav' })
assert.equal(yandexProbe.body.ok, false)
assert.match(String(yandexProbe.body.message), /логин|пароль/)

// 14. режим сессии: переключение по одной и массово
const modeLocal = await call('/api/dsh-sync/session-mode', { id: 'session-smoke-1', mode: 'local' })
assert.equal(modeLocal.body.ok, true)
assert.equal(modeLocal.body.changed, 1)
const modeFile = JSON.parse(await readFile(join(home, 'dsh-sync', 'session-modes.json'), 'utf8'))
assert.equal(modeFile.sessions['session-smoke-1'], 'local')
const modeCloud = await call('/api/dsh-sync/session-mode', { ids: ['session-smoke-1', 'session-smoke-2'], mode: 'cloud' })
assert.equal(modeCloud.body.ok, true)
assert.equal(modeCloud.body.changed, 1, 'облако — режим по умолчанию, меняется только локальная')
const sessionsAfterMode = await call('/api/dsh-sync/sessions', {})
assert.equal(sessionsAfterMode.body.ok, true)
assert.equal(Array.isArray(sessionsAfterMode.body.sessions), true)
assert.equal(typeof sessionsAfterMode.body.modes.local, 'number')
assert.equal(Array.isArray(sessionsAfterMode.body.workspaces), true, 'панель получает список рабочих пространств')

// 14b. Умолчание режима на уровне рабочего пространства (для новых сессий).
const wsLocal = await call('/api/dsh-sync/session-mode', { workspaceId: 'ws-smoke', mode: 'local' })
assert.equal(wsLocal.body.ok, true)
assert.equal(wsLocal.body.scope, 'workspace')
assert.equal(wsLocal.body.changed, 1)
assert.equal(wsLocal.body.mode, 'local')
const modesAfterWs = JSON.parse(await readFile(join(home, 'dsh-sync', 'session-modes.json'), 'utf8'))
assert.equal(modesAfterWs.version, 2, 'файл режимов в версии 2')
assert.equal(modesAfterWs.workspaces['ws-smoke'], 'local')
const wsCloud = await call('/api/dsh-sync/session-mode', { workspaceId: 'ws-smoke', mode: 'cloud' })
assert.equal(wsCloud.body.ok, true)
assert.equal(wsCloud.body.changed, 1)
const modesAfterWsCloud = JSON.parse(await readFile(join(home, 'dsh-sync', 'session-modes.json'), 'utf8'))
assert.equal(modesAfterWsCloud.workspaces['ws-smoke'], undefined, 'облако — встроенное умолчание')

// 14c. «Удалить копию из облака»: только у локальной сессии и с подтверждением.
const smokeMirrorCopy = join(home, 'mirror-cloud-copy')
const mirrorCopySession = 'session-smoke-local'
await mkdir(join(smokeMirrorCopy, 'sessions', 'harness-test', mirrorCopySession), { recursive: true })
await writeFile(join(smokeMirrorCopy, 'sessions', 'harness-test', mirrorCopySession, 'session.v4.jsonl.zstd'), 'copy')
await call('/api/dsh-sync/config', {
  backend: 'folder',
  repoDir: smokeMirrorCopy,
  projectPath,
  projectId: 'harness-test',
})
await call('/api/dsh-sync/session-mode', { id: mirrorCopySession, mode: 'local' })
const noConfirm = await call('/api/dsh-sync/session-cloud-copy', { id: mirrorCopySession })
assert.equal(noConfirm.status, 409)
assert.equal(noConfirm.body.code, 'no-cloud-copy', 'после local-режима облачной копии уже нет')
assert.equal(existsSync(join(smokeMirrorCopy, 'sessions', 'harness-test', mirrorCopySession)), false, 'облачная копия убрана при переводе в локальные')
assert.equal(existsSync(join(smokeMirrorCopy, 'sessions', 'harness-test', '_deleted', mirrorCopySession)), true, 'копия в карантине')
const copyTombstones = JSON.parse(await readFile(join(smokeMirrorCopy, 'tombstones.json'), 'utf8'))
assert.equal(copyTombstones.sessions[mirrorCopySession].reason, 'made-local')
const localOnlyDeclaration = JSON.parse(await readFile(join(smokeMirrorCopy, 'local-only.json'), 'utf8'))
assert.equal(localOnlyDeclaration.sessions[mirrorCopySession].reason, 'owner', 'сессия объявлена локальной в зеркале')
const notLocalCopy = await call('/api/dsh-sync/session-cloud-copy', { id: 'session-smoke-2', confirm: true })
assert.equal(notLocalCopy.status, 409)
assert.equal(notLocalCopy.body.code, 'not-local')
const modesAfterCopy = JSON.parse(await readFile(join(home, 'dsh-sync', 'session-modes.json'), 'utf8'))
assert.equal(modesAfterCopy.sessions[mirrorCopySession], 'local', 'локальный режим сохранён')
// Вернуть зеркало в состояние, на которое рассчитаны следующие проверки.
await call('/api/dsh-sync/config', {
  backend: 'folder',
  repoDir: join(home, 'dsh-sync', 'repo'),
  projectPath,
  projectId: 'harness-test',
})

// 15. профильный слой: статус и действия (профиль desktop создан выше в тесте 9)
const profileStatusBody = await call('/api/dsh-sync/profile', { action: 'status' })
assert.equal(profileStatusBody.body.ok, true)
assert.equal(profileStatusBody.body.profile.available, true)
assert.equal(profileStatusBody.body.profile.profileDir.startsWith(home), true)
assert.equal(typeof profileStatusBody.body.profile.enabled, 'boolean')
assert.equal(Array.isArray(profileStatusBody.body.workspace.hints), true)
const attach = await call('/api/dsh-sync/profile', { action: 'attach' })
assert.equal(attach.body.ok, true)
const manifest = await call('/api/dsh-sync/profile', { action: 'attach-workspace', path: '', sessionIds: [] })
assert.equal(manifest.status, 400, 'без пути привязка не выполняется')
// Применение профиля: без плана — понятный отказ, перестроение плана — ok.
const applyWithoutPlan = await call('/api/dsh-sync/profile/apply', { action: 'apply' })
assert.equal(applyWithoutPlan.body.ok, false)
assert.equal(applyWithoutPlan.body.code, 'no-plan')
const planRefresh = await call('/api/dsh-sync/profile/apply', { action: 'plan' })
assert.equal(planRefresh.body.ok, true)

// 15b. Полный цикл маршрута: план из зеркала → «Применить» → файл на диске.
const smokeMirror = join(home, 'dsh-sync', 'repo')
await mkdir(join(smokeMirror, 'profile', 'settings'), { recursive: true })
await writeFile(join(smokeMirror, 'profile', 'settings', 'dsh-notify.json'), JSON.stringify({ notifications: true, volume: 70 }, null, 2))
const planned = await call('/api/dsh-sync/profile/apply', { action: 'plan' })
assert.equal(planned.body.ok, true)
assert.equal(planned.body.pending, true, 'план профиля построен по зеркалу')
assert.ok(planned.body.plan.files >= 1)
const appliedProfile = await call('/api/dsh-sync/profile/apply', { action: 'apply' })
assert.equal(appliedProfile.body.ok, true, 'план применён по маршруту')
assert.ok(appliedProfile.body.applied >= 1)
const notifySettings = JSON.parse(await readFile(join(home, 'dsh-notify', 'settings.json'), 'utf8'))
assert.equal(notifySettings.notifications, true, 'настройка из плана записана локально')
assert.equal(notifySettings.volume, 70)
const appliedAgain = await call('/api/dsh-sync/profile/apply', { action: 'apply' })
assert.equal(appliedAgain.body.ok, false, 'повторное применение без плана — понятный отказ')

// 16. браузерные настройки: сохранение и очередь после приёма
const browserSaved = await call('/api/dsh-sync/browser-settings', { current: { 'dsh-polish': { enabled: true } } })
assert.equal(browserSaved.body.ok, true)
assert.equal(browserSaved.body.stored, true)
const browserFile = JSON.parse(await readFile(join(home, 'dsh-sync', 'browser-settings.json'), 'utf8'))
assert.equal(browserFile.settings['dsh-polish'].enabled, true)
const browserApplied = await call('/api/dsh-sync/browser-settings', { applied: true })
assert.equal(browserApplied.body.applied, true)

// 17. резервный канал: состояние и сверка без настроенного резерва
const emptySecondary = await call('/api/dsh-sync/state', {})
assert.equal(emptySecondary.body.secondary.enabled, false)
assert.equal(emptySecondary.body.secondary.backend, 'none')
assert.equal(emptySecondary.body.secondary.recommended, 'folder')
const noSecondary = await call('/api/dsh-sync/secondary-init', {})
assert.equal(noSecondary.body.ok, false)
assert.equal(noSecondary.body.code, 'secondary/not-configured')

// 18. папка облака для резерва: сохранение и сброс сверки при изменении
const cloudFolder = join(home, 'OneDrive', 'dsh-sync-backup')
// Без папки облака резерв не включается — понятная ошибка, а не запись в никуда.
const noFolder = await call('/api/dsh-sync/config', {
  remote: 'https://example.invalid/sessions.git',
  projectPath,
  projectId: 'harness-test',
  secondaryBackend: 'folder',
})
assert.equal(noFolder.status, 500)
assert.match(noFolder.body.message, /папку облака/)
await call('/api/dsh-sync/config', {
  remote: 'https://example.invalid/sessions.git',
  projectPath,
  projectId: 'harness-test',
  secondaryBackend: 'folder',
  secondaryFolder: cloudFolder,
})
const withSecondary = await call('/api/dsh-sync/state', {})
assert.equal(withSecondary.body.secondary.enabled, true)
assert.equal(withSecondary.body.secondary.backend, 'folder')
assert.equal(withSecondary.body.secondary.initialized, false, 'без сверки резерв не готов')
assert.equal(withSecondary.body.config.secondary.folderDir, cloudFolder)
const compared = await call('/api/dsh-sync/secondary-init', {})
assert.equal(compared.body.ok, true, `сверка пустого облака: ${compared.body.message ?? ''}`)
assert.equal(compared.body.initialized, true)
const afterCompare = await call('/api/dsh-sync/state', {})
assert.equal(afterCompare.body.secondary.initialized, true, 'флаг сверки виден панели')
assert.equal(afterCompare.body.secondary.compare.cloud, 0)
// Смена папки облака требует новой сверки.
await call('/api/dsh-sync/config', {
  remote: 'https://example.invalid/sessions.git',
  projectPath,
  projectId: 'harness-test',
  secondaryBackend: 'folder',
  secondaryFolder: join(home, 'OneDrive', 'dsh-sync-backup-2'),
})
const afterChange = await call('/api/dsh-sync/state', {})
assert.equal(afterChange.body.secondary.initialized, false, 'после смены папки нужна сверка')

// 9. sync_status показывает отложенные удаления и сводку плана.
await mkdir(join(home, 'dsh-sync'), { recursive: true })
await writeFile(join(home, 'dsh-sync', 'last-run.json'), JSON.stringify({
  ok: true,
  at: new Date().toISOString(),
  action: 'push',
  mode: 'child',
  message: 'отправлено: 1',
  skippedDeletions: { removed: 2, ids: ['session-a', 'session-b'] },
  plan: {
    counts: { onlyLocal: 1, onlyCloud: 2, same: 0, localAhead: 0, cloudAhead: 0, conflicts: 0 },
    deletions: 2,
  },
}, null, 2))
const pendingStatus = await tools.get('sync_status').execute({})
assert.match(pendingStatus, /удалений: 2 \(ждёт подтверждения\)/, 'sync_status знает об отложенных удалениях')
assert.match(pendingStatus, /план: только локально 1, только в зеркале 2/, 'sync_status печатает сводку плана')
assert.match(pendingStatus, /в зеркале новее 0, конфликтов 0/, 'сводка плана: расхождения')
assert.match(pendingStatus, /удалений 2/, 'сводка плана: удаления')

// 19. задача 48: «удалить навсегда» (API) и чистка резерва — контракт маршрутов.
const deleteNoIds = await call('/api/dsh-sync/delete-everywhere', {})
assert.equal(deleteNoIds.status, 400)
assert.equal(deleteNoIds.body.code, 'request/invalid')
const deletePlan = await call('/api/dsh-sync/delete-everywhere', { ids: ['session-00000000-0000-4000-8000-000000000000'] })
assert.equal(deletePlan.status, 200)
assert.equal(deletePlan.body.ok, true)
assert.equal(deletePlan.body.dryRun, true, 'без confirm:true — только план')
assert.equal(deletePlan.body.readOnly, true)
assert.equal(deletePlan.body.plan.ok, true)
assert.ok(Array.isArray(deletePlan.body.plan.locations))
assert.ok(Array.isArray(deletePlan.body.plan.sessions))
assert.ok(deletePlan.body.plan.warnings.some(text => /история коммитов/.test(text)), 'предупреждение про историю git')
const prunePlan = await call('/api/dsh-sync/secondary-prune', {})
assert.equal(prunePlan.status, 200)
assert.equal(prunePlan.body.action, 'secondary-prune')
assert.equal(prunePlan.body.dryRun, true)
assert.equal(typeof prunePlan.body.count, 'number')
assert.ok(Array.isArray(prunePlan.body.items))

console.log('plugin smoke: OK')
console.log('  маршруты:', [...routes.keys()].join(', '))
console.log('  инструменты:', [...tools.keys()].join(', '))
console.log('  lastRun:', JSON.stringify(run.body))
await rm(home, { recursive: true, force: true })
