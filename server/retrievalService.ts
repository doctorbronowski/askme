import type { FieldPacket, RowDataPacket } from 'mysql2'
import type { Pool } from 'mysql2/promise'
import { CEILINGS, getConfig, type KnowledgeBaseLimits, loadConfig } from './config.ts'
import { getKnowledgePool } from './database.ts'
import { cosineSimilarity, EMBEDDING_DIMENSIONS, type EmbeddingProvider, resolveEmbeddingProvider } from './embeddingService.ts'
import { KnowledgeError, parseHttpUrl } from './knowledgeService.ts'

// Built-in defaults, kept for tests and scripts. Runtime behavior always reads getConfig(), so the
// RAG_* and KB_* environment variables take effect.
const BUILT_IN = loadConfig({})
const BUILT_IN_GENERAL = BUILT_IN.kb.limitsFor('general')
export const MAX_RETRIEVAL_CHUNKS = BUILT_IN_GENERAL.maxDocuments * BUILT_IN_GENERAL.maxChunksPerDocument
export const MAX_CONTEXT_BYTES = BUILT_IN.rag.maxContextBytes
export const MAX_RESULTS = BUILT_IN.rag.maxResults
export const MIN_SIMILARITY = BUILT_IN.rag.minSimilarity

function retrievalLimits(
  baseLimits?: KnowledgeBaseLimits,
  overrides: Partial<Pick<RetrieveOptions, 'maxResults' | 'maxContextBytes' | 'minSimilarity' | 'maxQuestionChars'>> = {},
) {
  const { kb, rag } = getConfig()
  const base = baseLimits ?? kb.limitsFor('general')
  return {
    maxDocuments: base.maxDocuments,
    maxChunksPerDocument: base.maxChunksPerDocument,
    maxChunks: base.maxDocuments * base.maxChunksPerDocument,
    maxBytes: rag.scanMaxBytes,
    scanBatchRows: rag.scanBatchRows,
    scanTimeBudgetMs: rag.scanTimeBudgetMs,
    incompletePolicy: rag.incompletePolicy,
    maxStoredChunkBytes: kb.maxChunkBytes,
    maxStoredEmbeddingBytes: kb.maxEmbeddingJsonBytes,
    maxContextBytes: overrides.maxContextBytes ?? rag.maxContextBytes,
    maxResults: overrides.maxResults ?? rag.maxResults,
    minSimilarity: overrides.minSimilarity ?? rag.minSimilarity,
    maxQuestionChars: overrides.maxQuestionChars ?? rag.maxQuestionChars,
  }
}

export interface StoredChunk {
  chunkId: number
  documentId: number
  chunkIndex: number
  content: string
  embedding: string
  embeddingModel: string
  embeddingDimensions: number
  title: string
  sourceUrl: string | null
  publishedAt: string | null
}

export interface RetrievalScope {
  baseId?: number
  documentIds?: number[]
}

export interface ScopeStats {
  documentCount: number
  chunkCount: number
  maxChunksPerDocument: number
  identities: Array<{ embeddingModel: string; embeddingDimensions: number }>
}

// A consistent read of one scope: cheap statistics first, then batches in (document id, chunk index) order.
// A batch is roughly `limit` rows; the store may return a little more or less, and an empty batch ends the scan.
export interface RetrievalScan {
  stats: ScopeStats
  next(limit: number): Promise<StoredChunk[]>
  // Idempotent. Pass false to discard the snapshot after a failure.
  close(commit?: boolean): Promise<void>
}

export interface RetrievalStore {
  open(scope: RetrievalScope, signal?: AbortSignal): Promise<RetrievalScan>
}

