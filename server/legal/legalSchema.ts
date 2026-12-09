import type { FieldPacket, RowDataPacket } from 'mysql2'

// Migration 003: legal domain metadata (cases, citations, aliases, links) and the CourtListener cache and
// request log. Opinion text and vectors stay in knowledge_documents / knowledge_chunks (migration 002).
// The tables are only created, never altered, so every step is "create if missing, otherwise validate".

type OnDelete = 'CASCADE' | 'RESTRICT'

interface ColumnSpec {
  name: string
  // As reported by information_schema after normalizeType(), e.g. "int unsigned", "varchar(80)".
  type: string
  nullable: boolean
  default?: string
  autoIncrement?: boolean
  onUpdateTimestamp?: boolean
}

interface ForeignKeySpec {
  columns: string[]
  refTable: string
  refColumns: string[]
  onDelete: OnDelete
}

export interface TableSpec {
  name: string
  columns: ColumnSpec[]
  primaryKey: string[]
  // Unique keys other than the primary key, as column lists.
  unique: string[][]
  // Non-unique indexes that must exist (any index, including a primary or unique key, whose leading columns match).
  indexes: string[][]
  foreignKeys: ForeignKeySpec[]
}

const id = (name = 'id', type = 'int unsigned'): ColumnSpec => ({ name, type, nullable: false, autoIncrement: true })
const stamp = (name: string, onUpdateTimestamp = false): ColumnSpec =>
  ({ name, type: 'timestamp', nullable: false, default: 'CURRENT_TIMESTAMP', onUpdateTimestamp })

// Aliases are part of a composite primary key: 4 bytes (case_id) + 190 * 4 bytes (utf8mb4) = 764, which stays
// inside the 767-byte index limit of older InnoDB row formats. 255 would not.
export const LEGAL_TABLES: TableSpec[] = [
  {
    name: 'legal_cases',
    columns: [
      id(),
      { name: 'case_name', type: 'varchar(255)', nullable: false },
      { name: 'court', type: 'varchar(100)', nullable: false },
      { name: 'decision_date', type: 'date', nullable: false },
      { name: 'courtlistener_cluster_id', type: 'bigint unsigned', nullable: true },
      { name: 'source_url', type: 'varchar(2048)', nullable: false },
      stamp('created_at'),
      stamp('updated_at', true),
    ],
    primaryKey: ['id'],
    unique: [['courtlistener_cluster_id']],
    indexes: [],
    foreignKeys: [],
  },
  {
    name: 'legal_citations',
    columns: [
      { name: 'normalized_citation', type: 'varchar(80)', nullable: false },
      { name: 'case_id', type: 'int unsigned', nullable: false },
      { name: 'is_canonical', type: 'tinyint', nullable: false, default: '0' },
    ],
    primaryKey: ['normalized_citation'],
    unique: [],
    indexes: [['case_id']],
    foreignKeys: [{ columns: ['case_id'], refTable: 'legal_cases', refColumns: ['id'], onDelete: 'CASCADE' }],
  },
  {
    name: 'legal_case_aliases',
    columns: [
      { name: 'case_id', type: 'int unsigned', nullable: false },
      { name: 'alias_normalized', type: 'varchar(190)', nullable: false },
    ],
    primaryKey: ['case_id', 'alias_normalized'],
    unique: [],
    indexes: [],
    foreignKeys: [{ columns: ['case_id'], refTable: 'legal_cases', refColumns: ['id'], onDelete: 'CASCADE' }],
  },
  {
    name: 'legal_case_documents',
    columns: [
      { name: 'case_id', type: 'int unsigned', nullable: false },
      { name: 'document_id', type: 'int unsigned', nullable: false },
      { name: 'opinion_type', type: 'varchar(40)', nullable: false },
      { name: 'source_locator', type: 'varchar(255)', nullable: true },
      { name: 'content_sha256', type: 'char(64)', nullable: false },
    ],
    primaryKey: ['case_id', 'document_id'],
    unique: [['document_id']],
    indexes: [],
    foreignKeys: [
      { columns: ['case_id'], refTable: 'legal_cases', refColumns: ['id'], onDelete: 'CASCADE' },
      { columns: ['document_id'], refTable: 'knowledge_documents', refColumns: ['id'], onDelete: 'CASCADE' },
    ],
  },
  {
    name: 'courtlistener_lookup_cache',
    columns: [
      { name: 'normalized_citation', type: 'varchar(80)', nullable: false },
      { name: 'response_json', type: 'text', nullable: false },
      { name: 'fetched_at', type: 'datetime', nullable: false },
      { name: 'expires_at', type: 'datetime', nullable: false },
    ],
    primaryKey: ['normalized_citation'],
    unique: [],
    indexes: [['expires_at']],
    foreignKeys: [],
  },
  {
    name: 'courtlistener_request_log',
    columns: [
      id('id', 'bigint unsigned'),
      { name: 'requested_at', type: 'datetime', nullable: false },
    ],
    primaryKey: ['id'],
    unique: [],
    indexes: [['requested_at']],
    foreignKeys: [],
  },
]

