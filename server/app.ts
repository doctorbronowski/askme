import path from 'node:path'
import express, { type Request, type Response } from 'express'
import type { RowDataPacket } from 'mysql2'
import { rateLimit } from 'express-rate-limit'
import type { FAQAnswerProvider, FAQMessage } from './faqProvider.ts'
import { HostedProviderError } from './hostedProvider.ts'
import { createKnowledgeRouter, jsonBodyError } from './knowledgeRouter.ts'
import { createAuthRouter, checkKnowledgeSession, type KnowledgeAuthOptions } from './knowledgeAuth.ts'
import { KnowledgeError } from './knowledgeService.ts'
import { awaitWithAbort } from './knowledgeTimeouts.ts'
import { OllamaKnowledgeTimeoutError } from './ollamaProvider.ts'
import { localOllamaUrl } from './ollamaUrl.ts'
import type { ProviderEntry } from './providers.ts'
import { createRetrievalService } from './retrievalService.ts'
import { configuredEmbeddingProvider, resolveEmbeddingProvider } from './embeddingService.ts'
import { getKnowledgePool } from './database.ts'
import { getConfig } from './config.ts'
import { resolveBase } from './knowledgeBases.ts'
import { createLegalRouter } from './legalRouter.ts'

/**
 * Simple cookie parser middleware - parses Set-Cookie headers into req.cookies object
 */
function cookieParserMiddleware(): express.Handler {
  return (req: Request, _res: Response, next: express.NextFunction) => {
    const cookieHeader = req.get('cookie') || ''
    const cookies: Record<string, string> = {}
    req.cookies = cookies

    if (cookieHeader) {
      cookieHeader.split(';').forEach((cookie: string) => {
        const [name, ...rest] = cookie.trim().split('=')
        if (name && rest.length > 0) {
          cookies[decodeURIComponent(name)] = decodeURIComponent(rest.join('='))
        }
      })
    }

    next()
  }
}

/**
 * Check if a request is from the same origin (for CSRF protection)
 */
const TRUSTED_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function isTrustedHost(hostHeader: string): boolean {
  // Extract hostname from "host:port"
  const hostname = hostHeader.split(':')[0]
  return TRUSTED_HOSTS.has(hostname)
}

function isSameOrigin(request: Request): boolean {
  // Check sec-fetch-site header first (most reliable)
  if (request.get('sec-fetch-site') === 'cross-site') {
    return false
  }

  const hostHeader = request.get('host')
  
  // Validate Origin header matches Host if present
  const origin = request.get('origin')
  if (origin) {
    try {
      const originUrl = new URL(origin)
      if (!hostHeader || originUrl.host !== hostHeader) {
        return false
      }
    } catch {
      return false
    }
  }
  
  // If no Origin header, still require Host to be a trusted local address
  // This prevents requests with spoofed Host headers from being accepted
  if (!origin && hostHeader && !isTrustedHost(hostHeader)) {
    return false
  }

  return true
}

// The embedding model of the stored vectors is read from the chunks themselves; that is the
// authoritative record (a document's own embedding_model column is only informational).
async function storedEmbeddingModel(baseSlug: string): Promise<string | null> {
  const [rows] = await getKnowledgePool().execute<RowDataPacket[]>(
    `SELECT c.embedding_model
     FROM knowledge_chunks c
     JOIN knowledge_documents d ON d.id = c.document_id
     JOIN knowledge_bases b ON b.id = d.knowledge_base_id
     WHERE b.slug = ?
     ORDER BY c.id LIMIT 1`,
    [baseSlug],
  )
  return rows.length > 0 && typeof rows[0].embedding_model === 'string' ? rows[0].embedding_model : null
}

async function verifyEmbeddingProvider(modelIdentity: string): Promise<void> {
  const provider = resolveEmbeddingProvider(modelIdentity, {
    ollamaBaseUrl: process.env.OLLAMA_BASE_URL,
    geminiApiKey: process.env.GEMINI_API_KEY,
  })
  await awaitWithAbort(provider.identity(), AbortSignal.timeout(getConfig().timeouts.embeddingIdentityCheckMs))
}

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
  knowledgeAuth?: KnowledgeAuthOptions
  getStoredEmbeddingModel?: (baseSlug: string) => Promise<string | null>
  resolveAskMeBase?: (baseSlug: string) => Promise<{ id: number }>
  legalRouter?: ReturnType<typeof createLegalRouter>
}

