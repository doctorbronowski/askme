import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AddressInfo } from 'node:net'
import { get, type Server } from 'node:http'
import express from 'express'
import { createKnowledgeRouter } from './knowledgeRouter.ts'
import { KnowledgeError } from './knowledgeService.ts'

describe('knowledge API', () => {
  let server: Server
  let baseUrl: string
  let captured: unknown
  let removed: number | null

  before(async () => {
    const app = express()
    app.use('/api/knowledge', createKnowledgeRouter({
      async ingest(input) {
        captured = input
        if (typeof input === 'object' && input !== null && 'bad' in input) {
          throw new KnowledgeError('Invalid article.')
        }
        return { id: 3, chunkCount: 2 }
      },
      async preview() { return { title: 'Preview', content: 'Review me', sourceUrl: 'https://example.com/' } },
      management: {
        async list(page) {
          if (page === 99) throw new Error('Database unavailable')
          return {
            documents: [{ id: 3, title: 'Example', sourceUrl: null, publishedAt: null, chunkCount: 2 }],
            page, pageSize: 10, total: 1,
          }
        },
        async get(id) {
          if (id === 99) throw new KnowledgeError('Article too large.', 409)
          return id === 3 ? { id, title: 'Example', content: 'Article text', sourceUrl: null, publishedAt: null, chunkCount: 2 } : null
        },
        async remove(id) {
          if (id === 99) throw new Error('Database unavailable')
          removed = id
          return id === 3
        },
      },
    }))
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  })

  it('accepts a large JSON article and returns the saved document id', async () => {
    const body = { title: 'Example', content: 'a'.repeat(70_000) }
    const response = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hypori-request': '1', origin: baseUrl },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 201)
    assert.deepEqual(await response.json(), { id: 3, chunkCount: 2 })
    assert.deepEqual(captured, body)
  })

  it('rejects cross-origin, missing-header, unsupported and malformed requests', async () => {
    const cases: Array<{ headers: Record<string, string>; body: string }> = [
      { headers: { 'content-type': 'application/json' }, body: '{}' },
      { headers: { 'content-type': 'application/json', 'x-hypori-request': '1', origin: 'https://evil.example' }, body: '{}' },
      { headers: { 'content-type': 'text/plain', 'x-hypori-request': '1' }, body: '{}' },
      { headers: { 'content-type': 'application/json', 'x-hypori-request': '1' }, body: '{' },
    ]
    for (const [index, test] of cases.entries()) {
      const response = await fetch(`${baseUrl}/api/knowledge/documents`, { method: 'POST', ...test })
      assert.equal(response.status, [403, 403, 415, 400][index])
    }
    const oversized = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hypori-request': '1' },
      body: JSON.stringify({ content: 'a'.repeat(800_000) }),
    })
    assert.equal(oversized.status, 413)
  })

  it('surfaces validation errors and returns a separate import preview', async () => {
    const headers = { 'content-type': 'application/json', 'x-hypori-request': '1' }
    const invalid = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST', headers, body: JSON.stringify({ bad: true }),
    })
    assert.equal(invalid.status, 400)
    assert.deepEqual(await invalid.json(), { error: 'Invalid article.' })
    const preview = await fetch(`${baseUrl}/api/knowledge/import-preview`, {
      method: 'POST', headers, body: JSON.stringify({ url: 'https://example.com/', permissionConfirmed: true }),
    })
    assert.equal(preview.status, 200)
    assert.deepEqual(await preview.json(), { title: 'Preview', content: 'Review me', sourceUrl: 'https://example.com/' })
  })

  it('lists and inspects articles with validated pagination and IDs', async () => {
    const headers = { 'x-hypori-request': '1', origin: baseUrl }
    const list = await fetch(`${baseUrl}/api/knowledge/documents?page=2`, { headers })
    assert.equal(list.status, 200)
    assert.deepEqual(await list.json(), {
      documents: [{ id: 3, title: 'Example', sourceUrl: null, publishedAt: null, chunkCount: 2 }],
      page: 2, pageSize: 10, total: 1,
    })
    const detail = await fetch(`${baseUrl}/api/knowledge/documents/3`, { headers })
    assert.equal(detail.status, 200)
    assert.deepEqual(await detail.json(), {
      id: 3, title: 'Example', content: 'Article text', sourceUrl: null, publishedAt: null, chunkCount: 2,
    })
    for (const suffix of ['?page=0', '?page=-1', '?page=1.5', '?page=1000000', '?page=1&page=2', '/0', '/1.5', '/4294967296']) {
      const response = await fetch(`${baseUrl}/api/knowledge/documents${suffix}`, { headers })
      assert.equal(response.status, 400, suffix)
    }
    assert.equal((await fetch(`${baseUrl}/api/knowledge/documents/4`, { headers })).status, 404)
    assert.equal((await fetch(`${baseUrl}/api/knowledge/documents/99`, { headers })).status, 409)
    assert.equal((await fetch(`${baseUrl}/api/knowledge/documents?page=99`, { headers })).status, 503)
  })

  it('requires local request protection for reads and JSON for deletion', async () => {
    const cases: Record<string, string>[] = [
      {},
      { 'x-hypori-request': '1', origin: 'https://evil.example' },
      { 'x-hypori-request': '1', 'sec-fetch-site': 'cross-site' },
    ]
    for (const headers of cases) {
      assert.equal((await fetch(`${baseUrl}/api/knowledge/documents`, { headers })).status, 403, JSON.stringify(headers))
    }
    const untrustedHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      get(`${baseUrl}/api/knowledge/documents`, { headers: { 'x-hypori-request': '1', host: 'evil.example' } }, (response) => {
        response.resume()
        resolve(response.statusCode)
      }).on('error', reject)
    })
    assert.equal(untrustedHostStatus, 403)
    removed = null
    const url = `${baseUrl}/api/knowledge/documents/3`
    assert.equal((await fetch(url, { method: 'DELETE', headers: { 'x-hypori-request': '1' } })).status, 415)
    assert.equal((await fetch(url, {
      method: 'DELETE', headers: { 'content-type': 'application/json', 'x-hypori-request': '1', origin: 'https://evil.example' }, body: '{}',
    })).status, 403)
    assert.equal(removed, null)
  })

  it('deletes only the requested article and surfaces missing or uncertain outcomes', async () => {
    const headers = { 'content-type': 'application/json', 'x-hypori-request': '1' }
    const request = (id: number) => fetch(`${baseUrl}/api/knowledge/documents/${id}`, {
      method: 'DELETE', headers, body: '{}',
    })
    assert.equal((await request(4)).status, 404)
    const failed = await request(99)
    assert.equal(failed.status, 503)
    assert.match((await failed.json()).error, /confirm deletion/i)
    const deleted = await request(3)
    assert.equal(deleted.status, 204)
    assert.equal(removed, 3)
  })
})
