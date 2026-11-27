import express, { type Request, type Response } from 'express'
import type { FAQAnswerProvider, FAQMessage } from './faqProvider.ts'
import { HostedProviderError } from './hostedProvider.ts'
import type { ProviderEntry } from './providers.ts'

interface FAQAppOptions {
  provider: FAQAnswerProvider
  providerName: string
  model: string
  checkHealth: () => Promise<boolean>
  providers?: ProviderEntry[]
}

function isFAQMessageArray(value: unknown): value is FAQMessage[] {
  return (
    Array.isArray(value) &&
    value.length <= 10 &&
    value.every(
      (message: unknown) =>
        typeof message === 'object' &&
        message !== null &&
        'role' in message &&
        ['user', 'assistant'].includes(String(message.role)) &&
        'content' in message &&
        typeof message.content === 'string' &&
        message.content.length <= 4_000,
    )
  )
}

export function createFAQApp({ provider, providerName, model, checkHealth, providers }: FAQAppOptions) {
  const app = express()
  const registry: ProviderEntry[] = providers ?? [
    { id: 'ollama', name: 'Ollama', model, local: true, provider },
  ]

  app.use(express.json({ limit: '64kb' }))

  app.get('/api/providers', (_request: Request, response: Response) => {
    response.json({
      providers: registry.map(({ id, name, model: providerModel, local, provider: adapter }) => ({
        id,
        name,
        model: providerModel,
        configured: adapter !== null,
        local,
      })),
    })
  })

  app.get('/api/health', async (_request: Request, response: Response) => {
    try {
      const available = await checkHealth()
      response.status(available ? 200 : 503).json({
        status: available ? 'ok' : 'unavailable',
        provider: providerName,
        model,
      })
    } catch {
      response.status(503).json({
        status: 'unavailable',
        provider: providerName,
        model,
      })
    }
  })

  app.post('/api/answer', async (request: Request, response: Response) => {
    const question = request.body?.question
    const history: unknown = request.body?.history
    const requestedProvider: unknown =
      request.body?.provider === undefined ? 'ollama' : request.body.provider

    if (typeof question !== 'string' || question.trim().length === 0) {
      response.status(400).json({
        error: 'Question is required.',
      })
      return
    }

    if (question.trim().length > 500) {
      response.status(400).json({
        error: 'Question must be 500 characters or fewer.',
      })
      return
    }

    if (history !== undefined && !isFAQMessageArray(history)) {
      response.status(400).json({
        error: 'History contains an invalid message.',
      })
      return
    }

    const selected = registry.find((entry) => entry.id === requestedProvider)
    if (!selected) {
      response.status(400).json({ error: 'Unknown answer provider.' })
      return
    }

    if (!selected.provider) {
      response.status(503).json({
        error: `${selected.name} is not configured for free-tier use. Check server settings.`,
      })
      return
    }

    try {
      const answer = await selected.provider.generateAnswer(question.trim(), history)
      response.json({ answer })
    } catch (error) {
      console.error(`Unable to generate FAQ answer with ${selected.id}.`)
      response.status(error instanceof HostedProviderError ? error.status : 503).json({
        error:
          error instanceof HostedProviderError
            ? error.message
            : 'The answer service is unavailable. Please try again.',
      })
    }
  })

  return app
}
