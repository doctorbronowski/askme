import type { ResultSetHeader, RowDataPacket } from 'mysql2'
import type { Pool } from 'mysql2/promise'
import { createKnowledgePool } from './database.ts'
import { KnowledgeError, MAX_DOCUMENT_BYTES } from './knowledgeService.ts'

export const DOCUMENT_PAGE_SIZE = 10

export interface DocumentSummary {
  id: number
  title: string
  sourceUrl: string | null
  publishedAt: string | null
  chunkCount: number
}

export interface DocumentDetail extends DocumentSummary {
  content: string
}

export interface KnowledgeManagement {
  list(page: number): Promise<{ documents: DocumentSummary[]; page: number; pageSize: number; total: number }>
  get(id: number): Promise<DocumentDetail | null>
  remove(id: number): Promise<boolean>
}

interface DocumentRow extends RowDataPacket, DocumentSummary {}
interface DetailRow extends RowDataPacket, DocumentSummary {
  content: string | null
}
interface CountRow extends RowDataPacket { total: number }

export function createKnowledgeManagement(getPool?: () => Pool): KnowledgeManagement {
  let pool: Pool | undefined
  const getDatabase = getPool ?? (() => {
    pool ??= createKnowledgePool()
    return pool
  })

  return {
    async list(page) {
      const database = getDatabase()
      const [counts] = await database.query<CountRow[]>('SELECT COUNT(*) AS total FROM knowledge_documents')
      const [rows] = await database.execute<DocumentRow[]>(
        `SELECT d.id, d.title, d.source_url AS sourceUrl, d.published_at AS publishedAt,
                (SELECT COUNT(*) FROM knowledge_chunks c WHERE c.document_id = d.id) AS chunkCount
         FROM knowledge_documents d ORDER BY d.id DESC LIMIT ? OFFSET ?`,
        [DOCUMENT_PAGE_SIZE, (page - 1) * DOCUMENT_PAGE_SIZE],
      )
      return { documents: rows, page, pageSize: DOCUMENT_PAGE_SIZE, total: counts[0].total }
    },
    async get(id) {
      const [rows] = await getDatabase().execute<DetailRow[]>(
        `SELECT d.id, d.title, d.source_url AS sourceUrl, d.published_at AS publishedAt,
                (SELECT COUNT(*) FROM knowledge_chunks c WHERE c.document_id = d.id) AS chunkCount,
                CASE WHEN OCTET_LENGTH(d.content) <= ? THEN d.content ELSE NULL END AS content
         FROM knowledge_documents d WHERE d.id = ?`,
        [MAX_DOCUMENT_BYTES, id],
      )
      const row = rows[0]
      if (!row) return null
      if (row.content === null) {
        throw new KnowledgeError('This article exceeds the maximum size for inspection.', 409)
      }
      return { ...row, content: row.content }
    },
    async remove(id) {
      const [result] = await getDatabase().execute<ResultSetHeader>(
        'DELETE FROM knowledge_documents WHERE id = ?',
        [id],
      )
      return result.affectedRows === 1
    },
  }
}
