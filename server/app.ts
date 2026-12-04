import path from 'node:path'
import express, { type Request, type Response } from 'express'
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
import { createKnowledgePool } from './database.ts'

/**
 * Simple cookie parser middleware - parses Set-Cookie headers into req.cookies object
 */
function cookieParserMiddleware(): express.Handler {
  return (_req: Request, _res: Response, next: express.NextFunction) => {
    const req = _req as any
    const cookieHeader = req.get('cookie') || ''
    req.cookies = {}

    if (cookieHeader) {
      cookieHeader.split(';').forEach((cookie: string) => {
        const [name, ...rest] = cookie.trim().split('=')
        if (name && rest.length > 0) {
          req.cookies[decodeURIComponent(name)] = decodeURIComponent(rest.join('='))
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
  knowledgeAuth = {},
}: FAQAppOptions) {
  if (!Number.isSafeInteger(knowledgeRequestTimeoutMs) || knowledgeRequestTimeoutMs <= 0 || knowledgeRequestTimeoutMs > 2_147_483_647) {
    throw new Error('Knowledge request timeout must be a positive integer in milliseconds.')
  }
  const app = express()
  const router = express.Router()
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

  router.get('/api/capabilities', async (_request: Request, response: Response) => {
    try {
      let ragAvailable = true
      let ragUnavailableReason: string | null = null

      try {
        const pool = createKnowledgePool()
        const connection = await pool.getConnection()
        try {
          const [rows] = await (connection as any).query(
            'SELECT embedding_model FROM knowledge_documents LIMIT 1'
          )
          
          if (rows.length > 0) {
            const storedModelIdentity = rows[0]?.embedding_model
            try {
              const provider = resolveEmbeddingProvider(storedModelIdentity, {
                ollamaBaseUrl: process.env.OLLAMA_BASE_URL,
                geminiApiKey: process.env.GEMINI_API_KEY,
              })
              
              const controller = new AbortController()
              const timeout = setTimeout(() => controller.abort(), 5000)
              try {
                await provider.identity()
              } finally {
                clearTimeout(timeout)
              }
            } catch (error) {
              ragAvailable = false
              if (storedModelIdentity?.startsWith('nomic-embed-text')) {
                ragUnavailableReason = 'The local embedding model (Ollama) is not available.'
              } else if (storedModelIdentity?.startsWith('gemini-embedding')) {
                ragUnavailableReason = 'The Gemini embedding service is not accessible.'
              } else {
                ragUnavailableReason = 'The embedding model is not available.'
              }
            }
          }
        } finally {
          connection.release()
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

    console.error(`[/api/answer] useKnowledge=${useKnowledge} question=${typeof question} provider=${requestedProvider}`)

    if (useKnowledge) {
      console.error(`[DEBUG] Env check: DB_USER=${typeof process.env.DB_USER}, GEMINI_API_KEY=${typeof process.env.GEMINI_API_KEY}, OLLAMA_BASE_URL=${process.env.OLLAMA_BASE_URL}`)
    }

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

    // Check knowledge request validity before checking provider existence
    if (useKnowledge) {
      const same = isSameOrigin(request)
      const header = request.get('x-hypori-request') === '1'
      const json = request.is('application/json')
      if (!same || !header || !json) {
        const origin = request.get('origin')
        const reqHost = request.get('host')
        console.error(`[REJECTION] origin=${origin} host=${reqHost} same=${same} header=${header} json=${json}`)
        response.status(403).json({ error: 'Knowledge requests must originate from this local application.' })
        return
      }
      console.error(`[ACCEPT] useKnowledge request passed security checks`)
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
      if (typeof process.env.DB_USER === 'string' && typeof process.env.DB_PASSWORD === 'string') {
        try {
          const pool = createKnowledgePool()
          const connection = await pool.getConnection()
          try {
            const [rows] = await (connection as any).query(
              'SELECT embedding_model FROM knowledge_documents LIMIT 1'
            )
            
            if (rows.length > 0) {
              storedModelIdentity = rows[0]?.embedding_model
            }
          } finally {
            connection.release()
          }
        } catch (error) {
          // Database query failed - this is expected in test environments
          console.error('Could not query RAG knowledge base:', error instanceof Error ? error.message : 'unknown error')
        }
      }

      // Validate provider availability if we have a stored model
      if (storedModelIdentity) {
        try {
          const embeddingProvider = resolveEmbeddingProvider(storedModelIdentity, {
            ollamaBaseUrl: process.env.OLLAMA_BASE_URL,
            geminiApiKey: process.env.GEMINI_API_KEY,
          })
          
          // Test provider availability with timeout
          const controller2 = new AbortController()
          const timeout2 = setTimeout(() => controller2.abort(), 5000)
          try {
            await embeddingProvider.identity()
          } finally {
            clearTimeout(timeout2)
          }
        } catch (error) {
          response.status(503).json({ error: 'The embedding model is not available. Check your configuration.' })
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
                  const pool = createKnowledgePool()
                  const connection = await pool.getConnection()
                  try {
                    const [rows] = await (connection as any).query(
                      'SELECT embedding_model FROM knowledge_chunks LIMIT 1'
                    )
                    return rows.length > 0 ? rows[0]?.embedding_model ?? null : null
                  } finally {
                    connection.release()
                  }
                } catch {
                  return null
                }
              },
              embeddingOptions: {
                ollamaBaseUrl: process.env.OLLAMA_BASE_URL,
                geminiApiKey: process.env.GEMINI_API_KEY,
                preferredProvider: (process.env.KNOWLEDGE_EMBEDDING_PROVIDER as 'ollama' | 'gemini' | undefined) ?? 'gemini',
              },
            })
          }
          retrieved = await awaitWithAbort(retriever.retrieve(question.trim(), controller.signal), controller.signal)
        } catch (error) {
          if (controller.signal.aborted) {
            console.error('Knowledge request timed out during retrieval.')
            response.status(504).json({ error: 'The knowledge request timed out while searching the RAG knowledge base.' })
          } else {
            const errorMsg = error instanceof Error ? error.message : String(error)
            const errorStack = error instanceof Error ? error.stack : ''
            console.error('Knowledge retrieval failed:', errorMsg)
            console.error('Error stack:', errorStack)
            console.error('Full error object:', error)

            // Gather diagnostics for the error response
            const diagnostics: string[] = []
            
            // Test database connectivity
            if (typeof process.env.DB_USER === 'string' && typeof process.env.DB_PASSWORD === 'string') {
              try {
                const pool = createKnowledgePool()
                const connection = await pool.getConnection()
                try {
                  const [rows] = await (connection as any).query('SELECT COUNT(*) as count FROM knowledge_chunks')
                  const count = (rows[0] as any)?.count ?? 0
                  diagnostics.push(`Database: Connected. ${count} chunks in knowledge_chunks table.`)
                } catch (dbErr) {
                  diagnostics.push(`Database: Query failed - ${dbErr instanceof Error ? dbErr.message : String(dbErr)}`)
                } finally {
                  connection.release()
                }
              } catch (dbErr) {
                diagnostics.push(`Database: Connection failed - ${dbErr instanceof Error ? dbErr.message : String(dbErr)}`)
              }
            } else {
              diagnostics.push('Database: Not configured (DB_USER or DB_PASSWORD missing)')
            }

            // Check embedding provider
            diagnostics.push(`Embedding provider: ${process.env.KNOWLEDGE_EMBEDDING_PROVIDER ? 'Using ' + process.env.KNOWLEDGE_EMBEDDING_PROVIDER : 'Default (gemini)'}`)
            if (process.env.GEMINI_API_KEY) {
              diagnostics.push('Embedding: Gemini API key configured')
            }
            if (process.env.OLLAMA_BASE_URL) {
              diagnostics.push(`Embedding: Ollama URL set to ${process.env.OLLAMA_BASE_URL}`)
            }

            const diagnosticMsg = diagnostics.join(' | ')
            response.status(error instanceof KnowledgeError ? error.status : 503).json({
              error: error instanceof KnowledgeError
                ? error.message
                : 'Could not search the RAG knowledge base. Check MySQL and the embedding model.',
              details: errorMsg,
              diagnostics: diagnosticMsg,
            })
          }
          return
        }
        if (retrieved.status !== 'ok') {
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
