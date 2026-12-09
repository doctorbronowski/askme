import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import type { FieldPacket, RowDataPacket } from 'mysql2'
import {
  LEGAL_CREATE_STATEMENTS, LEGAL_TABLE_NAMES, LEGAL_TABLES, migrateLegalSchema, type TableSpec,
} from './legal/legalSchema.ts'

type Dialect = 'mysql' | 'mariadb'

interface Column { table: string; name: string; type: string; nullable: 'YES' | 'NO'; def: string | null; extra: string }
interface Index { table: string; name: string; unique: boolean; columns: string[] }
interface ForeignKey { table: string; name: string; columns: string[]; refTable: string; refColumns: string[]; rule: string }

// A small in-memory stand-in that reports each table spec the way MySQL 8.4 and MariaDB 10.11 each report it.
function fakeDatabase(options: { dialect: Dialect; prerequisites?: boolean; documentIdType?: string }) {
  const { dialect } = options
  const tables = new Map<string, { engine: string; collation: string }>()
  const columns: Column[] = []
  const indexes: Index[] = []
  const foreignKeys: ForeignKey[] = []
  const log: string[] = []
  const state = { failOnCreate: '' }

  const render = (type: string): string => {
    if (type === 'tinyint') return 'tinyint(1)'
    if (dialect !== 'mariadb') return type
    return type === 'int unsigned' ? 'int(10) unsigned' : type === 'bigint unsigned' ? 'bigint(20) unsigned' : type
  }

  function materialize(spec: TableSpec) {
    tables.set(spec.name, { engine: 'InnoDB', collation: 'utf8mb4_unicode_ci' })
    for (const column of spec.columns) {
      let def: string | null = null
      let extra = ''
      if (column.default !== undefined) def = dialect === 'mariadb' && column.default === 'CURRENT_TIMESTAMP' ? 'current_timestamp()' : column.default
      else if (column.nullable && dialect === 'mariadb') def = 'NULL'
      if (column.autoIncrement) extra = 'auto_increment'
      if (column.default === 'CURRENT_TIMESTAMP') {
        if (column.onUpdateTimestamp) extra = dialect === 'mariadb' ? 'on update current_timestamp()' : 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP'
        else if (dialect !== 'mariadb') extra = 'DEFAULT_GENERATED'
      }
      columns.push({ table: spec.name, name: column.name, type: render(column.type), nullable: column.nullable ? 'YES' : 'NO', def, extra })
    }
    indexes.push({ table: spec.name, name: 'PRIMARY', unique: true, columns: spec.primaryKey })
    for (const [position, list] of spec.unique.entries()) {
      indexes.push({ table: spec.name, name: `uq_${spec.name}_${position}`, unique: true, columns: list })
    }
    for (const [position, list] of spec.indexes.entries()) {
      indexes.push({ table: spec.name, name: `idx_${spec.name}_${position}`, unique: false, columns: list })
    }
    spec.foreignKeys.forEach((key, position) => {
      foreignKeys.push({ table: spec.name, name: `fk_${spec.name}_${position}`, columns: key.columns, refTable: key.refTable, refColumns: key.refColumns, rule: key.onDelete })
      // InnoDB adds an index for a foreign key column when no index leads with it.
      if (!indexes.some((index) => index.table === spec.name && key.columns.every((name, at) => index.columns[at] === name))) {
        indexes.push({ table: spec.name, name: `fk_idx_${spec.name}_${position}`, unique: false, columns: key.columns })
      }
    })
  }

  if (options.prerequisites !== false) {
    tables.set('knowledge_bases', { engine: 'InnoDB', collation: 'utf8mb4_unicode_ci' })
    tables.set('knowledge_documents', { engine: 'InnoDB', collation: 'utf8mb4_unicode_ci' })
    columns.push({
      table: 'knowledge_documents', name: 'id', type: options.documentIdType ?? render('int unsigned'),
      nullable: 'NO', def: null, extra: 'auto_increment',
    })
  }

  const connection = {
    async query<T extends RowDataPacket[]>(sql: string): Promise<[T, FieldPacket[]]> {
      const text = sql.replace(/\s+/g, ' ').trim()
      const rows = (value: unknown[]) => [value as unknown as T, []] as [T, FieldPacket[]]
      if (text.includes('information_schema.TABLES')) {
        return rows([...tables].map(([name, table]) => ({ TABLE_NAME: name, ENGINE: table.engine, TABLE_COLLATION: table.collation })))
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
        return rows(foreignKeys.flatMap((k) => k.columns.map((c, position) => ({
          TABLE_NAME: k.table, CONSTRAINT_NAME: k.name, COLUMN_NAME: c, REFERENCED_TABLE_NAME: k.refTable,
          REFERENCED_COLUMN_NAME: k.refColumns[position], ORDINAL_POSITION: position + 1, DELETE_RULE: k.rule,
        }))))
      }
      const create = /^CREATE TABLE IF NOT EXISTS (\w+)/.exec(text)
      if (create) {
        if (state.failOnCreate === create[1]) throw new Error(`simulated failure creating ${create[1]}`)
        const spec = LEGAL_TABLES.find((candidate) => candidate.name === create[1])
        if (!spec) throw new Error(`Unexpected table ${create[1]}`)
        assert.equal(text, LEGAL_CREATE_STATEMENTS[spec.name].replace(/\s+/g, ' ').trim(), 'the migration must issue the exported statement')
        log.push(`create ${spec.name}`)
        materialize(spec)
        return rows([])
      }
      throw new Error(`Unexpected statement: ${text.slice(0, 80)}`)
    },
  }
  return {
    connection, log, state, tables, columns, indexes, foreignKeys,
    materializeAll: () => LEGAL_TABLES.forEach(materialize),
  }
}

