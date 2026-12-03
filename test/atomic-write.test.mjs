/**
 * P1-7: единая атомарная запись служебных файлов.
 *
 * Проверяем контракт `writeFileAtomic`:
 * - файл либо прежний, либо новый целиком, временных файлов не остаётся;
 * - обрыв на любом шаге (запись/fsync/rename) не оставляет битый целевой файл;
 * - опциональный бэкап `.bak-last` хранит прежнюю версию;
 * - `writeLogAtomic` (логи сессий) получил fsync и так же безопасен;
 * - `loadConfig` на битом JSON не затирает проекты и кладёт копию файла.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ATOMIC_BACKUP_SUFFIX,
  ATOMIC_TMP_PREFIX,
  atomicBytes,
  jsonText,
  writeFileAtomic,
  writeJsonAtomic,
} from '../lib/atomic-write.mjs'
import { appendLogTail, writeLogAtomic } from '../lib/append-write.mjs'
import { CONFIG_FILE, defaultConfig, loadConfig } from '../lib/config.mjs'

async function tempDir(prefix = 'dsh-atomic-') {
  const root = await mkdtemp(join(tmpdir(), prefix))
  return { root, dir: root }
}

/** Имена оставшихся временных файлов атомарной записи. */
async function tmpNames(dir) {
  return (await readdir(dir)).filter(name => name.startsWith(ATOMIC_TMP_PREFIX))
}

