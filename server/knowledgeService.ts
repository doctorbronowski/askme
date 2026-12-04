import type { Pool } from 'mysql2/promise'
import type { FieldPacket, ResultSetHeader, RowDataPacket } from 'mysql2'
import { chunkText } from './chunkingService.ts'
import { getConfig, loadConfig } from './config.ts'
import { getKnowledgePool } from './database.ts'
import { configuredEmbeddingProvider, EMBEDDING_DIMENSIONS, type EmbeddingProvider, resolveEmbeddingProvider } from './embeddingService.ts'
import { resolveBaseById } from './knowledgeBases.ts'

// Built-in defaults for the general base, kept for tests and scripts. Runtime limits always come
// from getConfig() so they honor the KB_* environment variables.
const BUILT_IN_GENERAL = loadConfig({}).kb.limitsFor('general')
export const MAX_DOCUMENT_BYTES = BUILT_IN_GENERAL.maxDocumentBytes
export const MAX_CHUNKS = BUILT_IN_GENERAL.maxChunksPerDocument
export const MAX_DOCUMENTS = BUILT_IN_GENERAL.maxDocuments
function generalLimits() {
  return getConfig().kb.limitsFor('general')
}

export class KnowledgeError extends Error {
  status: number

  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

export interface KnowledgeDocument {
  title: string
  content: string
  sourceUrl: string | null
  publishedAt: string | null
}

export function parseHttpUrl(value: string): URL {
  if (value.length > 2048) throw new KnowledgeError('Source URL must be at most 2048 characters.')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new KnowledgeError('Source URL must be a valid HTTP or HTTPS URL.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new KnowledgeError('Source URL must be an HTTP or HTTPS URL without credentials.')
  }
  if (url.href.length > 2048) throw new KnowledgeError('Source URL must be at most 2048 characters.')
  return url
}

export function validateDocument(input: unknown, baseLimits = generalLimits()): KnowledgeDocument {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new KnowledgeError('A document object is required.')
  }
  const { title, content, sourceUrl, publishedAt } = input as Record<string, unknown>
  if (typeof title !== 'string' || !title.trim() || Array.from(title.trim()).length > 255) {
    throw new KnowledgeError('Title is required and must be at most 255 characters.')
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw new KnowledgeError('Article content is required.')
  }
  const limits = baseLimits
  if (Buffer.byteLength(content, 'utf8') > limits.maxDocumentBytes) {
    throw new KnowledgeError(`Article content must be at most ${limits.maxDocumentBytes} UTF-8 bytes.`, 413)
  }
  let normalizedUrl: string | null = null
  if (sourceUrl !== undefined && sourceUrl !== null && sourceUrl !== '') {
    if (typeof sourceUrl !== 'string') throw new KnowledgeError('Source URL must be a string.')
    normalizedUrl = parseHttpUrl(sourceUrl.trim()).href
  }
  let date: string | null = null
  if (publishedAt !== undefined && publishedAt !== null && publishedAt !== '') {
    if (typeof publishedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(publishedAt)) {
      throw new KnowledgeError('Publication date must be a valid YYYY-MM-DD date.')
    }
    const parsed = new Date(`${publishedAt}T00:00:00Z`)
    if (Number(publishedAt.slice(0, 4)) < 1000 || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== publishedAt) {
      throw new KnowledgeError('Publication date must be a valid YYYY-MM-DD date.')
    }
    date = publishedAt
  }
  return { title: title.trim(), content, sourceUrl: normalizedUrl, publishedAt: date }
}

export interface KnowledgeStore {
  save(baseId: number, baseSlug: string, document: KnowledgeDocument, chunks: string[], embeddings: number[][], modelIdentity: string): Promise<number>
  save(document: KnowledgeDocument, chunks: string[], embeddings: number[][], modelIdentity: string): Promise<number>
}

interface CountRow extends RowDataPacket {
  count: number
}
interface LockRow extends RowDataPacket {
  acquired: number | null
}
interface ModelRow extends RowDataPacket {
  embedding_model: string
  embedding_dimensions: number
}