for (const dialect of ['mysql', 'mariadb'] as const) {
  describe(`legal schema migration on ${dialect}`, () => {
    it('creates every table in dependency order on a fresh database and passes its own final inspection', async () => {
      const database = fakeDatabase({ dialect })
      await migrateLegalSchema(database.connection)
      assert.deepEqual(database.log, LEGAL_TABLE_NAMES.map((name) => `create ${name}`))
      assert.deepEqual(LEGAL_TABLE_NAMES, [
        'legal_cases', 'legal_citations', 'legal_case_aliases', 'legal_case_documents',
        'courtlistener_lookup_cache', 'courtlistener_request_log',
      ])
    })

    it('issues no changes when run again', async () => {
      const database = fakeDatabase({ dialect })
      await migrateLegalSchema(database.connection)
      database.log.length = 0
      await migrateLegalSchema(database.connection)
      assert.deepEqual(database.log, [])
    })

    it('resumes after a failure at every table and creates only what is missing', async () => {
      for (const failing of LEGAL_TABLE_NAMES) {
        const database = fakeDatabase({ dialect })
        database.state.failOnCreate = failing
        await assert.rejects(migrateLegalSchema(database.connection), /may have created some tables/)
        const created = [...database.log]
        assert.deepEqual(created, LEGAL_TABLE_NAMES.slice(0, LEGAL_TABLE_NAMES.indexOf(failing)).map((name) => `create ${name}`))
        database.state.failOnCreate = ''
        database.log.length = 0
        await migrateLegalSchema(database.connection)
        assert.deepEqual(database.log, LEGAL_TABLE_NAMES.slice(LEGAL_TABLE_NAMES.indexOf(failing)).map((name) => `create ${name}`))
      }
    })

    it('stops before changing anything when migration 002 has not been applied', async () => {
      const missing = fakeDatabase({ dialect, prerequisites: false })
      await assert.rejects(migrateLegalSchema(missing.connection), /Run migration 002/)
      assert.deepEqual(missing.log, [])
      const wrongType = fakeDatabase({ dialect, documentIdType: 'bigint(20) unsigned' })
      await assert.rejects(migrateLegalSchema(wrongType.connection), /knowledge_documents\.id must be INT UNSIGNED/)
      assert.deepEqual(wrongType.log, [])
    })
  })
}

