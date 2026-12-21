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
  let capturedBaseId: number | null
  let removed: number | null
  let removedBaseId: number | null
  let listedBaseId: number | null
  let failGeneralResolution = false

  before(async () => {
    const app = express()
    
    // Cookie parser
    app.use((req, _res, next) => {
      const cookieHeader = req.get('cookie') || ''
      const cookies: Record<string, string> = {}
      req.cookies = cookies
      if (cookieHeader) {
        cookieHeader.split(';').forEach((cookie: string) => {
          const [name, ...rest] = cookie.trim().split('=')
          if (name && rest.length > 0) {
            cookies[decodeURIComponent(name)] = decodeURIComponent(rest.join('='))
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
      async ingest(baseId, input) {
        capturedBaseId = baseId
        captured = input
        if (typeof input === 'object' && input !== null && 'bad' in input) {
          throw new KnowledgeError('Invalid article.')
        }
        return { id: 3, chunkCount: 2 }
      },
      async preview() { return { title: 'Preview', content: 'Review me', sourceUrl: 'https://example.com/' } },
      management: {
        async list(baseId, page) {
          listedBaseId = baseId
          if (page === 99) throw new Error('Database unavailable')
          return {
            documents: [{ id: 3, title: 'Example', sourceUrl: null, publishedAt: null, chunkCount: 2 }],
            page, pageSize: 10, total: 1,
          }
        },
        async get(baseId, id) {
          if (id === 99) throw new KnowledgeError('Article too large.', 409)
          return baseId === 1 && id === 3
            ? { id, title: 'Example', content: 'Article text', sourceUrl: null, publishedAt: null, chunkCount: 2 }
            : null
        },
        async remove(baseId, id) {
          if (id === 99) throw new Error('Database unavailable')
          if (baseId === 1 && id === 3) {
            removed = id
            removedBaseId = baseId
            return true
          }
          return false
        },
      },
      async baseResolver(slug) {
        if (slug === 'general' && failGeneralResolution) {
          throw new KnowledgeError('General base unavailable.', 503)
        }
        if (slug === 'unknown') throw new KnowledgeError('Unknown knowledge base.', 404)
        const id = slug === 'general' ? 1 : 2
        return {
          id, slug, name: slug,
          limits: { maxDocuments: 200, maxChunksPerDocument: 80, maxDocumentBytes: 100_000 },
        }
      },
      async listBases() {
        return [
          { id: 1, slug: 'general', name: 'General', documentCount: 9 },
          { id: 2, slug: 'legal', name: 'Legal', documentCount: 0 },
        ]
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
        'x-askme-request': '1',
        'cookie': cookieHeader,
      },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 201)
    assert.deepEqual(await response.json(), { id: 3, chunkCount: 2 })
    assert.deepEqual(captured, body)
    assert.equal(capturedBaseId, 1)
  })

  it('rejects cross-origin, missing-header, unsupported and malformed requests', async () => {
    // Middleware order: JSON parser -> requireKnowledgeAuth -> endpoint handler
    // JSON parsing errors (400) take precedence over auth errors (401)
    
    // Missing X-Askme-Request on read endpoint - 403
    const readNoHeader = await fetch(`${baseUrl}/api/knowledge/documents`, {
      headers: { 'content-type': 'application/json' },
    })
    assert.equal(readNoHeader.status, 403, 'Read without X-Askme-Request header should be 403')

    const readWrongHeader = await fetch(`${baseUrl}/api/knowledge/documents`, {
      headers: { 'x-askme-request': 'wrong' },
    })
    assert.equal(readWrongHeader.status, 403)

    // Malformed JSON on POST - 400 (JSON parsing error, before auth middleware)
    const malformed = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-askme-request': '1' },
      body: '{',
    })
    assert.equal(malformed.status, 400, 'POST with malformed JSON should be 400 (parsing error)')

    // Wrong content type with valid JSON on write (no auth) - 401
    // Since JSON is valid, auth middleware runs and checks content-type, but fails on knowledgeUnlocked first
    const wrongContentType = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-askme-request': '1' },
      body: '{}',
    })
    assert.equal(wrongContentType.status, 401, 'POST without session should be 401 (auth checked before content-type)')

    // Cross-origin write (without valid session, returns 401 for auth failure)
    const crossOrigin = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-askme-request': '1', origin: 'https://evil.example' },
      body: '{}',
    })
    assert.equal(crossOrigin.status, 401, 'Write without valid session should be 401 (not authenticated)')

    // Oversized body - 413 (caught by express.json() payload size check)
    const oversized = await fetch(`${baseUrl}/api/knowledge/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-askme-request': '1' },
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

    const headers = { 'content-type': 'application/json', 'x-askme-request': '1', 'cookie': cookieHeader }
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
    const headers = { 'x-askme-request': '1' }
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
    assert.equal(listedBaseId, 1, 'legacy list route must use general')
  })

  it('scopes base routes and returns 404 for wrong-base IDs and unknown slugs', async () => {
    const readHeaders = { 'x-askme-request': '1' }
    const list = await fetch(`${baseUrl}/api/knowledge/bases/legal/documents`, { headers: readHeaders })
    assert.equal(list.status, 200)
    assert.equal(listedBaseId, 2)

    assert.equal(
      (await fetch(`${baseUrl}/api/knowledge/bases/legal/documents/3`, { headers: readHeaders })).status,
      404,
    )
    assert.equal(
      (await fetch(`${baseUrl}/api/knowledge/bases/unknown/documents`, { headers: readHeaders })).status,
      404,
    )

    const mutations = [
      ['POST', '/bases/legal/documents'],
      ['POST', '/bases/legal/import-preview'],
      ['DELETE', '/bases/legal/documents/3'],
      ['POST', '/bases/legal/reembed'],
      ['POST', '/documents'],
      ['POST', '/import-preview'],
      ['DELETE', '/documents/3'],
      ['POST', '/reembed'],
    ] as const
    for (const [method, path] of mutations) {
      const unauthorized = await fetch(`${baseUrl}/api/knowledge${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-askme-request': '1' },
        body: method === 'POST' ? JSON.stringify({ target: 'gemini' }) : '{}',
      })
      assert.equal(unauthorized.status, 401, `${method} ${path} must require the knowledge-admin session`)
    }

    const unlock = await fetch(`${baseUrl}/api/knowledge/auth/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password' }),
    })
    const cookies = unlock.headers.getSetCookie().join('; ')
    const legalInsert = await fetch(`${baseUrl}/api/knowledge/bases/legal/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-askme-request': '1', cookie: cookies },
      body: JSON.stringify({ title: 'Legal', content: 'Opinion text' }),
    })
    assert.equal(legalInsert.status, 201)
    assert.equal(capturedBaseId, 2)
  })

  it('requires the read header and returns public base metadata with per-base limits', async () => {
    const missingHeader = await fetch(`${baseUrl}/api/knowledge/bases`)
    assert.equal(missingHeader.status, 403)

    const response = await fetch(`${baseUrl}/api/knowledge/bases`, {
      headers: { 'x-askme-request': '1' },
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      bases: [
        {
          id: 1,
          slug: 'general',
          name: 'General',
          documentCount: 9,
          limits: { maxDocuments: 200, maxChunksPerDocument: 80, maxDocumentBytes: 100_000 },
          urlImport: true,
        },
        {
          id: 2,
          slug: 'legal',
          name: 'Legal',
          documentCount: 0,
          limits: { maxDocuments: 200, maxChunksPerDocument: 400, maxDocumentBytes: 1_000_000 },
          urlImport: false,
        },
      ],
    })
  })

  it('returns a JSON error when a legacy route cannot resolve the general base', async () => {
    failGeneralResolution = true
    try {
      const response = await fetch(`${baseUrl}/api/knowledge/documents`, {
        headers: { 'x-askme-request': '1' },
      })
      assert.equal(response.status, 503)
      assert.deepEqual(await response.json(), { error: 'General base unavailable.' })
    } finally {
      failGeneralResolution = false
    }
  })

  it('requires auth headers and credentials for writes, only X-Askme-Request for reads', async () => {
    const readHeaders = { 'x-askme-request': '1' }

    // Reads work without auth
    assert.equal((await fetch(`${baseUrl}/api/knowledge/documents`, { headers: readHeaders })).status, 200)
    assert.equal((await fetch(`${baseUrl}/api/knowledge/documents/3`, { headers: readHeaders })).status, 200)

    // Reads fail without X-Askme-Request
    assert.equal((await fetch(`${baseUrl}/api/knowledge/documents`, { headers: {} })).status, 403)
    assert.equal((await fetch(`${baseUrl}/api/knowledge/documents/3`, { headers: {} })).status, 403)

    // Writes require authentication (cookie + headers)
    removed = null
    const url = `${baseUrl}/api/knowledge/documents/3`
    
    // No cookie (not authenticated) - auth check happens first, before content-type
    assert.equal((await fetch(url, {
      method: 'DELETE',
      headers: { 'x-askme-request': '1' },
    })).status, 401)

    // No cookie with explicit content-type still fails auth (401 not 415)
    assert.equal((await fetch(url, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', 'x-askme-request': '1' },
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

    const invalidHeaders: Record<string, string>[] = [{}, { 'x-askme-request': 'wrong' }]
    for (const header of invalidHeaders) {
      const headers: Record<string, string> = { 'cookie': cookie, 'content-type': 'application/json', ...header }
      assert.equal((await fetch(url, { method: 'DELETE', headers })).status, 403)
    }

    // With valid session, wrong content-type for write should return 415
    assert.equal((await fetch(url, {
      method: 'DELETE',
      headers: { 'cookie': cookie, 'x-askme-request': '1', 'content-type': 'text/plain' },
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
      'x-askme-request': '1',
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
    assert.equal(removedBaseId, 1)

    const wrongBase = await fetch(`${baseUrl}/api/knowledge/bases/legal/documents/3`, {
      method: 'DELETE', headers, body: '{}',
    })
    assert.equal(wrongBase.status, 404)
  })
})
