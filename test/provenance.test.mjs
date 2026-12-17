/**
 * Происхождение версий: из какого устройства, в каком направлении и когда
 * пришла последняя синхронизированная версия сессии.
 *
 * Проверяем:
 * - запись/чтение индекса происхождения в зеркале и устойчивость к мусору;
 * - ledger: markSynced сохраняет источник при обычных проходах, но не даёт
 *   старой метке пережить новую версию из зеркала;
 * - pull с другого устройства ставит direction=pull и deviceId источника;
 * - push ставит direction=push и deviceId этого устройства;
 * - sync-child пишет в историю, какие устройства реально прислали сессии;
 * - подписи для UI содержат направление, устройство и время.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { randomUUID } from 'node:crypto'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir, LOG_NAME } from '../lib/store.mjs'
import { push, pull } from '../lib/sync.mjs'
import { markSynced, readLedger, writeLedger } from '../lib/ledger.mjs'
import {
  backfillLedgerProvenance,
  backfillProvenanceFromGit,
  emptyProvenance,
  normalizeProvenanceEntry,
  notePushProvenance,
  provenanceEntryOf,
  readProvenance,
  recordPushProvenance,
} from '../lib/provenance.mjs'
import { describeHistoryProvenance, describeProvenance } from '../src/client/provenance.mjs'

// --- helpers ---------------------------------------------------------------

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

function baseLog(cwd, id) {
  return Buffer.concat([
    frame({ type: 'session', version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 }),
    frame({ type: 'user/message', seq: 0, time: Date.now(), data: { content: [{ type: 'text', text: `provenance ${id}` }] } }),
  ])
}

async function writeSession(home, cwd, id, bytes) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes ?? baseLog(cwd, id))
  return dir
}

const PATH_A = process.platform === 'win32' ? 'E:\\Work\\ProvenanceA' : '/work/provenance-a'
const PATH_B = process.platform === 'win32' ? 'J:\\Work\\ProvenanceB' : '/home/user/provenance-b'
const uniqueId = () => `session-${randomUUID()}`

function makeConfig(home, shared, deviceId, projectPath) {
  return {
    ...defaultConfig(home),
    backend: 'folder',
    deviceId,
    repoDir: shared,
    attachments: false,
    profile: { enabled: false },
    workspace: { enabled: false },
    autoSync: { enabled: false, version: 2 },
    projects: { harness: { path: projectPath, title: 'harness' } },
  }
}

// --- модуль индекса --------------------------------------------------------

test('provenance: нормализация, чтение старого зеркала и сохранение записей', async () => {
  assert.deepEqual(normalizeProvenanceEntry({ deviceId: 'device-a', at: '2026-12-17T19:00:00.000Z' }), {
    deviceId: 'device-a', at: '2026-12-17T19:00:00.000Z',
  })
  assert.equal(normalizeProvenanceEntry({ deviceId: '', at: '2026-12-17T19:00:00.000Z' }), undefined)
  assert.equal(normalizeProvenanceEntry({ deviceId: 'device-a', at: 'not-a-date' }), undefined)

  const root = await mkdtemp(join(tmpdir(), 'dsh-provenance-unit-'))
  try {
    assert.deepEqual(await readProvenance(root), emptyProvenance(), 'нет файла — пустой индекс')
    await writeFile(join(root, 'provenance.json'), '{ broken')
    assert.deepEqual(await readProvenance(root), emptyProvenance(), 'битый файл не роняет чтение')

    const first = await recordPushProvenance(root, { deviceId: 'device-a', ids: ['session-one', 'session-two'], at: '2026-12-17T19:00:00.000Z' })
    assert.equal(first.written, true)
    assert.equal(first.entries, 2)
    await recordPushProvenance(root, { deviceId: 'device-b', ids: ['session-two'], at: '2026-12-17T19:05:00.000Z' })
    const loaded = await readProvenance(root)
    assert.equal(loaded.sessions['session-one'].deviceId, 'device-a', 'старая запись сохраняется')
    assert.equal(loaded.sessions['session-two'].deviceId, 'device-b', 'новая отправка перезаписывает источник')
    assert.equal(provenanceEntryOf(loaded, 'one').deviceId, 'device-a', 'id без префикса тоже находится')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('provenance: notePushProvenance не плодит дубли и игнорирует пустые id', () => {
  const prov = emptyProvenance()
  assert.equal(notePushProvenance(prov, { ids: ['session-a', 'session-a', ''], deviceId: 'device-a', at: '2026-12-17T19:00:00.000Z' }), true)
  assert.deepEqual(Object.keys(prov.sessions), ['session-a'])
  assert.equal(notePushProvenance(prov, { ids: ['session-a'], deviceId: 'device-a', at: '2026-12-17T19:00:00.000Z' }), false)
})

test('provenance: старый git-журнал достраивает устройства по последнему коммиту', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-provenance-git-'))
  try {
    const run = (args) => {
      const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
      assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
    }
    run(['init', '-q'])
    run(['config', 'user.email', 'test@example.com'])
    run(['config', 'user.name', 'Test'])
    const id = uniqueId()
    const dir = join(root, 'sessions', 'harness', id.replace(/^session-/, ''))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.json'), '{}')
    run(['add', 'sessions'])
    run(['commit', '-q', '-m', 'dsh-sync: push from device-old (2026-12-16T10:00:00.000Z)'])
    const backfilled = await backfillProvenanceFromGit(root)
    assert.deepEqual(backfilled.sessions[id], { deviceId: 'device-old', at: '2026-12-16T10:00:00.000Z' })

    const newId = uniqueId()
    await recordPushProvenance(root, { deviceId: 'device-new', ids: [newId], at: '2026-12-17T19:00:00.000Z' })
    const saved = await readProvenance(root)
    assert.equal(saved.sessions[id].deviceId, 'device-old', 'старая сессия попала в индекс при миграции')
    assert.equal(saved.sessions[newId].deviceId, 'device-new', 'новая отправка добавилась')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- ledger ---------------------------------------------------------------

test('ledger: происхождение переживает обычный markSynced, но не старую версию после новой', () => {
  const ledger = { version: 1, sessions: {} }
  const stat = { mtimeMs: 1000, size: 10 }
  markSynced(ledger, 'session-x', stat, { direction: 'pull', deviceId: 'device-a', at: '2026-12-17T19:00:00.000Z', sourceAt: '2026-12-17T18:59:00.000Z' })
  assert.equal(ledger.sessions['session-x'].provenance.direction, 'pull')
  assert.equal(ledger.sessions['session-x'].provenance.deviceId, 'device-a')
  markSynced(ledger, 'session-x', stat)
  assert.equal(ledger.sessions['session-x'].provenance.deviceId, 'device-a', 'обычная отметка не затирает источник')
  markSynced(ledger, 'session-x', stat, null)
  assert.equal(ledger.sessions['session-x'].provenance, undefined, 'явный null очищает устаревший источник')
  markSynced(ledger, 'session-x', stat, { direction: 'push', deviceId: 'device-b', at: '2026-12-17T19:05:00.000Z' })
  assert.equal(ledger.sessions['session-x'].provenance.direction, 'push')
  assert.equal(ledger.sessions['session-x'].provenance.deviceId, 'device-b')
})

test('ledger: старые синхронизированные записи получают источник из индекса зеркала', () => {
  const ledger = {
    sessions: {
      'session-old': { at: Date.parse('2026-12-17T19:20:00.000Z'), mtimeMs: 1, size: 1 },
      'session-not-yet-pulled': { at: Date.parse('2026-12-17T19:00:00.000Z'), mtimeMs: 1, size: 1 },
      'session-own': { at: Date.parse('2026-12-17T19:20:00.000Z'), mtimeMs: 1, size: 1 },
      'session-known': {
        at: Date.parse('2026-12-17T19:20:00.000Z'), mtimeMs: 1, size: 1,
        provenance: { direction: 'pull', deviceId: 'device-kept', at: '2026-12-17T19:15:00.000Z' },
      },
    },
  }
  const provenance = {
    version: 1,
    sessions: {
      'session-old': { deviceId: 'device-a', at: '2026-12-17T19:10:00.000Z' },
      'session-not-yet-pulled': { deviceId: 'device-a', at: '2026-12-17T19:30:00.000Z' },
      'session-own': { deviceId: 'device-b', at: '2026-12-17T18:55:00.000Z' },
      'session-known': { deviceId: 'device-a', at: '2026-12-17T19:10:00.000Z' },
    },
  }
  const changed = backfillLedgerProvenance(ledger, provenance, { ownDeviceId: 'device-b', at: '2026-12-17T19:25:00.000Z' })
  assert.equal(changed, 2, 'дополнены только старые записи без метки и не новее локальной синхронизации')
  assert.deepEqual(ledger.sessions['session-old'].provenance, {
    direction: 'pull', deviceId: 'device-a', at: '2026-12-17T19:20:00.000Z', sourceAt: '2026-12-17T19:10:00.000Z',
  })
  assert.equal(ledger.sessions['session-not-yet-pulled'].provenance, undefined, 'ещё не полученную версию не подписываем')
  assert.deepEqual(ledger.sessions['session-own'].provenance, {
    direction: 'push', deviceId: 'device-b', at: '2026-12-17T18:55:00.000Z',
  }, 'собственная отправка — push')
  assert.equal(ledger.sessions['session-known'].provenance.deviceId, 'device-kept', 'существующая метка не перезаписывается')
  assert.equal(backfillLedgerProvenance(ledger, provenance, { ownDeviceId: 'device-b' }), 0, 'повторный проход ничего не меняет')
})

// --- интеграция push/pull и история ----------------------------------------

test('push → pull: сессия помнит устройство-источник, направление и время', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-provenance-sync-'))
  try {
    const shared = join(root, 'shared')
    const homeA = join(root, 'home-a')
    const homeB = join(root, 'home-b')
    await mkdir(shared, { recursive: true })
    await mkdir(homeA, { recursive: true })
    await mkdir(homeB, { recursive: true })
    const configA = makeConfig(homeA, shared, 'device-a', PATH_A)
    const configB = makeConfig(homeB, shared, 'device-b', PATH_B)
    const id = uniqueId()
    await writeSession(homeA, PATH_A, id)

    const pushed = await push({ home: homeA, config: configA })
    assert.equal(pushed.pushed, 1)
    const mirrorProv = await readProvenance(shared)
    assert.equal(mirrorProv.sessions[id].deviceId, 'device-a', 'зеркало знает отправителя')
    assert.ok(!Number.isNaN(new Date(mirrorProv.sessions[id].at).getTime()), 'время отправки корректное')
    const ledgerA = await readLedger(homeA)
    assert.equal(ledgerA.sessions[id].provenance.direction, 'push')
    assert.equal(ledgerA.sessions[id].provenance.deviceId, 'device-a')

    const pulled = await pull({ home: homeB, config: configB })
    assert.equal(pulled.imported, 1, 'сессия принята на B')
    assert.deepEqual(pulled.pulledFrom, [{ deviceId: 'device-a', sessions: 1 }], 'pull сообщает источник для истории')
    const ledgerB = await readLedger(homeB)
    assert.equal(ledgerB.sessions[id].provenance.direction, 'pull')
    assert.equal(ledgerB.sessions[id].provenance.deviceId, 'device-a', 'B показывает, что версия пришла с A')
    assert.ok(!Number.isNaN(new Date(ledgerB.sessions[id].provenance.at).getTime()))
    assert.equal(ledgerB.sessions[id].provenance.sourceAt, mirrorProv.sessions[id].at, 'время отправки источника сохранено')

    // Новая версия с A обновляет источник; затем меняется B — запись не должна
    // остаться от старого устройства.
    const idB = uniqueId()
    await writeSession(homeB, PATH_B, idB)
    await push({ home: homeB, config: configB })
    const second = await pull({ home: homeA, config: configA })
    assert.equal(second.imported, 1)
    assert.deepEqual(second.pulledFrom, [{ deviceId: 'device-b', sessions: 1 }])
    const ledgerA2 = await readLedger(homeA)
    assert.equal(ledgerA2.sessions[idB].provenance.deviceId, 'device-b')
    assert.equal(ledgerA2.sessions[idB].provenance.direction, 'pull')
    assert.equal(ledgerA2.sessions[id].provenance.direction, 'push', 'неизменённая своя сессия сохраняет прежний источник')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sync-child: история запуска знает устройство-источник pull', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-provenance-child-'))
  try {
    const shared = join(root, 'shared')
    const homeA = join(root, 'home-a')
    const homeB = join(root, 'home-b')
    await mkdir(shared, { recursive: true })
    await mkdir(homeA, { recursive: true })
    await mkdir(homeB, { recursive: true })
    const configA = makeConfig(homeA, shared, 'device-a', PATH_A)
    const configB = makeConfig(homeB, shared, 'device-b', PATH_B)
    await saveConfig(homeA, configA)
    await saveConfig(homeB, configB)
    const id = uniqueId()
    await writeSession(homeA, PATH_A, id)
    await push({ home: homeA, config: configA })

    const script = fileURLToPath(new URL('../lib/sync-child.mjs', import.meta.url))
    const child = spawnSync(process.execPath, [script, 'sync'], {
      env: { ...process.env, DSH_HOME: homeB },
      encoding: 'utf8',
      timeout: 120_000,
    })
    assert.equal(child.status, 0, child.stderr)
    const result = JSON.parse(child.stdout.trim().split('\n').pop())
    assert.equal(result.ok, true, result.message)
    assert.ok(result.pulledFrom === undefined || result.pulledFrom.length === 0, 'источник не дублируется вне provenance')
    assert.deepEqual(result.provenance?.pulledFrom, [{ deviceId: 'device-a', sessions: 1 }], 'история запуска: сессия пришла с device-a')
    assert.equal(result.provenance?.pushedBy, undefined, 'изменений для push нет — нет ложного отправителя')
    const history = (await readFile(join(homeB, 'dsh-sync', 'history.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const last = history[history.length - 1]
    assert.deepEqual(last.provenance, { pulledFrom: [{ deviceId: 'device-a', sessions: 1 }] }, 'provenance сохраняется в history.jsonl')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- подписи UI ------------------------------------------------------------

test('client provenance: подписи содержат направление, устройство и время', () => {
  const pulled = describeProvenance({ direction: 'pull', deviceId: 'device-f9e6d0aa04d9', at: '2026-12-17T19:05:00.000Z' })
  assert.match(pulled, /получено из зеркала с device-f9e6d0aa04d9 \(pull\)/)
  assert.match(pulled, /\d{2}\.\d{2}, \d{2}:\d{2}/, 'время в подписи есть')
  const pushed = describeProvenance({ direction: 'push', deviceId: 'device-a', at: '2026-12-17T19:05:00.000Z' })
  assert.match(pushed, /отправлено в зеркало \(push\)/)
  assert.match(pushed, /\d{2}\.\d{2}, \d{2}:\d{2}/)
  assert.equal(describeProvenance({ direction: 'pull', deviceId: '', at: '' }), '')
  assert.equal(describeProvenance(undefined), '')

  const history = describeHistoryProvenance({
    pulledFrom: [{ deviceId: 'device-a', sessions: 2 }],
    pushedBy: { deviceId: 'device-b', sessions: 1 },
  })
  assert.match(history, /получено: device-a \(2, pull\)/)
  assert.match(history, /отправлено: device-b \(1, push\)/)
  assert.equal(describeHistoryProvenance({}), '')
})