describe('legal schema compatibility checks', () => {
  // Pre-seeds correct tables, breaks one thing, and expects a clear error before any CREATE.
  async function rejects(mutate: (database: ReturnType<typeof fakeDatabase>) => void, message: RegExp) {
    const database = fakeDatabase({ dialect: 'mysql' })
    database.materializeAll()
    mutate(database)
    await assert.rejects(migrateLegalSchema(database.connection), message)
    assert.deepEqual(database.log, [])
  }
  const column = (database: ReturnType<typeof fakeDatabase>, table: string, name: string) => {
    const found = database.columns.find((candidate) => candidate.table === table && candidate.name === name)
    assert.ok(found, `${table}.${name} should exist`)
    return found
  }

  it('accepts correctly shaped existing tables', async () => {
    const database = fakeDatabase({ dialect: 'mariadb' })
    database.materializeAll()
    await migrateLegalSchema(database.connection)
    assert.deepEqual(database.log, [])
  })

  it('rejects the wrong engine, collation, column type, nullability, default or auto-increment', async () => {
    await rejects((db) => { db.tables.set('legal_cases', { engine: 'MyISAM', collation: 'utf8mb4_unicode_ci' }) }, /Incompatible existing table legal_cases/)
    await rejects((db) => { db.tables.set('legal_cases', { engine: 'InnoDB', collation: 'latin1_swedish_ci' }) }, /Incompatible existing table legal_cases/)
    await rejects((db) => { column(db, 'legal_case_aliases', 'alias_normalized').type = 'varchar(255)' }, /Incompatible existing column legal_case_aliases\.alias_normalized/)
    await rejects((db) => { column(db, 'legal_cases', 'decision_date').nullable = 'YES' }, /Incompatible existing column legal_cases\.decision_date/)
    await rejects((db) => { column(db, 'legal_citations', 'case_id').type = 'int' }, /Incompatible existing column legal_citations\.case_id/)
    await rejects((db) => { column(db, 'legal_citations', 'is_canonical').def = '1' }, /Incompatible default on legal_citations\.is_canonical/)
    await rejects((db) => { column(db, 'courtlistener_request_log', 'id').extra = '' }, /Incompatible auto-increment on courtlistener_request_log\.id/)
    await rejects((db) => { column(db, 'legal_cases', 'updated_at').extra = '' }, /Missing automatic update on legal_cases\.updated_at/)
  })

  it('rejects a missing column, an unexpected required column and an unexpected default', async () => {
    await rejects((db) => { db.columns.splice(db.columns.indexOf(column(db, 'legal_case_documents', 'content_sha256')), 1) }, /Incompatible existing column legal_case_documents\.content_sha256/)
    await rejects((db) => { db.columns.push({ table: 'legal_cases', name: 'extra_required', type: 'int', nullable: 'NO', def: null, extra: '' }) }, /Unexpected required column legal_cases\.extra_required/)
    await rejects((db) => { column(db, 'legal_case_documents', 'opinion_type').def = 'majority' }, /Unexpected default on legal_case_documents\.opinion_type/)
  })

  it('rejects wrong keys, indexes and foreign keys', async () => {
    const drop = (db: ReturnType<typeof fakeDatabase>, table: string, name: string) => {
      const at = db.indexes.findIndex((index) => index.table === table && index.name === name)
      assert.ok(at >= 0, `${table}.${name} should exist`)
      db.indexes.splice(at, 1)
    }
    const indexOf = (db: ReturnType<typeof fakeDatabase>, table: string, name: string) => {
      const found = db.indexes.find((index) => index.table === table && index.name === name)
      assert.ok(found, `${table}.${name} should exist`)
      return found
    }
    const keyOf = (db: ReturnType<typeof fakeDatabase>, table: string) => {
      const found = db.foreignKeys.find((key) => key.table === table)
      assert.ok(found, `${table} should have a foreign key`)
      return found
    }
    await rejects((db) => { indexOf(db, 'legal_case_aliases', 'PRIMARY').columns = ['alias_normalized'] }, /Incompatible primary key on legal_case_aliases/)
    await rejects((db) => { drop(db, 'legal_case_documents', 'uq_legal_case_documents_0') }, /Missing unique key \(document_id\) on legal_case_documents/)
    await rejects((db) => { drop(db, 'legal_cases', 'uq_legal_cases_0') }, /Missing unique key \(courtlistener_cluster_id\) on legal_cases/)
    await rejects((db) => { drop(db, 'courtlistener_lookup_cache', 'idx_courtlistener_lookup_cache_0') }, /Missing index \(expires_at\) on courtlistener_lookup_cache/)
    await rejects((db) => { db.foreignKeys.splice(db.foreignKeys.findIndex((k) => k.table === 'legal_case_documents' && k.refTable === 'knowledge_documents'), 1) }, /Incompatible foreign key \(document_id\) on legal_case_documents/)
    await rejects((db) => { keyOf(db, 'legal_citations').rule = 'RESTRICT' }, /Incompatible foreign key \(case_id\) on legal_citations/)
    await rejects((db) => { keyOf(db, 'legal_case_aliases').refTable = 'knowledge_documents' }, /Incompatible foreign key \(case_id\) on legal_case_aliases/)
  })
})

