import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { FieldPacket, ResultSetHeader, RowDataPacket } from 'mysql2'
import { createLegalStore } from './legal/legalStore.ts'

const packet = (value: Record<string, unknown>) => ({
  ...value,
  constructor: { name: 'RowDataPacket' },
}) as RowDataPacket
const rows = <T extends RowDataPacket[]>(values: Record<string, unknown>[]): [T, FieldPacket[]] =>
  [values.map(packet) as T, []]

function fakePool(documentBaseId: number) {
  const calls: Array<{ sql: string; values: (string | number | null)[] }> = []
  const connection = {
    async query<T extends RowDataPacket[]>(sql: string, values: (string | number | null)[] = []): Promise<[T, FieldPacket[]]> {
      calls.push({ sql, values })
      if (sql.includes('GET_LOCK') || sql.includes('RELEASE_LOCK')) return rows<T>([{ acquired: 1 }])
      if (sql.includes('FROM knowledge_documents')) {
        return rows<T>(Number(values[0]) === 41 && Number(values[1]) === documentBaseId ? [{ id: 41 }] : [])
      }
      if (sql.includes('FROM knowledge_chunks')) return rows<T>([{ id: 51 }])
      if (sql.includes('FROM legal_case_documents')) return rows<T>([])
      return rows<T>([])
    },
    async execute<T extends ResultSetHeader = ResultSetHeader>(
      sql: string,
      values: (string | number | null)[] = [],
    ): Promise<[T, FieldPacket[]]> {
      calls.push({ sql, values })
      return [{ affectedRows: 1, insertId: 0 } as T, []]
    },
    async beginTransaction() { calls.push({ sql: 'BEGIN', values: [] }) },
    async commit() { calls.push({ sql: 'COMMIT', values: [] }) },
    async rollback() { calls.push({ sql: 'ROLLBACK', values: [] }) },
    release() { calls.push({ sql: 'RELEASE', values: [] }) },
    destroy() { calls.push({ sql: 'DESTROY', values: [] }) },
  }
  const pool = {
    async getConnection() { return connection },
    async execute<T extends RowDataPacket[]>(sql: string, values: (string | number | null)[] = []): Promise<[T, FieldPacket[]]> {
      calls.push({ sql, values })
      return rows<T>([])
    },
  }
  return { pool, calls }
}

describe('legal metadata store', () => {
  it('refuses to link a document unless it belongs to the legal base', async () => {
    const { pool, calls } = fakePool(1)
    const store = createLegalStore(() => pool)
    await assert.rejects(
      store.linkDocument(2, 7, 41, 'majority', null, 'a'.repeat(64)),
      /outside the legal base/,
    )
    assert.ok(calls.some(({ sql }) => sql === 'ROLLBACK'))
    assert.ok(!calls.some(({ sql }) => sql.includes('INSERT INTO legal_case_documents')))
    assert.ok(calls.some(({ sql }) => sql === 'RELEASE'))
  })

  it('links only a legal-base document transactionally', async () => {
    const { pool, calls } = fakePool(2)
    const store = createLegalStore(() => pool)
    await store.linkDocument(2, 7, 41, 'majority', 'section 1 of 2', 'b'.repeat(64))
    const insert = calls.find(({ sql }) => sql.includes('INSERT INTO legal_case_documents'))
    assert.deepEqual(insert?.values, [7, 41, 'majority', 'section 1 of 2', 'b'.repeat(64)])
    assert.ok(calls.some(({ sql }) => sql === 'COMMIT'))
    assert.ok(!calls.some(({ sql }) => sql === 'ROLLBACK'))
  })

  it('scopes re-embedding reads and writes to the requested legal-base document', async () => {
    const { pool, calls } = fakePool(2)
    const store = createLegalStore(() => pool)
    await store.updateDocumentEmbeddings(2, 41, [{ id: 51, embedding: Array(768).fill(0.1) }], 'model@v1')
    assert.ok(calls.some(({ sql, values }) =>
      sql.includes('knowledge_base_id = ? FOR UPDATE') && values[0] === 41 && values[1] === 2,
    ))
    assert.ok(calls.some(({ sql, values }) =>
      sql.includes('WHERE id = ? AND document_id = ?') && values[3] === 51 && values[4] === 41,
    ))
    assert.ok(calls.some(({ sql }) => sql === 'COMMIT'))
  })
})
