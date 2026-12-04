import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import type { FieldPacket, ResultSetHeader, RowDataPacket } from 'mysql2'
import type { EmbeddingProvider } from './embeddingService.ts'
import {
  createKnowledgeService, createMysqlKnowledgeStore, MAX_DOCUMENT_BYTES, validateDocument,
} from './knowledgeService.ts'
import { loadConfig, setConfig } from './config.ts'
import type { KnowledgeBase } from './knowledgeBases.ts'

const document = { title: ' Article ', content: 'one two three', sourceUrl: 'https://example.com/a', publishedAt: '2024-02-29' }
const vector = Array(768).fill(0.1)
const modelIdentity = `nomic-embed-text@${'a'.repeat(64)}`
const base = (id: number, slug: string, maxDocuments = 20): KnowledgeBase => ({
  id, slug, name: slug,
  limits: { maxDocuments, maxChunksPerDocument: 80, maxDocumentBytes: 100_000 },
})
const fakeRows = <T extends RowDataPacket[]>(rows: RowDataPacket[]): [T, FieldPacket[]] => [rows as T, []]

afterEach(() => setConfig(undefined))

class TestEmbeddingProvider implements EmbeddingProvider {
  calls: string[] = []

  async identity(): Promise<string> {
    return modelIdentity
  }

  async embed(): Promise<number[]> {
    this.calls.push('embed')
    return vector
  }

  async batchEmbed(texts: string[]): Promise<number[][]> {
    return texts.map(() => {
      this.calls.push('embed')
      return vector
    })
  }
}

class ChangeModelProvider implements EmbeddingProvider {
  checks = 0

  async identity(): Promise<string> {
    return this.checks++ === 0 ? modelIdentity : 'different'
  }

  async embed(): Promise<number[]> {
    return vector
  }

  async batchEmbed(texts: string[]): Promise<number[][]> {
    return texts.map(() => vector)
  }
}

class FailingEmbeddingProvider implements EmbeddingProvider {
  release: (() => void) | undefined

  async identity(): Promise<string> {
    return modelIdentity
  }

  async embed(): Promise<number[]> {
    await new Promise<void>((resolve) => { this.release = resolve })
    throw new Error('embedding failure')
  }

  async batchEmbed(): Promise<number[][]> {
    throw new Error('embedding failure')
  }
}

describe('knowledge ingestion', () => {
  it('validates article fields, dates, URLs and size', () => {
    assert.equal(validateDocument(document).title, 'Article')
    assert.equal(validateDocument({ title: 'x', content: 'y' }).publishedAt, null)
    for (const invalid of [
      { ...document, title: ' ' },
      { ...document, title: 'x'.repeat(256) },
      { ...document, content: '' },
      { ...document, sourceUrl: 'file:///etc/passwd' },
      { ...document, sourceUrl: 'https://user:pass@example.com/' },
      { ...document, publishedAt: '2023-02-29' },
      { ...document, publishedAt: '0999-01-01' },
      { ...document, publishedAt: '2024-2-29' },
      { ...document, content: 'é'.repeat(MAX_DOCUMENT_BYTES / 2 + 1) },
    ]) assert.throws(() => validateDocument(invalid))
  })

  it('generates all embeddings before saving and returns the chunk count', async () => {
    const provider = new TestEmbeddingProvider()
    let saved = false
    const service = createKnowledgeService({
      provider,
      resolveBase: async (id) => base(id, 'general'),
      store: { async save(_baseId, _baseSlug, savedDoc, chunks, embeddings) {
        saved = true
        assert.equal(savedDoc.title, 'Article')
        assert.equal(chunks.length, 2)
        assert.equal(embeddings.length, 2)
        return 42
      } },
    })
    const result = await service.ingest(1, { ...document, content: Array(201).fill('word').join(' ') })
    assert.deepEqual(result, { id: 42, chunkCount: 2 })
    assert.equal(provider.calls.length, 2)
    assert.ok(saved)
  })

  it('rejects oversized chunks and excessive chunk counts before embedding', async () => {
    const provider = new TestEmbeddingProvider()
    const service = createKnowledgeService({
      provider,
      resolveBase: async (id) => base(id, 'general'),
      store: { async save() { throw new Error('must not save') } },
    })
    await assert.rejects(service.ingest(1, { ...document, content: 'x'.repeat(32_001) }), /chunk exceeds/)
    await assert.rejects(service.ingest(1, { ...document, content: Array(13_632).fill('a').join(' ') }), /limit of 80 chunks/)
    assert.equal(provider.calls.length, 0)
  })

  it('does not save when embedding fails and bounds concurrent ingestion', async () => {
    let saves = 0
    const provider = new FailingEmbeddingProvider()
    const service = createKnowledgeService({
      provider,
      resolveBase: async (id) => base(id, 'general'),
      store: { async save() { saves++; return 1 } },
    })
    const first = service.ingest(1, document)
    await assert.rejects(service.ingest(1, document), /Another article/)
    assert.ok(provider.release)
    provider.release()
    await assert.rejects(first, /Embedding failed/)
    assert.equal(saves, 0)
  })

  it('does not save if the embedding model changes during ingestion', async () => {
    let saved = false
    const provider = new ChangeModelProvider()
    const service = createKnowledgeService({
      provider,
      resolveBase: async (id) => base(id, 'general'),
      store: { async save() { saved = true; return 1 } },
    })
    await assert.rejects(service.ingest(1, document), /model changed/)
    assert.equal(saved, false)
  })
})

