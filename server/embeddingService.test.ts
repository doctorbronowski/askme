import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  configuredEmbeddingProvider, cosineSimilarity, EMBEDDING_DIMENSIONS, getEmbedding, getEmbeddingModelIdentity,
} from './embeddingService.ts'

describe('embedding service', () => {
  it('validates the configured provider and preserves automatic selection when unset', () => {
    assert.equal(configuredEmbeddingProvider({ KNOWLEDGE_EMBEDDING_PROVIDER: 'ollama' }), 'ollama')
    assert.equal(configuredEmbeddingProvider({ KNOWLEDGE_EMBEDDING_PROVIDER: 'gemini' }), 'gemini')
    assert.equal(configuredEmbeddingProvider({ GEMINI_API_KEY: 'test-key' }), 'gemini')
    assert.equal(configuredEmbeddingProvider({}), 'ollama')
    assert.throws(
      () => configuredEmbeddingProvider({ KNOWLEDGE_EMBEDDING_PROVIDER: 'invalid' }),
      /KNOWLEDGE_EMBEDDING_PROVIDER/,
    )
  })

  it('sends document and query prefixes without truncation and returns validated vectors', async () => {
    const original = globalThis.fetch
    const calls: unknown[] = []
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), 'http://ollama.test/api/embed')
      calls.push(JSON.parse(String(init?.body)))
      return Response.json({ embeddings: [Array(EMBEDDING_DIMENSIONS).fill(0.25)] })
    }
    try {
      for (const type of ['document', 'query'] as const) {
        const embedding = await getEmbedding('hello', type, { baseUrl: 'http://ollama.test/' })
        assert.equal(embedding.length, 768)
      }
      assert.deepEqual(calls, [
        { model: 'nomic-embed-text', input: 'search_document: hello', truncate: false },
        { model: 'nomic-embed-text', input: 'search_query: hello', truncate: false },
      ])
    } finally {
      globalThis.fetch = original
    }
  })

  it('rejects invalid input, errors and invalid embedding shapes', async () => {
    const original = globalThis.fetch
    try {
      await assert.rejects(getEmbedding('  '), /must not be empty/)
      globalThis.fetch = async () => new Response(null, { status: 404 })
      await assert.rejects(getEmbedding('text'), /HTTP 404/)
      globalThis.fetch = async () => new Response('bad json')
      await assert.rejects(getEmbedding('text'), /invalid embedding JSON/)
      for (const embeddings of [[], [Array(767).fill(0)], [Array(768).fill('1')], [Array(768).fill(0), []]]) {
        globalThis.fetch = async () => Response.json({ embeddings })
        await assert.rejects(getEmbedding('text'), /invalid/)
      }
      const bad = Array(768).fill(0)
      bad[3] = Infinity
      globalThis.fetch = async () => Response.json({ embeddings: [bad] })
      await assert.rejects(getEmbedding('text'), /invalid/)
    } finally {
      globalThis.fetch = original
    }
  })

  it('times out a stalled embedding request', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    try {
      await assert.rejects(getEmbedding('text', 'query', { timeoutMs: 5 }), /timed out/)
    } finally {
      globalThis.fetch = original
    }
  })

  it('computes cosine similarity and rejects incompatible or invalid vectors', () => {
    assert.equal(cosineSimilarity([1, 0], [1, 0]), 1)
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0)
    assert.equal(cosineSimilarity([0, 0], [1, 0]), 0)
    assert.ok(Math.abs(cosineSimilarity([1e308, 1e308], [1e308, 1e308]) - 1) < 1e-12)
    assert.equal(cosineSimilarity([1e-308, 0], [1e-308, 0]), 1)
    assert.throws(() => cosineSimilarity([1], [1, 2]), /dimensions/)
    assert.throws(() => cosineSimilarity([], []), /dimensions/)
    assert.throws(() => cosineSimilarity([Infinity], [1]), /finite/)
  })

  it('identifies the exact installed embedding model and rejects missing metadata', async () => {
    const original = globalThis.fetch
    try {
      globalThis.fetch = async (input) => {
        assert.equal(String(input), 'http://ollama.test/api/tags')
        return Response.json({ models: [{ name: 'nomic-embed-text:latest', digest: 'A'.repeat(64) }] })
      }
      assert.equal(await getEmbeddingModelIdentity({ baseUrl: 'http://ollama.test/' }), `nomic-embed-text@${'a'.repeat(64)}`)
      for (const body of [{ models: [] }, { models: [{ name: 'nomic-embed-text:latest', digest: 'bad' }] }, {}]) {
        globalThis.fetch = async () => Response.json(body)
        await assert.rejects(getEmbeddingModelIdentity(), /invalid model metadata|digest is unavailable/)
      }
      globalThis.fetch = async () => new Response(null, { status: 503 })
      await assert.rejects(getEmbeddingModelIdentity(), /HTTP 503/)
    } finally {
      globalThis.fetch = original
    }
  })
})
