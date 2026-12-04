import type { FieldPacket, RowDataPacket } from 'mysql2'

interface TableRow extends RowDataPacket {
  TABLE_NAME: string
  ENGINE: string
  TABLE_COLLATION: string
}

interface ColumnRow extends RowDataPacket {
  TABLE_NAME: string
  COLUMN_NAME: string
  COLUMN_TYPE: string
  IS_NULLABLE: string
  COLUMN_DEFAULT: string | null
  EXTRA: string
}

interface IndexRow extends RowDataPacket {
  TABLE_NAME: string
  INDEX_NAME: string
  NON_UNIQUE: number
  SEQ_IN_INDEX: number
  COLUMN_NAME: string
  SUB_PART: number | null
}

interface ForeignKeyRow extends RowDataPacket {
  TABLE_NAME: string
  CONSTRAINT_NAME: string
  COLUMN_NAME: string
  REFERENCED_TABLE_NAME: string
  REFERENCED_COLUMN_NAME: string
  DELETE_RULE: string
}

interface CheckRow extends RowDataPacket {
  CHECK_CLAUSE: string
}
interface IdentityRow extends RowDataPacket {
  embedding_model: string
  embedding_dimensions: number
}
interface ModelMismatchRow extends RowDataPacket { modelMismatches: number | string }
interface TotalsRow extends RowDataPacket {
  documents: number | string
  chunks: number | string
}
interface MissingRow extends RowDataPacket {
  missing: number | string
}

const expectedColumns = {
  knowledge_bases: {
    id: ['int unsigned', 'NO'],
    slug: ['varchar(64)', 'NO'],
    name: ['varchar(255)', 'NO'],
    created_at: ['timestamp', 'NO'],
    updated_at: ['timestamp', 'NO'],
  },
  knowledge_documents: {
    id: ['int unsigned', 'NO'],
    knowledge_base_id: ['int unsigned', 'NO'],
    title: ['varchar(255)', 'NO'],
    content: ['longtext', 'NO'],
    source_url: ['varchar(2048)', 'YES'],
    published_at: ['date', 'YES'],
    embedding_model: ['varchar(100)', 'NO'],
    created_at: ['timestamp', 'NO'],
    updated_at: ['timestamp', 'NO'],
  },
  knowledge_chunks: {
    id: ['int unsigned', 'NO'],
    document_id: ['int unsigned', 'NO'],
    chunk_index: ['int unsigned', 'NO'],
    content: ['text', 'NO'],
    embedding: ['json', 'NO'],
    embedding_model: ['varchar(100)', 'NO'],
    embedding_dimensions: ['smallint unsigned', 'NO'],
    created_at: ['timestamp', 'NO'],
  },
} as const

const TABLE_NAMES = ['knowledge_bases', 'knowledge_documents', 'knowledge_chunks'] as const
const TABLE_LIST = TABLE_NAMES.map((name) => `'${name}'`).join(', ')

export const KNOWLEDGE_BASES = [
  { slug: 'general', name: 'General knowledge base' },
  { slug: 'legal', name: 'Legal opinions' },
] as const

// MySQL 8.0.19+ reports "int unsigned"; MariaDB and older MySQL report "int(10) unsigned".
function normalizeType(type: string): string {
  return type.toLowerCase().replace(/^(tinyint|smallint|mediumint|int|bigint)\(\d+\)/, '$1')
}