export function createStaticRetrievalStore(chunks: StoredChunk[]): RetrievalStore {
  return {
    async open(scope, signal) {
      const ids = scope.documentIds ? new Set(scope.documentIds) : undefined
      const selected = chunks
        .filter((chunk) => !ids || ids.has(chunk.documentId))
        .sort((a, b) => a.documentId - b.documentId || a.chunkIndex - b.chunkIndex)
      const perDocument = new Map<number, number>()
      const identities = new Map<string, { embeddingModel: string; embeddingDimensions: number }>()
      for (const chunk of selected) {
        perDocument.set(chunk.documentId, (perDocument.get(chunk.documentId) ?? 0) + 1)
        identities.set(`${chunk.embeddingModel}|${chunk.embeddingDimensions}`, {
          embeddingModel: chunk.embeddingModel, embeddingDimensions: chunk.embeddingDimensions,
        })
      }
      let position = 0
      return {
        stats: {
          documentCount: perDocument.size,
          chunkCount: selected.length,
          maxChunksPerDocument: Math.max(0, ...perDocument.values()),
          identities: [...identities.values()],
        },
        async next(limit) {
          signal?.throwIfAborted()
          const batch = selected.slice(position, position + limit)
          position += batch.length
          return batch
        },
        async close() {},
      }
    },
  }
}

export interface RetrievedChunk {
  chunkId: number
  documentId: number
  chunkIndex: number
  title: string
  sourceUrl: string | null
  publishedAt: string | null
  content: string
  score: number
  truncated: boolean
}

export interface RetrieveOptions {
  signal?: AbortSignal
  baseId?: number
  documentIds?: number[]
  // Collection limits for the base being searched; defaults to the general base.
  limits?: KnowledgeBaseLimits
  maxResults?: number
  maxContextBytes?: number
  minSimilarity?: number
  maxQuestionChars?: number
}

export interface RetrievalResult {
  status: 'ok' | 'empty_collection' | 'no_relevant_sources' | 'incomplete'
  matches: RetrievedChunk[]
  scanned: { chunks: number; total: number; bytes: number }
  // Set with status "incomplete": which scan budget ran out before every chunk was searched.
  reason?: 'time_budget' | 'byte_budget'
}

interface DocumentCountRow extends RowDataPacket { documentCount: number }
interface ChunkCountRow extends RowDataPacket { chunkCount: number }
interface PerDocumentRow extends RowDataPacket { maxChunks: number | null }
interface IdentityRow extends RowDataPacket { embeddingModel: string; embeddingDimensions: number }
interface DocumentRow extends RowDataPacket {
  documentId: number
  title: string
  sourceUrl: string | null
  publishedAt: string | null
}
type ChunkRow = RowDataPacket & Omit<StoredChunk, 'title' | 'sourceUrl' | 'publishedAt'>
interface RetrievalConnection {
  query<T extends RowDataPacket[]>(sql: string, values?: (string | number)[]): Promise<[T, FieldPacket[]]>
  commit(): Promise<void>
  rollback(): Promise<void>
  release(): void
  destroy(): void
}

function scopeSql(scope: RetrievalScope): { where: string; values: number[] } {
  const conditions: string[] = []
  const values: number[] = []
  if (scope.baseId !== undefined) {
    conditions.push('d.knowledge_base_id = ?')
    values.push(scope.baseId)
  }
  if (scope.documentIds) {
    conditions.push(`d.id IN (${scope.documentIds.map(() => '?').join(', ')})`)
    values.push(...scope.documentIds)
  }
  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', values }
}

