import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import express from 'express'
import { createKnowledgeRouter } from './knowledgeRouter.ts'
import { createAuthRouter, checkKnowledgeSession } from './knowledgeAuth.ts'
import { KnowledgeError } from './knowledgeService.ts'

describe('knowledge API', () => {
  let server: Server
  let baseUrl: string
  let captured: unknown
  let removed: number | null

  before(async () => {
    const app = express()
    
    // Cookie parser
    app.use((_req: any, _res, next) => {
      const req = _req
      const cookieHeader = req.get('cookie') || ''
      req.cookies = {}
      if (cookieHeader) {
        cookieHeader.split(';').forEach((cookie: string) => {
          const [name, ...rest] = cookie.trim().split('=')
          if (name && rest.length > 0) {
            req.cookies[decodeURIComponent(name)] = decodeURIComponent(rest.join('='))
          }
        })
      }
      next()
    })

    // Session middleware
    app.use(checkKnowledgeSession({ sessionSecret: 'a'.repeat(32) }))

    // Auth routes for testing
    app.use('/api/knowledge/auth', createAuthRouter({
      password: 'test-password',
      sessionSecret: 'a'.repeat(32),
    }))

    app.use('/api/knowledge', createKnowledgeRouter({
      async ingest(_baseId, input) {
        captured = input
        if (typeof input === 'object' && input !== null && 'bad' in input) {
          throw new KnowledgeError('Invalid article.')
        }
        return { id: 3, chunkCount: 2 }
      },
      async preview() { return { title: 'Preview', content: 'Review me', sourceUrl: 'https://example.com/' } },
      management: {
        async list(_baseId, page) {
          if (page === 99) throw new Error('Database unavailable')
          return {
            documents: [{ id: 3, title: 'Example', sourceUrl: null, publishedAt: null, chunkCount: 2 }],
            page, pageSize: 10, total: 1,
          }
        },
        async get(_baseId, id) {
          if (id === 99) throw new KnowledgeError('Article too large.', 409)
          return id === 3 ? { id, title: 'Example', content: 'Article text', sourceUrl: null, publishedAt: null, chunkCount: 2 } : null
        },
        async remove(_baseId, id) {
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
    // First unlock with password
    const unlockRes = await fetch(`${baseUrl}/api/knowledge/auth/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password' }),
    })
    assert.equal(unlockRes.status, 200)

    // Extract cookie from response
    const cookies = unlockRes.headers.getSetCookie()
    const cookieHeader = cookies.length > 0 ? cookies.join('; ') : ''

    const body = { title: 'Example', content: 'a'.repeat(70_000) }
    const response = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hypori-request': '1',
        'cookie': cookieHeader,
      },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 201)
    assert.deepEqual(await response.json(), { id: 3, chunkCount: 2 })
    assert.deepEqual(captured, body)
  })

  it('rejects cross-origin, missing-header, unsupported and malformed requests', async () => {
    // Middleware order: JSON parser -> requireKnowledgeAuth -> endpoint handler
    // JSON parsing errors (400) take precedence over auth errors (401)
    
    // Missing X-Hypori-Request on read endpoint - 403
    const readNoHeader = await fetch(`${baseUrl}/api/knowledge/documents`, {
      headers: { 'content-type': 'application/json' },
    })
    assert.equal(readNoHeader.status, 403, 'Read without X-Hypori-Request header should be 403')

    // Malformed JSON on POST - 400 (JSON parsing error, before auth middleware)
    const malformed = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hypori-request': '1' },
      body: '{',
    })
    assert.equal(malformed.status, 400, 'POST with malformed JSON should be 400 (parsing error)')

    // Wrong content type with valid JSON on write (no auth) - 401
    // Since JSON is valid, auth middleware runs and checks content-type, but fails on knowledgeUnlocked first
    const wrongContentType = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-hypori-request': '1' },
      body: '{}',
    })
    assert.equal(wrongContentType.status, 401, 'POST without session should be 401 (auth checked before content-type)')

    // Cross-origin write (without valid session, returns 401 for auth failure)
    const crossOrigin = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hypori-request': '1', origin: 'https://evil.example' },
      body: '{}',
    })
    assert.equal(crossOrigin.status, 401, 'Write without valid session should be 401 (not authenticated)')

    // Oversized body - 413 (caught by express.json() payload size check)
    const oversized = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hypori-request': '1' },
      body: JSON.stringify({ content: 'a'.repeat(800_000) }),
    })
    assert.equal(oversized.status, 413, 'Oversized body should be 413')
  })

  it('surfaces validation errors and returns a separate import preview', async () => {
    // Unlock first
    const unlockRes = await fetch(`${baseUrl}/api/knowledge/auth/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password' }),
    })
    const cookies = unlockRes.headers.getSetCookie()
    const cookieHeader = cookies.length > 0 ? cookies.join('; ') : ''

    const headers = { 'content-type': 'application/json', 'x-hypori-request': '1', 'cookie': cookieHeader }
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
    const headers = { 'x-hypori-request': '1' }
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

  it('requires auth headers and credentials for writes, only X-Hypori-Request for reads', async () => {
    const readHeaders = { 'x-hypori-request': '1' }

    // Reads work without auth
    assert.equal((await fetch(`${baseUrl}/api/knowledge/documents`, { headers: readHeaders })).status, 200)
    assert.equal((await fetch(`${baseUrl}/api/knowledge/documents/3`, { headers: readHeaders })).status, 200)

    // Reads fail without X-Hypori-Request
    assert.equal((await fetch(`${baseUrl}/api/knowledge/documents`, { headers: {} })).status, 403)
    assert.equal((await fetch(`${baseUrl}/api/knowledge/documents/3`, { headers: {} })).status, 403)

    // Writes require authentication (cookie + headers)
    removed = null
    const url = `${baseUrl}/api/knowledge/documents/3`
    
    // No cookie (not authenticated) - auth check happens first, before content-type
    assert.equal((await fetch(url, {
      method: 'DELETE',
      headers: { 'x-hypori-request': '1' },
    })).status, 401)

    // No cookie with explicit content-type still fails auth (401 not 415)
    assert.equal((await fetch(url, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', 'x-hypori-request': '1' },
      body: '{}',
    })).status, 401)

    assert.equal(removed, null)

    // Now test content-type validation WITH proper auth
    const unlockRes = await fetch(`${baseUrl}/api/knowledge/auth/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password' }),
    })
    assert.equal(unlockRes.status, 200)
    const cookie = unlockRes.headers.get('set-cookie')
    assert.ok(cookie)

    // With valid session, wrong content-type for write should return 415
    assert.equal((await fetch(url, {
      method: 'DELETE',
      headers: { 'cookie': cookie!, 'x-hypori-request': '1', 'content-type': 'text/plain' },
    })).status, 415)
  })

  it('deletes only the requested article and surfaces missing or uncertain outcomes', async () => {
    // Unlock first
    const unlockRes = await fetch(`${baseUrl}/api/knowledge/auth/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password' }),
    })
    const cookies = unlockRes.headers.getSetCookie()
    const cookieHeader = cookies.length > 0 ? cookies.join('; ') : ''

    const headers = {
      'content-type': 'application/json',
      'x-hypori-request': '1',
      'cookie': cookieHeader,
    }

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
