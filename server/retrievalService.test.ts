import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import type { FieldPacket, RowDataPacket } from 'mysql2'
import { loadConfig, setConfig } from './config.ts'
import type { EmbeddingProvider } from './embeddingService.ts'
import { KnowledgeError } from './knowledgeService.ts'
import {
  createMysqlRetrievalStore, createRetrievalService, createStaticRetrievalStore, MAX_CONTEXT_BYTES,
  MAX_RETRIEVAL_CHUNKS, MAX_RESULTS, MIN_SIMILARITY, type RetrievalScan, type RetrievalStore, type StoredChunk,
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
  store: createStaticRetrievalStore(chunks),
  provider: provider || new TestEmbeddingProvider(),
})

describe('semantic retrieval', () => {
  afterEach(() => setConfig(undefined))

  it('ranks relevant chunks deterministically and returns source metadata', async () => {
    const first = { ...chunk(3, 0.8), documentId: 1, chunkIndex: 2, sourceUrl: 'https://example.com/', publishedAt: '2024-01-02' }
    const second = { ...chunk(2, 0.8), documentId: 1, chunkIndex: 1 }
    const result = await service([first, chunk(4, 0.1), second, chunk(1, 0.95)]).retrieve(' question ')
    assert.equal(result.status, 'ok')
    assert.deepEqual(result.matches.map((item) => item.chunkId), [1, 2, 3])
    assert.equal(result.matches[2].sourceUrl, 'https://example.com/')
    assert.equal(result.matches[2].publishedAt, '2024-01-02')
    assert.equal(result.matches[0].truncated, false)
    assert.equal(result.scanned.chunks, 4)
    assert.equal(result.scanned.total, 4)
  })

  it('reports an empty collection and no relevant sources explicitly', async () => {
    const empty = await service([]).retrieve('question')
    assert.equal(empty.status, 'empty_collection')
    assert.deepEqual(empty.matches, [])
    const unrelated = await service([chunk(1, MIN_SIMILARITY - 0.01)]).retrieve('question')
    assert.equal(unrelated.status, 'no_relevant_sources')
    assert.deepEqual(unrelated.matches, [])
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
      store: { async open() { throw new Error('must not load') } },
      provider,
    })
    await assert.rejects(changed.retrieve('question'), /model changed/)
    const badQuery = createRetrievalService({
      store: createStaticRetrievalStore([]),
      provider: new class implements EmbeddingProvider {
        async identity() { return model }
        async embed() { return [0] }
        async batchEmbed() { return [[0]] }
      }(),
    })
    await assert.rejects(badQuery.retrieve('question'), /Query embedding is invalid/)
    const brokenStore = createRetrievalService({
      store: { async open() { throw new Error('database offline') } },
      provider: new TestEmbeddingProvider(),
    })
    await assert.rejects(brokenStore.retrieve('question'), /database offline/)
  })

  it('passes the base ID and document IDs through to the retrieval store', async () => {
    const scopes: unknown[] = []
    const inner = createStaticRetrievalStore([chunk(1), chunk(2), chunk(3)])
    const scoped = createRetrievalService({
      store: { open(scope, signal) { scopes.push(scope); return inner.open(scope, signal) } },
      provider: new TestEmbeddingProvider(),
    })
    assert.equal((await scoped.retrieve('question', { baseId: 2 })).status, 'ok')
    const filtered = await scoped.retrieve('question', { baseId: 2, documentIds: [3, 3, 1] })
    assert.deepEqual(filtered.matches.map((match) => match.documentId), [1, 3])
    assert.deepEqual(scopes, [{ baseId: 2, documentIds: undefined }, { baseId: 2, documentIds: [3, 1] }])
  })

  it('treats an empty document ID list as an empty collection without opening the store', async () => {
    const result = await createRetrievalService({
      store: { async open() { throw new Error('must not open') } },
      provider: new TestEmbeddingProvider(),
    }).retrieve('question', { baseId: 1, documentIds: [] })
    assert.equal(result.status, 'empty_collection')
    for (const documentIds of [[0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1]]) {
      await assert.rejects(service([chunk(1)]).retrieve('question', { documentIds }), /Document IDs/)
    }
  })

  it('returns the same top matches as a full sort while scanning in several batches', async () => {
    setConfig(loadConfig({ RAG_SCAN_BATCH_ROWS: '7' }))
    const chunks = Array.from({ length: 120 }, (_, index) => ({
      ...chunk(index + 1, 0.6 + ((index * 37) % 39) / 100),
      documentId: (index % 10) + 1,
      chunkIndex: Math.floor(index / 10),
    }))
    const expected = [...chunks]
      .sort((a, b) => JSON.parse(b.embedding)[0] - JSON.parse(a.embedding)[0] || a.documentId - b.documentId || a.chunkIndex - b.chunkIndex || a.chunkId - b.chunkId)
      .slice(0, MAX_RESULTS)
      .map((item) => item.chunkId)
    const inner = createStaticRetrievalStore(chunks)
    const limits: number[] = []
    const batched = createRetrievalService({
      store: {
        async open(scope, signal) {
          const scan = await inner.open(scope, signal)
          return { ...scan, next(limit) { limits.push(limit); return scan.next(limit) } }
        },
      },
      provider: new TestEmbeddingProvider(),
    })
    const result = await batched.retrieve('question')
    assert.equal(result.status, 'ok')
    assert.deepEqual(result.matches.map((item) => item.chunkId), expected)
    assert.equal(result.scanned.chunks, 120)
    assert.equal(limits.length, Math.ceil(120 / 7) + 1)
    assert.ok(limits.every((limit) => limit === 7))
  })

  it('rejects mixed or mismatched stored model identities before scanning any vectors', async () => {
    let scanned = false
    const inner = createStaticRetrievalStore([chunk(1), { ...chunk(2), embeddingModel: 'other-model' }])
    const mixed = createRetrievalService({
      store: {
        async open(scope, signal) {
          const scan = await inner.open(scope, signal)
          return { ...scan, next(limit) { scanned = true; return scan.next(limit) } }
        },
      },
      provider: new TestEmbeddingProvider(),
    })
    await assert.rejects(mixed.retrieve('question'), (error: unknown) => error instanceof KnowledgeError && error.status === 409)
    assert.equal(scanned, false)
    await assert.rejects(
      service([{ ...chunk(1), embeddingDimensions: 384 }]).retrieve('question'),
      (error: unknown) => error instanceof KnowledgeError && error.status === 409,
    )
  })

  it('applies the searched base limits instead of the general limits', async () => {
    setConfig(loadConfig({ KB_GENERAL_MAX_DOCUMENTS: '20' }))
    const chunks = Array.from({ length: 25 }, (_, index) => chunk(index + 1))
    await assert.rejects(service(chunks).retrieve('question'), (error: unknown) => error instanceof KnowledgeError && error.status === 409)
    const legal = await service(chunks).retrieve('question', { limits: { maxDocuments: 200, maxChunksPerDocument: 400, maxDocumentBytes: 1_000_000 } })
    assert.equal(legal.status, 'ok')
    await assert.rejects(
      service([chunk(1), chunk(2), chunk(3)]).retrieve('question', { limits: { maxDocuments: 2, maxChunksPerDocument: 80, maxDocumentBytes: 100_000 } }),
      /exceeds retrieval limits/,
    )
  })

  describe('scan budgets', () => {
    const large = (documentId: number, chunkIndex: number, score = 0.9): StoredChunk => ({
      ...chunk(documentId * 100 + chunkIndex, score), documentId, chunkIndex, content: 'x'.repeat(30_000),
    })
    // 25 chunks of about 31.5 KB are roughly 790 KB and fit a 1 MB budget; 40 chunks do not.
    const bulky = Array.from({ length: 25 }, (_, index) => large(Math.floor(index / 5) + 1, index % 5))

    it('reports an incomplete search when the byte budget is exhausted, never silently', async () => {
      setConfig(loadConfig({ RAG_SCAN_MAX_BYTES: '1000000', RAG_SCAN_BATCH_ROWS: '4' }))
      const complete = await service(bulky).retrieve('question')
      assert.equal(complete.status, 'ok')
      assert.equal(complete.scanned.chunks, 25)

      const withinBudget = Array.from({ length: 40 }, (_, index) => large(Math.floor(index / 8) + 1, index % 8))
      const result = await service(withinBudget).retrieve('question')
      assert.equal(result.status, 'incomplete')
      assert.equal(result.reason, 'byte_budget')
      assert.ok(result.scanned.chunks < result.scanned.total)
      assert.equal(result.scanned.total, 40)
      assert.deepEqual(result.matches, [])
    })

    it('returns the partial matches flagged incomplete only when the policy allows it', async () => {
      setConfig(loadConfig({ RAG_SCAN_MAX_BYTES: '1000000', RAG_INCOMPLETE_POLICY: 'partial' }))
      const withinBudget = Array.from({ length: 40 }, (_, index) => large(Math.floor(index / 8) + 1, index % 8))
      const result = await service(withinBudget).retrieve('question')
      assert.equal(result.status, 'incomplete')
      assert.ok(result.matches.length > 0)
      assert.ok(result.scanned.chunks < result.scanned.total)
    })

    it('reports an incomplete search when the time budget runs out while waiting on the store', async () => {
      setConfig(loadConfig({ RAG_SCAN_TIME_BUDGET_MS: '100', RAG_SCAN_BATCH_ROWS: '2', RAG_INCOMPLETE_POLICY: 'partial' }))
      const closed: boolean[] = []
      const slow: RetrievalStore = {
        async open(scope, signal) {
          const scan = await createStaticRetrievalStore([chunk(1), chunk(2), chunk(3), chunk(4)]).open(scope, signal)
          let calls = 0
          return {
            stats: scan.stats,
            async next(limit) {
              if (calls++ === 0) return scan.next(limit)
              return new Promise<StoredChunk[]>((_resolve, reject) => {
                signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
              })
            },
            async close(commit) { closed.push(commit ?? true) },
          }
        },
      }
      const result = await createRetrievalService({ store: slow, provider: new TestEmbeddingProvider() }).retrieve('question')
      assert.equal(result.status, 'incomplete')
      assert.equal(result.reason, 'time_budget')
      assert.equal(result.scanned.chunks, 2)
      assert.equal(result.matches.length, 2)
      assert.deepEqual(closed, [false])
    })

    it('stops scanning rows once the time budget has passed even if the store ignores the abort', async () => {
      setConfig(loadConfig({ RAG_SCAN_TIME_BUDGET_MS: '100', RAG_SCAN_BATCH_ROWS: '2' }))
      const inner = createStaticRetrievalStore([chunk(1), chunk(2), chunk(3), chunk(4)])
      const unresponsive = createRetrievalService({
        store: {
          async open(scope) {
            // Opened without the abort signal, like a driver that cannot be interrupted.
            const scan = await inner.open(scope)
            return { ...scan, async next(limit) { await new Promise((resolve) => setTimeout(resolve, 150)); return scan.next(limit) } }
          },
        },
        provider: new TestEmbeddingProvider(),
      })
      const result = await unresponsive.retrieve('question')
      assert.equal(result.status, 'incomplete')
      assert.equal(result.reason, 'time_budget')
      assert.equal(result.scanned.chunks, 0)
    })

    it('treats a caller abort as an error rather than an incomplete result', async () => {
      const controller = new AbortController()
      const inner = createStaticRetrievalStore([chunk(1), chunk(2)])
      const aborted = createRetrievalService({
        store: {
          async open(scope, signal) {
            const scan = await inner.open(scope, signal)
            return { ...scan, async next(limit) { controller.abort(); signal?.throwIfAborted(); return scan.next(limit) } }
          },
        },
        provider: new TestEmbeddingProvider(),
      })
      await assert.rejects(aborted.retrieve('question', { signal: controller.signal }), { name: 'AbortError' })
    })

    it('closes the scan once on success and discards the snapshot on failure', async () => {
      const closes: Array<boolean | undefined> = []
      const wrap = (chunks: StoredChunk[]): RetrievalStore => ({
        async open(scope, signal) {
          const scan: RetrievalScan = await createStaticRetrievalStore(chunks).open(scope, signal)
          return { ...scan, async close(commit) { closes.push(commit) } }
        },
      })
      await createRetrievalService({ store: wrap([chunk(1)]), provider: new TestEmbeddingProvider() }).retrieve('question')
      await assert.rejects(createRetrievalService({ store: wrap([chunk(1), { ...chunk(2), embedding: '{' }]), provider: new TestEmbeddingProvider() }).retrieve('question'))
      assert.deepEqual(closes, [undefined, false])
    })
  })
})

