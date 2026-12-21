import assert from 'node:assert/strict'
import express, { type Request } from 'express'
import { readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, it } from 'node:test'
import { createFAQApp } from './app.ts'
import { loadConfig, setConfig } from './config.ts'
import type { FAQAnswerProvider } from './faqProvider.ts'
import { HostedProviderError } from './hostedProvider.ts'
import { createLegalRouter } from './legalRouter.ts'
import { createLegalStore } from './legal/legalStore.ts'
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
  options: {
    unlocked?: boolean
    provider?: ProviderEntry
    text?: string
    router?: Omit<Parameters<typeof createLegalRouter>[0], 'providers' | 'parsePdf'>
  } = {},
  run: (url: string) => Promise<void>,
) {
  setConfig(loadConfig(env))
  const app = express()
  app.use((request: Request, _response, next) => {
    request.knowledgeUnlocked = options.unlocked ?? false
    next()
  })
  app.use('/api/legal', createLegalRouter({
    providers: [options.provider ?? provider],
    parsePdf: async () => [{ page: 1, text: options.text ?? 'No citations in this test file.' }],
    async retrieveOccurrence() {
      throw new Error('Empty citation extraction must not retrieve.')
    },
    async lookupCitations() {
      return new Map()
    },
    ...options.router,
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
  const opinions = [
    { id: 31, title: 'Miranda opinion' }, { id: 32, title: 'Brown opinion' }, { id: 33, title: 'Other opinion' },
  ]
  function opinionOptions(): Omit<Parameters<typeof createLegalRouter>[0], 'providers' | 'parsePdf'> {
    return {
      async resolveBase(slug) {
        return { id: 2, slug, name: 'Legal', limits: loadConfig({}).kb.limitsFor('legal') }
      },
      store: {
        ...createLegalStore(),
        async listOpinions(baseId) { assert.equal(baseId, 2); return opinions },
        async listDocumentIds(baseId) { assert.equal(baseId, 2); return opinions.map(opinion => opinion.id) },
        async getCorpusCounts(baseId) {
          assert.equal(baseId, 2)
          return { documentCount: 3, chunkCount: 30, caseCount: 3 }
        },
      },
      async getCourtListenerCapabilities() {
        return {
          configured: true, requests: { minute: 0, hour: 0, day: 0 },
          remainingRequests: { minute: 5, hour: 50, day: 500 }, citationsRemainingThisMinute: 100,
        }
      },
    }
  }

  it('verifies citations without a provider, opinion retrieval or opinion selection', async () => {
    let lookups = 0
    const router = opinionOptions()
    const record = {
      id: 1, caseName: 'Miranda v. Arizona', decisionDate: '1966-06-13',
      court: 'Supreme Court of the United States', sourceUrl: 'https://example.com', courtlistenerClusterId: null,
    }
    await withLegalServer({ LEGAL_UPLOAD_MODE: 'authenticated' }, {
      unlocked: true, text: 'Miranda v. Arizona, 384 U.S. 436 (1966).',
      provider: { ...provider, provider: null },
      router: {
        ...router,
        store: {
          ...router.store,
          ...createLegalStore(),
          async findCaseByCitation() { return record },
          async listCaseAliases() { return [] },
          async listDocumentsForCase() { throw new Error('Must not retrieve opinion documents.') },
        },
        async retrieveOccurrence() { throw new Error('Must not retrieve passages.') },
        async lookupCitations(citations) {
          lookups++
          assert.deepEqual(citations, ['384 U.S. 436'])
          return new Map([['384 U.S. 436', { citation: '384 U.S. 436', status: 'match', cases: [{
            id: 1, caseName: record.caseName, caseNameFull: null, decisionDate: record.decisionDate,
            url: null, citations: ['384 U.S. 436'],
          }] }]])
        },
      },
    }, async url => {
      const capabilities = await fetch(`${url}/citation-capabilities`, { headers: { 'x-askme-request': '1' } })
      assert.equal(capabilities.status, 200)
      const result = await fetch(`${url}/verify-citations`, {
        method: 'POST', headers: { 'x-askme-request': '1' }, body: form(Buffer.from('%PDF- test'), {}),
      })
      assert.equal(result.status, 200)
      const body = await result.json() as { occurrences: Array<{ status: string }> }
      assert.equal(body.occurrences[0].status, 'match')
    })
    assert.equal(lookups, 1)
  })

  it('enforces the existing upload authorization and request guard for citation verification', async () => {
    await withLegalServer({ LEGAL_UPLOAD_MODE: 'authenticated' }, {}, async url => {
      const noHeader = await fetch(`${url}/verify-citations`, { method: 'POST', body: form(Buffer.from('%PDF- test'), {}) })
      assert.equal(noHeader.status, 403)
      const wrongHeader = await fetch(`${url}/verify-citations`, {
        method: 'POST', headers: { 'x-askme-request': 'wrong' }, body: form(Buffer.from('%PDF- test'), {}),
      })
      assert.equal(wrongHeader.status, 403)
      const locked = await fetch(`${url}/verify-citations`, {
        method: 'POST', headers: { 'x-askme-request': '1' }, body: form(Buffer.from('%PDF- test'), {}),
      })
      assert.equal(locked.status, 401)
    })
    await withLegalServer({}, {}, async url => {
      const wrongSample = await fetch(`${url}/verify-citations`, {
        method: 'POST', headers: { 'x-askme-request': '1' }, body: form(Buffer.from('%PDF- test'), {}),
      })
      assert.equal(wrongSample.status, 403)
    })
  })

  it('allows public citation verification without unlocking while keeping the legacy analysis API sample-only', async () => {
    await withLegalServer({ LEGAL_UPLOAD_MODE: 'public', LEGAL_UPLOAD_MAX_BYTES: '1024' }, {}, async url => {
      const headers = { 'x-askme-request': '1' }
      const capabilities = await fetch(`${url}/citation-capabilities`, { headers })
      assert.equal((await capabilities.json() as { uploadMode: string }).uploadMode, 'public')
      const custom = Buffer.from('%PDF- custom brief')
      const verified = await fetch(`${url}/verify-citations`, {
        method: 'POST', headers, body: form(custom, {}),
      })
      assert.equal(verified.status, 200)
      const legacy = await fetch(`${url}/analyze`, {
        method: 'POST', headers, body: form(custom),
      })
      assert.equal(legacy.status, 403)
      const missingGuard = await fetch(`${url}/verify-citations`, { method: 'POST', body: form(custom, {}) })
      assert.equal(missingGuard.status, 403)
      const invalid = await fetch(`${url}/verify-citations`, {
        method: 'POST', headers, body: form(Buffer.from('not a PDF'), {}),
      })
      assert.equal(invalid.status, 400)
      const tooLarge = await fetch(`${url}/verify-citations`, {
        method: 'POST', headers, body: form(Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(1100)]), {}),
      })
      assert.equal(tooLarge.status, 413)
    })
  })

  it('includes the legal-base opinion catalog and selection limit in capabilities', async () => {
    await withLegalServer({}, { router: opinionOptions() }, async url => {
      const result = await fetch(`${url}/capabilities`, { headers: { 'x-askme-request': '1' } })
      assert.equal(result.status, 200)
      const body = await result.json() as { opinions: typeof opinions; limits: { maxSelectedOpinions: number } }
      assert.deepEqual(body.opinions, opinions)
      assert.equal(body.limits.maxSelectedOpinions, 2)
    })
  })

  it('rejects missing, malformed, excessive, duplicate and non-legal opinion selections', async () => {
    for (const mode of ['rag', 'verified']) {
      await withLegalServer({ LEGAL_UPLOAD_MODE: 'authenticated', LEGAL_RATE_LIMIT: '100' },
        { unlocked: true, router: opinionOptions(), text: '384 U.S. 436.' },
        async url => {
          for (const raw of [undefined, 'not JSON', '[]', '[31,32,33]', '[31,31]', '[0]', '["31"]', '[900]']) {
            const fields: Record<string, string> = { mode, provider: 'ollama' }
            if (raw !== undefined) fields.opinionIds = raw
            const result = await fetch(`${url}/analyze`, {
              method: 'POST', headers: { 'x-askme-request': '1' },
              body: form(Buffer.from('%PDF- test'), fields),
            })
            assert.equal(result.status, 400, `${mode}: ${raw}`)
          }
        })
    }
  })

  it('passes selected opinions to retrieval and leaves unselected claim judgments unavailable in both modes', async () => {
    for (const mode of ['rag', 'verified'] as const) {
      let modelCalls = 0
      let lookupCalls = 0
      const selectedProvider: ProviderEntry = {
        ...provider,
        provider: { async generateAnswer() {
          modelCalls++
          return JSON.stringify({ assessments: [{
            id: 'p1-1', status: 'unclear', explanation: 'Selected opinion assessment.', evidence: [],
          }] })
        } },
      }
      await withLegalServer({ LEGAL_UPLOAD_MODE: 'authenticated' }, {
        unlocked: true, provider: selectedProvider,
        text: 'Miranda v. Arizona, 384 U.S. 436 (1966). Brown v. Board of Education, 347 U.S. 483 (1954).',
        router: {
          ...opinionOptions(),
          async retrieveOccurrence(entry, _signal, ids) {
            assert.deepEqual(ids, [31, 33])
            const included = entry.id === 'p1-1'
            return {
              caseRecord: {
                id: 8, caseName: entry.caseName ?? 'Case', court: 'Supreme Court of the United States',
                decisionDate: `${entry.year}-01-01`, sourceUrl: 'https://example.com/opinion', courtlistenerClusterId: null,
              },
              aliases: [], status: included ? 'ok' : 'not_selected',
              scanned: { chunks: included ? 1 : 0, total: included ? 1 : 0, bytes: 0 },
              passages: included ? [{
                id: 'Ep1-1-1', documentId: 31, chunkId: 1, title: 'Miranda opinion',
                sourceUrl: null, publishedAt: null, excerpt: 'Original opinion passage.',
                truncated: false, opinionType: 'majority', sourceLocator: null, score: 1,
              }] : [],
            }
          },
          async lookupCitations(citations) {
            lookupCalls++
            assert.deepEqual(citations, ['384 U.S. 436', '347 U.S. 483'])
            return new Map(citations.map(citation => [citation, { citation, status: 'not_found', cases: [] }]))
          },
        },
      }, async url => {
        const result = await fetch(`${url}/analyze`, {
          method: 'POST', headers: { 'x-askme-request': '1' },
          body: form(Buffer.from('%PDF- test'), { mode, provider: 'ollama', opinionIds: '[31,33]' }),
        })
        assert.equal(result.status, 200)
        const body = await result.json() as {
          occurrences: Array<{
            claimStatus: string; retrievalStatus: string; assessmentError: string | null; evidence: unknown[]
            courtListener: { citation: string; status: string } | null
          }>
        }
        assert.equal(body.occurrences[0].claimStatus, 'unclear')
        assert.equal(body.occurrences[1].retrievalStatus, 'not_selected')
        assert.equal(body.occurrences[1].claimStatus, 'unavailable')
        assert.equal(body.occurrences[1].assessmentError, null)
        assert.deepEqual(body.occurrences[1].evidence, [])
        if (mode === 'verified') {
          assert.equal(body.occurrences[1].courtListener?.citation, '347 U.S. 483')
          assert.equal(body.occurrences[1].courtListener?.status, 'not_found')
        } else assert.equal(body.occurrences[1].courtListener, null)
      })
      assert.equal(modelCalls, 1)
      assert.equal(lookupCalls, mode === 'verified' ? 1 : 0)
    }
  })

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
        headers: { 'x-askme-request': '1' },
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
        headers: { 'x-askme-request': '1' },
        body: form(Buffer.from('not a PDF')),
      })
      assert.equal(invalid.status, 400)

      const wrongMode = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-askme-request': '1' },
        body: form(fakePdf, { mode: 'external', provider: 'ollama' }),
      })
      assert.equal(wrongMode.status, 400)

      const unknownField = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-askme-request': '1' },
        body: form(fakePdf, { mode: 'llm', provider: 'ollama', extra: 'unexpected' }),
      })
      assert.equal(unknownField.status, 400)

      const nonSample = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-askme-request': '1' },
        body: form(fakePdf),
      })
      assert.equal(nonSample.status, 403)
    })
  })

  it('enforces upload-size and request-rate limits before analysis', async () => {
    await withLegalServer({ LEGAL_UPLOAD_MAX_BYTES: '1024' }, {}, async (url) => {
      const response = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-askme-request': '1' },
        body: form(Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(1_100)])),
      })
      assert.equal(response.status, 413)
    })

    await withLegalServer({ LEGAL_RATE_LIMIT: '1' }, {}, async (url) => {
      const first = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-askme-request': '1' },
      })
      assert.equal(first.status, 400)
      const second = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-askme-request': '1' },
      })
      assert.equal(second.status, 429)
    })
  })

  it('requires an unlocked same-origin session when authenticated uploads are enabled', async () => {
    const customPdf = Buffer.from('%PDF- custom brief')
    await withLegalServer({ LEGAL_UPLOAD_MODE: 'authenticated' }, {}, async (url) => {
      const locked = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-askme-request': '1' },
        body: form(customPdf),
      })
      assert.equal(locked.status, 401)
    })

    await withLegalServer({ LEGAL_UPLOAD_MODE: 'authenticated' }, { unlocked: true }, async (url) => {
      const unlocked = await fetch(`${url}/analyze`, {
        method: 'POST',
        headers: { 'x-askme-request': '1' },
        body: form(customPdf),
      })
      assert.equal(unlocked.status, 200)
    })
  })

  it('preserves sanitized hosted-provider errors and their status', async () => {
    for (const error of [
      new HostedProviderError('Provider rate limit reached. Please try again later.', 429),
      new HostedProviderError('Provider rejected the request. Check the model and provider settings.'),
    ]) {
      const hosted: ProviderEntry = {
        id: 'groq', name: 'Groq', model: 'test', local: false,
        provider: { async generateAnswer() { throw error } },
      }
      await withLegalServer({ LEGAL_UPLOAD_MODE: 'authenticated' }, {
        unlocked: true,
        provider: hosted,
        text: 'Marbury v. Madison, 5 U.S. 137 (1803).',
      }, async (url) => {
        const response = await fetch(`${url}/analyze`, {
          method: 'POST',
          headers: { 'x-askme-request': '1' },
          body: form(Buffer.from('%PDF- test'), { mode: 'llm', provider: 'groq' }),
        })
        assert.equal(response.status, error.status)
        assert.deepEqual(await response.json(), { error: error.message })
      })
    }
  })
})