test('atomic: новая запись создаёт файл и не оставляет .tmp', async () => {
  const { root } = await tempDir()
  try {
    const file = join(root, 'state.json')
    const result = await writeFileAtomic(file, '{"a":1}\n')
    assert.equal(await readFile(file, 'utf8'), '{"a":1}\n')
    assert.equal(result.bytes, Buffer.byteLength('{"a":1}\n'))
    assert.equal(result.backupPath, undefined)
    assert.deepEqual(await tmpNames(root), [], 'временных файлов нет')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('atomic: обрыв на шаге записи/fsync/rename сохраняет старый файл и убирает .tmp', async () => {
  for (const fail of ['before-write', 'write', 'fsync', 'rename']) {
    const { root } = await tempDir()
    try {
      const file = join(root, 'cfg.json')
      await writeFile(file, 'OLD-CONTENT', 'utf8')
      await assert.rejects(() => writeFileAtomic(file, 'NEW-CONTENT', { fail }), undefined, `должен упасть: ${fail}`)
      assert.equal(await readFile(file, 'utf8'), 'OLD-CONTENT', `старый файл цел после сбоя ${fail}`)
      assert.deepEqual(await tmpNames(root), [], `временных файлов нет после сбоя ${fail}`)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test('atomic: сбой fsync каталога происходит уже после rename — новый файл валиден', async () => {
  const { root } = await tempDir()
  try {
    const file = join(root, 'state.json')
    await writeFile(file, '{"old":true}\n', 'utf8')
    await assert.rejects(() => writeFileAtomic(file, '{"new":true}\n', { fail: 'dir-fsync' }))
    assert.equal(await readFile(file, 'utf8'), '{"new":true}\n', 'rename уже прошёл: файл новый и целый')
    assert.deepEqual(await tmpNames(root), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('atomic: сбой до записи на отсутствующем файле ничего не создаёт', async () => {
  const { root } = await tempDir()
  try {
    const file = join(root, 'never.json')
    await assert.rejects(() => writeFileAtomic(file, 'x', { fail: 'before-write' }))
    assert.equal(existsSync(file), false, 'целевой файл не появился')
    assert.deepEqual(await tmpNames(root), [], 'временных файлов нет')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('atomic: backup=true сохраняет прежнюю версию в .bak-last', async () => {
  const { root } = await tempDir()
  try {
    const file = join(root, 'profile.json')
    await writeFile(file, '{"v":1}\n', 'utf8')
    const result = await writeFileAtomic(file, '{"v":2}\n', { backup: true })
    assert.equal(result.backupPath, `${file}${ATOMIC_BACKUP_SUFFIX}`)
    assert.equal(await readFile(result.backupPath, 'utf8'), '{"v":1}\n')
    assert.equal(await readFile(file, 'utf8'), '{"v":2}\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('atomic: параллельные записи дают один валидный JSON без мусора', async () => {
  const { root } = await tempDir()
  try {
    const file = join(root, 'state.json')
    const values = Array.from({ length: 12 }, (_, index) => ({ index }))
    await Promise.all(values.map(value => writeJsonAtomic(file, value)))
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    assert.ok(values.some(value => value.index === parsed.index), 'в файле ровно одна из записей')
    assert.deepEqual(await tmpNames(root), [], 'временных файлов не осталось')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('atomic: jsonText — pretty JSON с завершающим переводом строки', () => {
  assert.equal(jsonText({ b: 1, a: [2] }), '{\n  "b": 1,\n  "a": [\n    2\n  ]\n}\n')
  assert.equal(atomicBytes('й').toString('utf8'), 'й')
})

test('writeLogAtomic: сбой fsync/write не трогает целевой лог и убирает .tmp', async () => {
  for (const fail of ['write', 'fsync']) {
    const { root } = await tempDir('dsh-log-atomic-')
    try {
      const file = join(root, 'session.v4.jsonl.zstd')
      await writeFile(file, Buffer.from('OLD-LOG'))
      const tmpPrefix = '.dsh-sync-write-'
      await assert.rejects(() => writeLogAtomic(file, Buffer.from('NEW-LOG'), { fail }), undefined, `сбой ${fail}`)
      assert.equal((await readFile(file)).toString(), 'OLD-LOG', `старый лог цел после сбоя ${fail}`)
      const leftovers = (await readdir(root)).filter(name => name.startsWith(tmpPrefix))
      assert.deepEqual(leftovers, [], `временных файлов нет после сбоя ${fail}`)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test('appendLogTail + writeLogAtomic: сбой append откатывается на полную запись', async () => {
  const { root } = await tempDir('dsh-log-append-')
  try {
    const file = join(root, 'session.v4.jsonl.zstd')
    await writeFile(file, Buffer.from('base'))
    const appended = await appendLogTail(file, 4, Buffer.from('-tail'), { fail: 'partial-write' })
    assert.equal(appended.ok, false)
    assert.equal((await readFile(file)).toString(), 'base', 'частичный хвост откатан')
    await writeLogAtomic(file, Buffer.from('base-tail'))
    assert.equal((await readFile(file)).toString(), 'base-tail')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('loadConfig: битый JSON не затирает проекты, копия файла сохраняется', async () => {
  const { root } = await tempDir('dsh-config-corrupt-')
  try {
    const home = join(root, 'home')
    await mkdir(home, { recursive: true })
    const file = join(home, CONFIG_FILE)
    const corrupt = '{"projects": {"alpha": {"path": "E:\\\\work\\\\alpha"}}, это не json'
    await writeFile(file, corrupt, 'utf8')
    const loaded = await loadConfig(home)
    assert.equal(loaded.autoSync.version, 2, 'битый конфиг → безопасные умолчания в памяти')
    assert.equal(await readFile(file, 'utf8'), corrupt, 'битый файл не перезаписан')
    const backup = await readFile(join(home, `${CONFIG_FILE}.corrupt-last`), 'utf8')
    assert.equal(backup, corrupt, 'копия битого файла сохранена для разбора')
    // Повторное чтение по-прежнему не пишет поверх пользовательского файла.
    await loadConfig(home)
    assert.equal(await readFile(file, 'utf8'), corrupt)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('saveConfig: атомарная запись, конфиг читается и .tmp не остаётся', async () => {
  const { root } = await tempDir('dsh-config-save-')
  try {
    const home = join(root, 'home')
    await mkdir(home, { recursive: true })
    const config = { ...defaultConfig(home), deviceId: 'device-atomic' }
    config.projects = { alpha: { path: 'E:\\work\\alpha', title: 'alpha' } }
    const { saveConfig } = await import('../lib/config.mjs')
    await saveConfig(home, config)
    const loaded = await loadConfig(home)
    assert.equal(loaded.deviceId, 'device-atomic')
    assert.equal(loaded.projects.alpha.path, 'E:\\work\\alpha', 'проекты сохранились')
    const leftovers = (await readdir(home)).filter(name => name.startsWith(ATOMIC_TMP_PREFIX))
    assert.deepEqual(leftovers, [], 'временных файлов нет')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
