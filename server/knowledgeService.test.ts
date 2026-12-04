import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { FieldPacket, ResultSetHeader, RowDataPacket } from 'mysql2'
import type { EmbeddingProvider } from './embeddingService.ts'
import {
  createKnowledgeService, createMysqlKnowledgeStore, MAX_DOCUMENT_BYTES, validateDocument,
  type KnowledgeDocument,
} from './knowledgeService.ts'

const document = { title: ' Article ', content: 'one two three', sourceUrl: 'https://example.com/a', publishedAt: '2024-02-29' }
const vector = Array(768).fill(0.1)
const modelIdentity = `nomic-embed-text@${'a'.repeat(64)}`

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
      store: { async save(...args: unknown[]) {
        saved = true
        const compatibility = typeof args[0] !== 'number'
        const savedDoc = (compatibility ? args[0] : args[2]) as KnowledgeDocument
        const chunks = (compatibility ? args[1] : args[3]) as string[]
        const embeddings = (compatibility ? args[2] : args[4]) as number[][] 
        assert.equal(savedDoc.title, 'Article')
        assert.equal(chunks.length, 2)
        assert.equal(embeddings.length, 2)
        return 42
      } },
    })
    const result = await service.ingest({ ...document, content: Array(201).fill('word').join(' ') })
    assert.deepEqual(result, { id: 42, chunkCount: 2 })
    assert.equal(provider.calls.length, 2)
    assert.ok(saved)
  })

  it('rejects oversized chunks and excessive chunk counts before embedding', async () => {
    const provider = new TestEmbeddingProvider()
    const service = createKnowledgeService({
      provider,
      store: { async save() { throw new Error('must not save') } },
    })
    await assert.rejects(service.ingest({ ...document, content: 'x'.repeat(32_001) }), /chunk exceeds/)
    await assert.rejects(service.ingest({ ...document, content: Array(13_632).fill('a').join(' ') }), /limit of 80 chunks/)
    assert.equal(provider.calls.length, 0)
  })

  it('does not save when embedding fails and bounds concurrent ingestion', async () => {
    let saves = 0
    const provider = new FailingEmbeddingProvider()
    const service = createKnowledgeService({
      provider,
      store: { async save() { saves++; return 1 } },
    })
    const first = service.ingest(document)
    await assert.rejects(service.ingest(document), /Another article/)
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
      store: { async save() { saved = true; return 1 } },
    })
    await assert.rejects(service.ingest(document), /model changed/)
    assert.equal(saved, false)
  })
})

function fakeConnection(options: { count?: number; failChunk?: boolean; failRollback?: boolean; failUnlock?: boolean; differentModel?: boolean } = {}) {
  const calls: string[] = []
  const connection = {
    async query<T extends RowDataPacket[]>(sql: string): Promise<[T, FieldPacket[]]> {
      calls.push(sql.includes('GET_LOCK') ? 'lock' : sql.includes('RELEASE_LOCK') ? 'unlock' : sql.includes('DISTINCT') ? 'models' : 'count')
      if (sql.includes('RELEASE_LOCK') && options.failUnlock) throw new Error('unlock failure')
      const rows: RowDataPacket[] = sql.includes('DISTINCT')
        ? options.differentModel ? [{ constructor: { name: 'RowDataPacket' }, embedding_model: 'old', embedding_dimensions: 768 }] : []
        : sql.includes('COUNT')
        ? [{ constructor: { name: 'RowDataPacket' }, count: options.count ?? 0 }]
        : [{ constructor: { name: 'RowDataPacket' }, acquired: 1 }]
      return [rows as T, []]
    },
    async execute<T extends ResultSetHeader = ResultSetHeader>(sql: string): Promise<[T, FieldPacket[]]> {
      if (sql.includes('knowledge_chunks')) {
        calls.push('chunk')
        if (options.failChunk) throw new Error('insert failure')
      } else calls.push('document')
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
  return { connection, calls }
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
    for (const options of [{ failChunk: true }, { count: 20 }, { differentModel: true }]) {
      const { connection, calls } = fakeConnection(options)
      const store = createMysqlKnowledgeStore(() => ({ async getConnection() { return connection } }))
      await assert.rejects(store.save(1, 'general', validateDocument(document), ['one'], [vector], modelIdentity))
      assert.ok(calls.includes('rollback'))
      assert.ok(!calls.includes('commit'))
      assert.deepEqual(calls.slice(-2), ['unlock', 'release'])
      if (options.count || options.differentModel) assert.ok(!calls.includes('document'))
    }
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
