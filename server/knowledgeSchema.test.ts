import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { FieldPacket, RowDataPacket } from 'mysql2'
import { migrateKnowledgeSchema } from './knowledgeSchema.ts'

describe('knowledge schema migration', () => {
  it('rejects incompatible tables before making any changes', async () => {
    const queries: string[] = []
    const connection = {
      async query<T extends RowDataPacket[]>(sql: string): Promise<[T, FieldPacket[]]> {
        queries.push(sql)
        const rows: RowDataPacket[] = sql.includes('information_schema.TABLES')
          ? [{ constructor: { name: 'RowDataPacket' }, TABLE_NAME: 'knowledge_documents', ENGINE: 'MyISAM', TABLE_COLLATION: 'utf8mb4_unicode_ci' }]
          : []
        return [rows as T, []]
      },
    }
    await assert.rejects(migrateKnowledgeSchema(connection), /Incompatible existing table knowledge_documents/)
    assert.equal(queries.length, 4)
    assert.ok(queries.every((sql) => sql.includes('information_schema.')))
  })

  it('reports a DDL failure without hiding potential partial changes', async () => {
    const connection = {
      async query<T extends RowDataPacket[]>(sql: string): Promise<[T, FieldPacket[]]> {
        if (sql.startsWith('CREATE TABLE')) throw new Error('test DDL failure')
        const rows: RowDataPacket[] = []
        return [rows as T, []]
      },
    }
    await assert.rejects(migrateKnowledgeSchema(connection), /may have created some tables/)
  })
})