function fakeConnection(options: {
  count?: number
  baseCounts?: Record<number, number>
  failChunk?: boolean
  failRollback?: boolean
  failUnlock?: boolean
  differentModel?: boolean
} = {}) {
  const calls: string[] = []
  const lockNames: string[] = []
  const documentBaseIds: number[] = []
  const connection = {
    async query<T extends RowDataPacket[]>(sql: string, values: (string | number)[] = []): Promise<[T, FieldPacket[]]> {
      calls.push(sql.includes('GET_LOCK') ? 'lock' : sql.includes('RELEASE_LOCK') ? 'unlock' : sql.includes('DISTINCT') ? 'models' : 'count')
      if (sql.includes('GET_LOCK')) lockNames.push(String(values[0]))
      if (sql.includes('RELEASE_LOCK') && options.failUnlock) throw new Error('unlock failure')
      const rows: RowDataPacket[] = sql.includes('DISTINCT')
        ? options.differentModel ? [{ constructor: { name: 'RowDataPacket' }, embedding_model: 'old', embedding_dimensions: 768 }] : []
        : sql.includes('COUNT')
        ? [{ constructor: { name: 'RowDataPacket' }, count: options.baseCounts?.[Number(values[0])] ?? options.count ?? 0 }]
        : [{ constructor: { name: 'RowDataPacket' }, acquired: 1 }]
      return [rows as T, []]
    },
    async execute<T extends ResultSetHeader = ResultSetHeader>(sql: string, values: (string | number | null)[] = []): Promise<[T, FieldPacket[]]> {
      if (sql.includes('knowledge_chunks')) {
        calls.push('chunk')
        if (options.failChunk) throw new Error('insert failure')
      } else {
        calls.push('document')
        documentBaseIds.push(Number(values[0]))
      }
      const result = { insertId: 7 } as ResultSetHeader
      return [result as T, []]
    },
    async beginTransaction() { calls.push('begin') },
    async commit() { calls.push('commit') },
    async rollback() {
      calls.push('rollback')
      if (options.failRollback) throw new Error('rollback failure')
    },
    release() { calls.push('release') },
    destroy() { calls.push('destroy') },
  }
  return { connection, calls, lockNames, documentBaseIds }
}

