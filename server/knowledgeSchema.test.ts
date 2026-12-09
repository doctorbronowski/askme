import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import type { FieldPacket, RowDataPacket } from 'mysql2'
import { KNOWLEDGE_BASES, migrateKnowledgeSchema } from './knowledgeSchema.ts'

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

type Dialect = 'mysql' | 'mariadb'

interface Column { table: string; name: string; type: string; nullable: 'YES' | 'NO'; def: string | null; extra: string }
interface Index { table: string; name: string; unique: boolean; columns: string[] }
interface ForeignKey { table: string; name: string; column: string; refTable: string; rule: string }

// A small in-memory MySQL/MariaDB stand-in that understands exactly the statements the migration issues.
function fakeDatabase(options: {
  dialect: Dialect
  legacy?: { documents: number; chunks: number }
  identities?: number
  documentModelMismatch?: boolean
  jsonCheck?: boolean
}) {
  const { dialect } = options
  const intType = dialect === 'mariadb' ? 'int(10) unsigned' : 'int unsigned'
  const smallType = dialect === 'mariadb' ? 'smallint(5) unsigned' : 'smallint unsigned'
  const jsonType = dialect === 'mariadb' ? 'longtext' : 'json'
  const stamp = (table: string, name: string, update: boolean): Column => ({
    table, name, type: 'timestamp', nullable: 'NO', def: dialect === 'mariadb' ? 'current_timestamp()' : 'CURRENT_TIMESTAMP',
    extra: update ? (dialect === 'mariadb' ? 'on update current_timestamp()' : 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP') : '',
  })
  const col = (table: string, name: string, type: string, nullable: 'YES' | 'NO' = 'NO', extra = '', def: string | null = null): Column =>
    ({ table, name, type, nullable, def, extra })

  const tables = new Map<string, true>()
  const columns: Column[] = []
  const indexes: Index[] = []
  const foreignKeys: ForeignKey[] = []
  const log: string[] = []
  const state = { bases: [] as { id: number; slug: string }[], documents: [] as { id: number; base: number | null }[], chunks: 0, failOn: '' }

  const documentColumns = (withBase: boolean, nullableBase: boolean): Column[] => [
    col('knowledge_documents', 'id', intType, 'NO', 'auto_increment'),
    ...(withBase ? [col('knowledge_documents', 'knowledge_base_id', intType, nullableBase ? 'YES' : 'NO')] : []),
    col('knowledge_documents', 'title', 'varchar(255)'),
    col('knowledge_documents', 'content', 'longtext'),
    col('knowledge_documents', 'source_url', 'varchar(2048)', 'YES'),
    col('knowledge_documents', 'published_at', 'date', 'YES'),
    col('knowledge_documents', 'embedding_model', 'varchar(100)', 'NO', '', "'gemini-embedding-001@768'"),
    stamp('knowledge_documents', 'created_at', false),
    stamp('knowledge_documents', 'updated_at', true),
  ]
  const chunkColumns = (): Column[] => [
    col('knowledge_chunks', 'id', intType, 'NO', 'auto_increment'),
    col('knowledge_chunks', 'document_id', intType),
    col('knowledge_chunks', 'chunk_index', intType),
    col('knowledge_chunks', 'content', 'text'),
    col('knowledge_chunks', 'embedding', jsonType),
    col('knowledge_chunks', 'embedding_model', 'varchar(100)'),
    col('knowledge_chunks', 'embedding_dimensions', smallType),
    stamp('knowledge_chunks', 'created_at', false),
  ]
  const addChunks = () => {
    tables.set('knowledge_chunks', true)
    columns.push(...chunkColumns())
    indexes.push({ table: 'knowledge_chunks', name: 'PRIMARY', unique: true, columns: ['id'] },
      { table: 'knowledge_chunks', name: 'unique_chunk', unique: true, columns: ['document_id', 'chunk_index'] })
    foreignKeys.push({ table: 'knowledge_chunks', name: 'knowledge_chunks_ibfk_1', column: 'document_id', refTable: 'knowledge_documents', rule: 'CASCADE' })
  }

  if (options.legacy) {
    tables.set('knowledge_documents', true)
    columns.push(...documentColumns(false, false))
    indexes.push({ table: 'knowledge_documents', name: 'PRIMARY', unique: true, columns: ['id'] })
    addChunks()
    state.documents = Array.from({ length: options.legacy.documents }, (_unused, index) => ({ id: index + 1, base: null }))
    state.chunks = options.legacy.chunks
  }

  const connection = {
    async query<T extends RowDataPacket[]>(sql: string): Promise<[T, FieldPacket[]]> {
      const text = sql.replace(/\s+/g, ' ').trim()
      const rows = (value: unknown[]) => [value as unknown as T, []] as [T, FieldPacket[]]
      if (state.failOn && text.includes(state.failOn)) throw new Error(`simulated failure on ${state.failOn}`)
      if (text.includes('information_schema.TABLES')) {
        return rows([...tables.keys()].map((name) => ({ TABLE_NAME: name, ENGINE: 'InnoDB', TABLE_COLLATION: 'utf8mb4_unicode_ci' })))
      }
      if (text.includes('information_schema.COLUMNS')) {
        return rows(columns.map((c) => ({ TABLE_NAME: c.table, COLUMN_NAME: c.name, COLUMN_TYPE: c.type, IS_NULLABLE: c.nullable, COLUMN_DEFAULT: c.def, EXTRA: c.extra })))
      }
      if (text.includes('information_schema.STATISTICS')) {
        return rows(indexes.flatMap((i) => i.columns.map((c, position) => ({
          TABLE_NAME: i.table, INDEX_NAME: i.name, NON_UNIQUE: i.unique ? 0 : 1, SEQ_IN_INDEX: position + 1, COLUMN_NAME: c, SUB_PART: null,
        }))))
      }
      if (text.includes('information_schema.KEY_COLUMN_USAGE')) {
        return rows(foreignKeys.map((k) => ({
          TABLE_NAME: k.table, CONSTRAINT_NAME: k.name, COLUMN_NAME: k.column, REFERENCED_TABLE_NAME: k.refTable, REFERENCED_COLUMN_NAME: 'id', DELETE_RULE: k.rule,
        })))
      }
      if (text.includes('information_schema.CHECK_CONSTRAINTS')) {
        return rows(dialect === 'mariadb' && options.jsonCheck !== false ? [{ CHECK_CLAUSE: 'json_valid(`embedding`)' }] : [])
      }
      if (text.startsWith('SELECT DISTINCT embedding_model')) {
        const count = options.identities ?? 1
        return rows(Array.from({ length: count }, (_unused, index) => ({ embedding_model: `model-${index}`, embedding_dimensions: 768 })))
      }
      if (text.startsWith('SELECT COUNT(*) AS modelMismatches')) {
        return rows([{ modelMismatches: options.documentModelMismatch ? 1 : 0 }])
      }
      if (text.startsWith('SELECT (SELECT COUNT(*) FROM knowledge_documents)')) {
        return rows([{ documents: state.documents.length, chunks: state.chunks }])
      }
      if (text.includes('COUNT(*) AS missing')) {
        return rows([{ missing: state.documents.filter((d) => d.base === null).length }])
      }
      if (text.startsWith('CREATE TABLE IF NOT EXISTS knowledge_bases')) {
        log.push('create knowledge_bases')
        tables.set('knowledge_bases', true)
        columns.push(col('knowledge_bases', 'id', intType, 'NO', 'auto_increment'), col('knowledge_bases', 'slug', 'varchar(64)'),
          col('knowledge_bases', 'name', 'varchar(255)'), stamp('knowledge_bases', 'created_at', false), stamp('knowledge_bases', 'updated_at', true))
        indexes.push({ table: 'knowledge_bases', name: 'PRIMARY', unique: true, columns: ['id'] },
          { table: 'knowledge_bases', name: 'uq_knowledge_bases_slug', unique: true, columns: ['slug'] })
      } else if (text.startsWith('CREATE TABLE IF NOT EXISTS knowledge_documents')) {
        log.push('create knowledge_documents')
        tables.set('knowledge_documents', true)
        columns.push(...documentColumns(true, false))
        indexes.push({ table: 'knowledge_documents', name: 'PRIMARY', unique: true, columns: ['id'] },
          { table: 'knowledge_documents', name: 'idx_knowledge_documents_base_id', unique: false, columns: ['knowledge_base_id', 'id'] })
        foreignKeys.push({ table: 'knowledge_documents', name: 'fk_knowledge_documents_base', column: 'knowledge_base_id', refTable: 'knowledge_bases', rule: 'RESTRICT' })
      } else if (text.startsWith('CREATE TABLE IF NOT EXISTS knowledge_chunks')) {
        log.push('create knowledge_chunks')
        addChunks()
      } else if (text.startsWith('INSERT INTO knowledge_bases')) {
        for (const base of KNOWLEDGE_BASES) {
          if (!state.bases.some((existing) => existing.slug === base.slug)) state.bases.push({ id: state.bases.length + 1, slug: base.slug })
        }
      } else if (text.includes('ADD COLUMN knowledge_base_id')) {
        log.push('add base column')
        const at = columns.findIndex((c) => c.table === 'knowledge_documents' && c.name === 'id')
        columns.splice(at + 1, 0, col('knowledge_documents', 'knowledge_base_id', intType, 'YES'))
      } else if (text.startsWith('UPDATE knowledge_documents d JOIN knowledge_bases b')) {
        assert.ok(text.includes('d.updated_at = d.updated_at'), 'the backfill must keep updated_at unchanged')
        const general = state.bases.find((base) => base.slug === 'general')
        for (const document of state.documents) if (document.base === null && general) document.base = general.id
      } else if (text.includes('MODIFY COLUMN knowledge_base_id')) {
        if (state.documents.some((d) => d.base === null)) throw new Error('Invalid use of NULL value')
        log.push('require base column')
        const column = columns.find((c) => c.table === 'knowledge_documents' && c.name === 'knowledge_base_id')
        if (column) column.nullable = 'NO'
      } else if (text.includes('ADD INDEX idx_knowledge_documents_base_id')) {
        log.push('add base index')
        indexes.push({ table: 'knowledge_documents', name: 'idx_knowledge_documents_base_id', unique: false, columns: ['knowledge_base_id', 'id'] })
      } else if (text.includes('ADD CONSTRAINT fk_knowledge_documents_base')) {
        log.push('add base foreign key')
        foreignKeys.push({ table: 'knowledge_documents', name: 'fk_knowledge_documents_base', column: 'knowledge_base_id', refTable: 'knowledge_bases', rule: 'RESTRICT' })
      } else {
        throw new Error(`Unexpected statement: ${text.slice(0, 80)}`)
      }
      return rows([])
    },
  }
  return { connection, log, state, columns }
}

const ALL_STEPS = ['add base column', 'require base column', 'add base index', 'add base foreign key']

for (const dialect of ['mysql', 'mariadb'] as const) {
  describe(`knowledge base migration on ${dialect}`, () => {
    it('creates the final shape on a fresh install and seeds both bases', async () => {
      const database = fakeDatabase({ dialect })
      await migrateKnowledgeSchema(database.connection)
      assert.deepEqual(database.log, ['create knowledge_bases', 'create knowledge_documents', 'create knowledge_chunks'])
      assert.deepEqual(database.state.bases.map((base) => base.slug), ['general', 'legal'])
    })

    it('adds the base column to existing data, assigns it to general and keeps every row', async () => {
      const database = fakeDatabase({ dialect, legacy: { documents: 9, chunks: 18 } })
      await migrateKnowledgeSchema(database.connection)
      assert.deepEqual(database.log, ['create knowledge_bases', ...ALL_STEPS])
      assert.equal(database.state.documents.length, 9)
      assert.ok(database.state.documents.every((document) => document.base === 1))
      assert.equal(database.state.chunks, 18)
    })

    it('issues no schema changes when run again', async () => {
      const database = fakeDatabase({ dialect, legacy: { documents: 3, chunks: 6 } })
      await migrateKnowledgeSchema(database.connection)
      const first = database.log.length
      await migrateKnowledgeSchema(database.connection)
      assert.deepEqual(database.log.slice(first), [])
    })

    it('resumes after a failed step without repeating completed steps', async () => {
      const database = fakeDatabase({ dialect, legacy: { documents: 2, chunks: 4 } })
      database.state.failOn = 'ADD INDEX idx_knowledge_documents_base_id'
      await assert.rejects(migrateKnowledgeSchema(database.connection), /enforcement failed/)
      assert.deepEqual(database.log, ['create knowledge_bases', 'add base column', 'require base column'])
      database.state.failOn = ''
      await migrateKnowledgeSchema(database.connection)
      assert.deepEqual(database.log, ['create knowledge_bases', ...ALL_STEPS])
    })

    it('resumes after interruption at every table, backfill, and enforcement step', async () => {
      const interruptions = [
        { failOn: 'CREATE TABLE IF NOT EXISTS knowledge_bases' },
        { failOn: 'CREATE TABLE IF NOT EXISTS knowledge_documents' },
        { failOn: 'CREATE TABLE IF NOT EXISTS knowledge_chunks' },
        { failOn: 'INSERT INTO knowledge_bases' },
        { failOn: 'ADD COLUMN knowledge_base_id', legacy: true },
        { failOn: 'UPDATE knowledge_documents d JOIN', legacy: true },
        { failOn: 'MODIFY COLUMN knowledge_base_id', legacy: true },
        { failOn: 'ADD INDEX idx_knowledge_documents_base_id', legacy: true },
        { failOn: 'ADD CONSTRAINT fk_knowledge_documents_base', legacy: true },
      ]

      for (const interruption of interruptions) {
        const database = fakeDatabase({
          dialect,
          legacy: interruption.legacy ? { documents: 2, chunks: 4 } : undefined,
        })
        database.state.failOn = interruption.failOn
        await assert.rejects(migrateKnowledgeSchema(database.connection), /failed/)
        database.state.failOn = ''

        await migrateKnowledgeSchema(database.connection)

        assert.ok(database.log.includes('create knowledge_bases'), interruption.failOn)
        assert.equal(database.state.documents.length, interruption.legacy ? 2 : 0, interruption.failOn)
        if (interruption.legacy) {
          assert.ok(database.state.documents.every((document) => document.base === 1), interruption.failOn)
          assert.equal(database.state.chunks, 4, interruption.failOn)
        }
        const createdTables = interruption.legacy
          ? ['create knowledge_bases']
          : ['create knowledge_bases', 'create knowledge_documents', 'create knowledge_chunks']
        for (const step of createdTables) {
          assert.equal(database.log.filter((entry) => entry === step).length, 1, `${interruption.failOn}: ${step}`)
        }
      }
    })

    it('stops before changing anything when stored vectors mix embedding models', async () => {
      const database = fakeDatabase({ dialect, legacy: { documents: 2, chunks: 4 }, identities: 2 })
      await assert.rejects(migrateKnowledgeSchema(database.connection), /more than one model/)
      assert.deepEqual(database.log, [])
    })

    it('stops before changing anything when document labels disagree with chunk identities', async () => {
      const database = fakeDatabase({ dialect, legacy: { documents: 2, chunks: 4 }, documentModelMismatch: true })
      await assert.rejects(migrateKnowledgeSchema(database.connection), /document embedding model does not match/)
      assert.deepEqual(database.log, [])
    })
  })
}

describe('knowledge schema compatibility checks', () => {
  it('rejects a LONGTEXT embedding column that has no JSON validity check', async () => {
    const database = fakeDatabase({ dialect: 'mariadb', legacy: { documents: 1, chunks: 1 }, jsonCheck: false })
    await assert.rejects(migrateKnowledgeSchema(database.connection), /Incompatible existing column knowledge_chunks\.embedding/)
    assert.deepEqual(database.log, [])
  })

  it('rejects a base column of the wrong type', async () => {
    const database = fakeDatabase({ dialect: 'mysql', legacy: { documents: 1, chunks: 1 } })
    database.columns.push({ table: 'knowledge_documents', name: 'knowledge_base_id', type: 'varchar(20)', nullable: 'YES', def: null, extra: '' })
    await assert.rejects(migrateKnowledgeSchema(database.connection), /Incompatible existing column knowledge_documents\.knowledge_base_id/)
  })

  const sqlFile = new URL('../db/manual/002_multi_knowledge_base.sql', import.meta.url)
  // The SQL is intentionally local-only under ignored /db/, so this check is best-effort.
  it('checks important DDL and data-preservation invariants when the local script exists', { skip: !existsSync(sqlFile) }, () => {
    const script = readFileSync(sqlFile, 'utf8')
    for (const definition of [
      'CREATE TABLE IF NOT EXISTS knowledge_bases',
      'id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY',
      'slug VARCHAR(64) NOT NULL',
      'knowledge_base_id INT UNSIGNED NULL',
      'knowledge_base_id INT UNSIGNED NOT NULL',
      'idx_knowledge_documents_base_id (knowledge_base_id, id)',
      'fk_knowledge_documents_base',
      'ON DELETE RESTRICT',
      'uq_knowledge_bases_slug',
      'd.updated_at = d.updated_at',
      'WHERE BINARY d.embedding_model <> BINARY c.embedding_model;',
    ]) {
      assert.ok(script.includes(definition), `${definition} is missing from 002_multi_knowledge_base.sql`)
    }
    for (const base of KNOWLEDGE_BASES) assert.ok(script.includes(`'${base.slug}'`))
    for (const name of ['knowledge_bases', 'knowledge_documents', 'knowledge_chunks', 'knowledge_base_id']) {
      assert.ok(script.includes(name), `${name} is missing from 002_multi_knowledge_base.sql`)
    }
  })
})
