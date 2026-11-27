import express, { type Request, type Response } from 'express'
import type { FAQAnswerProvider, FAQMessage } from './faqProvider.ts'

interface FAQAppOptions {
  provider: FAQAnswerProvider
  providerName: string
  model: string
  checkHealth: () => Promise<boolean>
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

export function createFAQApp({ provider, providerName, model, checkHealth }: FAQAppOptions) {
  const app = express()

  app.use(express.json({ limit: '64kb' }))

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

    try {
      const answer = await provider.generateAnswer(question.trim(), history)
      response.json({ answer })
    } catch (error) {
      console.error(
        'Unable to generate FAQ answer:',
        error instanceof Error ? error.message : error,
      )
      response.status(503).json({
        error: 'The answer service is unavailable. Please try again.',
      })
    }
  })

  return app
}