describe('knowledge MySQL store', () => {
  it('commits document and chunks together under the collection lock', async () => {
    const { connection, calls } = fakeConnection()
    const store = createMysqlKnowledgeStore(() => ({ async getConnection() { return connection } }))
    const id = await store.save(1, 'general', validateDocument(document), ['one', 'two'], [vector, vector], modelIdentity)
    assert.equal(id, 7)
    assert.deepEqual(calls, ['lock', 'begin', 'count', 'models', 'document', 'chunk', 'chunk', 'commit', 'unlock', 'release'])
  })

  it('rolls back failed inserts and rejects a full collection', async () => {
    for (const options of [{ failChunk: true }, { count: 200 }, { differentModel: true }]) {
      const { connection, calls } = fakeConnection(options)
      const store = createMysqlKnowledgeStore(() => ({ async getConnection() { return connection } }))
      await assert.rejects(store.save(1, 'general', validateDocument(document), ['one'], [vector], modelIdentity))
      assert.ok(calls.includes('rollback'))
      assert.ok(!calls.includes('commit'))
      assert.deepEqual(calls.slice(-2), ['unlock', 'release'])
      if (options.count || options.differentModel) assert.ok(!calls.includes('document'))
    }
  })

  it('re-checks environment-configured document limits independently per base under lock', async () => {
    setConfig(loadConfig({
      KB_GENERAL_MAX_DOCUMENTS: '200',
      KB_LEGAL_MAX_DOCUMENTS: '1',
    }))
    const generalDb = fakeConnection({ baseCounts: { 1: 199 } })
    const store = createMysqlKnowledgeStore(() => ({ async getConnection() { return generalDb.connection } }))
    await store.save(1, 'general', validateDocument(document), ['one'], [vector], modelIdentity)
    assert.deepEqual(generalDb.lockNames, ['hypori_kb_1'])
    assert.deepEqual(generalDb.documentBaseIds, [1])

    const legalEmptyDb = fakeConnection({ baseCounts: { 2: 0 } })
    const legalStore = createMysqlKnowledgeStore(() => ({ async getConnection() { return legalEmptyDb.connection } }))
    await legalStore.save(2, 'legal', validateDocument(document), ['one'], [vector], modelIdentity)
    assert.deepEqual(legalEmptyDb.documentBaseIds, [2])

    const legalFullDb = fakeConnection({ baseCounts: { 2: 1 } })
    const fullLegalStore = createMysqlKnowledgeStore(() => ({ async getConnection() { return legalFullDb.connection } }))
    await assert.rejects(
      fullLegalStore.save(2, 'legal', validateDocument(document), ['one'], [vector], modelIdentity),
      /limited to 1 articles/,
    )
    const generalFullDb = fakeConnection({ baseCounts: { 1: 200 } })
    const fullGeneralStore = createMysqlKnowledgeStore(() => ({ async getConnection() { return generalFullDb.connection } }))
    await assert.rejects(
      fullGeneralStore.save(1, 'general', validateDocument(document), ['one'], [vector], modelIdentity),
      /limited to 200 articles/,
    )
  })

  it('uses separate advisory locks per base and rejects a concurrent insert in the same base', async () => {
    const heldLocks = new Set<string>()
    const lockNames: string[] = []
    let insertId = 0
    let signalFirstTransaction: (() => void) | undefined
    const firstTransactionEntered = new Promise<void>((resolve) => { signalFirstTransaction = resolve })
    let releaseFirstTransaction: (() => void) | undefined
    const firstTransactionGate = new Promise<void>((resolve) => { releaseFirstTransaction = resolve })
    let pauseFirstBase = true

    const store = createMysqlKnowledgeStore(() => ({
      async getConnection() {
        let connectionLock: string | null = null
        return {
          async query<T extends RowDataPacket[]>(sql: string, values: (string | number)[] = []): Promise<[T, FieldPacket[]]> {
            if (sql.includes('GET_LOCK')) {
              const lockName = String(values[0])
              lockNames.push(lockName)
              if (heldLocks.has(lockName)) {
                return fakeRows<T>([{ constructor: { name: 'RowDataPacket' }, acquired: 0 }])
              }
              heldLocks.add(lockName)
              connectionLock = lockName
              return fakeRows<T>([{ constructor: { name: 'RowDataPacket' }, acquired: 1 }])
            }
            if (sql.includes('RELEASE_LOCK')) {
              heldLocks.delete(String(values[0]))
              connectionLock = null
              return fakeRows<T>([{ constructor: { name: 'RowDataPacket' }, acquired: 1 }])
            }
            if (sql.includes('COUNT')) {
              return fakeRows<T>([{ constructor: { name: 'RowDataPacket' }, count: 0 }])
            }
            return fakeRows<T>([])
          },
          async execute<T extends ResultSetHeader = ResultSetHeader>(sql: string): Promise<[T, FieldPacket[]]> {
            return [{ insertId: sql.startsWith('INSERT INTO knowledge_documents') ? ++insertId : 0 } as T, []]
          },
          async beginTransaction() {
            if (pauseFirstBase && connectionLock === 'hypori_kb_1') {
              pauseFirstBase = false
              signalFirstTransaction?.()
              await firstTransactionGate
            }
          },
          async commit() {},
          async rollback() {},
          release() {},
          destroy() {},
        }
      },
    }))

    const firstInsert = store.save(1, 'general', validateDocument(document), ['one'], [vector], modelIdentity)
    await firstTransactionEntered
    await assert.rejects(
      store.save(1, 'general', validateDocument(document), ['two'], [vector], modelIdentity),
      /database is busy/i,
    )
    const otherBaseInsert = await store.save(2, 'legal', validateDocument(document), ['legal'], [vector], modelIdentity)
    releaseFirstTransaction?.()

    assert.deepEqual([await firstInsert, otherBaseInsert].sort(), [1, 2])
    assert.deepEqual(lockNames, ['hypori_kb_1', 'hypori_kb_1', 'hypori_kb_2'])
  })

  it('re-embeds and updates only the selected base', async () => {
    const queries: Array<{ sql: string; values: (string | number)[] }> = []
    const chunkUpdates: number[] = []
    const documentUpdates: number[] = []
    const targetIdentity = `gemini-embedding-001@${'b'.repeat(64)}`
    const targetProvider: EmbeddingProvider = {
      async identity() { return targetIdentity },
      async embed() { return vector },
      async batchEmbed(texts) { return texts.map(() => vector) },
    }
    const connection = {
      async query<T extends RowDataPacket[]>(sql: string, values: (string | number)[] = []): Promise<[T, FieldPacket[]]> {
        queries.push({ sql, values })
        if (sql.includes('GET_LOCK') || sql.includes('RELEASE_LOCK')) {
          return fakeRows<T>([{ constructor: { name: 'RowDataPacket' }, acquired: 1 }])
        }
        if (sql.includes('COUNT(*)')) {
          return fakeRows<T>([{ constructor: { name: 'RowDataPacket' }, count: 1 }])
        }
        if (sql.includes('SELECT c.id, c.content')) {
          return fakeRows<T>([{ constructor: { name: 'RowDataPacket' }, id: 22, content: 'legal text' }])
        }
        return fakeRows<T>([])
      },
      async execute<T extends ResultSetHeader = ResultSetHeader>(sql: string, values: (string | number | null)[] = []): Promise<[T, FieldPacket[]]> {
        if (sql.includes('UPDATE knowledge_chunks')) chunkUpdates.push(Number(values[3]))
        if (sql.includes('UPDATE knowledge_documents')) documentUpdates.push(Number(values[1]))
        return [{ affectedRows: 1 } as T, []]
      },
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
      destroy() {},
    }
    const service = createKnowledgeService({
      getPool: () => ({ async getConnection() { return connection } }),
      resolveTargetProvider: () => targetProvider,
    })

    const result = await service.reembed(2, 'gemini')
    assert.deepEqual(result, { chunkCount: 1, newModel: targetIdentity })
    assert.deepEqual(chunkUpdates, [22])
    assert.deepEqual(documentUpdates, [2])
    assert.ok(queries.some(({ sql, values }) =>
      sql.includes('WHERE d.knowledge_base_id = ?') && values[0] === 2,
    ))
  })

  it('destroys connections if rollback or lock release fails', async () => {
    for (const options of [{ failChunk: true, failRollback: true }, { failUnlock: true }]) {
      const { connection, calls } = fakeConnection(options)
      const store = createMysqlKnowledgeStore(() => ({ async getConnection() { return connection } }))
      await assert.rejects(store.save(1, 'general', validateDocument(document), ['one'], [vector], modelIdentity), /could not be confirmed|may have been saved/)
      assert.ok(calls.includes('destroy'))
      assert.ok(!calls.includes('release'))
    }
  })
})