export function createMysqlRetrievalStore(getPool: () => { getConnection(): Promise<RetrievalConnection> }): RetrievalStore {
  return {
    async open(scope, signal) {
      const connection = await getPool().getConnection()
      let transaction = false
      let destroyed = false
      let closed = false
      const cancel = () => {
        if (!destroyed) {
          destroyed = true
          connection.destroy()
        }
      }
      signal?.addEventListener('abort', cancel, { once: true })
      const close = async (commit = true) => {
        if (closed) return
        closed = true
        signal?.removeEventListener('abort', cancel)
        if (destroyed) return
        try {
          if (transaction) {
            transaction = false
            await (commit ? connection.commit() : connection.rollback())
          }
        } catch (error) {
          connection.destroy()
          destroyed = true
          throw error
        }
        connection.release()
      }
      try {
        if (signal?.aborted) cancel()
        signal?.throwIfAborted()
        await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        signal?.throwIfAborted()
        await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
        transaction = true
        signal?.throwIfAborted()
        const { where, values: baseValues } = scopeSql(scope)
        const [documents] = await connection.query<DocumentCountRow[]>(
          `SELECT COUNT(*) AS documentCount FROM knowledge_documents d ${where}`,
          baseValues,
        )
        signal?.throwIfAborted()
        const [stats] = await connection.query<ChunkCountRow[]>(`
          SELECT COUNT(*) AS chunkCount
          FROM knowledge_chunks c
          JOIN knowledge_documents d ON d.id = c.document_id
          ${where}`,
          baseValues,
        )
        signal?.throwIfAborted()
        const [perDocument] = await connection.query<PerDocumentRow[]>(`
          SELECT MAX(chunkCount) AS maxChunks FROM (
            SELECT COUNT(*) AS chunkCount
            FROM knowledge_chunks c
            JOIN knowledge_documents d ON d.id = c.document_id
            ${where}
            GROUP BY c.document_id
          ) AS per_document`,
          baseValues,
        )
        signal?.throwIfAborted()
        const [identities] = await connection.query<IdentityRow[]>(`
          SELECT DISTINCT c.embedding_model AS embeddingModel, c.embedding_dimensions AS embeddingDimensions
          FROM knowledge_chunks c
          JOIN knowledge_documents d ON d.id = c.document_id
          ${where}
          LIMIT 11`,
          baseValues,
        )
        signal?.throwIfAborted()
        const documentCount = Number(documents[0]?.documentCount)
        const chunkCount = Number(stats[0]?.chunkCount)
        const maxChunksPerDocument = Number(perDocument[0]?.maxChunks ?? 0)
        if (![documentCount, chunkCount, maxChunksPerDocument].every((value) => Number.isSafeInteger(value) && value >= 0)) {
          throw new Error('Invalid RAG knowledge base statistics.')
        }
        const identityList = identities.map((row) => ({
          embeddingModel: String(row.embeddingModel),
          embeddingDimensions: Number(row.embeddingDimensions),
        }))
        // Documents are loaded lazily, after the service has checked documentCount against its limit.
        let documentList: DocumentRow[] | undefined
        let position = 0
        return {
          stats: { documentCount, chunkCount, maxChunksPerDocument, identities: identityList },
          async next(limit: number) {
            signal?.throwIfAborted()
            // A single-table ORDER BY on unique_chunk (document_id, chunk_index) is already index-ordered. Joining
            // documents and ordering across both tables forced a temporary table and filesort of every remaining row.
            documentList ??= (await connection.query<DocumentRow[]>(`
              SELECT d.id AS documentId, d.title, d.source_url AS sourceUrl, d.published_at AS publishedAt
              FROM knowledge_documents d
              ${where}
              ORDER BY d.id`,
              baseValues,
            ))[0]
            signal?.throwIfAborted()
            if (position >= documentList.length) return []
            // Whole documents per batch, so no cursor inside a document is needed.
            const perBatch = Math.max(1, Math.floor(limit / Math.max(1, maxChunksPerDocument)))
            const window = documentList.slice(position, position + perBatch)
            position += window.length
            const [rows] = await connection.query<ChunkRow[]>(`
              SELECT c.id AS chunkId, c.document_id AS documentId, c.chunk_index AS chunkIndex,
                     c.content, CAST(c.embedding AS CHAR) AS embedding,
                     c.embedding_model AS embeddingModel, c.embedding_dimensions AS embeddingDimensions
              FROM knowledge_chunks c
              WHERE c.document_id IN (${window.map(() => '?').join(', ')})
              ORDER BY c.document_id, c.chunk_index`,
              window.map((document) => document.documentId),
            )
            signal?.throwIfAborted()
            const documentsById = new Map(window.map((document) => [document.documentId, document]))
            return rows.map((row): StoredChunk => {
              const document = documentsById.get(row.documentId)
              return {
                chunkId: row.chunkId, documentId: row.documentId, chunkIndex: row.chunkIndex,
                content: row.content, embedding: row.embedding,
                embeddingModel: row.embeddingModel, embeddingDimensions: row.embeddingDimensions,
                title: document?.title as string, sourceUrl: document?.sourceUrl ?? null, publishedAt: document?.publishedAt ?? null,
              }
            })
          },
          close,
        }
      } catch (error) {
        if (signal?.aborted) signal.throwIfAborted()
        await close(false).catch(() => undefined)
        throw error
      }
    },
  }
}

