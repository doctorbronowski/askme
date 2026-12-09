import type { FieldPacket, ResultSetHeader, RowDataPacket } from 'mysql2'
import { getConfig } from '../config.ts'
import { getKnowledgePool } from '../database.ts'
import { EMBEDDING_DIMENSIONS } from '../embeddingService.ts'

export interface LegalCaseInput {
  canonicalCitation: string
  citations: string[]
  aliases: string[]
  caseName: string
  court: string
  decisionDate: string
  sourceUrl: string
  courtlistenerClusterId: string | null
}

export interface LegalCaseRecord {
  id: number
  caseName: string
  court: string
  decisionDate: string
  sourceUrl: string
  courtlistenerClusterId: string | null
}

export interface LegalDocumentLink {
  documentId: number
  opinionType: string
  sourceLocator: string | null
}

interface LegalConnection {
  query<T extends RowDataPacket[]>(sql: string, values?: (string | number | null)[]): Promise<[T, FieldPacket[]]>
  execute<T extends ResultSetHeader = ResultSetHeader>(
    sql: string,
    values: (string | number | null)[],
  ): Promise<[T, FieldPacket[]]>
  beginTransaction(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  release(): void
  destroy(): void
}

interface IdRow extends RowDataPacket { id: number }
interface CaseIdRow extends RowDataPacket { case_id: number }
interface CitationRow extends RowDataPacket { case_id: number }
interface DocumentRow extends RowDataPacket { id: number }
interface OpinionTitleRow extends RowDataPacket { id: number; title: string }
interface ChunkRow extends RowDataPacket { id: number; content: string }
interface LinkRow extends RowDataPacket {
  case_id: number
  document_id: number
  opinion_type: string
  source_locator: string | null
}
interface OpinionRow extends RowDataPacket {
  document_id: number
  content_sha256: string
}
interface CountRow extends RowDataPacket { count: number }
interface LockRow extends RowDataPacket { acquired: number | null }
interface EmbeddingIdentityRow extends RowDataPacket {
  modelIdentity: string
  dimensions: number
}
interface AliasRow extends RowDataPacket { alias_normalized: string }
interface CorpusCountRow extends RowDataPacket {
  documentCount: number
  chunkCount: number
  caseCount: number
}

export interface LegalStore {
  saveCase(input: LegalCaseInput): Promise<number>
  findCaseByCitation(citation: string): Promise<LegalCaseRecord | null>
  listCaseAliases(caseId: number): Promise<string[]>
  listDocumentsForCase(caseId: number): Promise<LegalDocumentLink[]>
  getCorpusCounts(baseId: number): Promise<{ documentCount: number; chunkCount: number; caseCount: number }>
  listOpinions(baseId: number): Promise<Array<{ id: number; title: string }>>
  findLinkedDocument(
    caseId: number,
    opinionType: string,
    sourceLocator: string | null,
    contentSha256: string,
  ): Promise<number | null>
  findLinkedOpinion(
    caseId: number,
    opinionType: string,
    sourceLocator: string | null,
  ): Promise<{ documentId: number; contentSha256: string } | null>
  findExistingDocument(
    baseId: number,
    title: string,
    sourceUrl: string,
    contentSha256: string,
  ): Promise<number | null>
  listDocumentIds(baseId: number): Promise<number[]>
  getBaseEmbeddingIdentities(baseId: number): Promise<Array<{ modelIdentity: string; dimensions: number }>>
  getDocumentChunks(baseId: number, documentId: number): Promise<Array<{ id: number; content: string }>>
  updateDocumentEmbeddings(
    baseId: number,
    documentId: number,
    chunks: Array<{ id: number; embedding: number[] }>,
    modelIdentity: string,
  ): Promise<void>
  linkDocument(
    legalBaseId: number,
    caseId: number,
    documentId: number,
    opinionType: string,
    sourceLocator: string | null,
    contentSha256: string,
  ): Promise<void>
  countDocumentsOutsideLegalBase(legalBaseId: number): Promise<number>
}

type Pool = {
  getConnection(): Promise<LegalConnection>
  execute<T extends RowDataPacket[]>(sql: string, values?: (string | number | null)[]): Promise<[T, FieldPacket[]]>
}

export function createLegalStore(getPool: () => Pool = getKnowledgePool): LegalStore {
  return {
    async saveCase(input) {
      const connection = await getPool().getConnection()
      let transaction = false
      let destroyed = false
      try {
        await connection.beginTransaction()
        transaction = true
        let caseId: number | undefined
        const [canonicalRows] = await connection.query<CaseIdRow[]>(
          'SELECT case_id FROM legal_citations WHERE normalized_citation = ? FOR UPDATE',
          [input.canonicalCitation],
        )
        if (canonicalRows[0]) {
          caseId = Number(canonicalRows[0].case_id)
        } else if (input.courtlistenerClusterId !== null) {
          const [caseRows] = await connection.query<IdRow[]>(
            'SELECT id FROM legal_cases WHERE courtlistener_cluster_id = ? FOR UPDATE',
            [input.courtlistenerClusterId],
          )
          if (caseRows[0]) caseId = Number(caseRows[0].id)
        }

        if (caseId === undefined) {
          const [result] = await connection.execute<ResultSetHeader>(
            `INSERT INTO legal_cases
             (case_name, court, decision_date, courtlistener_cluster_id, source_url)
             VALUES (?, ?, ?, ?, ?)`,
            [input.caseName, input.court, input.decisionDate, input.courtlistenerClusterId, input.sourceUrl],
          )
          caseId = Number(result.insertId)
        } else {
          await connection.execute(
            `UPDATE legal_cases
             SET case_name = ?, court = ?, decision_date = ?,
                 courtlistener_cluster_id = COALESCE(?, courtlistener_cluster_id), source_url = ?
             WHERE id = ?`,
            [input.caseName, input.court, input.decisionDate, input.courtlistenerClusterId, input.sourceUrl, caseId],
          )
        }

        for (const citation of new Set([input.canonicalCitation, ...input.citations])) {
          const [existing] = await connection.query<CitationRow[]>(
            'SELECT case_id FROM legal_citations WHERE normalized_citation = ? FOR UPDATE',
            [citation],
          )
          if (existing[0] && Number(existing[0].case_id) !== caseId) {
            throw new Error(`Citation ${citation} is already assigned to another case.`)
          }
          await connection.execute(
            `INSERT INTO legal_citations (normalized_citation, case_id, is_canonical)
             VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE is_canonical = VALUES(is_canonical)`,
            [citation, caseId, citation === input.canonicalCitation ? 1 : 0],
          )
        }
        for (const alias of new Set(input.aliases)) {
          await connection.execute(
            'INSERT IGNORE INTO legal_case_aliases (case_id, alias_normalized) VALUES (?, ?)',
            [caseId, alias],
          )
        }
        await connection.commit()
        transaction = false
        return caseId
      } catch (error) {
        if (transaction) {
          try {
            await connection.rollback()
          } catch (rollbackError) {
            connection.destroy()
            destroyed = true
            throw new AggregateError([error, rollbackError], 'Saving legal case metadata failed and rollback could not be confirmed.')
          }
        }
        throw error
      } finally {
        if (!destroyed) connection.release()
      }
    },

    async findCaseByCitation(citation) {
      const [rows] = await getPool().execute<LegalCaseRecordRow[]>(
        `SELECT c.id, c.case_name AS caseName, c.court, c.decision_date AS decisionDate,
                c.source_url AS sourceUrl, c.courtlistener_cluster_id AS courtlistenerClusterId
         FROM legal_citations x
         JOIN legal_cases c ON c.id = x.case_id
         WHERE x.normalized_citation = ?`,
        [citation],
      )
      const row = rows[0]
      return row ? {
        id: Number(row.id),
        caseName: row.caseName,
        court: row.court,
        decisionDate: row.decisionDate,
        sourceUrl: row.sourceUrl,
        courtlistenerClusterId: row.courtlistenerClusterId === null
          ? null
          : String(row.courtlistenerClusterId),
      } : null
    },

    async listCaseAliases(caseId) {
      const [rows] = await getPool().execute<AliasRow[]>(
        'SELECT alias_normalized FROM legal_case_aliases WHERE case_id = ? ORDER BY alias_normalized',
        [caseId],
      )
      return rows.map((row) => row.alias_normalized)
    },

    async listDocumentsForCase(caseId) {
      const [rows] = await getPool().execute<LinkRow[]>(
        `SELECT document_id, opinion_type, source_locator
         FROM legal_case_documents WHERE case_id = ? ORDER BY document_id`,
        [caseId],
      )
      return rows.map((row) => ({
        documentId: Number(row.document_id),
        opinionType: row.opinion_type,
        sourceLocator: row.source_locator,
      }))
    },

    async listOpinions(baseId) {
      const [rows] = await getPool().execute<OpinionTitleRow[]>(
        `SELECT id, title FROM knowledge_documents
         WHERE knowledge_base_id = ? ORDER BY title, id`,
        [baseId],
      )
      return rows.map(row => ({ id: Number(row.id), title: row.title }))
    },

    async getCorpusCounts(baseId) {
      const [rows] = await getPool().execute<CorpusCountRow[]>(
        `SELECT COUNT(DISTINCT d.id) AS documentCount,
                COUNT(DISTINCT c.id) AS chunkCount,
                (SELECT COUNT(DISTINCT lc.case_id)
                 FROM legal_case_documents lc
                 JOIN knowledge_documents ld ON ld.id = lc.document_id
                 WHERE ld.knowledge_base_id = ?) AS caseCount
         FROM knowledge_documents d
         LEFT JOIN knowledge_chunks c ON c.document_id = d.id
         WHERE d.knowledge_base_id = ?`,
        [baseId, baseId],
      )
      return {
        documentCount: Number(rows[0]?.documentCount ?? 0),
        chunkCount: Number(rows[0]?.chunkCount ?? 0),
        caseCount: Number(rows[0]?.caseCount ?? 0),
      }
    },

    async findLinkedDocument(caseId, opinionType, sourceLocator, contentSha256) {
      const [rows] = await getPool().execute<DocumentRow[]>(
        `SELECT document_id AS id FROM legal_case_documents
         WHERE case_id = ? AND opinion_type = ? AND source_locator <=> ? AND content_sha256 = ? LIMIT 1`,
        [caseId, opinionType, sourceLocator, contentSha256],
      )
      return rows[0] ? Number(rows[0].id) : null
    },

    async findLinkedOpinion(caseId, opinionType, sourceLocator) {
      const [rows] = await getPool().execute<OpinionRow[]>(
        `SELECT document_id, content_sha256 FROM legal_case_documents
         WHERE case_id = ? AND opinion_type = ? AND source_locator <=> ? LIMIT 1`,
        [caseId, opinionType, sourceLocator],
      )
      const row = rows[0]
      return row ? { documentId: Number(row.document_id), contentSha256: row.content_sha256 } : null
    },

    async listDocumentIds(baseId) {
      const [rows] = await getPool().execute<DocumentRow[]>(
        'SELECT id FROM knowledge_documents WHERE knowledge_base_id = ? ORDER BY id',
        [baseId],
      )
      return rows.map((row) => Number(row.id))
    },

    async getBaseEmbeddingIdentities(baseId) {
      const [rows] = await getPool().execute<EmbeddingIdentityRow[]>(
        `SELECT DISTINCT c.embedding_model AS modelIdentity, c.embedding_dimensions AS dimensions
         FROM knowledge_chunks c
         JOIN knowledge_documents d ON d.id = c.document_id
         WHERE d.knowledge_base_id = ?`,
        [baseId],
      )
      return rows.map((row) => ({ modelIdentity: row.modelIdentity, dimensions: Number(row.dimensions) }))
    },

    async getDocumentChunks(baseId, documentId) {
      const [rows] = await getPool().execute<ChunkRow[]>(
        `SELECT c.id, c.content
         FROM knowledge_chunks c
         JOIN knowledge_documents d ON d.id = c.document_id
         WHERE d.knowledge_base_id = ? AND d.id = ?
         ORDER BY c.chunk_index`,
        [baseId, documentId],
      )
      return rows.map((row) => ({ id: Number(row.id), content: row.content }))
    },

    async updateDocumentEmbeddings(baseId, documentId, chunks, modelIdentity) {
      const connection = await getPool().getConnection()
      let transaction = false
      let locked = false
      let destroyed = false
      let failure: unknown
      try {
        const [lockRows] = await connection.query<LockRow[]>(
          'SELECT GET_LOCK(?, ?) AS acquired',
          [`hypori_kb_${baseId}`, getConfig().kb.lockWaitSeconds],
        )
        if (lockRows[0]?.acquired !== 1) throw new Error('Knowledge database is busy; re-embedding could not acquire the legal-base lock.')
        locked = true
        await connection.beginTransaction()
        transaction = true
        const [documents] = await connection.query<DocumentRow[]>(
          'SELECT id FROM knowledge_documents WHERE id = ? AND knowledge_base_id = ? FOR UPDATE',
          [documentId, baseId],
        )
        if (!documents[0]) throw new Error('Cannot re-embed a document outside the legal base.')
        const [storedChunks] = await connection.query<DocumentRow[]>(
          'SELECT id FROM knowledge_chunks WHERE document_id = ? ORDER BY chunk_index FOR UPDATE',
          [documentId],
        )
        if (storedChunks.length !== chunks.length ||
          storedChunks.some((stored, index) => Number(stored.id) !== chunks[index]?.id)) {
          throw new Error('The legal document chunks changed during re-embedding; retry the seed command.')
        }
        for (const chunk of chunks) {
          if (chunk.embedding.length !== EMBEDDING_DIMENSIONS || !chunk.embedding.every(Number.isFinite)) {
            throw new Error('The embedding provider returned an invalid legal-document vector.')
          }
          await connection.execute(
            `UPDATE knowledge_chunks
             SET embedding = ?, embedding_model = ?, embedding_dimensions = ?
             WHERE id = ? AND document_id = ?`,
            [JSON.stringify(chunk.embedding), modelIdentity, EMBEDDING_DIMENSIONS, chunk.id, documentId],
          )
        }
        await connection.execute(
          'UPDATE knowledge_documents SET embedding_model = ? WHERE id = ? AND knowledge_base_id = ?',
          [modelIdentity, documentId, baseId],
        )
        await connection.commit()
        transaction = false
      } catch (error) {
        failure = error
        if (transaction) {
          try {
            await connection.rollback()
          } catch (rollbackError) {
            connection.destroy()
            destroyed = true
            failure = new AggregateError([error, rollbackError], 'Legal re-embedding failed and rollback could not be confirmed.')
          }
        }
      }
      if (locked && !destroyed) {
        try {
          const [lockRows] = await connection.query<LockRow[]>(
            'SELECT RELEASE_LOCK(?) AS acquired',
            [`hypori_kb_${baseId}`],
          )
          if (lockRows[0]?.acquired !== 1) throw new Error('Could not release the legal-base lock.')
        } catch (error) {
          connection.destroy()
          destroyed = true
          failure = failure === undefined
            ? new Error('Legal re-embedding completed but lock release could not be confirmed.', { cause: error })
            : new AggregateError([failure, error], 'Legal re-embedding failed and lock release could not be confirmed.')
        }
      }
      if (!destroyed) connection.release()
      if (failure !== undefined) throw failure
    },

    async findExistingDocument(baseId, title, sourceUrl, contentSha256) {
      const [rows] = await getPool().execute<DocumentRow[]>(
        `SELECT id FROM knowledge_documents
         WHERE knowledge_base_id = ? AND title = ? AND source_url = ?
           AND LOWER(SHA2(CAST(content AS BINARY), 256)) = ?
         LIMIT 1`,
        [baseId, title, sourceUrl, contentSha256],
      )
      return rows[0] ? Number(rows[0].id) : null
    },

    async linkDocument(legalBaseId, caseId, documentId, opinionType, sourceLocator, contentSha256) {
      const connection = await getPool().getConnection()
      let transaction = false
      let destroyed = false
      try {
        await connection.beginTransaction()
        transaction = true
        const [documentRows] = await connection.query<DocumentRow[]>(
          'SELECT id FROM knowledge_documents WHERE id = ? AND knowledge_base_id = ? FOR UPDATE',
          [documentId, legalBaseId],
        )
        if (!documentRows[0]) throw new Error('Cannot link a knowledge document outside the legal base.')

        const [existingRows] = await connection.query<LinkRow[]>(
          `SELECT case_id, document_id, opinion_type, source_locator
           FROM legal_case_documents WHERE document_id = ? FOR UPDATE`,
          [documentId],
        )
        const existing = existingRows[0]
        if (existing) {
          if (Number(existing.case_id) !== caseId || existing.opinion_type !== opinionType) {
            throw new Error('The knowledge document is already linked to a different legal opinion.')
          }
          await connection.execute(
            `UPDATE legal_case_documents
             SET source_locator = ?, content_sha256 = ?
             WHERE case_id = ? AND document_id = ?`,
            [sourceLocator, contentSha256, caseId, documentId],
          )
        } else {
          await connection.execute(
            `INSERT INTO legal_case_documents
             (case_id, document_id, opinion_type, source_locator, content_sha256)
             VALUES (?, ?, ?, ?, ?)`,
            [caseId, documentId, opinionType, sourceLocator, contentSha256],
          )
        }
        await connection.commit()
        transaction = false
      } catch (error) {
        if (transaction) {
          try {
            await connection.rollback()
          } catch (rollbackError) {
            connection.destroy()
            destroyed = true
            throw new AggregateError([error, rollbackError], 'Linking legal document failed and rollback could not be confirmed.')
          }
        }
        throw error
      } finally {
        if (!destroyed) connection.release()
      }
    },

    async countDocumentsOutsideLegalBase(legalBaseId) {
      const [rows] = await getPool().execute<CountRow[]>(
        `SELECT COUNT(*) AS count
         FROM legal_case_documents l
         JOIN knowledge_documents d ON d.id = l.document_id
         WHERE d.knowledge_base_id <> ?`,
        [legalBaseId],
      )
      return Number(rows[0]?.count ?? 0)
    },
  }
}

interface LegalCaseRecordRow extends RowDataPacket {
  id: number
  caseName: string
  court: string
  decisionDate: string
  sourceUrl: string
  courtlistenerClusterId: string | number | null
}
