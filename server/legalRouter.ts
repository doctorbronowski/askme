import { createHash } from 'node:crypto'
import express, { type Request, type Response } from 'express'
import multer from 'multer'
import { rateLimit } from 'express-rate-limit'
import { getConfig } from './config.ts'
import { KnowledgeError } from './knowledgeService.ts'
import type { ProviderEntry } from './providers.ts'
import { resolveBase } from './knowledgeBases.ts'
import { createCourtListener } from './legal/courtListener.ts'
import { analyzeLegalBrief, LegalAnalysisError, type LegalAnalysisMode } from './legal/analyze.ts'
import { createLegalRetrieval } from './legal/legalRetrieval.ts'
import { createLegalStore } from './legal/legalStore.ts'
import { extractPdfText, PdfTextError } from './legal/pdfText.ts'
import { CitationExtractionError } from './legal/citations.ts'

interface LegalRouterOptions {
  providers: ProviderEntry[]
  resolveBase?: typeof resolveBase
  store?: ReturnType<typeof createLegalStore>
  retrieveOccurrence?: ReturnType<typeof createLegalRetrieval>['retrieveOccurrence']
  lookupCitations?: ReturnType<typeof createCourtListener>['lookup']
  getCourtListenerCapabilities?: ReturnType<typeof createCourtListener>['getCapabilities']
  parsePdf?: typeof extractPdfText
}

const MODES = new Set<LegalAnalysisMode>(['llm', 'rag', 'verified'])
const SUPPORTED_FIELDS = new Set(['mode', 'provider'])

function isSameOrigin(request: Request): boolean {
  if (request.get('sec-fetch-site') === 'cross-site') return false
  const origin = request.get('origin')
  if (!origin) return true
  try {
    return new URL(origin).host === request.get('host')
  } catch {
    return false
  }
}

function requestGuard(request: Request, response: Response): boolean {
  if (request.get('x-hypori-request') !== '1' || !isSameOrigin(request)) {
    response.status(403).json({ error: 'Legal requests must originate from this application.' })
    return false
  }
  return true
}

function sendMulterError(error: unknown, response: Response): void {
  if (error instanceof multer.MulterError) {
    const tooLarge = error.code === 'LIMIT_FILE_SIZE'
    response.status(tooLarge ? 413 : 400).json({
      error: tooLarge ? 'PDF exceeds the configured upload size limit.' : 'Invalid multipart upload.',
    })
    return
  }
  console.error('Legal PDF upload failed.')
  response.status(400).json({ error: 'Could not read the PDF upload.' })
}

export function createLegalRouter(options: LegalRouterOptions) {
  const router = express.Router()
  const config = getConfig()
  const resolveLegalBase = options.resolveBase ?? resolveBase
  const store = options.store ?? createLegalStore()
  const retrieval = createLegalRetrieval({ store })
  const courtListener = createCourtListener()
  const retrieveOccurrence = options.retrieveOccurrence ?? retrieval.retrieveOccurrence
  const lookupCitations = options.lookupCitations ?? courtListener.lookup
  const courtListenerCapabilities = options.getCourtListenerCapabilities ?? courtListener.getCapabilities
  const parsePdf = options.parsePdf ?? extractPdfText
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: config.legal.uploadMaxBytes,
      files: 1,
      fields: 3,
      parts: 4,
      fieldNameSize: 64,
      fieldSize: 2_048,
    },
  })
  const limiter = rateLimit({
    windowMs: config.legal.rateWindowMs,
    limit: config.legal.rateLimit,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many legal analyses. Please wait before trying again.' },
  })
  let activeAnalyses = 0

  router.get('/capabilities', async (request, response) => {
    if (!requestGuard(request, response)) return
    try {
      const base = await resolveLegalBase(config.legalBaseSlug)
      const [corpus, courtListenerStatus] = await Promise.all([
        store.getCorpusCounts(base.id),
        courtListenerCapabilities(),
      ])
      response.json({
        enabled: true,
        corpus,
        limits: {
          uploadBytes: config.legal.uploadMaxBytes,
          maxPages: config.legal.pdfMaxPages,
          maxOccurrences: config.legal.maxOccurrences,
          uploadMode: config.legal.uploadMode,
        },
        courtListener: courtListenerStatus,
      })
    } catch {
      console.error('Legal capabilities lookup failed.')
      response.status(503).json({ error: 'Could not load legal verifier capabilities.' })
    }
  })

  router.post('/analyze', limiter, (request, response, next) => {
    if (!requestGuard(request, response)) return
    upload.single('brief')(request, response, (error?: unknown) => {
      if (error) {
        sendMulterError(error, response)
        return
      }
      next()
    })
  }, async (request, response) => {
    if (!requestGuard(request, response)) return
    const file = request.file
    if (!file) {
      response.status(400).json({ error: 'A PDF file is required in the "brief" field.' })
      return
    }
    if (file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      response.status(400).json({ error: 'Upload must be a valid PDF file.' })
      return
    }
    if (Object.keys(request.body ?? {}).some((key) => !SUPPORTED_FIELDS.has(key))) {
      response.status(400).json({ error: 'Only mode and provider fields are supported.' })
      return
    }
    const mode = request.body?.mode
    const providerId = request.body?.provider
    if (typeof mode !== 'string' || !MODES.has(mode as LegalAnalysisMode)) {
      response.status(400).json({ error: 'Mode must be "llm", "rag", or "verified".' })
      return
    }
    if (typeof providerId !== 'string' || !providerId.trim()) {
      response.status(400).json({ error: 'A configured provider is required.' })
      return
    }
    const selected = options.providers.find((entry) => entry.id === providerId)
    if (!selected) {
      response.status(400).json({ error: 'Unknown answer provider.' })
      return
    }
    if (!selected.provider) {
      response.status(503).json({ error: `${selected.name} is not configured.` })
      return
    }
    if (config.legal.uploadMode === 'authenticated') {
      if (!request.knowledgeUnlocked || request.get('x-hypori-request') !== '1') {
        response.status(401).json({ error: 'Unlock knowledge editing before uploading a legal brief.' })
        return
      }
    } else {
      const digest = createHash('sha256').update(file.buffer).digest('hex')
      if (digest !== config.legal.sampleSha256) {
        response.status(403).json({ error: 'Only the approved sample brief may be analyzed.' })
        return
      }
    }
    if (activeAnalyses >= config.legal.maxConcurrentAnalyses) {
      response.status(503).json({ error: 'Another legal analysis is in progress. Please try again.' })
      return
    }

    activeAnalyses++
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(new Error('Legal analysis deadline exceeded.')), config.legal.analysisDeadlineMs)
    try {
      const pages = await parsePdf(file.buffer)
      const result = await analyzeLegalBrief(pages, mode as LegalAnalysisMode, {
        provider: selected.provider,
        providerId: selected.id,
        retrieveOccurrence,
        lookupCitations,
      }, controller.signal)
      response.json(result)
    } catch (error) {
      if (error instanceof PdfTextError || error instanceof CitationExtractionError ||
        error instanceof LegalAnalysisError || error instanceof KnowledgeError) {
        response.status(error.status).json({ error: error.message })
      } else if ((error instanceof Error && error.name === 'AbortError') || controller.signal.aborted) {
        response.status(504).json({ error: 'Legal analysis exceeded its time limit. Try again with a shorter brief.' })
      } else {
        console.error('Legal analysis failed.')
        response.status(503).json({ error: 'Legal analysis is temporarily unavailable.' })
      }
    } finally {
      clearTimeout(deadline)
      activeAnalyses--
    }
  })

  return router
}
