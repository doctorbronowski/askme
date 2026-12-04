import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { FieldPacket, RowDataPacket } from 'mysql2'
import type { EmbeddingProvider } from './embeddingService.ts'
import {
  createMysqlRetrievalStore, createRetrievalService, MAX_CONTEXT_BYTES, MAX_RETRIEVAL_BYTES,
  MAX_RETRIEVAL_CHUNKS, MAX_RESULTS, MIN_SIMILARITY, type StoredChunk,
} from './retrievalService.ts'

const model = `nomic-embed-text@${'a'.repeat(64)}`
const query = [1, ...Array(767).fill(0)]
const vector = (score: number) => JSON.stringify([score, Math.sqrt(1 - score * score), ...Array(766).fill(0)])
const chunk = (id: number, score = 0.9): StoredChunk => ({
  chunkId: id, documentId: id, chunkIndex: 0, content: `Article ${id}`, embedding: vector(score),
  embeddingModel: model, embeddingDimensions: 768, title: `Title ${id}`, sourceUrl: null, publishedAt: null,
})

class TestEmbeddingProvider implements EmbeddingProvider {
  async identity(): Promise<string> {
    return model
  }

  async embed(): Promise<number[]> {
    return query
  }

  async batchEmbed(texts: string[]): Promise<number[][]> {
    return texts.map(() => query)
  }
}

class ChangingModelProvider implements EmbeddingProvider {
  calls = 0

  async identity(): Promise<string> {
    return this.calls++ ? 'changed' : model
  }

  async embed(): Promise<number[]> {
    return query
  }

  async batchEmbed(texts: string[]): Promise<number[][]> {
    return texts.map(() => query)
  }
}

const service = (chunks: StoredChunk[], provider?: EmbeddingProvider) => createRetrievalService({
  store: { async load() { return chunks } },
  provider: provider || new TestEmbeddingProvider(),
})

describe('semantic retrieval', () => {
  it('ranks relevant chunks deterministically and returns source metadata', async () => {
    const first = { ...chunk(3, 0.8), documentId: 1, chunkIndex: 2, sourceUrl: 'https://example.com/', publishedAt: '2024-01-02' }
    const second = { ...chunk(2, 0.8), documentId: 1, chunkIndex: 1 }
    const result = await service([first, chunk(4, 0.1), second, chunk(1, 0.95)]).retrieve(' question ')
    assert.equal(result.status, 'ok')
    assert.deepEqual(result.matches.map((item) => item.chunkId), [1, 2, 3])
    assert.equal(result.matches[2].sourceUrl, 'https://example.com/')
    assert.equal(result.matches[2].publishedAt, '2024-01-02')
    assert.equal(result.matches[0].truncated, false)
  })

  it('reports an empty collection and no relevant sources explicitly', async () => {
    assert.deepEqual(await service([]).retrieve('question'), { status: 'empty_collection', matches: [] })
    assert.deepEqual(await service([chunk(1, MIN_SIMILARITY - 0.01)]).retrieve('question'), { status: 'no_relevant_sources', matches: [] })
    assert.equal((await service([chunk(1, MIN_SIMILARITY + 0.000001)]).retrieve('question')).status, 'ok')
  })

  it('limits results and enforces the serialized UTF-8 context budget', async () => {
    const many = Array.from({ length: 10 }, (_, index) => chunk(index + 1))
    assert.equal((await service(many).retrieve('question')).matches.length, MAX_RESULTS)
    const huge = { ...chunk(1), content: '\u0000😀'.repeat(6_000) }
    const result = await service([huge, chunk(2)]).retrieve('question')
    assert.equal(result.matches.length, 1)
    assert.equal(result.matches[0].truncated, true)
    assert.ok(huge.content.startsWith(result.matches[0].content))
    assert.ok(Buffer.byteLength(JSON.stringify(result.matches)) <= MAX_CONTEXT_BYTES)
  })

  it('rejects invalid questions, incompatible model versions and corrupt vectors', async () => {
    await assert.rejects(service([]).retrieve(' '), /Question is required/)
    await assert.rejects(service([]).retrieve('x'.repeat(501)), /500 characters/)
    for (const bad of [
      { ...chunk(1), embeddingModel: 'nomic-embed-text' },
      { ...chunk(1), embeddingModel: `nomic-embed-text@${'b'.repeat(64)}` },
      { ...chunk(1), embeddingDimensions: 384 },
      { ...chunk(1), embedding: '{' },
      { ...chunk(1), embedding: JSON.stringify(Array(767).fill(0)) },
      { ...chunk(1), embedding: JSON.stringify(Array(768).fill(0)) },
      { ...chunk(1), embedding: JSON.stringify([...Array(767).fill(1), null]) },
      { ...chunk(1), sourceUrl: 'javascript:alert(1)' },
    ]) await assert.rejects(service([chunk(2), bad]).retrieve('question'), /embedding|model version|source URL/i)
  })

  it('surfaces embedding, database and changing-model failures without returning partial results', async () => {
    const provider = new ChangingModelProvider()
    const changed = createRetrievalService({
      store: { async load() { throw new Error('must not load') } },
      provider,
    })
    await assert.rejects(changed.retrieve('question'), /model changed/)
    const badQuery = createRetrievalService({
      store: { async load() { return [] } },
      provider: new class implements EmbeddingProvider {
        async identity() { return model }
        async embed() { return [0] }
        async batchEmbed() { return [[0]] }
      }(),
    })
    await assert.rejects(badQuery.retrieve('question'), /Query embedding is invalid/)
    const brokenStore = createRetrievalService({
      store: { async load() { throw new Error('database offline') } },
      provider: new TestEmbeddingProvider(),
    })
    await assert.rejects(brokenStore.retrieve('question'), /database offline/)
  })

  it('passes an explicit base ID through to the retrieval store', async () => {
    let receivedBaseId: number | undefined
    const scoped = createRetrievalService({
      store: {
        async load(_signal, baseId) {
          receivedBaseId = baseId
          return []
        },
      },
      provider: new TestEmbeddingProvider(),
    })
    assert.deepEqual(await scoped.retrieve('question', undefined, 2), {
      status: 'empty_collection',
      matches: [],
    })
    assert.equal(receivedBaseId, 2)
  })
})

