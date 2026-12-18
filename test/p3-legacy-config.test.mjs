/** P3: старый конфиг с Яндексом/WebDAV переезжает на git без потери бэкапа. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CONFIG_FILE, defaultConfig, loadConfig } from '../lib/config.mjs'

test('P3: legacy yandex/secondary config → git, мёртвые поля удалены, бэкап оставлен', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-p3-config-'))
  try {
    await mkdir(home, { recursive: true })
    const legacy = {
      ...defaultConfig(home),
      backend: 'yandex',
      secondary: { enabled: true, backend: 'webdav', remote: 'https://example.invalid/reserve' },
      webdavLogin: 'user',
      webdavPassword: 'not-a-real-secret',
      webdavPasswordStored: true,
      webdavPath: 'dsh-sync',
      yandexPath: 'disk:/dsh-sync',
      yandexToken: 'not-a-real-token',
      yandexTokenStored: true,
    }
    await writeFile(join(home, CONFIG_FILE), JSON.stringify(legacy, null, 2), 'utf8')
    const config = await loadConfig(home)
    assert.equal(config.backend, 'git')
    for (const key of ['secondary', 'webdavLogin', 'webdavPassword', 'webdavPasswordStored', 'webdavPath', 'yandexPath', 'yandexToken', 'yandexTokenStored']) {
      assert.equal(Object.hasOwn(config, key), false, `поле ${key} удалено`)
    }
    const saved = JSON.parse(await readFile(join(home, CONFIG_FILE), 'utf8'))
    assert.equal(saved.backend, 'git')
    assert.equal(Object.hasOwn(saved, 'secondary'), false, 'очищенный конфиг записан на диск')
    const backups = (await readdir(home)).filter(name => name.startsWith(`${CONFIG_FILE}.before-p3-`))
    assert.ok(backups.length >= 1, 'перед миграцией оставлен бэкап')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
