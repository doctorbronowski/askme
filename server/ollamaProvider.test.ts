import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { FAQMessage } from './faqProvider.ts'
import { OllamaProvider } from './ollamaProvider.ts'

describe('OllamaProvider', () => {
  it('sends the model and conversation context and returns the answer', async () => {
    const originalFetch = globalThis.fetch
    let requestBody: unknown
    globalThis.fetch = async (_input, init) => {
      requestBody = JSON.parse(String(init?.body))
      return Response.json({ message: { content: '  Mars is a planet.  ' } })
    }

    try {
      const history: FAQMessage[] = [
        { role: 'user', content: 'Name a planet.' },
        { role: 'assistant', content: 'Mars.' },
      ]
      const provider = new OllamaProvider('http://ollama.test', 'demo-model', 100)
      const answer = await provider.generateAnswer('Why?', history)

      assert.equal(answer, 'Mars is a planet.')
      assert.deepEqual(requestBody, {
        model: 'demo-model',
        stream: false,
        messages: [
          {
            role: 'system',
            content:
              'You answer questions clearly and concisely. If you are unsure, say so. Do not claim to access information that is not available.',
          },
          ...history,
          { role: 'user', content: 'Why?' },
        ],
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('reports provider failures and empty responses', async () => {
    const originalFetch = globalThis.fetch
    const provider = new OllamaProvider('http://ollama.test', 'demo-model', 100)

    try {
      globalThis.fetch = async () => new Response(null, { status: 500 })
      await assert.rejects(provider.generateAnswer('Why?'), /Ollama returned HTTP 500/)

      globalThis.fetch = async () => Response.json({ message: { content: '  ' } })
      await assert.rejects(provider.generateAnswer('Why?'), /Ollama returned an empty answer/)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('aborts requests that exceed the configured timeout', async () => {
    const originalFetch = globalThis.fetch
    const provider = new OllamaProvider('http://ollama.test', 'demo-model', 5)
    const delayedFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted', 'AbortError'))
        })
      })
    globalThis.fetch = delayedFetch

    try {
      await assert.rejects(provider.generateAnswer('Why?'), { name: 'AbortError' })
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
