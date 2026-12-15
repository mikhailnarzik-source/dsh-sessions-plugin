/** WebDAV не должен зависать на IPv6-маршруте до Яндекс.Диска. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import net from 'node:net'
import '../lib/webdav.mjs'

test('webdav: принудительно предпочитает IPv4 и отключает autoSelectFamily', () => {
  assert.equal(dns.getDefaultResultOrder(), 'ipv4first')
  if (typeof net.getDefaultAutoSelectFamily === 'function') {
    assert.equal(net.getDefaultAutoSelectFamily(), false)
  }
})
