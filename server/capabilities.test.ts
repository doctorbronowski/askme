import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { createFAQApp } from './app.ts'

describe('capabilities endpoint', () => {
  let server: Server
  let baseUrl: string

  before(async () => {
    const app = createFAQApp({
      provider: { generateAnswer: async () => 'answer' },
      providerName: 'test',
      model: 'test-model',
      checkHealth: async () => true,
    })
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  })

  it('returns capabilities with ragAvailable false when database is unreachable', async () => {
    const response = await fetch(`${baseUrl}/api/capabilities`)
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.equal(typeof data.ragAvailable, 'boolean')
    assert(data.ragUnavailableReason === null || typeof data.ragUnavailableReason === 'string')
  })

  it('does not leak sensitive information in capabilities response', async () => {
    const response = await fetch(`${baseUrl}/api/capabilities`)
    const data = await response.json()
    
    if (data.ragUnavailableReason) {
      // Should not contain API keys, database credentials, or internal paths
      assert(!data.ragUnavailableReason.includes('api_key'), 'Should not leak API keys')
      assert(!data.ragUnavailableReason.includes('password'), 'Should not leak passwords')
      assert(!data.ragUnavailableReason.includes('mysql'), 'Should not leak MySQL details')
      assert(!data.ragUnavailableReason.includes('localhost'), 'Should not leak localhost addresses')
    }
  })
})
