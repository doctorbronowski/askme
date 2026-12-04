import type { FieldPacket, RowDataPacket } from 'mysql2'
import type { Pool } from 'mysql2/promise'
import { getConfig, loadConfig } from './config.ts'
import { getKnowledgePool } from './database.ts'
import { cosineSimilarity, EMBEDDING_DIMENSIONS, type EmbeddingProvider, resolveEmbeddingProvider } from './embeddingService.ts'
import { KnowledgeError, parseHttpUrl } from './knowledgeService.ts'

// Built-in defaults, kept for tests and scripts. Runtime behavior always reads getConfig(), so the
// RAG_* and KB_* environment variables take effect.
const BUILT_IN = loadConfig({})
const BUILT_IN_GENERAL = BUILT_IN.kb.limitsFor('general')
export const MAX_RETRIEVAL_CHUNKS = BUILT_IN_GENERAL.maxDocuments * BUILT_IN_GENERAL.maxChunksPerDocument
export const MAX_RETRIEVAL_BYTES = BUILT_IN.rag.scanMaxBytes
export const MAX_CONTEXT_BYTES = BUILT_IN.rag.maxContextBytes
export const MAX_RESULTS = BUILT_IN.rag.maxResults
export const MIN_SIMILARITY = BUILT_IN.rag.minSimilarity