function isValidVector(value: unknown): value is number[] {
  return Array.isArray(value) && value.length === EMBEDDING_DIMENSIONS &&
    value.every((number: unknown) => typeof number === 'number' && Number.isFinite(number)) &&
    value.some((number: number) => number !== 0)
}

function fitMatches(
  ranked: RetrievedChunk[],
  { maxResults, maxContextBytes }: ReturnType<typeof retrievalLimits>,
): RetrievedChunk[] {
  const matches: RetrievedChunk[] = []
  let used = 2
  for (const candidate of ranked.slice(0, maxResults)) {
    const empty = { ...candidate, content: '', truncated: false }
    const overhead = Buffer.byteLength(JSON.stringify(empty), 'utf8') + (matches.length ? 1 : 0)
    let remaining = maxContextBytes - used - overhead
    if (remaining <= 0) break
    let content = ''
    for (const character of candidate.content) {
      const bytes = Buffer.byteLength(JSON.stringify(character).slice(1, -1), 'utf8')
      if (bytes > remaining) break
      content += character
      remaining -= bytes
    }
    if (!content) break
    const match = { ...candidate, content, truncated: content.length < candidate.content.length }
    used += Buffer.byteLength(JSON.stringify(match), 'utf8') + (matches.length ? 1 : 0)
    matches.push(match)
    if (match.truncated) break
  }
  return matches
}