function fakeConnection(options: { documents?: number; chunks?: number; maxChunks?: number; bytes?: number; failFetch?: boolean } = {}) {
  const calls: string[] = []
  const statements: string[] = []
  const queryCalls: Array<{ sql: string; values?: (string | number)[] }> = []
  const row = (fields: object): RowDataPacket => ({ constructor: { name: 'RowDataPacket' }, ...fields })
  const connection = {
    async query<T extends RowDataPacket[]>(sql: string, values?: (string | number)[]): Promise<[T, FieldPacket[]]> {
      statements.push(sql)
      queryCalls.push({ sql, values })
      let rows: RowDataPacket[] = []
      if (sql.includes('COUNT(*) AS documentCount')) {
        calls.push('documents')
        rows = [row({ documentCount: options.documents ?? 1 })]
      } else if (sql.includes('MAX(OCTET_LENGTH')) {
        calls.push('stats')
        rows = [row({ chunkCount: options.chunks ?? 1, maxChunkBytes: 100, maxEmbeddingBytes: 10_000, totalBytes: options.bytes ?? 10_100 })]
      } else if (sql.includes('MAX(chunkCount)')) {
        calls.push('per-document')
        rows = [row({ maxChunks: options.maxChunks ?? 1 })]
      } else if (sql.includes('LEFT JOIN')) {
        calls.push('fetch')
        if (options.failFetch) throw new Error('database read failed')
        rows = [row(chunk(1))]
      } else calls.push(sql.startsWith('SET') ? 'isolation' : 'begin')
      return [rows as T, []]
    },
    async commit() { calls.push('commit') },
    async rollback() { calls.push('rollback') },
    release() { calls.push('release') },
    destroy() { calls.push('destroy') },
  }
  return { connection, calls, statements, queryCalls }
}

describe('retrieval database store', () => {
  it('loads all chunks from a bounded consistent snapshot', async () => {
    const { connection, calls, statements } = fakeConnection()
    const store = createMysqlRetrievalStore(() => ({ async getConnection() { return connection } }))
    const rows = await store.load()
    assert.equal(rows.length, 1)
    const statsQuery = statements.find((sql) => sql.includes('MAX(OCTET_LENGTH'))
    assert.ok(statsQuery?.includes('OCTET_LENGTH(c.content)'))
    assert.ok(statsQuery?.includes('CAST(c.embedding AS CHAR)'))
    assert.deepEqual(calls, ['isolation', 'begin', 'documents', 'stats', 'per-document', 'fetch', 'commit', 'release'])
  })

  it('applies the requested base ID to collection limits and chunk loading', async () => {
    const { connection, queryCalls } = fakeConnection()
    const store = createMysqlRetrievalStore(() => ({ async getConnection() { return connection } }))
    const rows = await store.load(undefined, 2)
    assert.equal(rows.length, 1)

    const selects = queryCalls.filter(({ sql }) => sql.includes('SELECT'))
    assert.equal(selects.length, 4)
    for (const call of selects) assert.deepEqual(call.values, [2])
    assert.match(selects[0].sql, /FROM knowledge_documents WHERE knowledge_base_id = \?/)
    for (const call of selects.slice(1)) assert.match(call.sql, /WHERE d\.knowledge_base_id = \?/)
  })

  it('rejects oversized collections before loading vectors and rolls back', async () => {
    for (const options of [{ documents: 21 }, { chunks: MAX_RETRIEVAL_CHUNKS + 1 }, { maxChunks: 81 }, { bytes: MAX_RETRIEVAL_BYTES + 1 }]) {
      const { connection, calls } = fakeConnection(options)
      const store = createMysqlRetrievalStore(() => ({ async getConnection() { return connection } }))
      await assert.rejects(store.load(), /exceeds retrieval limits/)
      assert.ok(!calls.includes('fetch'))
      assert.deepEqual(calls.slice(-2), ['rollback', 'release'])
    }
  })

  it('rolls back database errors and rejects incomplete snapshots', async () => {
    for (const options of [{ failFetch: true }, { chunks: 2 }]) {
      const { connection, calls } = fakeConnection(options)
      const store = createMysqlRetrievalStore(() => ({ async getConnection() { return connection } }))
      await assert.rejects(store.load())
      assert.deepEqual(calls.slice(-2), ['rollback', 'release'])
    }
  })

  it('destroys a database connection when a retrieval is cancelled', async () => {
    const { connection, calls } = fakeConnection()
    const controller = new AbortController()
    const originalQuery = connection.query
    connection.query = async (sql) => {
      if (sql.includes('COUNT(*) AS documentCount')) controller.abort()
      return originalQuery(sql)
    }
    const store = createMysqlRetrievalStore(() => ({ async getConnection() { return connection } }))
    await assert.rejects(store.load(controller.signal), { name: 'AbortError' })
    assert.ok(calls.includes('destroy'))
    assert.ok(!calls.includes('release'))
  })
})
