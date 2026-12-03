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
  CONSTRAINT_NAME: string
  COLUMN_NAME: string
  REFERENCED_TABLE_NAME: string
  REFERENCED_COLUMN_NAME: string
  DELETE_RULE: string
}

const expectedColumns = {
  knowledge_documents: {
    id: ['int(10) unsigned', 'NO'],
    title: ['varchar(255)', 'NO'],
    content: ['longtext', 'NO'],
    source_url: ['varchar(2048)', 'YES'],
    published_at: ['date', 'YES'],
    embedding_model: ['varchar(100)', 'NO'],
    created_at: ['timestamp', 'NO'],
    updated_at: ['timestamp', 'NO'],
  },
  knowledge_chunks: {
    id: ['int(10) unsigned', 'NO'],
    document_id: ['int(10) unsigned', 'NO'],
    chunk_index: ['int(10) unsigned', 'NO'],
    content: ['text', 'NO'],
    embedding: ['json', 'NO'],
    embedding_model: ['varchar(100)', 'NO'],
    embedding_dimensions: ['smallint(5) unsigned', 'NO'],
    created_at: ['timestamp', 'NO'],
  },
} as const

const createDocuments = `CREATE TABLE IF NOT EXISTS knowledge_documents (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  content LONGTEXT NOT NULL,
  source_url VARCHAR(2048) NULL,
  published_at DATE NULL,
  embedding_model VARCHAR(100) NOT NULL DEFAULT 'gemini-embedding-001@768',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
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

export async function migrateKnowledgeSchema(connection: {
  query<T extends RowDataPacket[]>(sql: string): Promise<[T, FieldPacket[]]>
}): Promise<void> {
  async function inspect() {
    const [tables] = await connection.query<TableRow[]>(
      `SELECT TABLE_NAME, ENGINE, TABLE_COLLATION FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('knowledge_documents', 'knowledge_chunks')`,
    )
    const [columns] = await connection.query<ColumnRow[]>(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('knowledge_documents', 'knowledge_chunks')`,
    )
    const [indexes] = await connection.query<IndexRow[]>(
      `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, SUB_PART
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('knowledge_documents', 'knowledge_chunks')`,
    )
    const [foreignKeys] = await connection.query<ForeignKeyRow[]>(
      `SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.DELETE_RULE
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
         AND r.TABLE_NAME = k.TABLE_NAME
       WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = 'knowledge_chunks'
         AND k.REFERENCED_TABLE_NAME IS NOT NULL`,
    )
    for (const table of tables) {
      if (table.ENGINE !== 'InnoDB' || !table.TABLE_COLLATION?.startsWith('utf8mb4_')) {
        throw new Error(`Incompatible existing table ${table.TABLE_NAME}: expected InnoDB and utf8mb4.`)
      }
      const expected = expectedColumns[table.TABLE_NAME as keyof typeof expectedColumns]
      for (const [name, [type, nullable]] of Object.entries(expected)) {
        const column = columns.find((item) => item.TABLE_NAME === table.TABLE_NAME && item.COLUMN_NAME === name)
        if (!column || column.COLUMN_TYPE !== type || column.IS_NULLABLE !== nullable) {
          throw new Error(`Incompatible existing column ${table.TABLE_NAME}.${name}.`)
        }
      }
      const tableColumns = columns.filter((column) => column.TABLE_NAME === table.TABLE_NAME)
      const id = tableColumns.find((column) => column.COLUMN_NAME === 'id')
      if (!id?.EXTRA.toLowerCase().includes('auto_increment')) {
        throw new Error(`Missing auto-increment on ${table.TABLE_NAME}.id.`)
      }
      for (const name of table.TABLE_NAME === 'knowledge_documents' ? ['created_at', 'updated_at'] : ['created_at']) {
        const column = tableColumns.find((item) => item.COLUMN_NAME === name)
        if (column?.COLUMN_DEFAULT?.toUpperCase() !== 'CURRENT_TIMESTAMP') {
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
          key.COLUMN_NAME === 'document_id' && key.REFERENCED_TABLE_NAME === 'knowledge_documents' &&
          key.REFERENCED_COLUMN_NAME === 'id' && key.DELETE_RULE === 'CASCADE' &&
          foreignKeys.filter((other) => other.CONSTRAINT_NAME === key.CONSTRAINT_NAME).length === 1,
        )
        if (!uniquePair || !validForeignKey) {
          throw new Error('Incompatible knowledge_chunks index or foreign key.')
        }
      }
    }
    return new Set(tables.map((table) => table.TABLE_NAME))
  }

  const existing = await inspect()
  if (existing.has('knowledge_chunks') && !existing.has('knowledge_documents')) {
    throw new Error('knowledge_chunks exists without knowledge_documents; inspect the schema manually.')
  }
  try {
    if (!existing.has('knowledge_documents')) await connection.query(createDocuments)
    if (!existing.has('knowledge_chunks')) await connection.query(createChunks)
  } catch (error) {
    throw new Error('Knowledge schema setup failed. MySQL may have created some tables; inspect the schema and rerun the migration.', { cause: error })
  }
  const actual = await inspect()
  if (!actual.has('knowledge_documents') || !actual.has('knowledge_chunks')) {
    throw new Error('Knowledge schema setup did not create both tables.')
  }
}
