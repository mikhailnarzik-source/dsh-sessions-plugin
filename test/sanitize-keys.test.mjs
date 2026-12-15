import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isMachineKey } from '../lib/neutralize.mjs'

test('isMachineKey: составные секретные ключи не уезжают в зеркало', () => {
  for (const key of [
    'yandexToken', 'webdavPassword', 'accessToken', 'refreshToken',
    'clientSecret', 'api_key', 'apiKey', 'privateKey', 'githubToken',
    'Authorization', 'cookie', 'passwd', 'credentials', 'basicAuth', 'oauth',
    'pwd', 'pass', 'jwt', 'signature', 'signingKey', 'encryptionKey',
    'sessionKey', 'authData', 'xAuth', 'proxyAuth', 'sshKey',
  ]) {
    assert.equal(isMachineKey(key), true, `${key} должен считаться секретным/машинным`)
  }
  for (const key of ['theme', 'language', 'plugins', 'cwd', 'title', 'enabled']) {
    assert.equal(isMachineKey(key), false, `${key} — обычная настройка`)
  }
  for (const key of ['maxTokens', 'tokenizer', 'tokens', 'tokenLimit', 'tokenBudget', 'cookieConsent', 'passwordMinLength']) {
    assert.equal(isMachineKey(key), false, `${key} — безобидная настройка, не должен вырезаться`)
  }
})
