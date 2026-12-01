import path from 'node:path'
import express, { type Request, type Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import type { FAQAnswerProvider, FAQMessage } from './faqProvider.ts'
import { HostedProviderError } from './hostedProvider.ts'
import { createKnowledgeRouter, isLocalRequest, jsonBodyError } from './knowledgeRouter.ts'
import { KnowledgeError } from './knowledgeService.ts'
import { awaitWithAbort } from './knowledgeTimeouts.ts'
import { OllamaKnowledgeTimeoutError } from './ollamaProvider.ts'
import { localOllamaUrl } from './ollamaUrl.ts'
import type { ProviderEntry } from './providers.ts'
import { createRetrievalService } from './retrievalService.ts'

interface FAQAppOptions {
  provider: FAQAnswerProvider
  providerName: string
  model: string
  checkHealth: () => Promise<boolean>
  providers?: ProviderEntry[]
  release?: string
  basePath?: string
  staticDirectory?: string
  trustProxy?: boolean
  answerRateLimit?: { windowMs: number; limit: number }
  retriever?: ReturnType<typeof createRetrievalService>
  knowledgeRequestTimeoutMs?: number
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

export function createFAQApp({
  provider,
  providerName,
  model,
  checkHealth,
  providers,
  release,
  basePath = '',
  staticDirectory,
  trustProxy = false,
  answerRateLimit,
  retriever,
  knowledgeRequestTimeoutMs = 75_000,
}: FAQAppOptions) {
  if (!Number.isSafeInteger(knowledgeRequestTimeoutMs) || knowledgeRequestTimeoutMs <= 0 || knowledgeRequestTimeoutMs > 2_147_483_647) {
    throw new Error('Knowledge request timeout must be a positive integer in milliseconds.')
  }
  const app = express()
  const router = express.Router()
  if (trustProxy) app.set('trust proxy', 1)
  const registry: ProviderEntry[] = providers ?? [
    { id: 'ollama', name: 'Ollama', model, local: true, provider },
  ]

  router.use('/api/knowledge', createKnowledgeRouter())
  router.use('/api/answer', express.json({ limit: '256kb' }), jsonBodyError)
  router.use(express.json({ limit: '64kb' }), jsonBodyError)

  router.get('/api/release', (_request: Request, response: Response) => {
    response.json({ release: release ?? null })
  })

  router.get('/api/providers', (_request: Request, response: Response) => {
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

  router.get('/api/health', async (_request: Request, response: Response) => {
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

  if (answerRateLimit) {
    router.use(
      '/api/answer',
      rateLimit({
        ...answerRateLimit,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many questions. Please wait a moment and try again.' },
      }),
    )
  }

  router.post('/api/answer', async (request: Request, response: Response) => {
    const question = request.body?.question
    const history: unknown = request.body?.history
    const useKnowledge: unknown = request.body?.useKnowledge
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

    if (useKnowledge !== undefined && typeof useKnowledge !== 'boolean') {
      response.status(400).json({ error: 'useKnowledge must be a boolean.' })
      return
    }

    const selected = registry.find((entry) => entry.id === requestedProvider)
    if (!selected) {
      response.status(400).json({ error: 'Unknown answer provider.' })
      return
    }

    if (useKnowledge && (!isLocalRequest(request) || request.get('x-hypori-request') !== '1' || !request.is('application/json'))) {
      response.status(403).json({ error: 'Knowledge requests must originate from this local application.' })
      return
    }

    if (!selected.provider) {
      response.status(503).json({
        error: `${selected.name} is not configured for free-tier use. Check server settings.`,
      })
      return
    }

    if (useKnowledge) {
      let baseUrl: string
      try {
        baseUrl = localOllamaUrl(process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434')
      } catch {
        response.status(503).json({ error: 'Knowledge answers require Ollama on the local loopback interface.' })
        return
      }

      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), knowledgeRequestTimeoutMs)
      try {
        let retrieved: Awaited<ReturnType<ReturnType<typeof createRetrievalService>['retrieve']>>
        try {
          retriever ??= createRetrievalService({ baseUrl })
          retrieved = await awaitWithAbort(retriever.retrieve(question.trim(), controller.signal), controller.signal)
        } catch (error) {
          if (controller.signal.aborted) {
            console.error('Knowledge request timed out during retrieval.')
            response.status(504).json({ error: 'The knowledge request timed out while searching the collection.' })
          } else {
            console.error('Knowledge retrieval failed.')
            response.status(error instanceof KnowledgeError ? error.status : 503).json({
              error: error instanceof KnowledgeError
                ? error.message
                : 'Could not search the knowledge collection. Check MySQL and the local embedding model.',
            })
          }
          return
        }
        if (retrieved.status !== 'ok') {
          response.json({
            answer: retrieved.status === 'empty_collection'
              ? 'The knowledge collection is empty. Add an article before asking with knowledge.'
              : 'I could not find relevant information in the knowledge collection for this question.',
            status: 'insufficient',
            sources: [],
          })
          return
        }
        if (retrieved.matches.length === 0) {
          console.error('Knowledge retrieval returned no sources for an answered result.')
          response.status(503).json({ error: 'Could not search the knowledge collection. Please try again.' })
          return
        }

        const sources = retrieved.matches.map((match, index) => ({
          id: `S${index + 1}`,
          documentId: match.documentId,
          chunkId: match.chunkId,
          title: match.title,
          sourceUrl: match.sourceUrl,
          publishedAt: match.publishedAt,
          excerpt: match.content,
          truncated: match.truncated,
        }))
        try {
          const answer = await awaitWithAbort(selected.provider.generateAnswer(question.trim(), history, {
            sources: sources.map(({ id, excerpt }) => ({ id, text: excerpt })),
          }, { signal: controller.signal }), controller.signal)
          response.json({ answer, status: 'answered', sources })
        } catch (error) {
          if (controller.signal.aborted || error instanceof OllamaKnowledgeTimeoutError) {
            console.error('Knowledge answer generation timed out.')
            response.status(504).json({
              error: selected.local
                ? 'The local knowledge answer timed out. Try a more specific question.'
                : 'The knowledge answer timed out. Try a more specific question.',
            })
          } else if (error instanceof HostedProviderError) {
            console.error(`Knowledge answer generation failed with ${selected.id}.`)
            response.status(error.status).json({ error: error.message })
          } else {
            console.error('Local knowledge answer generation failed.')
            response.status(503).json({ error: 'Could not generate a knowledge answer. Check that local Ollama is running.' })
          }
        }
      } finally {
        clearTimeout(timeout)
      }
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

  if (staticDirectory) {
    router.use(express.static(staticDirectory, { index: false }))
    router.get('/{*path}', (request: Request, response: Response, next) => {
      const apiPath = request.originalUrl.split('?')[0]
      if ([`${basePath}/api`, '/api'].some((prefix) => apiPath === prefix || apiPath.startsWith(`${prefix}/`))) {
        next()
        return
      }
      response.sendFile(path.join(staticDirectory, 'index.html'))
    })
  }

  // Serve under the base path, and also at the root in case the host strips the prefix.
  if (basePath) app.use(basePath, router)
  app.use(router)

  return app
}
