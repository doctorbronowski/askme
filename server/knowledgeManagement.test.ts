import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Pool } from 'mysql2/promise'
import type { ResultSetHeader } from 'mysql2'
import { createKnowledgeManagement } from './knowledgeManagement.ts'
import type { KnowledgeBase } from './knowledgeBases.ts'

interface TestDocument {
  id: number
  knowledge_base_id: number
  title: string
  content: string
  source_url: string | null
  published_at: string | null
}

describe('base-scoped knowledge management', () => {
  it('does not inspect or delete another base document', async () => {
    const documents: TestDocument[] = [
      { id: 1, knowledge_base_id: 1, title: 'General', content: 'General text', source_url: null, published_at: null },
      { id: 2, knowledge_base_id: 2, title: 'Legal', content: 'Legal text', source_url: null, published_at: null },
    ]
    const sqlCalls: Array<{ sql: string; values: (string | number | null)[] }> = []
    const pool = {
      async execute<T extends ResultSetHeader = ResultSetHeader>(
        sql: string,
        values: (string | number | null)[] = [],
      ): Promise<[T, []]> {
        sqlCalls.push({ sql, values })
        let result: unknown
        if (sql.includes('COUNT(*) AS total')) {
          result = [{ total: documents.filter((doc) => doc.knowledge_base_id === Number(values[0])).length }]
        } else if (sql.includes('FROM knowledge_documents d WHERE d.knowledge_base_id = ? ORDER BY')) {
          result = documents
            .filter((doc) => doc.knowledge_base_id === Number(values[0]))
            .map((doc) => ({
              id: doc.id, title: doc.title, sourceUrl: doc.source_url,
              publishedAt: doc.published_at, chunkCount: 1,
            }))
        } else if (sql.includes('CASE WHEN OCTET_LENGTH')) {
          const doc = documents.find((item) => item.knowledge_base_id === Number(values[1]) && item.id === Number(values[2]))
          result = doc ? [{
            id: doc.id, title: doc.title, sourceUrl: doc.source_url,
            publishedAt: doc.published_at, chunkCount: 1, content: doc.content,
          }] : []
        } else if (sql.startsWith('DELETE FROM knowledge_documents')) {
          const index = documents.findIndex((doc) =>
            doc.knowledge_base_id === Number(values[0]) && doc.id === Number(values[1]),
          )
          if (index >= 0) documents.splice(index, 1)
          result = { affectedRows: index >= 0 ? 1 : 0 }
        } else {
          throw new Error(`Unexpected SQL in test: ${sql}`)
        }
        return [result as T, []]
      },
    } as unknown as Pool

    const knowledge = createKnowledgeManagement({
      getPool: () => pool,
      async resolveBase(id): Promise<KnowledgeBase> {
        return {
          id,
          slug: id === 1 ? 'general' : 'legal',
          name: id === 1 ? 'General' : 'Legal',
          limits: { maxDocuments: 200, maxChunksPerDocument: 80, maxDocumentBytes: 100_000 },
        }
      },
    })

    assert.equal((await knowledge.list(1, 1)).total, 1)
    assert.equal((await knowledge.list(2, 1)).total, 1)
    assert.equal(await knowledge.get(2, 1), null)
    assert.equal(await knowledge.remove(2, 1), false)
    assert.equal(await knowledge.remove(2, 2), true)
    assert.deepEqual(documents.map(({ id, knowledge_base_id }) => ({ id, knowledge_base_id })), [
      { id: 1, knowledge_base_id: 1 },
    ])
    assert.ok(sqlCalls.filter(({ sql }) => sql.startsWith('DELETE')).every(({ sql }) =>
      sql.includes('WHERE knowledge_base_id = ? AND id = ?'),
    ))
  })
})