export const LEGAL_TABLE_NAMES = LEGAL_TABLES.map((table) => table.name)
const PREREQUISITE_TABLES = ['knowledge_bases', 'knowledge_documents']
const INSPECTED = [...PREREQUISITE_TABLES, ...LEGAL_TABLE_NAMES]
const TABLE_LIST = INSPECTED.map((name) => `'${name}'`).join(', ')

const TABLE_OPTIONS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'

// Keyed by table name; also compared with the hand-run SQL script by the tests.
export const LEGAL_CREATE_STATEMENTS: Record<string, string> = {
  legal_cases: `CREATE TABLE IF NOT EXISTS legal_cases (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  case_name VARCHAR(255) NOT NULL,
  court VARCHAR(100) NOT NULL,
  decision_date DATE NOT NULL,
  courtlistener_cluster_id BIGINT UNSIGNED NULL,
  source_url VARCHAR(2048) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_legal_cases_courtlistener_cluster (courtlistener_cluster_id)
) ${TABLE_OPTIONS}`,
  legal_citations: `CREATE TABLE IF NOT EXISTS legal_citations (
  normalized_citation VARCHAR(80) NOT NULL PRIMARY KEY,
  case_id INT UNSIGNED NOT NULL,
  is_canonical TINYINT(1) NOT NULL DEFAULT 0,
  KEY idx_legal_citations_case (case_id),
  CONSTRAINT fk_legal_citations_case FOREIGN KEY (case_id) REFERENCES legal_cases(id) ON DELETE CASCADE
) ${TABLE_OPTIONS}`,
  legal_case_aliases: `CREATE TABLE IF NOT EXISTS legal_case_aliases (
  case_id INT UNSIGNED NOT NULL,
  alias_normalized VARCHAR(190) NOT NULL,
  PRIMARY KEY (case_id, alias_normalized),
  CONSTRAINT fk_legal_case_aliases_case FOREIGN KEY (case_id) REFERENCES legal_cases(id) ON DELETE CASCADE
) ${TABLE_OPTIONS}`,
  legal_case_documents: `CREATE TABLE IF NOT EXISTS legal_case_documents (
  case_id INT UNSIGNED NOT NULL,
  document_id INT UNSIGNED NOT NULL,
  opinion_type VARCHAR(40) NOT NULL,
  source_locator VARCHAR(255) NULL,
  content_sha256 CHAR(64) NOT NULL,
  PRIMARY KEY (case_id, document_id),
  UNIQUE KEY uq_legal_case_documents_document (document_id),
  CONSTRAINT fk_legal_case_documents_case FOREIGN KEY (case_id) REFERENCES legal_cases(id) ON DELETE CASCADE,
  CONSTRAINT fk_legal_case_documents_document FOREIGN KEY (document_id) REFERENCES knowledge_documents(id) ON DELETE CASCADE
) ${TABLE_OPTIONS}`,
  courtlistener_lookup_cache: `CREATE TABLE IF NOT EXISTS courtlistener_lookup_cache (
  normalized_citation VARCHAR(80) NOT NULL PRIMARY KEY,
  response_json TEXT NOT NULL,
  fetched_at DATETIME NOT NULL,
  expires_at DATETIME NOT NULL,
  KEY idx_courtlistener_lookup_cache_expires (expires_at)
) ${TABLE_OPTIONS}`,
  courtlistener_request_log: `CREATE TABLE IF NOT EXISTS courtlistener_request_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  requested_at DATETIME NOT NULL,
  KEY idx_courtlistener_request_log_requested (requested_at)
) ${TABLE_OPTIONS}`,
}