const createBases = `CREATE TABLE IF NOT EXISTS knowledge_bases (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  slug VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_knowledge_bases_slug (slug)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Fresh installs get the final shape directly: the base column is mandatory from the start.
const createDocuments = `CREATE TABLE IF NOT EXISTS knowledge_documents (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  knowledge_base_id INT UNSIGNED NOT NULL,
  title VARCHAR(255) NOT NULL,
  content LONGTEXT NOT NULL,
  source_url VARCHAR(2048) NULL,
  published_at DATE NULL,
  embedding_model VARCHAR(100) NOT NULL DEFAULT 'gemini-embedding-001@768',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_knowledge_documents_base_id (knowledge_base_id, id),
  CONSTRAINT fk_knowledge_documents_base FOREIGN KEY (knowledge_base_id) REFERENCES knowledge_bases(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const createChunks = `CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  document_id INT UNSIGNED NOT NULL,
  chunk_index INT UNSIGNED NOT NULL,
  content TEXT NOT NULL,
  embedding JSON NOT NULL,
  embedding_model VARCHAR(100) NOT NULL,
  embedding_dimensions SMALLINT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY unique_chunk (document_id, chunk_index),
  FOREIGN KEY (document_id) REFERENCES knowledge_documents(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const addBaseColumn = 'ALTER TABLE knowledge_documents ADD COLUMN knowledge_base_id INT UNSIGNED NULL AFTER id'
const requireBaseColumn = 'ALTER TABLE knowledge_documents MODIFY COLUMN knowledge_base_id INT UNSIGNED NOT NULL'
const addBaseIndex = 'ALTER TABLE knowledge_documents ADD INDEX idx_knowledge_documents_base_id (knowledge_base_id, id)'
const addBaseForeignKey = `ALTER TABLE knowledge_documents ADD CONSTRAINT fk_knowledge_documents_base
  FOREIGN KEY (knowledge_base_id) REFERENCES knowledge_bases (id) ON DELETE RESTRICT`
const seedBases = `INSERT INTO knowledge_bases (slug, name) VALUES ${KNOWLEDGE_BASES.map((base) => `('${base.slug}', '${base.name}')`).join(', ')}
  ON DUPLICATE KEY UPDATE slug = slug`
// Keeps updated_at as it was; otherwise ON UPDATE CURRENT_TIMESTAMP would rewrite every document's date.
const backfillBase = `UPDATE knowledge_documents d JOIN knowledge_bases b ON b.slug = 'general'
  SET d.knowledge_base_id = b.id, d.updated_at = d.updated_at WHERE d.knowledge_base_id IS NULL`

export async function migrateKnowledgeSchema(connection: {
  query<T extends RowDataPacket[]>(sql: string): Promise<[T, FieldPacket[]]>
}): Promise<void> {
  // MariaDB stores JSON columns as LONGTEXT guarded by a json_valid CHECK; MySQL reports "json".
  async function hasJsonValidCheck(): Promise<boolean> {
    try {
      const [rows] = await connection.query<CheckRow[]>(
        `SELECT CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS
         WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'knowledge_chunks'`,
      )
      return rows.some((row) => /json_valid\s*\(\s*`?embedding`?\s*\)/i.test(row.CHECK_CLAUSE))
    } catch {
      return false
    }
  }

  // "final" also requires the mandatory base column, its index and its foreign key; the earlier
  // "migrating" mode tolerates a missing or still-nullable base column so the migration can resume.
  async function inspect(final: boolean) {
    const [tables] = await connection.query<TableRow[]>(
      `SELECT TABLE_NAME, ENGINE, TABLE_COLLATION FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${TABLE_LIST})`,
    )
    const [columns] = await connection.query<ColumnRow[]>(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${TABLE_LIST})`,
    )
    const [indexes] = await connection.query<IndexRow[]>(
      `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, SUB_PART
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${TABLE_LIST})`,
    )
    const [foreignKeys] = await connection.query<ForeignKeyRow[]>(
      `SELECT k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.DELETE_RULE
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
         AND r.TABLE_NAME = k.TABLE_NAME
       WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME IN (${TABLE_LIST})
         AND k.REFERENCED_TABLE_NAME IS NOT NULL`,
    )
    const columnsOf = (tableName: string) => columns.filter((column) => column.TABLE_NAME === tableName)
    const indexColumns = (tableName: string, indexName: string) => indexes
      .filter((index) => index.TABLE_NAME === tableName && index.INDEX_NAME === indexName)
      .sort((a, b) => a.SEQ_IN_INDEX - b.SEQ_IN_INDEX)
    const baseColumn = columnsOf('knowledge_documents').find((column) => column.COLUMN_NAME === 'knowledge_base_id')
    const hasBaseIndex = [...new Set(indexes.filter((index) => index.TABLE_NAME === 'knowledge_documents').map((index) => index.INDEX_NAME))]
      .some((name) => {
        const parts = indexColumns('knowledge_documents', name)
        return parts.length === 2 && parts[0].COLUMN_NAME === 'knowledge_base_id' && parts[1].COLUMN_NAME === 'id' &&
          parts.every((part) => part.SUB_PART === null)
      })
    const hasBaseForeignKey = foreignKeys.some((key) =>
      key.TABLE_NAME === 'knowledge_documents' && key.COLUMN_NAME === 'knowledge_base_id' &&
      key.REFERENCED_TABLE_NAME === 'knowledge_bases' && key.REFERENCED_COLUMN_NAME === 'id' &&
      ['RESTRICT', 'NO ACTION'].includes(key.DELETE_RULE) &&
      foreignKeys.filter((other) => other.TABLE_NAME === key.TABLE_NAME && other.CONSTRAINT_NAME === key.CONSTRAINT_NAME).length === 1,
    )
    for (const table of tables) {
      if (table.ENGINE !== 'InnoDB' || !table.TABLE_COLLATION?.startsWith('utf8mb4_')) {
        throw new Error(`Incompatible existing table ${table.TABLE_NAME}: expected InnoDB and utf8mb4.`)
      }
      const expected = expectedColumns[table.TABLE_NAME as keyof typeof expectedColumns]
      for (const [name, [type, nullable]] of Object.entries(expected)) {
        const column = columns.find((item) => item.TABLE_NAME === table.TABLE_NAME && item.COLUMN_NAME === name)
        const isBaseColumn = table.TABLE_NAME === 'knowledge_documents' && name === 'knowledge_base_id'
        if (isBaseColumn && !final && (!column || column.IS_NULLABLE === 'YES')) {
          if (!column || normalizeType(column.COLUMN_TYPE) === type) continue
        }
        let typeMatches = !!column && normalizeType(column.COLUMN_TYPE) === type
        if (!typeMatches && column && type === 'json' && normalizeType(column.COLUMN_TYPE) === 'longtext') {
          typeMatches = await hasJsonValidCheck()
        }
        if (!column || !typeMatches || column.IS_NULLABLE !== nullable) {
          throw new Error(`Incompatible existing column ${table.TABLE_NAME}.${name}.`)
        }
      }
      const tableColumns = columns.filter((column) => column.TABLE_NAME === table.TABLE_NAME)
      const id = tableColumns.find((column) => column.COLUMN_NAME === 'id')
      if (!id?.EXTRA.toLowerCase().includes('auto_increment')) {
        throw new Error(`Missing auto-increment on ${table.TABLE_NAME}.id.`)
      }
      for (const name of table.TABLE_NAME === 'knowledge_chunks' ? ['created_at'] : ['created_at', 'updated_at']) {
        const column = tableColumns.find((item) => item.COLUMN_NAME === name)
        // MariaDB reports the default as "current_timestamp()"; MySQL as "CURRENT_TIMESTAMP".
        if (column?.COLUMN_DEFAULT?.toUpperCase().replace(/\(\)$/, '') !== 'CURRENT_TIMESTAMP') {
          throw new Error(`Incompatible timestamp default on ${table.TABLE_NAME}.${name}.`)
        }
        if (name === 'updated_at' && !column.EXTRA.toLowerCase().includes('on update current_timestamp')) {
          throw new Error(`Missing automatic update on ${table.TABLE_NAME}.updated_at.`)
        }
      }
      for (const column of tableColumns) {
        if (!(column.COLUMN_NAME in expected) && column.IS_NULLABLE === 'NO' &&
          column.COLUMN_DEFAULT === null && !/auto_increment|generated/i.test(column.EXTRA)) {
          throw new Error(`Unexpected required column ${table.TABLE_NAME}.${column.COLUMN_NAME}.`)
        }
      }
      const primary = indexes.filter((index) => index.TABLE_NAME === table.TABLE_NAME && index.INDEX_NAME === 'PRIMARY')
      if (primary.length !== 1 || primary[0].COLUMN_NAME !== 'id' || primary[0].SUB_PART !== null) {
        throw new Error(`Missing primary key on ${table.TABLE_NAME}.`)
      }
      if (table.TABLE_NAME === 'knowledge_chunks') {
        const first = indexes.filter((index) => index.TABLE_NAME === table.TABLE_NAME && index.NON_UNIQUE === 0 && index.SEQ_IN_INDEX === 1 && index.COLUMN_NAME === 'document_id' && index.SUB_PART === null)
        const uniquePair = first.some((index) =>
          indexes.some((other) => other.TABLE_NAME === table.TABLE_NAME && other.INDEX_NAME === index.INDEX_NAME && other.SEQ_IN_INDEX === 2 && other.COLUMN_NAME === 'chunk_index' && other.SUB_PART === null) &&
          !indexes.some((other) => other.TABLE_NAME === table.TABLE_NAME && other.INDEX_NAME === index.INDEX_NAME && other.SEQ_IN_INDEX > 2),
        )
        const validForeignKey = foreignKeys.some((key) =>
          key.TABLE_NAME === 'knowledge_chunks' &&
          key.COLUMN_NAME === 'document_id' && key.REFERENCED_TABLE_NAME === 'knowledge_documents' &&
          key.REFERENCED_COLUMN_NAME === 'id' && key.DELETE_RULE === 'CASCADE' &&
          foreignKeys.filter((other) => other.TABLE_NAME === key.TABLE_NAME && other.CONSTRAINT_NAME === key.CONSTRAINT_NAME).length === 1,
        )
        if (!uniquePair || !validForeignKey) {
          throw new Error('Incompatible knowledge_chunks index or foreign key.')
        }
      }
      if (table.TABLE_NAME === 'knowledge_bases') {
        const uniqueSlug = indexes.some((index) =>
          index.TABLE_NAME === table.TABLE_NAME && index.NON_UNIQUE === 0 && index.SEQ_IN_INDEX === 1 &&
          index.COLUMN_NAME === 'slug' && index.SUB_PART === null &&
          !indexes.some((other) => other.TABLE_NAME === table.TABLE_NAME && other.INDEX_NAME === index.INDEX_NAME && other.SEQ_IN_INDEX > 1),
        )
        if (!uniqueSlug) throw new Error('Incompatible knowledge_bases index: slug must be unique.')
      }
      if (final && table.TABLE_NAME === 'knowledge_documents' && (!hasBaseIndex || !hasBaseForeignKey)) {
        throw new Error('Incompatible knowledge_documents index or foreign key for knowledge_base_id.')
      }
    }
    return {
      tables: new Set(tables.map((table) => table.TABLE_NAME)),
      hasBaseColumn: baseColumn !== undefined,
      baseColumnNullable: baseColumn?.IS_NULLABLE === 'YES',
      hasBaseIndex,
      hasBaseForeignKey,
    }
  }

  async function totals(): Promise<{ documents: number; chunks: number }> {
    const [rows] = await connection.query<TotalsRow[]>(
      'SELECT (SELECT COUNT(*) FROM knowledge_documents) AS documents, (SELECT COUNT(*) FROM knowledge_chunks) AS chunks',
    )
    return { documents: Number(rows[0]?.documents), chunks: Number(rows[0]?.chunks) }
  }

  const existing = await inspect(false)
  if (existing.tables.has('knowledge_chunks') && !existing.tables.has('knowledge_documents')) {
    throw new Error('knowledge_chunks exists without knowledge_documents; inspect the schema manually.')
  }

  // Stop before changing anything if stored vectors do not share one model identity. The chunks
  // are the authoritative record; a document's own embedding_model label is only informational.
  if (existing.tables.has('knowledge_chunks')) {
    const [identities] = await connection.query<IdentityRow[]>(
      'SELECT DISTINCT embedding_model, embedding_dimensions FROM knowledge_chunks LIMIT 2',
    )
    if (identities.length > 1) {
      throw new Error('Stored embeddings use more than one model or dimension count. Re-embed the knowledge base so every vector shares one model before migrating.')
    }
    const [mismatches] = await connection.query<ModelMismatchRow[]>(
      `SELECT COUNT(*) AS modelMismatches
       FROM knowledge_documents d
       JOIN knowledge_chunks c ON c.document_id = d.id
       WHERE BINARY d.embedding_model <> BINARY c.embedding_model`,
    )
    if (Number(mismatches[0]?.modelMismatches) !== 0) {
      throw new Error('A document embedding model does not match its stored chunks. Re-embed the knowledge base before migrating.')
    }
  }
  const countsBefore = existing.tables.has('knowledge_documents') && existing.tables.has('knowledge_chunks')
    ? await totals()
    : null

  // Each step is skipped when already done, so a failed run can simply be started again.
  // DDL commits immediately in MySQL/MariaDB: there is no rollback, so restore the backup if needed.
  try {
    if (!existing.tables.has('knowledge_bases')) await connection.query(createBases)
    if (!existing.tables.has('knowledge_documents')) await connection.query(createDocuments)
    if (!existing.tables.has('knowledge_chunks')) await connection.query(createChunks)
    await connection.query(seedBases)
    if (existing.tables.has('knowledge_documents') && !existing.hasBaseColumn) await connection.query(addBaseColumn)
    await connection.query(backfillBase)
  } catch (error) {
    throw new Error('Knowledge schema setup failed. MySQL may have created some tables; inspect the schema and rerun the migration.', { cause: error })
  }

  const [missing] = await connection.query<MissingRow[]>(
    'SELECT COUNT(*) AS missing FROM knowledge_documents WHERE knowledge_base_id IS NULL',
  )
  if (Number(missing[0]?.missing) !== 0) {
    throw new Error('Some knowledge documents still have no knowledge base; inspect the data and rerun the migration.')
  }
  if (countsBefore) {
    const countsAfter = await totals()
    if (countsAfter.documents !== countsBefore.documents || countsAfter.chunks !== countsBefore.chunks) {
      throw new Error('Knowledge row counts changed during migration; restore the backup and investigate.')
    }
  }

  const prepared = await inspect(false)
  try {
    if (prepared.baseColumnNullable) await connection.query(requireBaseColumn)
    if (!prepared.hasBaseIndex) await connection.query(addBaseIndex)
    if (!prepared.hasBaseForeignKey) await connection.query(addBaseForeignKey)
  } catch (error) {
    throw new Error('Knowledge schema enforcement failed. MySQL may have applied some changes; inspect the schema and rerun the migration.', { cause: error })
  }

  const actual = await inspect(true)
  for (const name of TABLE_NAMES) {
    if (!actual.tables.has(name)) throw new Error('Knowledge schema setup did not create all tables.')
  }
}
