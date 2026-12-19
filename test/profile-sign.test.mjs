/** Подпись профильного манифеста, TOFU-закрепление ключа и отказ при подмене. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultConfig } from '../lib/config.mjs'
import { planProfilePull, pushProfile } from '../lib/profile.mjs'

const PATCH = `# личный патч
- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: light
`

async function makeEnv(prefix, deviceId = `device-${prefix}`) {
  const root = await mkdtemp(join(tmpdir(), `dsh-profile-sign-${prefix}-`))
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'desktop')
  const mirror = join(root, 'mirror')
  await mkdir(profileDir, { recursive: true })
  await mkdir(mirror, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), PATCH)
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'profile', dsh: { profile: { bundles: [] } } }, null, 2))
  const config = { ...defaultConfig(home), backend: 'folder', deviceId, repoDir: mirror, profile: { enabled: true, autoApply: false } }
  return { root, home, profileDir, mirror, config }
}

test('profile manifest: подпись, TOFU-закрепление, отказ при подмене файла, без подписи и со сменой ключа', async () => {
  const a = await makeEnv('a', 'device-shared')
  const b = await makeEnv('b')
  const c = await makeEnv('c', 'device-shared')
  try {
    await pushProfile({ home: a.home, config: a.config, repoDir: a.mirror })
    const signed = JSON.parse(await readFile(join(a.mirror, 'profile', 'manifest.json'), 'utf8'))
    assert.equal(typeof signed.signature, 'string', 'манифест подписан')
    assert.equal(signed.signer.device, 'device-shared')
    assert.match(signed.signer.publicKey, /^[A-Za-z0-9_-]+$/)

    const first = await planProfilePull({ home: b.home, config: b.config, repoDir: a.mirror })
    assert.equal(first.authenticity.ok, true)
    assert.equal(first.authenticity.mode, 'pinned-new', 'новый подписант закреплён при первом контакте')
    assert.ok(first.entries.length > 0, 'план приёма построен')
    const trust = JSON.parse(await readFile(join(b.home, 'dsh-sync', 'profile-trust.json'), 'utf8'))
    assert.ok(trust.signers['device-shared'], 'ключ подписанта лежит в локальном trust store')

    const second = await planProfilePull({ home: b.home, config: b.config, repoDir: a.mirror })
    assert.equal(second.authenticity.ok, true)
    assert.equal(second.authenticity.mode, 'verified')

    // Подмена файла после подписи: SHA-256 не совпадает с манифестом.
    await writeFile(join(a.mirror, 'profile', 'cordis.patch.yml'), `${PATCH}\n# подмена\n`)
    const tampered = await planProfilePull({ home: b.home, config: b.config, repoDir: a.mirror })
    assert.equal(tampered.authenticity.ok, false)
    assert.equal(tampered.authenticity.code, 'profile/manifest-mismatch')
    assert.equal(tampered.entries.length, 0, 'подменённый профиль не попадает в план')

    // Убираем подпись: при уже закреплённом доверии это тоже отказ.
    const unsigned = { ...signed }
    delete unsigned.signature
    delete unsigned.signer
    await writeFile(join(a.mirror, 'profile', 'manifest.json'), JSON.stringify(unsigned, null, 2))
    const stripped = await planProfilePull({ home: b.home, config: b.config, repoDir: a.mirror })
    assert.equal(stripped.authenticity.ok, false)
    assert.equal(stripped.authenticity.mode, 'unsigned')

    // Другой компьютер с тем же deviceId, но другим ключом: смена ключа запрещена.
    await pushProfile({ home: c.home, config: c.config, repoDir: c.mirror })
    const rotated = await planProfilePull({ home: b.home, config: b.config, repoDir: c.mirror })
    assert.equal(rotated.authenticity.ok, false)
    assert.equal(rotated.authenticity.mode, 'signer-changed')
    assert.equal(rotated.entries.length, 0)
  } finally {
    await rm(a.root, { recursive: true, force: true })
    await rm(b.root, { recursive: true, force: true })
    await rm(c.root, { recursive: true, force: true })
  }
})

test('profile manifest: CRLF в рабочем дереве (core.autocrlf) не ломает подпись, подмена остаётся ошибкой', async () => {
  const a = await makeEnv('crlf-a', 'device-crlf')
  const b = await makeEnv('crlf-b')
  try {
    await pushProfile({ home: a.home, config: a.config, repoDir: a.mirror })
    const profileRoot = join(a.mirror, 'profile')
    const listed = await readdir(profileRoot, { recursive: true, withFileTypes: true })
    for (const entry of listed) {
      if (!entry.isFile() || entry.name === 'manifest.json') continue
      const full = join(entry.parentPath, entry.name)
      const text = await readFile(full, 'utf8')
      await writeFile(full, text.replace(/\r?\n/g, '\r\n'), 'utf8')
    }
    const verified = await planProfilePull({ home: b.home, config: b.config, repoDir: a.mirror })
    assert.equal(verified.authenticity.ok, true, 'различие только в EOL не считается подменой')
    assert.ok(verified.entries.length > 0, 'план приёма построен из CRLF-копии')
    await writeFile(join(profileRoot, 'cordis.patch.yml'), `${PATCH.replace(/\r?\n/g, '\r\n')}# подмена\r\n`, 'utf8')
    const tampered = await planProfilePull({ home: b.home, config: b.config, repoDir: a.mirror })
    assert.equal(tampered.authenticity.ok, false, 'изменение содержимого по-прежнему отклоняется')
    assert.equal(tampered.authenticity.code, 'profile/manifest-mismatch')
  } finally {
    await rm(a.root, { recursive: true, force: true })
    await rm(b.root, { recursive: true, force: true })
  }
})