interface KnowledgeConnection {
  query<T extends RowDataPacket[]>(sql: string, values?: (string | number)[]): Promise<[T, FieldPacket[]]>
  execute<T extends ResultSetHeader = ResultSetHeader>(sql: string, values: (string | number | null)[]): Promise<[T, FieldPacket[]]>
  beginTransaction(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  release(): void
  destroy(): void
}

export function createMysqlKnowledgeStore(getPool: () => { getConnection(): Promise<KnowledgeConnection> }): KnowledgeStore {
  return {
    async save(...args: unknown[]) {
      const baseId = typeof args[0] === 'number' ? args[0] as number : 1
      const baseSlug = typeof args[0] === 'number' ? args[1] as string : 'general'
      const document = (typeof args[0] === 'number' ? args[2] : args[0]) as KnowledgeDocument
      const chunks = (typeof args[0] === 'number' ? args[3] : args[1]) as string[]
      const embeddings = (typeof args[0] === 'number' ? args[4] : args[2]) as number[][] 
      const modelIdentity = (typeof args[0] === 'number' ? args[5] : args[3]) as string
      const connection = await getPool().getConnection()
      let locked = false
      let transaction = false
      let destroyed = false
      let failed = false
      let failure: unknown
      let documentId: number | undefined
      try {
        const lockName = `hypori_kb_${baseId}`
        const [lockRows] = await connection.query<LockRow[]>('SELECT GET_LOCK(?, ?) AS acquired', [lockName, getConfig().kb.lockWaitSeconds])
        if (lockRows[0]?.acquired !== 1) {
          throw new KnowledgeError('Knowledge database is busy. Please try again.', 503)
        }
        locked = true
        await connection.beginTransaction()
        transaction = true
        const [rows] = await connection.query<CountRow[]>(
          'SELECT COUNT(*) AS count FROM knowledge_documents WHERE knowledge_base_id = ?',
          [String(baseId)],
        )
        const { maxDocuments } = getConfig().kb.limitsFor(baseSlug)
        if (rows[0].count >= maxDocuments) {
          throw new KnowledgeError(`The RAG knowledge base is limited to ${maxDocuments} articles.`, 409)
        }
        const [models] = await connection.query<ModelRow[]>(
          `SELECT DISTINCT c.embedding_model, c.embedding_dimensions
           FROM knowledge_chunks c
           JOIN knowledge_documents d ON d.id = c.document_id
           WHERE d.knowledge_base_id = ?
           LIMIT 2`,
          [String(baseId)],
        )
        if (models.some((model) => model.embedding_model !== modelIdentity || model.embedding_dimensions !== EMBEDDING_DIMENSIONS)) {
          throw new KnowledgeError('Stored embeddings use a different or unverified model version. Re-embed the RAG knowledge base before adding articles.', 409)
        }
        const [result] = await connection.execute<ResultSetHeader>(
          'INSERT INTO knowledge_documents (knowledge_base_id, title, content, source_url, published_at, embedding_model) VALUES (?, ?, ?, ?, ?, ?)',
          [baseId, document.title, document.content, document.sourceUrl, document.publishedAt, modelIdentity],
        )
        for (let index = 0; index < chunks.length; index++) {
          await connection.execute(
            `INSERT INTO knowledge_chunks
             (document_id, chunk_index, content, embedding, embedding_model, embedding_dimensions)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [result.insertId, index, chunks[index], JSON.stringify(embeddings[index]), modelIdentity, EMBEDDING_DIMENSIONS],
          )
        }
        await connection.commit()
        transaction = false
        documentId = result.insertId
      } catch (error) {
        failed = true
        failure = error
        if (transaction) {
          try {
            await connection.rollback()
          } catch (rollbackError) {
            connection.destroy()
            destroyed = true
            locked = false
            failure = new AggregateError([error, rollbackError], 'Knowledge transaction failed and rollback could not be confirmed.')
          }
        }
      }
      if (locked) {
        try {
          const [rows] = await connection.query<LockRow[]>('SELECT RELEASE_LOCK(?) AS acquired', [`hypori_kb_${baseId}`])
          if (rows[0]?.acquired !== 1) throw new Error('Could not release knowledge ingestion lock.')
        } catch (error) {
          connection.destroy()
          destroyed = true
          failure = failed
            ? new AggregateError([failure, error], 'Knowledge ingestion failed and lock release could not be confirmed.')
            : new Error('Knowledge lock release failed; the article may have been saved.', { cause: error })
          failed = true
        }
      }
      if (!destroyed) connection.release()
      if (failed) throw failure
      if (documentId === undefined) throw new Error('Knowledge insertion returned no document ID.')
      return documentId
    },
  }
}

export function createKnowledgeService(options: {
  store?: KnowledgeStore
  provider?: EmbeddingProvider
  getCollectionEmbeddingModel?: () => Promise<string | null>
} = {}) {
  let pool: Pool | undefined
  const store = options.store ?? createMysqlKnowledgeStore(() => {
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
        cachedProvider = resolveEmbeddingProvider(collectionModel, {
          ollamaBaseUrl: process.env.OLLAMA_BASE_URL,
          geminiApiKey: process.env.GEMINI_API_KEY,
          preferredProvider: configuredEmbeddingProvider(),
        })
      }
      return cachedProvider
    } catch (error) {
      providerError = error instanceof Error ? error : new Error(String(error))
      throw providerError
    }
  }

  const busy = new Map<number, boolean>()
  return {
    async ingest(baseIdOrInput: number | unknown, input?: unknown) {
      const compatibility = typeof baseIdOrInput !== 'number'
      const baseId = compatibility ? 1 : baseIdOrInput as number
      const documentInput = compatibility ? baseIdOrInput : input
      const base = compatibility || typeof process.env.DB_USER !== 'string' || typeof process.env.DB_PASSWORD !== 'string'
        ? { id: 1, slug: 'general', name: 'General', limits: generalLimits() }
        : await resolveBaseById(baseId)
      const { kb } = getConfig()
      const limits = base.limits
      const document = validateDocument(documentInput, limits)
      const chunks = chunkText(document.content, kb.chunkWords, kb.chunkOverlapWords)
      if (chunks.length > limits.maxChunksPerDocument) {
        throw new KnowledgeError(`Article exceeds the limit of ${limits.maxChunksPerDocument} chunks.`, 413)
      }
      if (chunks.some((chunk) => Buffer.byteLength(chunk, 'utf8') > kb.maxChunkBytes)) {
        throw new KnowledgeError(`An article chunk exceeds ${kb.maxChunkBytes} UTF-8 bytes.`, 413)
      }
      if (busy.get(baseId)) throw new KnowledgeError('Another article is being ingested. Please try again.', 503)
      busy.set(baseId, true)
      try {
        const provider = await getProvider()
        const embeddings: number[][] = []
        const deadline = performance.now() + kb.embedTotalBudgetMs
        const budgetMessage = `Article embedding exceeded the ${Math.round(kb.embedTotalBudgetMs / 1000)}-second limit.`

        let modelIdentity: string
        try {
          modelIdentity = await provider.identity()
        } catch {
          console.error('Knowledge embedding model lookup failed.')
          throw new KnowledgeError('Cannot identify the embedding model. Check that your embedding provider is configured and accessible.', 503)
        }

        for (const chunk of chunks) {
          const remaining = deadline - performance.now()
          if (remaining <= 0) throw new KnowledgeError(budgetMessage, 503)
          try {
            embeddings.push(await provider.embed(chunk, 'document', { timeoutMs: Math.min(kb.embedCallTimeoutMs, remaining) }))
          } catch {
            console.error('Knowledge embedding generation failed.')
            throw new KnowledgeError('Embedding failed. Check your embedding provider and try again.', 503)
          }
        }

        const remaining = deadline - performance.now()
        if (remaining <= 0) throw new KnowledgeError(budgetMessage, 503)

        let currentIdentity: string
        try {
          currentIdentity = await provider.identity()
        } catch {
          console.error('Knowledge embedding model lookup failed.')
          throw new KnowledgeError('Cannot confirm the embedding model version.', 503)
        }

        if (currentIdentity !== modelIdentity) {
          throw new KnowledgeError('The embedding model changed during ingestion. Retry the article.', 503)
        }

        const id = compatibility
          ? await store.save(document, chunks, embeddings, modelIdentity)
          : await store.save(baseId, base.slug, document, chunks, embeddings, modelIdentity)
        return { id, chunkCount: chunks.length }
      } finally {
        busy.delete(baseId)
      }
    },

    async reembed(baseIdOrTarget: number | 'ollama' | 'gemini', targetModel?: 'ollama' | 'gemini') {
      const compatibility = typeof baseIdOrTarget !== 'number'
      const baseId = compatibility ? 1 : baseIdOrTarget
      const resolvedTarget = compatibility ? baseIdOrTarget : targetModel
      if (resolvedTarget !== 'ollama' && resolvedTarget !== 'gemini') {
        throw new KnowledgeError('Target must be "ollama" or "gemini".', 400)
      }
      const target = resolvedTarget
      if (busy.get(baseId)) throw new KnowledgeError('Another operation is in progress. Please try again.', 503)
      busy.set(baseId, true)
      try {
        const connection = await (pool ?? getKnowledgePool()).getConnection()
        let locked = false
        let transaction = false
        let destroyed = false

        try {
          // Acquire lock
          const lockName = `hypori_kb_${baseId}`
          const [lockRows] = await connection.query<LockRow[]>('SELECT GET_LOCK(?, ?) AS acquired', [lockName, getConfig().kb.lockWaitSeconds])
          if (lockRows[0]?.acquired !== 1) {
            throw new KnowledgeError('Knowledge database is busy. Please try again.', 503)
          }
          locked = true

          await connection.beginTransaction()
          transaction = true

          const [countRows] = await connection.query<CountRow[]>(
            `SELECT COUNT(*) AS count
             FROM knowledge_chunks c
             JOIN knowledge_documents d ON d.id = c.document_id
             WHERE d.knowledge_base_id = ?`,
            [baseId],
          )
          if (Number(countRows[0]?.count ?? 0) > getConfig().kb.reembedMaxChunks) {
            throw new KnowledgeError(
              `Re-embedding is limited to ${getConfig().kb.reembedMaxChunks} chunks per operation.`,
              413,
            )
          }

          // Get all chunks and their contents
          const [chunks] = await connection.query<
            Array<
              RowDataPacket & {
                id: number
                content: string
              }
            >
          >(`SELECT c.id, c.content
             FROM knowledge_chunks c
             JOIN knowledge_documents d ON d.id = c.document_id
             WHERE d.knowledge_base_id = ?
             ORDER BY c.document_id, c.chunk_index
             LIMIT ?`,
          [baseId, getConfig().kb.reembedMaxChunks])

          if (chunks.length === 0) {
            throw new KnowledgeError('The RAG knowledge base is empty.', 409)
          }

          // Resolve target provider
          const targetProvider = resolveEmbeddingProvider(
            target === 'ollama' ? 'nomic-embed-text@dummy' : 'gemini-embedding-001@768',
          )

          let targetIdentity: string
          try {
            targetIdentity = await targetProvider.identity()
          } catch {
            console.error('Knowledge re-embed target model lookup failed.')
            throw new KnowledgeError(`Cannot identify the target embedding model. Check that ${target} is configured and accessible.`, 503)
          }

          // Embed all chunks with target provider
          const textContents = chunks.map((chunk) => chunk.content)
          const deadline = performance.now() + getConfig().kb.reembedTimeoutMs
          const remaining = deadline - performance.now()

          if (remaining <= 0) throw new KnowledgeError('Re-embed exceeded the time limit.', 503)

          let newEmbeddings: number[][]
          try {
            newEmbeddings = await targetProvider.batchEmbed(textContents, 'document', {
              timeoutMs: remaining,
            })
          } catch (embedError) {
            console.error('Knowledge re-embed generation failed.')
            const reason = embedError instanceof Error ? embedError.message : String(embedError)
            throw new KnowledgeError(`Re-embedding failed: ${reason}`, 503)
          }

          // Verify identity consistency after embedding
          let currentIdentity: string
          try {
            currentIdentity = await targetProvider.identity()
          } catch {
            console.error('Knowledge re-embed model verification failed.')
            throw new KnowledgeError('Cannot confirm the target embedding model version.', 503)
          }

          if (currentIdentity !== targetIdentity) {
            throw new KnowledgeError('The embedding model changed during re-embedding. Retry the operation.', 503)
          }

          // Update only chunks belonging to this base
          for (let i = 0; i < chunks.length; i++) {
            await connection.execute(
              `UPDATE knowledge_chunks 
               SET embedding = ?, embedding_model = ?, embedding_dimensions = ?
               WHERE id = ?`,
              [JSON.stringify(newEmbeddings[i]), targetIdentity, EMBEDDING_DIMENSIONS, chunks[i].id],
            )
          }

          // Update all documents' embedding_model field
          await connection.execute(
            'UPDATE knowledge_documents SET embedding_model = ? WHERE knowledge_base_id = ?',
            [targetIdentity, baseId],
          )

          await connection.commit()
          transaction = false

          return { chunkCount: chunks.length, newModel: targetIdentity }
        } catch (error) {
          if (transaction) {
            try {
              await connection.rollback()
            } catch (rollbackError) {
              connection.destroy()
              destroyed = true
              locked = false
              throw new AggregateError([error, rollbackError], 'Re-embed transaction failed and rollback could not be confirmed.')
            }
          }
          throw error
        } finally {
          if (locked) {
            try {
              const [rows] = await connection.query<LockRow[]>('SELECT RELEASE_LOCK(?) AS acquired', [`hypori_kb_${baseId}`])
              if (rows[0]?.acquired !== 1) {
                console.error('Could not release knowledge lock.')
              }
            } catch (error) {
              connection.destroy()
              destroyed = true
              console.error('Knowledge lock release failed; collection integrity may be compromised.', error)
            }
          }
          if (!destroyed) connection.release()
        }
      } finally {
        busy.delete(baseId)
      }
    },
  }
}
