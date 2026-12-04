import express, { type ErrorRequestHandler, type Request, type Response } from 'express'
import type { RowDataPacket } from 'mysql2'
import { importArticle } from './articleImport.ts'
import { getConfig } from './config.ts'
import { BaseResolutionError, resolveBase, type KnowledgeBase } from './knowledgeBases.ts'
import { createKnowledgeManagement, type KnowledgeManagement } from './knowledgeManagement.ts'
import { createKnowledgeService, KnowledgeError } from './knowledgeService.ts'
import { requireKnowledgeAuth } from './knowledgeAuth.ts'

interface KnowledgeRouterOptions {
  ingest?: (baseId: number, input: unknown) => Promise<{ id: number; chunkCount: number }>
  preview?: (input: unknown) => Promise<{ title: string; content: string; sourceUrl: string }>
  management?: KnowledgeManagement
  reembed?: (baseId: number, target: 'ollama' | 'gemini') => Promise<{ chunkCount: number; newModel: string }>
  baseResolver?: (slug: string) => Promise<KnowledgeBase>
  listBases?: () => Promise<Array<{ id: number; slug: string; name: string; documentCount: number }>>
}

interface BaseListRow extends RowDataPacket {
  id: number
  slug: string
  name: string
  document_count: number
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
  const baseResolver = options.baseResolver ?? resolveBase
  let importing = false

  // The only rule behind URL import: the server refuses it for every other base (see /bases/:slug/import-preview).
  const urlImportEnabled = (slug: string) => slug === 'general'

  router.use(express.json({ limit: getConfig().kb.jsonBodyLimit }), jsonBodyError)

  function requireReadHeader(request: Request, response: Response): boolean {
    if (request.get('x-hypori-request') === '1') return true
    response.status(403).json({ error: 'Missing required X-Hypori-Request header.' })
    return false
  }

  async function baseFromRequest(request: Request, response: Response) {
    try {
      return await baseResolver(String(request.params.slug))
    } catch (error) {
      if (error instanceof KnowledgeError || error instanceof BaseResolutionError) {
        response.status(error.status).json({ error: error.message })
      } else {
        console.error('Knowledge base resolution failed.')
        response.status(503).json({ error: 'Could not load the requested knowledge base.' })
      }
      return null
    }

  }

  async function generalBase(response: Response): Promise<{ id: number } | null> {
    try {
      if (options.baseResolver || (typeof process.env.DB_USER === 'string' && typeof process.env.DB_PASSWORD === 'string')) {
        return await baseResolver('general')
      }
      return { id: 1 }
    } catch (error) {
      if (error instanceof KnowledgeError || error instanceof BaseResolutionError) {
        response.status(error.status).json({ error: error.message })
      } else {
        console.error('Legacy knowledge base resolution failed.')
        response.status(503).json({ error: 'Could not load the general knowledge base.' })
      }
      return null
    }
  }

