import assert from 'node:assert/strict'
import express, { type Request } from 'express'
import { readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, it } from 'node:test'
import { createFAQApp } from './app.ts'
import { loadConfig, setConfig } from './config.ts'
import type { FAQAnswerProvider } from './faqProvider.ts'
import { createLegalRouter } from './legalRouter.ts'
import type { ProviderEntry } from './providers.ts'

afterEach(() => setConfig(undefined))

const provider: ProviderEntry = {
  id: 'ollama',
  name: 'Ollama',
  model: 'test',
  local: true,
  provider: { async generateAnswer() { return '{"assessments":[]}' } },
}

async function withLegalServer(
  env: NodeJS.ProcessEnv,
  options: { unlocked?: boolean } = {},
  run: (url: string) => Promise<void>,
) {
  setConfig(loadConfig(env))
  const app = express()
  app.use((request: Request, _response, next) => {
    request.knowledgeUnlocked = options.unlocked ?? false
    next()
  })
  app.use('/api/legal', createLegalRouter({
    providers: [provider],
    parsePdf: async () => [{ page: 1, text: 'No citations in this test file.' }],
    async retrieveOccurrence() {
      throw new Error('Empty citation extraction must not retrieve.')
    },
    async lookupCitations() {
      return new Map()
    },
  }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const address = server.address() as AddressInfo
  try {
    await run(`http://127.0.0.1:${address.port}/api/legal`)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

function form(pdf: Buffer, fields: Record<string, string> = { mode: 'llm', provider: 'ollama' }): FormData {
  const data = new FormData()
  data.append('brief', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), 'brief.pdf')
  for (const [key, value] of Object.entries(fields)) data.append(key, value)
  return data
}

describe('legal API routes', () => {
  it('mounts the legal API only when the feature flag is enabled', async () => {
    const appProvider: FAQAnswerProvider = {
      async generateAnswer() { return 'test' },
    }
    for (const [enabled, expectedStatus] of [[false, 404], [true, 200]] as const) {
      setConfig(loadConfig({ LEGAL_ENABLED: String(enabled) }))
      const legalRouter = express.Router()
      legalRouter.get('/probe', (_request, response) => response.sendStatus(200))
      const app = createFAQApp({
        provider: appProvider,
        providerName: 'test',
        model: 'test',
        checkHealth: async () => true,
        legalRouter,
      })
      const server = app.listen(0, '127.0.0.1')
      await new Promise<void>((resolve) => server.once('listening', resolve))
      const address = server.address() as AddressInfo
      try {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/legal/probe`)
        assert.equal(response.status, expectedStatus)
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      }
    }
  })

  it('accepts only the approved sample by default', async () => {
    const sample = await readFile(new URL('../public/sample_court_brief.pdf', import.meta.url))
    await withLegalServer({}, {}, async (url) => {
      const response = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-hypori-request': '1' },
        body: form(sample),
      })
      assert.equal(response.status, 200)
      const body = await response.json() as { mode: string; occurrences: unknown[] }
      assert.equal(body.mode, 'llm')
      assert.deepEqual(body.occurrences, [])
    })
  })

  it('rejects invalid PDFs, unsupported fields, bad modes and non-sample uploads', async () => {
    const fakePdf = Buffer.from('%PDF- test data')
    await withLegalServer({}, {}, async (url) => {
      const invalid = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-hypori-request': '1' },
        body: form(Buffer.from('not a PDF')),
      })
      assert.equal(invalid.status, 400)

      const wrongMode = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-hypori-request': '1' },
        body: form(fakePdf, { mode: 'external', provider: 'ollama' }),
      })
      assert.equal(wrongMode.status, 400)

      const unknownField = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-hypori-request': '1' },
        body: form(fakePdf, { mode: 'llm', provider: 'ollama', extra: 'unexpected' }),
      })
      assert.equal(unknownField.status, 400)

      const nonSample = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-hypori-request': '1' },
        body: form(fakePdf),
      })
      assert.equal(nonSample.status, 403)
    })
  })

  it('enforces upload-size and request-rate limits before analysis', async () => {
    await withLegalServer({ LEGAL_UPLOAD_MAX_BYTES: '1024' }, {}, async (url) => {
      const response = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-hypori-request': '1' },
        body: form(Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(1_100)])),
      })
      assert.equal(response.status, 413)
    })

    await withLegalServer({ LEGAL_RATE_LIMIT: '1' }, {}, async (url) => {
      const first = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-hypori-request': '1' },
      })
      assert.equal(first.status, 400)
      const second = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-hypori-request': '1' },
      })
      assert.equal(second.status, 429)
    })
  })

  it('requires an unlocked same-origin session when authenticated uploads are enabled', async () => {
    const customPdf = Buffer.from('%PDF- custom brief')
    await withLegalServer({ LEGAL_UPLOAD_MODE: 'authenticated' }, {}, async (url) => {
      const locked = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-hypori-request': '1' },
        body: form(customPdf),
      })
      assert.equal(locked.status, 401)
    })

    await withLegalServer({ LEGAL_UPLOAD_MODE: 'authenticated' }, { unlocked: true }, async (url) => {
      const unlocked = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-hypori-request': '1' },
        body: form(customPdf),
      })
      assert.equal(unlocked.status, 200)
    })
  })
})