export function createRetrievalService(options: {
  store?: RetrievalStore
  provider?: EmbeddingProvider
  getCollectionEmbeddingModel?: () => Promise<string | null>
  embeddingOptions?: { ollamaBaseUrl?: string; geminiApiKey?: string; preferredProvider?: 'ollama' | 'gemini' }
} = {}) {
  let pool: Pool | undefined
  const store = options.store ?? createMysqlRetrievalStore(() => {
    pool ??= getKnowledgePool()
    return pool
  })

  let cachedProvider: EmbeddingProvider | undefined
  let providerError: Error | undefined

  async function getProvider(): Promise<EmbeddingProvider> {
    if (cachedProvider) return cachedProvider
    if (providerError) throw providerError

    try {
      if (options.provider) {
        cachedProvider = options.provider
      } else {
        const collectionModel = options.getCollectionEmbeddingModel
          ? await options.getCollectionEmbeddingModel()
          : null
        cachedProvider = resolveEmbeddingProvider(collectionModel, options.embeddingOptions)
      }
      return cachedProvider
    } catch (error) {
      providerError = error instanceof Error ? error : new Error(String(error))
      throw providerError
    }
  }

  return {
    async retrieve(question: string, retrieveOptions: RetrieveOptions = {}): Promise<RetrievalResult> {
      const { signal, baseId, documentIds } = retrieveOptions
      const limits = retrievalLimits(retrieveOptions.limits, retrieveOptions)
      if (typeof question !== 'string' || !question.trim() || question.trim().length > limits.maxQuestionChars) {
        throw new KnowledgeError(`Question is required and must be at most ${limits.maxQuestionChars} characters.`)
      }
      if (documentIds && (documentIds.length > CEILINGS.maxDocuments ||
        !documentIds.every((id) => Number.isSafeInteger(id) && id > 0))) {
        throw new KnowledgeError('Document IDs must be positive integers.')
      }
      signal?.throwIfAborted()

      const provider = await getProvider()
      const modelIdentity = await provider.identity()
      signal?.throwIfAborted()

      const query = await provider.embed(question.trim(), 'query', { signal })
      signal?.throwIfAborted()

      if (!isValidVector(query)) throw new Error('Query embedding is invalid.')

      const currentIdentity = await provider.identity()
      if (currentIdentity !== modelIdentity) {
        throw new Error('The embedding model changed during retrieval. Please retry.')
      }
      signal?.throwIfAborted()

      const scope: RetrievalScope = { baseId, documentIds: documentIds ? [...new Set(documentIds)] : undefined }
      if (scope.documentIds?.length === 0) {
        return { status: 'empty_collection', matches: [], scanned: { chunks: 0, total: 0, bytes: 0 } }
      }

      // The scan budget covers opening the snapshot and every batch; it never covers query embedding.
      const scanController = new AbortController()
      const abortScan = () => scanController.abort(signal?.reason)
      signal?.addEventListener('abort', abortScan, { once: true })
      let timedOut = false
      const deadline = performance.now() + limits.scanTimeBudgetMs
      const timer = setTimeout(() => {
        timedOut = true
        scanController.abort(new Error('RAG scan time budget exhausted.'))
      }, limits.scanTimeBudgetMs)

      const top: RetrievedChunk[] = []
      let scan: RetrievalScan | undefined
      let scannedChunks = 0
      let scannedBytes = 0
      let total = 0
      let reason: 'time_budget' | 'byte_budget' | undefined
      try {
        scan = await store.open(scope, scanController.signal)
        const { stats } = scan
        total = stats.chunkCount
        if (stats.chunkCount === 0) {
          await scan.close()
          return { status: 'empty_collection', matches: [], scanned: { chunks: 0, total: 0, bytes: 0 } }
        }
        if (stats.documentCount > limits.maxDocuments || stats.chunkCount > limits.maxChunks ||
          stats.maxChunksPerDocument > limits.maxChunksPerDocument) {
          throw new KnowledgeError('RAG knowledge base exceeds retrieval limits. Reduce or re-ingest the RAG knowledge base before searching.', 409)
        }
        if (stats.identities.length !== 1 || stats.identities[0].embeddingModel !== modelIdentity ||
          stats.identities[0].embeddingDimensions !== EMBEDDING_DIMENSIONS) {
          throw new KnowledgeError('Stored embeddings use a different or unverified model version or dimensions. Re-embed the RAG knowledge base before searching.', 409)
        }

        batches: while (true) {
          scanController.signal.throwIfAborted()
          const batch = await scan.next(limits.scanBatchRows)
          if (batch.length === 0) break
          for (const chunk of batch) {
            if (performance.now() > deadline) {
              reason = 'time_budget'
              break batches
            }
            if (typeof chunk.content !== 'string' || typeof chunk.embedding !== 'string') {
              throw new Error('RAG knowledge base contains invalid chunk data.')
            }
            const rowBytes = Buffer.byteLength(chunk.content) + Buffer.byteLength(chunk.embedding)
            if (scannedBytes + rowBytes > limits.maxBytes) {
              reason = 'byte_budget'
              break batches
            }
            scannedBytes += rowBytes
            scannedChunks++
            const scored = scoreChunk(chunk, query, modelIdentity, limits)
            if (scored) insertTopK(top, scored, limits.maxResults)
          }
        }
        if (!reason && scannedChunks !== total) throw new Error('RAG knowledge base changed or contains missing chunks.')
        await scan.close()
      } catch (error) {
        await scan?.close(false).catch(() => undefined)
        if (timedOut && !signal?.aborted) reason = 'time_budget'
        else throw error
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abortScan)
      }
      signal?.throwIfAborted()

      const scanned = { chunks: scannedChunks, total, bytes: scannedBytes }
      const matches = fitMatches(top, limits)
      if (top.length && !matches.length) throw new Error('The highest-ranked source exceeds the retrieval context budget.')
      if (reason) {
        // Never present a budget-limited scan as a complete search.
        return { status: 'incomplete', matches: limits.incompletePolicy === 'partial' ? matches : [], scanned, reason }
      }
      return matches.length ? { status: 'ok', matches, scanned } : { status: 'no_relevant_sources', matches: [], scanned }
    },
  }
}