  function documentId(request: Request, response: Response): number | null {
    const value = request.params.id
    if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value) || Number(value) > 4_294_967_295) {
      response.status(400).json({ error: 'Invalid article ID.' })
      return null
    }
    return Number(value)
  }

  router.get('/bases', async (request, response) => {
    if (!requireReadHeader(request, response)) return
    try {
      let bases: Array<{ id: number; slug: string; name: string; documentCount: number }>
      if (options.listBases) {
        bases = await options.listBases()
      } else {
        const pool = (await import('./database.ts')).getKnowledgePool()
        const [rows] = await pool.query<BaseListRow[]>(
          `SELECT b.id, b.slug, b.name, COUNT(d.id) AS document_count
           FROM knowledge_bases b LEFT JOIN knowledge_documents d ON d.knowledge_base_id = b.id
           GROUP BY b.id, b.slug, b.name ORDER BY b.id`,
        )
        bases = rows.map((row) => ({
          id: Number(row.id),
          slug: row.slug,
          name: row.name,
          documentCount: Number(row.document_count),
        }))
      }
      response.json({
        bases: bases.map((base) => ({ ...base, limits: getConfig().kb.limitsFor(base.slug), urlImport: urlImportEnabled(base.slug) })),
      })
    } catch {
      console.error('Knowledge base listing failed.')
      response.status(503).json({ error: 'Could not load knowledge bases.' })
    }
  })

  async function listDocuments(baseId: number, request: Request, response: Response) {
    const raw = request.query.page ?? '1'
    if (typeof raw !== 'string' || !/^[1-9]\d{0,5}$/.test(raw)) {
      response.status(400).json({ error: 'Page must be a positive integer no greater than 999999.' })
      return
    }
    try {
      response.json(await management.list(baseId, Number(raw)))
    } catch {
      console.error('Knowledge document listing failed.')
      response.status(503).json({ error: 'Could not load articles. Check the knowledge database.' })
    }
  }

  async function getDocument(baseId: number, request: Request, response: Response) {
    const id = documentId(request, response)
    if (id === null) return
    try {
      const document = await management.get(baseId, id)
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
  }

  router.get('/bases/:slug/documents', async (request, response) => {
    if (!requireReadHeader(request, response)) return
    const base = await baseFromRequest(request, response)
    if (base) await listDocuments(base.id, request, response)
  })

  router.get('/bases/:slug/documents/:id', async (request, response) => {
    if (!requireReadHeader(request, response)) return
    const base = await baseFromRequest(request, response)
    if (base) await getDocument(base.id, request, response)
  })

  router.get('/documents', async (request, response) => {
    if (!requireReadHeader(request, response)) return
    const base = await generalBase(response)
    if (base) await listDocuments(base.id, request, response)
  })

  router.get('/documents/:id', async (request, response) => {
    if (!requireReadHeader(request, response)) return
    const base = await generalBase(response)
    if (base) await getDocument(base.id, request, response)
  })

  router.use(requireKnowledgeAuth())

  async function removeDocument(baseId: number, request: Request, response: Response) {
    const id = documentId(request, response)
    if (id === null) return
    try {
      if (!await management.remove(baseId, id)) {
        response.status(404).json({ error: 'Article not found.' })
        return
      }
      response.status(204).end()
    } catch {
      console.error('Knowledge document deletion failed.')
      response.status(503).json({ error: 'Could not confirm deletion. Refresh the RAG knowledge base before retrying.' })
    }
  }

  router.post('/bases/:slug/documents', async (request, response) => {
    const base = await baseFromRequest(request, response)
    if (!base) return
    try {
      response.status(201).json(await ingest(base.id, request.body))
    } catch (error) {
      if (error instanceof KnowledgeError) response.status(error.status).json({ error: error.message })
      else {
        console.error('Knowledge ingestion failed.')
        response.status(503).json({ error: 'Could not confirm the article was saved. Check the database before retrying.' })
      }
    }
  })

  router.post('/documents', async (request, response) => {
    const base = await generalBase(response)
    if (!base) return
    try {
      response.status(201).json(await ingest(base.id, request.body))
    } catch (error) {
      if (error instanceof KnowledgeError) response.status(error.status).json({ error: error.message })
      else response.status(503).json({ error: 'Could not confirm the article was saved. Check the database before retrying.' })
    }
  })

  router.post('/bases/:slug/import-preview', async (_request, response) => {
    const base = await baseFromRequest(_request, response)
    if (!base) return
    if (urlImportEnabled(base.slug)) {
      await runPreview(_request, response)
    } else {
      response.status(403).json({ error: 'PDF and article imports are not enabled for this knowledge base.' })
    }
  })

  router.post('/import-preview', runPreview)

  async function runPreview(request: Request, response: Response) {
    if (importing) {
      response.status(503).json({ error: 'Another article import is in progress. Please try again.' })
      return
    }
    importing = true
    try {
      response.json(await preview(request.body))
    } catch (error) {
      if (error instanceof KnowledgeError) response.status(error.status).json({ error: error.message })
      else {
        console.error('Article import failed.')
        response.status(502).json({ error: 'Unable to import the article.' })
      }
    } finally {
      importing = false
    }
  }

  router.delete('/bases/:slug/documents/:id', async (request, response) => {
    const base = await baseFromRequest(request, response)
    if (base) await removeDocument(base.id, request, response)
  })

  router.delete('/documents/:id', async (request, response) => {
    const base = await generalBase(response)
    if (base) await removeDocument(base.id, request, response)
  })

  async function runReembed(baseId: number, request: Request, response: Response) {
    const target = request.body?.target
    if (typeof target !== 'string' || !['ollama', 'gemini'].includes(target)) {
      response.status(400).json({ error: 'Target must be "ollama" or "gemini".' })
      return
    }
    try {
      response.json(await reembed(baseId, target as 'ollama' | 'gemini'))
    } catch (error) {
      if (error instanceof KnowledgeError) response.status(error.status).json({ error: error.message })
      else {
        console.error('Knowledge re-embedding failed.')
        response.status(503).json({ error: 'Could not complete re-embedding. Check your embedding provider and try again.' })
      }
    }
  }

  router.post('/bases/:slug/reembed', async (request, response) => {
    const base = await baseFromRequest(request, response)
    if (base) await runReembed(base.id, request, response)
  })

  router.post('/reembed', async (request, response) => {
    const base = await generalBase(response)
    if (base) await runReembed(base.id, request, response)
  })

  return router
}