function isFAQMessageArray(value: unknown): value is FAQMessage[] {
  const { maxHistoryMessages, maxHistoryMessageChars } = getConfig().answer
  return (
    Array.isArray(value) &&
    value.length <= maxHistoryMessages &&
    value.every(
      (message: unknown) =>
        typeof message === 'object' &&
        message !== null &&
        'role' in message &&
        ['user', 'assistant'].includes(String(message.role)) &&
        'content' in message &&
        typeof message.content === 'string' &&
        message.content.length <= maxHistoryMessageChars,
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
  knowledgeRequestTimeoutMs = getConfig().timeouts.knowledgeRequestMs,
  knowledgeAuth = {},
  getStoredEmbeddingModel,
  resolveAskMeBase,
  legalRouter,
}: FAQAppOptions) {
  if (!Number.isSafeInteger(knowledgeRequestTimeoutMs) || knowledgeRequestTimeoutMs <= 0 || knowledgeRequestTimeoutMs > 2_147_483_647) {
    throw new Error('Knowledge request timeout must be a positive integer in milliseconds.')
  }
  const app = express()
  const router = express.Router()
  const readStoredEmbeddingModel = getStoredEmbeddingModel ?? storedEmbeddingModel
  const findAskMeBase = resolveAskMeBase ?? resolveBase
  if (trustProxy) app.set('trust proxy', 1)

  // Add cookie parser for session management
  app.use(cookieParserMiddleware())

  const registry: ProviderEntry[] = providers ?? [
    { id: 'ollama', name: 'Ollama', model, local: true, provider },
  ]

  // Set up knowledge auth
  const authOptions: KnowledgeAuthOptions = {
    ...knowledgeAuth,
    trustProxy,
    basePath,
  }

  router.use('/api/knowledge/auth', createAuthRouter(authOptions))
  router.use('/api/knowledge', checkKnowledgeSession(knowledgeAuth))
  router.use('/api/knowledge', createKnowledgeRouter())
  if (getConfig().legal.enabled) {
    router.use('/api/legal', checkKnowledgeSession(knowledgeAuth))
    router.use('/api/legal', legalRouter ?? createLegalRouter({ providers: registry }))
  }
  router.use('/api/answer', express.json({ limit: getConfig().answer.jsonBodyLimit }), jsonBodyError)
  router.use(express.json({ limit: getConfig().answer.apiJsonBodyLimit }), jsonBodyError)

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

  router.get('/api/capabilities', async (_request: Request, response: Response) => {
    try {
      let ragAvailable = true
      let ragUnavailableReason: string | null = null

      try {
        const storedModelIdentity = await readStoredEmbeddingModel(getConfig().askMeRagBaseSlug)
        if (storedModelIdentity) {
          try {
            await verifyEmbeddingProvider(storedModelIdentity)
          } catch {
            ragAvailable = false
            if (storedModelIdentity.startsWith('nomic-embed-text')) {
              ragUnavailableReason = 'The local embedding model (Ollama) is not available.'
            } else if (storedModelIdentity.startsWith('gemini-embedding')) {
              ragUnavailableReason = 'The Gemini embedding service is not accessible.'
            } else {
              ragUnavailableReason = 'The embedding model is not available.'
            }
          }
        }
      } catch (error) {
        console.error('[/api/capabilities] Database/pool error:', error instanceof Error ? error.message : String(error))
        ragAvailable = false
        ragUnavailableReason = 'Could not check RAG knowledge base status.'
      }

      response.json({
        ragAvailable,
        ragUnavailableReason,
        embeddingProvider: configuredEmbeddingProvider(),
        answerLimits: {
          maxQuestionChars: getConfig().rag.maxQuestionChars,
          maxHistoryMessages: getConfig().answer.maxHistoryMessages,
          maxHistoryMessageChars: getConfig().answer.maxHistoryMessageChars,
        },
      })
    } catch (error) {
      console.error('[/api/capabilities] Outer error:', error instanceof Error ? error.message : String(error))
      response.status(500).json({
        ragAvailable: false,
        ragUnavailableReason: 'Internal server error while checking capabilities.',
      })
    }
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

    const maxQuestionChars = getConfig().rag.maxQuestionChars
    if (question.trim().length > maxQuestionChars) {
      response.status(400).json({
        error: `Question must be ${maxQuestionChars} characters or fewer.`,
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

    // Check knowledge request validity before checking provider existence
    if (useKnowledge) {
      const same = isSameOrigin(request)
      const header = request.get('x-askme-request') === '1'
      const json = request.is('application/json')
      if (!same || !header || !json) {
        response.status(403).json({ error: 'Knowledge requests must originate from this local application.' })
        return
      }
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

    if (useKnowledge) {
      let storedModelIdentity: string | null = null

      // Check collection's embedding model if database is available
      if (getStoredEmbeddingModel || (typeof process.env.DB_USER === 'string' && typeof process.env.DB_PASSWORD === 'string')) {
        try {
          storedModelIdentity = await readStoredEmbeddingModel(getConfig().askMeRagBaseSlug)
        } catch (error) {
          // Database query failed - this is expected in test environments
          console.error('Could not query RAG knowledge base:', error instanceof Error ? error.message : 'unknown error')
        }
      }

      // Validate provider availability if we have a stored model
      if (storedModelIdentity) {
        try {
          await verifyEmbeddingProvider(storedModelIdentity)
        } catch {
          response.status(503).json({ error: 'The embedding model is not available. Check your configuration.', code: 'embedding_unavailable' })
          return
        }

        // If provider is Ollama, enforce loopback restriction
        if (storedModelIdentity.startsWith('nomic-embed-text')) {
          try {
            localOllamaUrl(process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434')
          } catch {
            response.status(503).json({ error: 'Knowledge answers require Ollama on the local loopback interface.' })
            return
          }
        }
      } else {
        // No stored model - default to Ollama and enforce loopback
        try {
          localOllamaUrl(process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434')
        } catch {
          response.status(503).json({ error: 'Knowledge answers require Ollama on the local loopback interface.' })
          return
        }
      }

      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), knowledgeRequestTimeoutMs)
      try {
        let retrieved: Awaited<ReturnType<ReturnType<typeof createRetrievalService>['retrieve']>>
        try {
          if (!retriever) {
            retriever = createRetrievalService({
              getCollectionEmbeddingModel: async () => {
                try {
                  return await readStoredEmbeddingModel(getConfig().askMeRagBaseSlug)
                } catch {
                  return null
                }
              },
              embeddingOptions: {
                ollamaBaseUrl: process.env.OLLAMA_BASE_URL,
                geminiApiKey: process.env.GEMINI_API_KEY,
                preferredProvider: getConfig().knowledgeEmbeddingProvider ?? 'gemini',
              },
            })
          }
          let askBaseId: number | undefined
          if (resolveAskMeBase || (typeof process.env.DB_USER === 'string' && typeof process.env.DB_PASSWORD === 'string')) {
            const askBase = await findAskMeBase(getConfig().askMeRagBaseSlug)
            askBaseId = askBase.id
          }
          const askSlug = getConfig().askMeRagBaseSlug
          retrieved = await awaitWithAbort(retriever.retrieve(question.trim(), {
            signal: controller.signal,
            baseId: askBaseId,
            limits: getConfig().kb.limitsFor(askSlug),
          }), controller.signal)
        } catch (error) {
          if (controller.signal.aborted) {
            console.error('Knowledge request timed out during retrieval.')
            response.status(504).json({ error: 'The knowledge request timed out while searching the RAG knowledge base.', code: 'retrieval_timeout' })
          } else {
            // Details stay in the server log only; the client gets a safe message and a stable code.
            console.error('Knowledge retrieval failed:', error instanceof Error ? error.message : String(error))
            if (error instanceof Error && error.stack) console.error(error.stack)
            
            response.status(error instanceof KnowledgeError ? error.status : 503).json({
              error: error instanceof KnowledgeError
                ? error.message
                : 'Could not search the RAG knowledge base. Check MySQL and the embedding model.',
              code: error instanceof KnowledgeError ? 'knowledge_conflict' : 'retrieval_failed',
            })
          }
          return
        }
        if (retrieved.status === 'incomplete' && retrieved.matches.length === 0) {
          // Scan budgets ran out and the policy does not allow answering from a partial search.
          console.error(`Knowledge retrieval was incomplete (${retrieved.reason}): searched ${retrieved.scanned.chunks} of ${retrieved.scanned.total} chunks.`)
          response.status(503).json({
            error: 'The RAG knowledge base could not be searched completely within its time and size limits. Please try again later.',
            code: 'retrieval_incomplete',
          })
          return
        }
        if (retrieved.status !== 'ok' && retrieved.status !== 'incomplete') {
          response.json({
            answer: retrieved.status === 'empty_collection'
              ? 'The RAG knowledge base is empty. Add an article before asking with the RAG knowledge base.'
              : 'I could not find relevant information in the RAG knowledge base for this question.',
            status: 'insufficient',
            sources: [],
          })
          return
        }
        if (retrieved.matches.length === 0) {
          console.error('Knowledge retrieval returned no sources for an answered result.')
          response.status(503).json({ error: 'Could not search the RAG knowledge base. Please try again.' })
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
          response.json({ answer, status: 'answered', sources, ...(retrieved.status === 'incomplete' ? { incomplete: true } : {}) })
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
