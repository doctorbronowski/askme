import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createKnowledgePool } from './database.ts'

describe('knowledge database pool', () => {
  it('validates credentials, target database and port without connecting', () => {
    assert.throws(() => createKnowledgePool({}), /DB_USER and DB_PASSWORD/)
    assert.throws(() => createKnowledgePool({ DB_USER: 'demo', DB_PASSWORD: 'demo', DB_NAME: 'twc' }), /DB_NAME/)
    assert.throws(() => createKnowledgePool({ DB_USER: 'demo', DB_PASSWORD: 'demo', DB_PORT: '70000' }), /DB_PORT/)
  })

  it('surfaces connection failure', async () => {
    const pool = createKnowledgePool({
      DB_HOST: '127.0.0.1',
      DB_PORT: '1',
      DB_USER: 'test',
      DB_PASSWORD: 'test',
    })
    try {
      await assert.rejects(pool.query('SELECT 1'))
    } finally {
      await pool.end()
    }
  })
})
