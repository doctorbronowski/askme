import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import express from 'express'
import { rateLimit } from 'express-rate-limit'
import { createServer as createViteServer } from 'vite'
import { createFAQApp } from './app.ts'

describe('development API proxy', () => {
  it('strips forwarded IPs and applies the same local rate limit to spoofed headers', async () => {
    const app = express()
    app.get('/api/probe', rateLimit({ windowMs: 60_000, limit: 1 }), (request, response) => {
      response.json({ forwarded: request.get('x-forwarded-for') ?? null, marker: request.get('x-test-marker') })
    })
    const backend = app.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => backend.once('listening', resolve))
    let vite: Awaited<ReturnType<typeof createViteServer>> | undefined
    try {
      const target = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`
      vite = await createViteServer({
        configFile: path.resolve('vite.config.ts'),
        server: { host: '127.0.0.1', port: 0, strictPort: true, proxy: { '/api': { target } } },
        logLevel: 'silent',
      })
      await vite.listen()
      const address = vite.httpServer?.address()
      assert.ok(address && typeof address !== 'string')
      const url = `http://127.0.0.1:${address.port}/api/probe`
      const first = await fetch(url, { headers: { 'x-forwarded-for': '203.0.113.1, 127.0.0.1', 'x-test-marker': 'preserved' } })
      assert.equal(first.status, 200)
      assert.deepEqual(await first.json(), { forwarded: null, marker: 'preserved' })
      const second = await fetch(url, { headers: { 'x-forwarded-for': '203.0.113.2' } })
      assert.equal(second.status, 429)
    } finally {
      await vite?.close()
      await new Promise<void>((resolve, reject) => backend.close(error => error ? reject(error) : resolve()))
    }
  })
})

describe('production hosting options', () => {
  let server: Server
  let baseUrl: string
  let directory: string

  before(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'askme-static-'))
    await writeFile(path.join(directory, 'index.html'), '<main>app shell</main>')
    await writeFile(path.join(directory, 'asset.js'), 'console.log(1)')

    const app = createFAQApp({
      provider: { generateAnswer: async () => 'answer' },
      providerName: 'hosted',
      model: 'hosted',
      providers: [
        {
          id: 'groq',
          name: 'Groq',
          model: 'm',
          local: false,
          provider: { generateAnswer: async () => 'hosted answer' },
        },
      ],
      checkHealth: async () => true,
      basePath: '/askme',
      release: 'a'.repeat(40),
      staticDirectory: directory,
      answerRateLimit: { windowMs: 60_000, limit: 2 },
      knowledgeAuth: {
        password: 'test-password',
        sessionSecret: 'x'.repeat(32),
      },
    })
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
    await rm(directory, { recursive: true, force: true })
  })

  it('serves the API with or without the base path prefix', async () => {
    for (const prefix of ['/askme', '']) {
      const response = await fetch(`${baseUrl}${prefix}/api/providers`)
      assert.equal(response.status, 200)
    }
  })

  it('serves protected knowledge routes with their larger body limit under either prefix', async () => {
    for (const prefix of ['/askme', '']) {
      const url = `${baseUrl}${prefix}/api/knowledge/documents`
      assert.equal((await fetch(url)).status, 403)
      
      // POST without session returns 401 (not authenticated)
      const noAuth = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hypori-Request': '1' },
        body: JSON.stringify({ content: 'a'.repeat(70_000) }),
      })
      assert.equal(noAuth.status, 401)
      
      // After unlocking, validation errors should return 400
      const unlockRes = await fetch(`${baseUrl}${prefix}/api/knowledge/auth/unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-password' }),
      })
      const setCookieHeader = unlockRes.headers.get('set-cookie')
      if (!setCookieHeader) {
        throw new Error('No Set-Cookie header in auth response')
      }
      // Extract just the cookie name=value part (before the first semicolon)
      const cookie = setCookieHeader.split(';')[0]
      
      const response = await fetch(url, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json', 
          'X-Hypori-Request': '1',
          'Cookie': cookie
        },
        body: JSON.stringify({ content: 'a'.repeat(70_000) }),
      })
      assert.equal(response.status, 400)
      assert.deepEqual(await response.json(), {
        error: 'Title is required and must be at most 255 characters.',
      })
    }
  })

  it('reports the release identifier', async () => {
    const response = await fetch(`${baseUrl}/askme/api/release`)
    assert.deepEqual(await response.json(), { release: 'a'.repeat(40) })
  })

  it('serves assets and falls back to index.html for app routes', async () => {
    assert.equal(await (await fetch(`${baseUrl}/askme/asset.js`)).text(), 'console.log(1)')
    const route = await fetch(`${baseUrl}/askme/trigger`)
    assert.equal(route.status, 200)
    assert.match(await route.text(), /app shell/)
  })

  it('does not return the app shell for unknown API paths', async () => {
    const response = await fetch(`${baseUrl}/askme/api/missing`)
    assert.equal(response.status, 404)
  })

  it('rate limits answer requests', async () => {
    const ask = () =>
      fetch(`${baseUrl}/askme/api/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Hi', provider: 'groq' }),
      })
    assert.equal((await ask()).status, 200)
    assert.equal((await ask()).status, 200)
    const limited = await ask()
    assert.equal(limited.status, 429)
    assert.match(((await limited.json()) as { error: string }).error, /Too many/)
  })
})
