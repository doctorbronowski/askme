import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { importArticle, requestPage, resolveAddress } from './articleImport.ts'

const publicAddress = { address: '8.8.8.8', family: 4 as const }
const allowed = { url: 'https://example.com/article', permissionConfirmed: true }
const signal = new AbortController().signal

describe('article URL import', () => {
  it('blocks private, reserved, mapped and mixed DNS addresses', async () => {
    for (const host of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '[::1]', '[::ffff:127.0.0.1]', '192.0.2.1']) {
      await assert.rejects(resolveAddress(host, signal), /public IP/)
    }
    await assert.rejects(resolveAddress('example.com', signal, async () => [
      publicAddress, { address: '192.168.1.1', family: 4 },
    ]), /public IP/)
    assert.deepEqual(await resolveAddress('example.com', signal, async () => [publicAddress]), publicAddress)
  })

  it('requires explicit permission and does not request private redirects', async () => {
    await assert.rejects(importArticle({ url: allowed.url }), /permission/)
    let requests = 0
    await assert.rejects(importArticle(allowed, {
      resolve: async (host) => host === '127.0.0.1' ? { address: host, family: 4 } : publicAddress,
      request: async () => { requests++; return { status: 302, location: 'http://127.0.0.1/', body: Buffer.alloc(0) } },
    }), /public IP/)
    assert.equal(requests, 1)
  })

  it('extracts an HTML article for review without saving', async () => {
    const paragraph = 'A useful article paragraph with some factual information. '.repeat(12)
    const result = await importArticle(allowed, {
      resolve: async () => publicAddress,
      request: async () => ({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: Buffer.from(`<html><head><title>Example article</title></head><body><article><h1>Example article</h1><p>${paragraph}</p></article></body></html>`),
      }),
    })
    assert.equal(result.title, 'Example article')
    assert.ok(result.content.includes('useful article paragraph'))
    assert.equal(result.sourceUrl, allowed.url)
  })

  it('rejects non-articles, invalid encodings, oversized responses and HTTP failures', async () => {
    for (const response of [
      { status: 403, body: Buffer.alloc(0) },
      { status: 200, contentType: 'application/pdf', body: Buffer.from('text') },
      { status: 200, contentType: 'text/plain; charset=iso-8859-1', body: Buffer.from('text') },
      { status: 200, contentType: 'text/plain', contentEncoding: 'gzip', body: Buffer.from('text') },
      { status: 200, contentType: 'text/plain', body: Buffer.from([255]) },
      { status: 200, contentType: 'text/plain', body: Buffer.alloc(30_000_001) },
      { status: 200, contentType: 'text/html', body: Buffer.from('<html><body></body></html>') },
      { status: 200, contentType: 'text/html', body: Buffer.from('<p>'.repeat(50_001)) },
    ]) {
      await assert.rejects(importArticle(allowed, { resolve: async () => publicAddress, request: async () => response }))
    }
  })

  it('limits redirects and accepts UTF-8 plain text', async () => {
    let requests = 0
    await assert.rejects(importArticle(allowed, {
      resolve: async () => publicAddress,
      request: async () => { requests++; return { status: 302, location: '/next', body: Buffer.alloc(0) } },
    }), /too many redirects/)
    assert.equal(requests, 4)
    const result = await importArticle(allowed, {
      resolve: async () => publicAddress,
      request: async () => ({ status: 200, contentType: 'text/plain', body: Buffer.from('Text to review.') }),
    })
    assert.equal(result.content, 'Text to review.')
  })

  it('previews complete valid JSON as text and rejects invalid or oversized JSON', async () => {
    const body = '{\n  "title": "Example",\n  "content": ["First", "Second"]\n}'
    for (const contentType of ['application/json; charset=utf-8', 'application/ld+json']) {
      const result = await importArticle(allowed, {
        resolve: async () => publicAddress,
        request: async () => ({ status: 200, contentType, body: Buffer.from(body) }),
      })
      assert.deepEqual(result, { title: 'example.com', content: body, sourceUrl: allowed.url })
    }
    for (const [input, expected] of [
      ['{"broken":', /invalid JSON/],
      [JSON.stringify({ content: 'a'.repeat(100_000) }), /ingestion size limit/],
    ] as const) {
      await assert.rejects(importArticle(allowed, {
        resolve: async () => publicAddress,
        request: async () => ({ status: 200, contentType: 'application/json', body: Buffer.from(input) }),
      }), expected)
    }
    await assert.rejects(importArticle(allowed, {
      resolve: async () => publicAddress,
      request: async () => ({ status: 200, contentType: 'application/json; charset=iso-8859-1', body: Buffer.from(body) }),
    }), /Only UTF-8/)
  })

  it('accepts a response over the old limit when the extracted article fits', async () => {
    const result = await importArticle(allowed, {
      resolve: async () => publicAddress,
      request: async () => ({
        status: 200,
        contentType: 'text/plain',
        body: Buffer.concat([Buffer.alloc(2_000_001, ' '), Buffer.from('Text to review.')]),
      }),
    })
    assert.equal(result.content, 'Text to review.')
  })

  it('pins the connection and rejects oversized and incomplete streamed responses', async () => {
    const server = createServer((request, response) => {
      if (request.url === '/large') {
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.write(Buffer.alloc(30_000_001))
        response.end()
      } else if (request.url === '/limit') {
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.write(Buffer.alloc(30_000_000))
        response.end()
      } else if (request.url === '/declared-large') {
        response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '30000001' })
        response.end()
      } else if (request.url === '/incomplete') {
        response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' })
        response.write('short')
        response.socket?.destroy()
      } else if (request.url === '/slow') {
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.write('partial')
      } else {
        assert.match(request.headers.accept ?? '', /application\/json/)
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end('Pinned.')
      }
    })
    server.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', resolve))
    const port = (server.address() as AddressInfo).port
    const address = { address: '127.0.0.1', family: 4 as const }
    try {
      const request = (path: string) => requestPage(new URL(`http://example.invalid:${port}${path}`), address, AbortSignal.timeout(5000))
      assert.equal((await request('/')).body.toString(), 'Pinned.')
      assert.equal((await request('/limit')).body.length, 30_000_000)
      await assert.rejects(request('/large'), /too large/)
      await assert.rejects(request('/declared-large'), /too large/)
      await assert.rejects(request('/incomplete'))
      await assert.rejects(requestPage(new URL(`http://example.invalid:${port}/slow`), address, AbortSignal.timeout(100)))
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })
})
