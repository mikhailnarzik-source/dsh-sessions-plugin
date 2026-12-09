/**
 * Регрессия issue #1: повреждённый dsh-sync.json не должен приниматься за
 * «настроек нет» — иначе следующая активация запишет дефолты поверх файла.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_FILE, configFileBroken, loadConfig } from '../lib/config.mjs'

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-config-corrupt-'))
  try {
    return await fn(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

test('битый config считается повреждённым, а не пустым', () =>
  withHome(async (home) => {
    const path = join(home, CONFIG_FILE)
    const broken = '{"remote": "https://example.invalid/repo.git", "projects":'
    await writeFile(path, broken, 'utf8')
    assert.equal(await configFileBroken(home), true)
    const config = await loadConfig(home)
    assert.deepEqual(config.projects, {}, 'в памяти — безопасные дефолты')
    assert.equal(await readFile(path, 'utf8'), broken, 'файл пользователя не перезаписан')
    assert.equal(await readFile(join(home, `${CONFIG_FILE}.corrupt-last`), 'utf8'), broken, 'копия для разбора создана')
  }))

test('валидный config не считается повреждённым', () =>
  withHome(async (home) => {
    await writeFile(join(home, CONFIG_FILE), '{"remote":"https://example.invalid/x.git"}\n', 'utf8')
    assert.equal(await configFileBroken(home), false)
  }))

test('отсутствующий config — это первый запуск, а не повреждение', () =>
  withHome(async (home) => {
    assert.equal(await configFileBroken(home), false)
  }))