interface TableRow extends RowDataPacket { TABLE_NAME: string; ENGINE: string; TABLE_COLLATION: string }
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
  ORDINAL_POSITION: number
}

// MySQL 8.0.19+ reports "int unsigned"; MariaDB and older MySQL report "int(10) unsigned".
function normalizeType(type: string): string {
  return type.toLowerCase().replace(/^(tinyint|smallint|mediumint|int|bigint)\(\d+\)/, '$1')
}

type Connection = { query<T extends RowDataPacket[]>(sql: string): Promise<[T, FieldPacket[]]> }

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((value, index) => value === b[index])

async function inspectSchema(connection: Connection): Promise<Set<string>> {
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
    `SELECT k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME,
            k.ORDINAL_POSITION, r.DELETE_RULE
     FROM information_schema.KEY_COLUMN_USAGE k
     JOIN information_schema.REFERENTIAL_CONSTRAINTS r
       ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
       AND r.TABLE_NAME = k.TABLE_NAME
     WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME IN (${TABLE_LIST})
       AND k.REFERENCED_TABLE_NAME IS NOT NULL`,
  )

  const present = new Set(tables.map((table) => table.TABLE_NAME))
  // Index column lists per table, grouped by index name, in key order.
  const indexLists = (tableName: string) => {
    const byName = new Map<string, { unique: boolean; columns: string[]; prefixed: boolean }>()
    for (const row of indexes.filter((index) => index.TABLE_NAME === tableName).sort((a, b) => a.SEQ_IN_INDEX - b.SEQ_IN_INDEX)) {
      const entry = byName.get(row.INDEX_NAME) ?? { unique: row.NON_UNIQUE === 0, columns: [], prefixed: false }
      entry.columns.push(row.COLUMN_NAME)
      if (row.SUB_PART !== null) entry.prefixed = true
      byName.set(row.INDEX_NAME, entry)
    }
    return byName
  }

  // The foreign key from legal_case_documents to knowledge_documents(id) needs a matching column type.
  if (!PREREQUISITE_TABLES.every((name) => present.has(name))) {
    throw new Error('Knowledge tables are missing. Run migration 002 (knowledge bases) first.')
  }
  const documentId = columns.find((column) => column.TABLE_NAME === 'knowledge_documents' && column.COLUMN_NAME === 'id')
  if (!documentId || normalizeType(documentId.COLUMN_TYPE) !== 'int unsigned') {
    throw new Error('knowledge_documents.id must be INT UNSIGNED. Run migration 002 first and inspect the schema.')
  }

  for (const spec of LEGAL_TABLES) {
    if (!present.has(spec.name)) continue
    const table = tables.find((candidate) => candidate.TABLE_NAME === spec.name)
    if (table?.ENGINE !== 'InnoDB' || !table.TABLE_COLLATION?.startsWith('utf8mb4_')) {
      throw new Error(`Incompatible existing table ${spec.name}: expected InnoDB and utf8mb4.`)
    }
    const tableColumns = columns.filter((column) => column.TABLE_NAME === spec.name)
    for (const expected of spec.columns) {
      const column = tableColumns.find((candidate) => candidate.COLUMN_NAME === expected.name)
      if (!column || normalizeType(column.COLUMN_TYPE) !== expected.type || (column.IS_NULLABLE === 'YES') !== expected.nullable) {
        throw new Error(`Incompatible existing column ${spec.name}.${expected.name}.`)
      }
      if (!!expected.autoIncrement !== /auto_increment/i.test(column.EXTRA)) {
        throw new Error(`Incompatible auto-increment on ${spec.name}.${expected.name}.`)
      }
      if (expected.default !== undefined) {
        // MariaDB reports "current_timestamp()"; MySQL "CURRENT_TIMESTAMP".
        const actual = column.COLUMN_DEFAULT?.toUpperCase().replace(/\(\)$/, '')
        if (actual !== expected.default.toUpperCase()) throw new Error(`Incompatible default on ${spec.name}.${expected.name}.`)
      } else if (column.COLUMN_DEFAULT !== null && column.COLUMN_DEFAULT !== 'NULL') {
        throw new Error(`Unexpected default on ${spec.name}.${expected.name}.`)
      }
      if (expected.onUpdateTimestamp && !/on update current_timestamp/i.test(column.EXTRA)) {
        throw new Error(`Missing automatic update on ${spec.name}.${expected.name}.`)
      }
    }
    for (const column of tableColumns) {
      if (!spec.columns.some((expected) => expected.name === column.COLUMN_NAME) &&
        column.IS_NULLABLE === 'NO' && column.COLUMN_DEFAULT === null && !/auto_increment|generated/i.test(column.EXTRA)) {
        throw new Error(`Unexpected required column ${spec.name}.${column.COLUMN_NAME}.`)
      }
    }

    const lists = indexLists(spec.name)
    const primary = lists.get('PRIMARY')
    if (!primary || primary.prefixed || !sameList(primary.columns, spec.primaryKey)) {
      throw new Error(`Incompatible primary key on ${spec.name}.`)
    }
    for (const columnsOfKey of spec.unique) {
      const found = [...lists.values()].some((index) => index.unique && !index.prefixed && sameList(index.columns, columnsOfKey))
      if (!found) throw new Error(`Missing unique key (${columnsOfKey.join(', ')}) on ${spec.name}.`)
    }
    for (const columnsOfIndex of spec.indexes) {
      const found = [...lists.values()].some((index) =>
        !index.prefixed && sameList(index.columns.slice(0, columnsOfIndex.length), columnsOfIndex))
      if (!found) throw new Error(`Missing index (${columnsOfIndex.join(', ')}) on ${spec.name}.`)
    }

    const keys = new Map<string, ForeignKeyRow[]>()
    for (const row of foreignKeys.filter((key) => key.TABLE_NAME === spec.name).sort((a, b) => a.ORDINAL_POSITION - b.ORDINAL_POSITION)) {
      keys.set(row.CONSTRAINT_NAME, [...(keys.get(row.CONSTRAINT_NAME) ?? []), row])
    }
    for (const expected of spec.foreignKeys) {
      const found = [...keys.values()].some((rows) =>
        sameList(rows.map((row) => row.COLUMN_NAME), expected.columns) &&
        rows.every((row) => row.REFERENCED_TABLE_NAME === expected.refTable) &&
        sameList(rows.map((row) => row.REFERENCED_COLUMN_NAME), expected.refColumns) &&
        rows.every((row) => (expected.onDelete === 'CASCADE' ? row.DELETE_RULE === 'CASCADE' : ['RESTRICT', 'NO ACTION'].includes(row.DELETE_RULE))))
      if (!found) throw new Error(`Incompatible foreign key (${expected.columns.join(', ')}) on ${spec.name}.`)
    }
  }
  return present
}

export async function migrateLegalSchema(connection: Connection): Promise<void> {
  const existing = await inspectSchema(connection)

  // Each table is created whole by one statement, so a failed run can simply be started again.
  // DDL commits immediately in MySQL/MariaDB: there is no rollback.
  try {
    for (const spec of LEGAL_TABLES) {
      if (!existing.has(spec.name)) await connection.query(LEGAL_CREATE_STATEMENTS[spec.name])
    }
  } catch (error) {
    throw new Error('Legal schema setup failed. MySQL may have created some tables; inspect the schema and rerun the migration.', { cause: error })
  }

  const actual = await inspectSchema(connection)
  for (const name of LEGAL_TABLE_NAMES) {
    if (!actual.has(name)) throw new Error('Legal schema setup did not create all tables.')
  }
}