function fakeConnection(options: {
  rows?: StoredChunk[]
  documents?: number
  chunks?: number
  maxChunks?: number
  identities?: Array<{ embeddingModel: string; embeddingDimensions: number }>
  failFetch?: boolean
  // When set, scope queries honour `d.knowledge_base_id = ?` / `d.id IN (...)` like the real database.
  baseOf?: Record<number, number>
} = {}) {
  const data = options.rows ?? [chunk(1)]
  const calls: string[] = []
  const queryCalls: Array<{ sql: string; values?: (string | number)[] }> = []
  const row = (fields: object): RowDataPacket => ({ constructor: { name: 'RowDataPacket' }, ...fields })
  const inScope = (sql: string, values: (string | number)[] = []) => {
    if (!options.baseOf || !sql.includes('d.knowledge_base_id = ?')) return data
    const [base, ...ids] = values.map(Number)
    return data.filter((item) => options.baseOf?.[item.documentId] === base && (!sql.includes('d.id IN') || ids.includes(item.documentId)))
  }
  const documentIdsOf = (items: StoredChunk[]) => new Map(items.map((item) => [item.documentId, 0])).size
  const maxPerDocument = (items: StoredChunk[]) => {
    const counts = new Map<number, number>()
    for (const item of items) counts.set(item.documentId, (counts.get(item.documentId) ?? 0) + 1)
    return Math.max(0, ...counts.values())
  }
  const connection = {
    async query<T extends RowDataPacket[]>(sql: string, values?: (string | number)[]): Promise<[T, FieldPacket[]]> {
      queryCalls.push({ sql, values })
      let rows: RowDataPacket[] = []
      if (sql.includes('COUNT(*) AS documentCount')) {
        calls.push('documents')
        rows = [row({ documentCount: options.documents ?? documentIdsOf(inScope(sql, values)) })]
      } else if (sql.includes('MAX(chunkCount)')) {
        calls.push('per-document')
        rows = [row({ maxChunks: options.maxChunks ?? maxPerDocument(inScope(sql, values)) })]
      } else if (sql.includes('COUNT(*) AS chunkCount')) {
        calls.push('stats')
        rows = [row({ chunkCount: options.chunks ?? inScope(sql, values).length })]
      } else if (sql.includes('DISTINCT c.embedding_model')) {
        calls.push('identities')
        rows = (options.identities ?? [{ embeddingModel: model, embeddingDimensions: 768 }]).map(row)
      } else if (sql.includes('d.id AS documentId')) {
        calls.push('document-list')
        const seen = new Set<number>()
        rows = inScope(sql, values)
          .filter((item) => !seen.has(item.documentId) && seen.add(item.documentId))
          .sort((a, b) => a.documentId - b.documentId)
          .map((item) => row({ documentId: item.documentId, title: item.title, sourceUrl: item.sourceUrl, publishedAt: item.publishedAt }))
      } else if (sql.includes('ORDER BY c.document_id')) {
        calls.push('fetch')
        if (options.failFetch) throw new Error('database read failed')
        const ids = new Set((values ?? []).map(Number))
        rows = data
          .filter((item) => ids.has(item.documentId))
          .sort((a, b) => a.documentId - b.documentId || a.chunkIndex - b.chunkIndex)
          .map(row)
      } else calls.push(sql.startsWith('SET') ? 'isolation' : 'begin')
      return [rows as T, []]
    },
    async commit() { calls.push('commit') },
    async rollback() { calls.push('rollback') },
    release() { calls.push('release') },
    destroy() { calls.push('destroy') },
  }
  return { connection, calls, queryCalls }
}