// Independent restatement of the rules that matter, so a mistake in the spec itself cannot hide.
describe('legal schema design rules', () => {
  const byName = (name: string) => {
    const spec = LEGAL_TABLES.find((table) => table.name === name)
    assert.ok(spec, `${name} should be specified`)
    return spec
  }

  it('deletes links and metadata with their case or document, never the shared document text', () => {
    for (const [table, refTable] of [['legal_citations', 'legal_cases'], ['legal_case_aliases', 'legal_cases'],
      ['legal_case_documents', 'legal_cases'], ['legal_case_documents', 'knowledge_documents']]) {
      const key = byName(table).foreignKeys.find((candidate) => candidate.refTable === refTable)
      assert.equal(key?.onDelete, 'CASCADE', `${table} -> ${refTable}`)
    }
    // Nothing in the legal tables stores opinion text or vectors (a content hash is fine).
    const forbidden = ['content', 'text', 'body', 'embedding', 'embedding_model', 'embedding_dimensions', 'opinion_text']
    for (const spec of LEGAL_TABLES.filter((table) => table.name.startsWith('legal_'))) {
      for (const column of spec.columns) assert.ok(!forbidden.includes(column.name), `${spec.name}.${column.name}`)
    }
  })

  it('links each document to at most one case and keeps citations globally unique', () => {
    assert.deepEqual(byName('legal_case_documents').unique, [['document_id']])
    assert.deepEqual(byName('legal_citations').primaryKey, ['normalized_citation'])
    assert.deepEqual(byName('legal_cases').unique, [['courtlistener_cluster_id']])
  })

  it('keeps indexed text inside the 767-byte limit of older InnoDB row formats', () => {
    const aliases = byName('legal_case_aliases')
    const alias = aliases.columns.find((column) => column.name === 'alias_normalized')
    const length = Number(/\((\d+)\)/.exec(alias?.type ?? '')?.[1])
    assert.ok(4 + length * 4 <= 767, `composite key is ${4 + length * 4} bytes`)
    for (const spec of LEGAL_TABLES) {
      for (const name of spec.primaryKey) {
        const found = spec.columns.find((column) => column.name === name)
        const width = /varchar\((\d+)\)/.exec(found?.type ?? '')
        if (width) assert.ok(Number(width[1]) * 4 <= 767, `${spec.name}.${name}`)
      }
    }
  })

  it('stores times as DATETIME for the cache and request log, not engine-dependent TIMESTAMP', () => {
    for (const name of ['courtlistener_lookup_cache', 'courtlistener_request_log']) {
      for (const column of byName(name).columns.filter((candidate) => /_at$/.test(candidate.name))) {
        assert.equal(column.type, 'datetime', `${name}.${column.name}`)
      }
    }
  })
})

