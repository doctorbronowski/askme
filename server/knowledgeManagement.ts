import type { ResultSetHeader, RowDataPacket } from 'mysql2'
import type { Pool } from 'mysql2/promise'
import { getConfig, loadConfig } from './config.ts'
import { getKnowledgePool } from './database.ts'
import { KnowledgeError } from './knowledgeService.ts'
import { resolveBaseById, type KnowledgeBase } from './knowledgeBases.ts'

// Built-in default page size, kept for tests; runtime reads KB_DOCUMENTS_PAGE_SIZE via getConfig().
export const DOCUMENT_PAGE_SIZE = loadConfig({}).kb.documentsPageSize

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
  list(baseId: number, page: number): Promise<{ documents: DocumentSummary[]; page: number; pageSize: number; total: number }>
  get(baseId: number, id: number): Promise<DocumentDetail | null>
  remove(baseId: number, id: number): Promise<boolean>
}

interface DocumentRow extends RowDataPacket, DocumentSummary {}
interface DetailRow extends RowDataPacket, DocumentSummary {
  content: string | null
}
interface CountRow extends RowDataPacket { total: number }

export function createKnowledgeManagement(options: {
  getPool?: () => Pool
  resolveBase?: (baseId: number) => Promise<KnowledgeBase>
} = {}): KnowledgeManagement {
  let pool: Pool | undefined
  const getDatabase = options.getPool ?? (() => {
    pool ??= getKnowledgePool()
    return pool
  })

  return {
    async list(baseId, page) {
      const database = getDatabase()
      const pageSize = getConfig().kb.documentsPageSize
      const [counts] = await database.execute<CountRow[]>(
        'SELECT COUNT(*) AS total FROM knowledge_documents WHERE knowledge_base_id = ?',
        [baseId],
      )
      const [rows] = await database.execute<DocumentRow[]>(
        `SELECT d.id, d.title, d.source_url AS sourceUrl, d.published_at AS publishedAt,
                (SELECT COUNT(*) FROM knowledge_chunks c WHERE c.document_id = d.id) AS chunkCount
         FROM knowledge_documents d WHERE d.knowledge_base_id = ? ORDER BY d.id DESC LIMIT ? OFFSET ?`,
        [baseId, pageSize, (page - 1) * pageSize],
      )
      return { documents: rows, page, pageSize, total: counts[0].total }
    },
    async get(baseId, id) {
      const base = await (options.resolveBase ?? resolveBaseById)(baseId)
      const [rows] = await getDatabase().execute<DetailRow[]>(
        `SELECT d.id, d.title, d.source_url AS sourceUrl, d.published_at AS publishedAt,
                (SELECT COUNT(*) FROM knowledge_chunks c WHERE c.document_id = d.id) AS chunkCount,
                CASE WHEN OCTET_LENGTH(d.content) <= ? THEN d.content ELSE NULL END AS content
         FROM knowledge_documents d WHERE d.knowledge_base_id = ? AND d.id = ?`,
        [base.limits.maxDocumentBytes, baseId, id],
      )
      const row = rows[0]
      if (!row) return null
      if (row.content === null) {
        throw new KnowledgeError('This article exceeds the maximum size for inspection.', 409)
      }
      return { ...row, content: row.content }
    },
    async remove(baseId, id) {
      const [result] = await getDatabase().execute<ResultSetHeader>(
        'DELETE FROM knowledge_documents WHERE knowledge_base_id = ? AND id = ?',
        [baseId, id],
      )
      return result.affectedRows === 1
    },
  }
}