describe('retrieval database store', () => {
  afterEach(() => setConfig(undefined))

  const mysqlService = (connection: ReturnType<typeof fakeConnection>['connection']) => createRetrievalService({
    store: createMysqlRetrievalStore(() => ({ async getConnection() { return connection } })),
    provider: new TestEmbeddingProvider(),
  })
  const ordered = (count: number, perDocument = 2) => Array.from({ length: count }, (_, index) => ({
    ...chunk(index + 1), documentId: Math.floor(index / perDocument) + 1, chunkIndex: index % perDocument,
  }))

  it('reads cheap scope statistics, then whole-document windows, from one consistent snapshot', async () => {
    setConfig(loadConfig({ RAG_SCAN_BATCH_ROWS: '2' }))
    const { connection, calls, queryCalls } = fakeConnection({ rows: ordered(5) })
    const result = await mysqlService(connection).retrieve('question')
    assert.equal(result.status, 'ok')
    assert.equal(result.scanned.chunks, 5)
    assert.deepEqual(calls, [
      'isolation', 'begin', 'documents', 'stats', 'per-document', 'identities', 'document-list',
      'fetch', 'fetch', 'fetch', 'commit', 'release',
    ])
    // Statistics must not read the embedding payloads, which would double the I/O of every question.
    const statistics = queryCalls.filter(({ sql }) => /COUNT\(\*\) AS|MAX\(chunkCount\)|DISTINCT/.test(sql))
    assert.equal(statistics.length, 4)
    for (const { sql } of statistics) assert.doesNotMatch(sql, /OCTET_LENGTH|\.embedding\b(?!_)/)
  })

  it('fetches each window with a single-table, index-ordered query and no cross-table sort', async () => {
    setConfig(loadConfig({ RAG_SCAN_BATCH_ROWS: '4' }))
    const { connection, queryCalls } = fakeConnection({ rows: ordered(5) })
    await mysqlService(connection).retrieve('question')
    const fetches = queryCalls.filter(({ sql }) => sql.includes('ORDER BY c.document_id'))
    assert.equal(fetches.length, 2)
    assert.deepEqual(fetches[0].values, [1, 2])
    assert.deepEqual(fetches[1].values, [3])
    for (const fetch of fetches) {
      assert.match(fetch.sql, /FROM knowledge_chunks c\s+WHERE c\.document_id IN \((\?(, )?)+\)\s+ORDER BY c\.document_id, c\.chunk_index\s*$/)
      assert.doesNotMatch(fetch.sql, /JOIN|knowledge_documents|LIMIT/)
    }
  })

  it('takes the base and document filters from the snapshot document list, not from the chunk queries', async () => {
    setConfig(loadConfig({ RAG_SCAN_BATCH_ROWS: '2' }))
    const { connection, queryCalls } = fakeConnection({ rows: ordered(4) })
    const result = await mysqlService(connection).retrieve('question', { baseId: 2 })
    assert.equal(result.status, 'ok')
    const scoped = queryCalls.filter(({ sql }) => /COUNT\(\*\) AS|MAX\(chunkCount\)|DISTINCT|d\.id AS documentId/.test(sql))
    assert.equal(scoped.length, 5)
    for (const call of scoped) {
      assert.deepEqual(call.values, [2])
      assert.match(call.sql, /WHERE d\.knowledge_base_id = \?/)
    }
    assert.match(scoped.at(-1)?.sql ?? '', /FROM knowledge_documents d\s+WHERE d\.knowledge_base_id = \?\s+ORDER BY d\.id/)
    const fetches = queryCalls.filter(({ sql }) => sql.includes('ORDER BY c.document_id'))
    assert.deepEqual(fetches.map(({ values }) => values), [[1], [2]])

    const filtered = fakeConnection({ rows: ordered(4) })
    await mysqlService(filtered.connection).retrieve('question', { baseId: 2, documentIds: [3, 1] })
    const filteredScope = filtered.queryCalls.filter(({ sql }) => /COUNT\(\*\) AS|MAX\(chunkCount\)|DISTINCT|d\.id AS documentId/.test(sql))
    assert.equal(filteredScope.length, 5)
    for (const call of filteredScope) {
      assert.match(call.sql, /d\.knowledge_base_id = \? AND d\.id IN \(\?, \?\)/)
      assert.deepEqual(call.values, [2, 3, 1])
    }
  })

  it('never returns chunks from another base, even when document IDs from another base are requested', async () => {
    setConfig(loadConfig({ RAG_SCAN_BATCH_ROWS: '2' }))
    const rows = ordered(8)
    const baseOf = { 1: 1, 2: 1, 3: 2, 4: 2 }
    const ids = (result: { matches: Array<{ documentId: number }> }) => [...new Set(result.matches.map((match) => match.documentId))].sort()

    const legal = fakeConnection({ rows, baseOf })
    const legalResult = await mysqlService(legal.connection).retrieve('question', { baseId: 2 })
    assert.equal(legalResult.status, 'ok')
    assert.deepEqual(ids(legalResult), [3, 4])
    assert.equal(legalResult.scanned.total, 4)
    assert.deepEqual(legal.queryCalls.filter(({ sql }) => sql.includes('ORDER BY c.document_id')).map(({ values }) => values), [[3], [4]])

    const general = fakeConnection({ rows, baseOf })
    assert.deepEqual(ids(await mysqlService(general.connection).retrieve('question', { baseId: 1 })), [1, 2])

    // Document 1 belongs to base 1, so asking for it inside base 2 must find nothing of it.
    const mixed = fakeConnection({ rows, baseOf })
    const mixedResult = await mysqlService(mixed.connection).retrieve('question', { baseId: 2, documentIds: [1, 3] })
    assert.deepEqual(ids(mixedResult), [3])
    assert.equal(mixedResult.scanned.total, 2)
    assert.ok(mixed.queryCalls.filter(({ sql }) => sql.includes('ORDER BY c.document_id')).every(({ values }) => !values?.includes(1)))

    const none = await mysqlService(fakeConnection({ rows, baseOf }).connection).retrieve('question', { baseId: 2, documentIds: [1] })
    assert.equal(none.status, 'empty_collection')
  })

  it('rejects oversized collections before loading vectors and rolls back', async () => {
    for (const options of [{ documents: 201 }, { chunks: MAX_RETRIEVAL_CHUNKS + 1 }, { maxChunks: 81 }]) {
      const { connection, calls } = fakeConnection(options)
      await assert.rejects(mysqlService(connection).retrieve('question'), /exceeds retrieval limits/)
      assert.ok(!calls.includes('fetch'))
      assert.deepEqual(calls.slice(-2), ['rollback', 'release'])
    }
  })

  it('rejects mixed or mismatched stored identities before loading vectors', async () => {
    for (const identities of [
      [{ embeddingModel: model, embeddingDimensions: 768 }, { embeddingModel: 'other', embeddingDimensions: 768 }],
      [{ embeddingModel: 'other', embeddingDimensions: 768 }],
      [{ embeddingModel: model, embeddingDimensions: 384 }],
    ]) {
      const { connection, calls } = fakeConnection({ identities })
      await assert.rejects(mysqlService(connection).retrieve('question'), (error: unknown) => error instanceof KnowledgeError && error.status === 409)
      assert.ok(!calls.includes('fetch'))
      assert.deepEqual(calls.slice(-2), ['rollback', 'release'])
    }
  })

  it('rolls back database errors and rejects incomplete snapshots', async () => {
    for (const options of [{ failFetch: true }, { chunks: 2 }]) {
      const { connection, calls } = fakeConnection(options)
      await assert.rejects(mysqlService(connection).retrieve('question'))
      assert.deepEqual(calls.slice(-2), ['rollback', 'release'])
    }
  })

  it('ends the snapshot cleanly when the byte budget stops the scan early', async () => {
    setConfig(loadConfig({ RAG_SCAN_BATCH_ROWS: '10', RAG_SCAN_MAX_BYTES: '1000000' }))
    const rows = ordered(40, 8).map((item) => ({ ...item, content: 'x'.repeat(30_000) }))
    const { connection, calls } = fakeConnection({ rows })
    const result = await mysqlService(connection).retrieve('question')
    assert.equal(result.status, 'incomplete')
    assert.equal(result.reason, 'byte_budget')
    assert.deepEqual(calls.slice(-2), ['commit', 'release'])
  })

  it('destroys the connection when the time budget interrupts a query', async () => {
    setConfig(loadConfig({ RAG_SCAN_BATCH_ROWS: '2', RAG_SCAN_TIME_BUDGET_MS: '100' }))
    const { connection, calls } = fakeConnection({ rows: ordered(6) })
    const originalQuery = connection.query
    connection.query = async (sql, values) => {
      if (sql.includes('ORDER BY c.document_id')) await new Promise((resolve) => setTimeout(resolve, 150))
      return originalQuery(sql, values)
    }
    const result = await mysqlService(connection).retrieve('question')
    assert.equal(result.status, 'incomplete')
    assert.equal(result.reason, 'time_budget')
    assert.ok(calls.includes('destroy'))
    assert.ok(!calls.includes('release'))
  })

  it('destroys a database connection when a retrieval is cancelled', async () => {
    const { connection, calls } = fakeConnection()
    const controller = new AbortController()
    const originalQuery = connection.query
    connection.query = async (sql, values) => {
      if (sql.includes('COUNT(*) AS documentCount')) controller.abort()
      return originalQuery(sql, values)
    }
    await assert.rejects(mysqlService(connection).retrieve('question', { signal: controller.signal }), { name: 'AbortError' })
    assert.ok(calls.includes('destroy'))
    assert.ok(!calls.includes('release'))
  })
})
