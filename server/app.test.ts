import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { createFAQApp } from './app.ts'
import { loadConfig, setConfig } from './config.ts'
import type { FAQAnswerProvider, FAQMessage } from './faqProvider.ts'
import { HostedProviderError } from './hostedProvider.ts'
import type { ProviderEntry } from './providers.ts'

describe('FAQ API', () => {
  let server: Server
  let baseUrl: string
  let providerAvailable = true
  let providerError = false
  let healthAvailable = true
  const calls: Array<{ question: string; history?: FAQMessage[] }> = []
  const hostedCalls: string[] = []
  const storedModelBaseSlugs: string[] = []
  const resolvedAskBaseSlugs: string[] = []
  const retrievedBaseIds: Array<number | undefined> = []
  const retrievedLimits: Array<number | undefined> = []
  let providers: ProviderEntry[]

  const provider: FAQAnswerProvider = {
    async generateAnswer(question, history) {
      calls.push({ question, history })
      if (providerError) {
        throw new Error('test provider failure')
      }
      return 'A test answer.'
    },
  }

  before(async () => {
    const hostedProvider = (id: string): FAQAnswerProvider => ({
      async generateAnswer() {
        hostedCalls.push(id)
        if (providerError) {
          throw new HostedProviderError(
            'Provider rate limit reached. Please try again later.',
            429,
          )
        }
        return `${id} answer`
      },
    })
    providers = [
      {
        id: 'ollama',
        name: 'Ollama',
        model: 'test-model',
        local: true,
        provider,
      },
      {
        id: 'groq',
        name: 'Groq',
        model: 'groq-model',
        local: false,
        provider: hostedProvider('groq'),
      },
      {
        id: 'openrouter',
        name: 'OpenRouter',
        model: 'free-model',
        local: false,
        provider: hostedProvider('openrouter'),
      },
      {
        id: 'gemini',
        name: 'Gemini',
        model: 'gemini-model',
        local: false,
        provider: hostedProvider('gemini'),
      },
    ]
    const scopedRetriever = {
      async retrieve(_question: string, options?: { baseId?: number; limits?: { maxDocuments: number } }) {
        retrievedBaseIds.push(options?.baseId)
        retrievedLimits.push(options?.limits?.maxDocuments)
        return { status: 'no_relevant_sources' as const, matches: [], scanned: { chunks: 0, total: 0, bytes: 0 } }
      },
    }
    const app = createFAQApp({
      provider,
      providerName: 'test',
      model: 'test-model',
      providers,
      retriever: scopedRetriever,
      async getStoredEmbeddingModel(baseSlug) {
        storedModelBaseSlugs.push(baseSlug)
        return null
      },
      async resolveAskMeBase(baseSlug) {
        resolvedAskBaseSlugs.push(baseSlug)
        return { id: baseSlug === 'legal' ? 2 : 1 }
      },
      async checkHealth() {
        if (!healthAvailable) {
          throw new Error('test health failure')
        }
        return providerAvailable
      },
    })

    server = app.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', resolve))
    const address = server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${address.port}`
  })

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  })

  it('reports provider health and model', async () => {
    const response = await fetch(`${baseUrl}/api/health`)

    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      status: 'ok',
      provider: 'test',
      model: 'test-model',
    })
  })

  it('reports unavailable health when the provider is unavailable or errors', async () => {
    providerAvailable = false
    let response = await fetch(`${baseUrl}/api/health`)
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), {
      status: 'unavailable',
      provider: 'test',
      model: 'test-model',
    })

    providerAvailable = true
    healthAvailable = false
    response = await fetch(`${baseUrl}/api/health`)
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), {
      status: 'unavailable',
      provider: 'test',
      model: 'test-model',
    })
    healthAvailable = true
  })

  it('rejects missing and oversized questions before calling the provider', async () => {
    const startingCallCount = calls.length
    const missingResponse = await fetch(`${baseUrl}/api/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '  ' }),
    })
    assert.equal(missingResponse.status, 400)
    assert.deepEqual(await missingResponse.json(), {
      error: 'Question is required.',
    })

    const oversizedResponse = await fetch(`${baseUrl}/api/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'q'.repeat(501) }),
    })
    assert.equal(oversizedResponse.status, 400)
    assert.deepEqual(await oversizedResponse.json(), {
      error: 'Question must be 500 characters or fewer.',
    })
    assert.equal(calls.length, startingCallCount)
  })

  it('rejects malformed or oversized conversation history', async () => {
    const invalidHistories: unknown[] = [
      [{ role: 'system', content: 'not allowed' }],
      [{ role: 'user', content: 'q'.repeat(4_001) }],
      Array.from({ length: 11 }, () => ({ role: 'user', content: 'question' })),
    ]

    for (const history of invalidHistories) {
      const response = await fetch(`${baseUrl}/api/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'A question', history }),
      })
      assert.equal(response.status, 400)
      assert.deepEqual(await response.json(), {
        error: 'History contains an invalid message.',
      })
    }
  })

  it('returns JSON errors for malformed and oversized request bodies', async () => {
    for (const [body, status, error] of [
      ['{', 400, 'Invalid JSON body.'],
      [JSON.stringify({ question: 'a'.repeat(262_144) }), 413, 'Request body is too large.'],
    ] as const) {
      const response = await fetch(`${baseUrl}/api/answer`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      })
      assert.equal(response.status, status)
      assert.match(response.headers.get('content-type') ?? '', /application\/json/)
      assert.deepEqual(await response.json(), { error })
    }
  })

  it('accepts a valid conversation whose JSON encoding exceeds the old body limit', async () => {
    const history = Array.from({ length: 10 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: '\\'.repeat(4_000),
    }))
    const response = await fetch(`${baseUrl}/api/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Test', history }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { answer: 'A test answer.' })
  })

  it('passes validated question and conversation context to the provider', async () => {
    const history: FAQMessage[] = [
      { role: 'user', content: 'Name a planet.' },
      { role: 'assistant', content: 'Mars.' },
    ]
    const response = await fetch(`${baseUrl}/api/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '  What about another?  ', history }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { answer: 'A test answer.' })
    assert.deepEqual(calls.at(-1), {
      question: 'What about another?',
      history,
    })
  })

  it('scopes capabilities identity and answer retrieval to the configured ask-me base', async () => {
    setConfig(loadConfig({ ASK_ME_RAG_BASE_SLUG: 'legal' }))
    try {
      const capabilities = await fetch(`${baseUrl}/api/capabilities`)
      assert.equal(capabilities.status, 200)
      assert.deepEqual(storedModelBaseSlugs, ['legal'])

      const answer = await fetch(`${baseUrl}/api/answer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hypori-Request': '1',
          Origin: baseUrl,
        },
        body: JSON.stringify({ question: 'Legal question', useKnowledge: true }),
      })
      assert.equal(answer.status, 200)
      assert.deepEqual(await answer.json(), {
        answer: 'I could not find relevant information in the RAG knowledge base for this question.',
        status: 'insufficient',
        sources: [],
      })
      assert.deepEqual(storedModelBaseSlugs, ['legal', 'legal'])
      assert.deepEqual(resolvedAskBaseSlugs, ['legal'])
      assert.deepEqual(retrievedBaseIds, [2])
      assert.deepEqual(retrievedLimits, [200])
    } finally {
      setConfig(undefined)
    }
  })

  it('serves configured answer limits even when conversation history is disabled', async () => {
    setConfig(loadConfig({
      RAG_MAX_QUESTION_CHARS: '240',
      ANSWER_MAX_HISTORY_MESSAGES: '0',
      ANSWER_MAX_HISTORY_MESSAGE_CHARS: '800',
    }))
    try {
      const response = await fetch(`${baseUrl}/api/capabilities`)
      assert.equal(response.status, 200)
      assert.deepEqual((await response.json()).answerLimits, {
        maxQuestionChars: 240, maxHistoryMessages: 0, maxHistoryMessageChars: 800,
      })
    } finally { setConfig(undefined) }
  })

  it('lists safe provider metadata and dispatches explicitly selected providers', async () => {
    const metadata = await fetch(`${baseUrl}/api/providers`)
    assert.deepEqual(await metadata.json(), {
      providers: [
        {
          id: 'ollama',
          name: 'Ollama',
          model: 'test-model',
          local: true,
          configured: true,
        },
        {
          id: 'groq',
          name: 'Groq',
          model: 'groq-model',
          local: false,
          configured: true,
        },
        {
          id: 'openrouter',
          name: 'OpenRouter',
          model: 'free-model',
          local: false,
          configured: true,
        },
        {
          id: 'gemini',
          name: 'Gemini',
          model: 'gemini-model',
          local: false,
          configured: true,
        },
      ],
    })
    for (const id of ['groq', 'openrouter', 'gemini']) {
      const response = await fetch(`${baseUrl}/api/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'A question', provider: id }),
      })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { answer: `${id} answer` })
    }
    assert.deepEqual(hostedCalls, ['groq', 'openrouter', 'gemini'])
  })

  it('rejects unknown and unconfigured providers without calling one', async () => {
    const gemini = providers.find((entry) => entry.id === 'gemini')
    assert.ok(gemini)
    const previousProvider = gemini.provider
    gemini.provider = null
    const startingCallCount = hostedCalls.length
    try {
      for (const id of ['unknown', null, { id: 'groq' }, 'gemini']) {
        const response = await fetch(`${baseUrl}/api/answer`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question: 'A question', provider: id }),
        })
        assert.equal(response.status, id === 'gemini' ? 503 : 400)
      }
      assert.equal(hostedCalls.length, startingCallCount)
    } finally {
      gemini.provider = previousProvider
    }
  })

  it('returns a safe, actionable hosted provider error', async (context) => {
    providerError = true
    context.mock.method(console, 'error', () => {})
    try {
      const response = await fetch(`${baseUrl}/api/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'A question', provider: 'groq' }),
      })
      assert.equal(response.status, 429)
      assert.deepEqual(await response.json(), {
        error: 'Provider rate limit reached. Please try again later.',
      })
    } finally {
      providerError = false
    }
  })

  it('returns a sanitized error when the provider fails', async (context) => {
    providerError = true
    context.mock.method(console, 'error', () => {})

    const response = await fetch(`${baseUrl}/api/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'A question' }),
    })

    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), {
      error: 'The answer service is unavailable. Please try again.',
    })
    providerError = false
  })
})
