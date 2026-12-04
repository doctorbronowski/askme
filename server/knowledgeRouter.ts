import express, { type ErrorRequestHandler, type Request, type Response } from 'express'
import { importArticle } from './articleImport.ts'
import { createKnowledgeManagement, type KnowledgeManagement } from './knowledgeManagement.ts'
import { createKnowledgeService, KnowledgeError } from './knowledgeService.ts'
import { requireKnowledgeAuth } from './knowledgeAuth.ts'

interface KnowledgeRouterOptions {
  ingest?: (input: unknown) => Promise<{ id: number; chunkCount: number }>
  preview?: (input: unknown) => Promise<{ title: string; content: string; sourceUrl: string }>
  management?: KnowledgeManagement
  reembed?: (target: 'ollama' | 'gemini') => Promise<{ chunkCount: number; newModel: string }>
}

export const jsonBodyError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof SyntaxError && 'body' in error) {
    response.status(400).json({ error: 'Invalid JSON body.' })
  } else if (error && typeof error === 'object' && 'type' in error && error.type === 'entity.too.large') {
    response.status(413).json({ error: 'Request body is too large.' })
  } else {
    next(error)
  }
}

export function createKnowledgeRouter(options: KnowledgeRouterOptions = {}) {
  const router = express.Router()
  const service = createKnowledgeService()
  const ingest = options.ingest ?? service.ingest
  const preview = options.preview ?? importArticle
  const management = options.management ?? createKnowledgeManagement()
  const reembed = options.reembed ?? service.reembed
  let importing = false

  // JSON body parser for all routes
  router.use(express.json({ limit: '768kb' }), jsonBodyError)

  // READ endpoints - open to all, but require X-Hypori-Request header
  router.get('/documents', async (request: Request, response: Response) => {
    if (request.get('x-hypori-request') !== '1') {
      response.status(403).json({ error: 'Missing required X-Hypori-Request header.' })
      return
    }

    const raw = request.query.page ?? '1'
    if (typeof raw !== 'string' || !/^[1-9]\d{0,5}$/.test(raw)) {
      response.status(400).json({ error: 'Page must be a positive integer no greater than 999999.' })
      return
    }
    try {
      response.json(await management.list(Number(raw)))
    } catch {
      console.error('Knowledge document listing failed.')
      response.status(503).json({ error: 'Could not load articles. Check the knowledge database.' })
    }
  })

  function documentId(request: Request, response: Response): number | null {
    const value = request.params.id
    if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value) || Number(value) > 4_294_967_295) {
      response.status(400).json({ error: 'Invalid article ID.' })
      return null
    }
    return Number(value)
  }

  router.get('/documents/:id', async (request: Request, response: Response) => {
    if (request.get('x-hypori-request') !== '1') {
      response.status(403).json({ error: 'Missing required X-Hypori-Request header.' })
      return
    }

    const id = documentId(request, response)
    if (id === null) return
    try {
      const document = await management.get(id)
      if (!document) {
        response.status(404).json({ error: 'Article not found.' })
        return
      }
      response.json(document)
    } catch (error) {
      if (error instanceof KnowledgeError) response.status(error.status).json({ error: error.message })
      else {
        console.error('Knowledge document inspection failed.')
        response.status(503).json({ error: 'Could not load the article. Check the knowledge database.' })
      }
    }
  })

  // WRITE endpoints - require authentication (cookie + header + origin checks)
  router.use(requireKnowledgeAuth())

  router.post('/documents', async (request: Request, response: Response) => {
    try {
      const result = await ingest(request.body)
      response.status(201).json(result)
    } catch (error) {
      if (error instanceof KnowledgeError) {
        response.status(error.status).json({ error: error.message })
      } else {
        console.error('Knowledge ingestion failed.')
        response.status(503).json({ error: 'Could not confirm the article was saved. Check the database before retrying.' })
      }
    }
  })

  router.post('/import-preview', async (request: Request, response: Response) => {
    if (importing) {
      response.status(503).json({ error: 'Another article import is in progress. Please try again.' })
      return
    }
    importing = true
    try {
      response.json(await preview(request.body))
    } catch (error) {
      if (error instanceof KnowledgeError) {
        response.status(error.status).json({ error: error.message })
      } else {
        console.error('Article import failed.')
        response.status(502).json({ error: 'Unable to import the article.' })
      }
    } finally {
      importing = false
    }
  })

  router.delete('/documents/:id', async (request: Request, response: Response) => {
    const id = documentId(request, response)
    if (id === null) return
    try {
      if (!await management.remove(id)) {
        response.status(404).json({ error: 'Article not found.' })
        return
      }
      response.status(204).end()
    } catch {
      console.error('Knowledge document deletion failed.')
      response.status(503).json({ error: 'Could not confirm deletion. Refresh the RAG knowledge base before retrying.' })
    }
  })

  router.post('/reembed', async (request: Request, response: Response) => {
    const target = request.body?.target
    if (typeof target !== 'string' || !['ollama', 'gemini'].includes(target)) {
      response.status(400).json({ error: 'Target must be "ollama" or "gemini".' })
      return
    }

    try {
      const result = await reembed(target as 'ollama' | 'gemini')
      response.json(result)
    } catch (error) {
      if (error instanceof KnowledgeError) {
        response.status(error.status).json({ error: error.message })
      } else {
        console.error('Knowledge re-embedding failed.')
        response.status(503).json({ error: 'Could not complete re-embedding. Check your embedding provider and try again.' })
      }
    }
  })

  return router
}