function scoreChunk(
  chunk: StoredChunk,
  query: number[],
  modelIdentity: string,
  limits: ReturnType<typeof retrievalLimits>,
): RetrievedChunk | undefined {
  if (chunk.embeddingModel !== modelIdentity || chunk.embeddingDimensions !== EMBEDDING_DIMENSIONS) {
    throw new KnowledgeError('Stored embeddings use a different or unverified model version or dimensions. Re-embed the RAG knowledge base before searching.', 409)
  }
  if (!Number.isSafeInteger(chunk.documentId) || chunk.documentId <= 0 ||
    !Number.isSafeInteger(chunk.chunkId) || chunk.chunkId <= 0 ||
    !Number.isSafeInteger(chunk.chunkIndex) || chunk.chunkIndex < 0 ||
    typeof chunk.title !== 'string' || !chunk.title.trim() || Array.from(chunk.title).length > 255 ||
    typeof chunk.content !== 'string' || !chunk.content.trim() || Buffer.byteLength(chunk.content) > limits.maxStoredChunkBytes ||
    (chunk.sourceUrl !== null && typeof chunk.sourceUrl !== 'string') ||
    (chunk.publishedAt !== null && typeof chunk.publishedAt !== 'string') ||
    typeof chunk.embedding !== 'string' || Buffer.byteLength(chunk.embedding) > limits.maxStoredEmbeddingBytes) {
    throw new Error('RAG knowledge base contains invalid chunk data.')
  }
  if (chunk.sourceUrl !== null) {
    try {
      parseHttpUrl(chunk.sourceUrl)
    } catch {
      throw new Error('RAG knowledge base contains an invalid source URL.')
    }
  }
  let vector: unknown
  try {
    vector = JSON.parse(chunk.embedding)
  } catch {
    throw new Error('RAG knowledge base contains invalid embedding JSON.')
  }
  if (!isValidVector(vector)) throw new Error('RAG knowledge base contains an invalid embedding.')
  const score = cosineSimilarity(query, vector)
  if (score < limits.minSimilarity) return undefined
  return {
    chunkId: chunk.chunkId, documentId: chunk.documentId, chunkIndex: chunk.chunkIndex,
    title: chunk.title, sourceUrl: chunk.sourceUrl, publishedAt: chunk.publishedAt,
    content: chunk.content, score, truncated: false,
  }
}

// Best first, with the deterministic tie-break the full sort used.
function compareRanked(a: RetrievedChunk, b: RetrievedChunk): number {
  return b.score - a.score || a.documentId - b.documentId || a.chunkIndex - b.chunkIndex || a.chunkId - b.chunkId
}

// Keeps only the best `limit` candidates, so memory stays bounded however many rows are scanned.
function insertTopK(top: RetrievedChunk[], candidate: RetrievedChunk, limit: number): void {
  if (top.length >= limit && compareRanked(candidate, top[top.length - 1]) >= 0) return
  let low = 0
  let high = top.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (compareRanked(top[middle], candidate) <= 0) low = middle + 1
    else high = middle
  }
  top.splice(low, 0, candidate)
  if (top.length > limit) top.pop()
}