// Parses the CREATE statements the migration actually runs, so SQL text and the validated spec cannot drift apart.
describe('legal CREATE statements', () => {
  const normalize = (type: string) => type.toLowerCase().replace(/\s+/g, ' ').replace(/^(tinyint|smallint|int|bigint)\(\d+\)/, '$1')

  function describeStatement(sql: string) {
    const body = sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')'))
    const lines = body.split(/,\n/).map((line) => line.trim()).filter(Boolean)
    const result = {
      columns: [] as Array<{ name: string; type: string; nullable: boolean; autoIncrement: boolean }>,
      primaryKey: [] as string[], unique: [] as string[][], indexes: [] as string[][],
      foreignKeys: [] as Array<{ columns: string[]; refTable: string; refColumns: string[]; onDelete: string }>,
    }
    const list = (value: string) => value.split(',').map((part) => part.trim())
    for (const line of lines) {
      const primary = /^PRIMARY KEY \(([^)]+)\)$/.exec(line)
      const unique = /^UNIQUE KEY \w+ \(([^)]+)\)$/.exec(line)
      const index = /^KEY \w+ \(([^)]+)\)$/.exec(line)
      const foreign = /^CONSTRAINT \w+ FOREIGN KEY \(([^)]+)\) REFERENCES (\w+)\(([^)]+)\) ON DELETE (\w+)$/.exec(line)
      const column = /^(\w+) ([A-Z]+(?:\(\d+\))?(?: UNSIGNED)?) (NOT NULL|NULL)(.*)$/.exec(line)
      if (primary) result.primaryKey = list(primary[1])
      else if (unique) result.unique.push(list(unique[1]))
      else if (index) result.indexes.push(list(index[1]))
      else if (foreign) {
        result.foreignKeys.push({ columns: list(foreign[1]), refTable: foreign[2], refColumns: list(foreign[3]), onDelete: foreign[4] })
      } else if (column) {
        const rest = column[4]
        result.columns.push({ name: column[1], type: normalize(column[2]), nullable: column[3] === 'NULL', autoIncrement: /AUTO_INCREMENT/.test(rest) })
        if (/PRIMARY KEY/.test(rest)) result.primaryKey = [column[1]]
      } else throw new Error(`Unparsed line: ${line}`)
    }
    return result
  }

  it('declares exactly the columns, keys and foreign keys of the validated spec', () => {
    assert.deepEqual(Object.keys(LEGAL_CREATE_STATEMENTS), LEGAL_TABLE_NAMES)
    for (const spec of LEGAL_TABLES) {
      const parsed = describeStatement(LEGAL_CREATE_STATEMENTS[spec.name])
      assert.deepEqual(parsed.columns.map((c) => [c.name, c.type, c.nullable, c.autoIncrement]),
        spec.columns.map((c) => [c.name, c.type, c.nullable, !!c.autoIncrement]), spec.name)
      assert.deepEqual(parsed.primaryKey, spec.primaryKey, `${spec.name} primary key`)
      assert.deepEqual(parsed.unique, spec.unique, `${spec.name} unique keys`)
      // Non-unique KEY lines may cover more than the spec requires; every required index must be declared.
      for (const required of spec.indexes) {
        assert.ok(parsed.indexes.some((declared) => required.every((name, at) => declared[at] === name)), `${spec.name} index ${required}`)
      }
      assert.deepEqual(parsed.foreignKeys, spec.foreignKeys, `${spec.name} foreign keys`)
      assert.match(LEGAL_CREATE_STATEMENTS[spec.name], /ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci$/)
    }
  })

  const sqlFile = new URL('../db/manual/003_legal_metadata.sql', import.meta.url)
  // The SQL is intentionally local-only under ignored /db/, so this check is best-effort.
  it('matches the hand-run SQL script when the local script exists', { skip: !existsSync(sqlFile) }, () => {
    const script = readFileSync(sqlFile, 'utf8').replace(/\s+/g, ' ')
    for (const name of LEGAL_TABLE_NAMES) {
      const statement = LEGAL_CREATE_STATEMENTS[name].replace(/\s+/g, ' ').trim()
      assert.ok(script.includes(statement), `${name} DDL in 003_legal_metadata.sql differs from legalSchema.ts`)
    }
  })
})