function retrievalLimits() {
  const { kb, rag } = getConfig()
  const general = kb.limitsFor('general')
  return {
    maxDocuments: general.maxDocuments,
    maxChunksPerDocument: general.maxChunksPerDocument,
    maxChunks: general.maxDocuments * general.maxChunksPerDocument,
    maxBytes: rag.scanMaxBytes,
    maxStoredChunkBytes: kb.maxChunkBytes,
    maxStoredEmbeddingBytes: kb.maxEmbeddingJsonBytes,
    maxContextBytes: rag.maxContextBytes,
    maxResults: rag.maxResults,
    minSimilarity: rag.minSimilarity,
    maxQuestionChars: rag.maxQuestionChars,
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

export interface RetrievalStore {
  load(signal?: AbortSignal, baseId?: number): Promise<StoredChunk[]>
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

interface DocumentCountRow extends RowDataPacket { documentCount: number }
interface ChunkStatsRow extends RowDataPacket {
  chunkCount: number
  maxChunkBytes: number | null
  maxEmbeddingBytes: number | null
  totalBytes: number | string | null
}
interface PerDocumentRow extends RowDataPacket { maxChunks: number | null }
interface ChunkRow extends RowDataPacket, StoredChunk {}
interface RetrievalConnection {
  query<T extends RowDataPacket[]>(sql: string, values?: (string | number)[]): Promise<[T, FieldPacket[]]>
  commit(): Promise<void>
  rollback(): Promise<void>
  release(): void
  destroy(): void
}

export function createMysqlRetrievalStore(getPool: () => { getConnection(): Promise<RetrievalConnection> }): RetrievalStore {
  return {
    async load(signal, baseId) {
      const connection = await getPool().getConnection()
      let transaction = false
      let destroyed = false
      const cancel = () => {
        if (!destroyed) {
          destroyed = true
          connection.destroy()
        }
      }
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        if (signal?.aborted) cancel()
        signal?.throwIfAborted()
        await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        signal?.throwIfAborted()
        await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
        transaction = true
        signal?.throwIfAborted()
        const baseFilter = baseId === undefined ? '' : ' WHERE knowledge_base_id = ?'
        const baseValues = baseId === undefined ? [] : [baseId]
        const [documents] = await connection.query<DocumentCountRow[]>(
          `SELECT COUNT(*) AS documentCount FROM knowledge_documents${baseFilter}`,
          baseValues,
        )
        signal?.throwIfAborted()
        const [stats] = await connection.query<ChunkStatsRow[]>(`
          SELECT COUNT(*) AS chunkCount,
                 MAX(OCTET_LENGTH(c.content)) AS maxChunkBytes,
                 MAX(OCTET_LENGTH(CAST(c.embedding AS CHAR))) AS maxEmbeddingBytes,
                 SUM(OCTET_LENGTH(c.content) + OCTET_LENGTH(CAST(c.embedding AS CHAR))) AS totalBytes
          FROM knowledge_chunks c
          JOIN knowledge_documents d ON d.id = c.document_id
          ${baseId === undefined ? '' : 'WHERE d.knowledge_base_id = ?'}`,
          baseValues,
        )
        signal?.throwIfAborted()
        const [perDocument] = await connection.query<PerDocumentRow[]>(`
          SELECT MAX(chunkCount) AS maxChunks FROM (
            SELECT COUNT(*) AS chunkCount
            FROM knowledge_chunks c
            JOIN knowledge_documents d ON d.id = c.document_id
            ${baseId === undefined ? '' : 'WHERE d.knowledge_base_id = ?'}
            GROUP BY c.document_id
          ) AS per_document`,
          baseValues,
        )
        signal?.throwIfAborted()
        const documentCount = Number(documents[0]?.documentCount)
        const chunkCount = Number(stats[0]?.chunkCount)
        const totalBytes = Number(stats[0]?.totalBytes ?? 0)
        const maxChunkBytes = Number(stats[0]?.maxChunkBytes ?? 0)
        const maxEmbeddingBytes = Number(stats[0]?.maxEmbeddingBytes ?? 0)
        const maxChunks = Number(perDocument[0]?.maxChunks ?? 0)
        if (![documentCount, chunkCount, totalBytes, maxChunkBytes, maxEmbeddingBytes, maxChunks]
          .every((value) => Number.isSafeInteger(value) && value >= 0)) {
          throw new Error('Invalid RAG knowledge base statistics.')
        }
        const limits = retrievalLimits()
        if (documentCount > limits.maxDocuments || chunkCount > limits.maxChunks || maxChunks > limits.maxChunksPerDocument ||
          totalBytes > limits.maxBytes || maxChunkBytes > limits.maxStoredChunkBytes ||
          maxEmbeddingBytes > limits.maxStoredEmbeddingBytes) {
          throw new KnowledgeError('RAG knowledge base exceeds retrieval limits. Reduce or re-ingest the RAG knowledge base before searching.', 409)
        }
        const [rows] = await connection.query<ChunkRow[]>(`
          SELECT c.id AS chunkId, c.document_id AS documentId, c.chunk_index AS chunkIndex,
                 c.content, CAST(c.embedding AS CHAR) AS embedding,
                 c.embedding_model AS embeddingModel, c.embedding_dimensions AS embeddingDimensions,
                 d.title, d.source_url AS sourceUrl, d.published_at AS publishedAt
          FROM knowledge_chunks c LEFT JOIN knowledge_documents d ON d.id = c.document_id
          ${baseId === undefined ? '' : 'WHERE d.knowledge_base_id = ?'}
          ORDER BY c.document_id, c.chunk_index, c.id
          LIMIT ${limits.maxChunks + 1}`,
          baseValues,
        )
        signal?.throwIfAborted()
        if (rows.length !== chunkCount) throw new Error('RAG knowledge base changed or contains missing chunks.')
        await connection.commit()
        transaction = false
        signal?.throwIfAborted()
        return rows
      } catch (error) {
        if (signal?.aborted) signal.throwIfAborted()
        if (transaction && !destroyed) {
          try {
            await connection.rollback()
          } catch (rollbackError) {
            connection.destroy()
            destroyed = true
            throw new AggregateError([error, rollbackError], 'Knowledge retrieval failed and rollback could not be confirmed.')
          }
        }
        throw error
      } finally {
        signal?.removeEventListener('abort', cancel)
        if (!destroyed) connection.release()
      }
    },
  }
}

function isValidVector(value: unknown): value is number[] {
  return Array.isArray(value) && value.length === EMBEDDING_DIMENSIONS &&
    value.every((number: unknown) => typeof number === 'number' && Number.isFinite(number)) &&
    value.some((number: number) => number !== 0)
}

function fitMatches(ranked: RetrievedChunk[]): RetrievedChunk[] {
  const { maxResults, maxContextBytes } = retrievalLimits()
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
    async retrieve(question: string, signal?: AbortSignal, baseId?: number): Promise<{ status: 'ok' | 'empty_collection' | 'no_relevant_sources'; matches: RetrievedChunk[] }> {
      const limits = retrievalLimits()
      if (typeof question !== 'string' || !question.trim() || question.trim().length > limits.maxQuestionChars) {
        throw new KnowledgeError(`Question is required and must be at most ${limits.maxQuestionChars} characters.`)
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

      const chunks = await store.load(signal, baseId)
      signal?.throwIfAborted()

      if (chunks.length > limits.maxChunks) throw new Error('RAG knowledge base exceeds retrieval limits.')
      if (chunks.length === 0) return { status: 'empty_collection', matches: [] }

      const ranked: RetrievedChunk[] = []
      for (const chunk of chunks) {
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
        if (score >= limits.minSimilarity) {
          ranked.push({
            chunkId: chunk.chunkId, documentId: chunk.documentId, chunkIndex: chunk.chunkIndex,
            title: chunk.title, sourceUrl: chunk.sourceUrl, publishedAt: chunk.publishedAt,
            content: chunk.content, score, truncated: false,
          })
        }
      }
      ranked.sort((a, b) => b.score - a.score || a.documentId - b.documentId || a.chunkIndex - b.chunkIndex || a.chunkId - b.chunkId)
      const matches = fitMatches(ranked)
      if (ranked.length && !matches.length) throw new Error('The highest-ranked source exceeds the retrieval context budget.')
      return matches.length ? { status: 'ok', matches } : { status: 'no_relevant_sources', matches: [] }
    },
  }
}
