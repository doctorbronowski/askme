import express, { type ErrorRequestHandler, type Request, type Response } from 'express'
import { importArticle } from './articleImport.ts'
import { createKnowledgeManagement, type KnowledgeManagement } from './knowledgeManagement.ts'
import { createKnowledgeService, KnowledgeError } from './knowledgeService.ts'

interface KnowledgeRouterOptions {
  ingest?: (input: unknown) => Promise<{ id: number; chunkCount: number }>
  preview?: (input: unknown) => Promise<{ title: string; content: string; sourceUrl: string }>
  management?: KnowledgeManagement
}

const localHosts = new Set(['localhost', '127.0.0.1', 'hypori.local.com'])

export function isLocalRequest(request: Request): boolean {
  try {
    const host = new URL(`http://${request.headers.host ?? ''}`)
    if (!localHosts.has(host.hostname) || host.username || host.password) return false
    const origin = request.get('origin')
    if (origin) {
      const parsed = new URL(origin)
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.host !== host.host ||
        parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return false
    }
    return request.get('sec-fetch-site') !== 'cross-site'
  } catch {
    return false
  }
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
  let importing = false

  router.use((request, response, next) => {
    if (!isLocalRequest(request) || request.get('x-hypori-request') !== '1') {
      response.status(403).json({ error: 'Knowledge requests must originate from this local application.' })
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD' && !request.is('application/json')) {
      response.status(415).json({ error: 'Content-Type must be application/json.' })
      return
    }
    next()
  })
  router.use(express.json({ limit: '768kb' }), jsonBodyError)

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

  router.get('/documents', async (request: Request, response: Response) => {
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
      response.status(503).json({ error: 'Could not confirm deletion. Refresh the collection before retrying.' })
    }
  })

  return router
}
