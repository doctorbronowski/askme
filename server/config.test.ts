import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { CEILINGS, getConfig, loadConfig, setConfig } from './config.ts'

describe('configuration', () => {
  afterEach(() => setConfig(undefined))

  it('uses the built-in defaults when nothing is set', () => {
    const config = loadConfig({})
    assert.deepEqual(config.kb.limitsFor('general'), { maxDocuments: 20, maxChunksPerDocument: 80, maxDocumentBytes: 100_000 })
    assert.deepEqual(config.kb.limitsFor('legal'), { maxDocuments: 200, maxChunksPerDocument: 400, maxDocumentBytes: 1_000_000 })
    assert.equal(config.rag.maxResults, 5)
    assert.equal(config.rag.maxContextBytes, 16_000)
    assert.equal(config.rag.minSimilarity, 0.6)
    assert.equal(config.rag.maxQuestionChars, 500)
    assert.equal(config.timeouts.knowledgeRequestMs, 75_000)
    assert.equal(config.kb.jsonBodyLimit, '768kb')
    assert.equal(config.db.poolSize, 5)
  })

  it('treats blank variables as unset', () => {
    const config = loadConfig({ KB_GENERAL_MAX_DOCUMENTS: '', RAG_MAX_RESULTS: '  ' })
    assert.equal(config.kb.limitsFor('general').maxDocuments, 20)
    assert.equal(config.rag.maxResults, 5)
  })

  it('resolves limits as KB_<SLUG>_* then KB_DEFAULT_* then the built-in value', () => {
    const config = loadConfig({
      KB_DEFAULT_MAX_DOCUMENTS: '50',
      KB_DEFAULT_MAX_CHUNKS_PER_DOCUMENT: '90',
      KB_LEGAL_MAX_DOCUMENTS: '300',
      KB_GENERAL_MAX_DOCUMENT_BYTES: '120000',
    })
    assert.deepEqual(config.kb.limitsFor('general'), { maxDocuments: 50, maxChunksPerDocument: 90, maxDocumentBytes: 120_000 })
    assert.deepEqual(config.kb.limitsFor('legal'), { maxDocuments: 300, maxChunksPerDocument: 90, maxDocumentBytes: 1_000_000 })
  })

  it('reads limits for other slugs on first use and validates them then', () => {
    const config = loadConfig({ KB_CONTRACTS_MAX_DOCUMENTS: '12', KB_BROKEN_MAX_DOCUMENTS: 'many' })
    assert.equal(config.kb.limitsFor('contracts').maxDocuments, 12)
    assert.throws(() => config.kb.limitsFor('broken'), /KB_BROKEN_MAX_DOCUMENTS/)
    assert.throws(() => config.kb.limitsFor('Bad-Slug'), /Invalid knowledge base slug/)
  })

  it('stops with every invalid value listed', () => {
    assert.throws(
      () => loadConfig({
        KB_GENERAL_MAX_DOCUMENTS: '0',
        KB_LEGAL_MAX_DOCUMENT_BYTES: String(CEILINGS.maxDocumentBytes + 1),
        RAG_MIN_SIMILARITY: '1.5',
        KB_JSON_BODY_LIMIT: 'huge',
        DB_POOL_SIZE: '2.5',
      }),
      (error: Error) =>
        /KB_GENERAL_MAX_DOCUMENTS/.test(error.message) &&
        /KB_LEGAL_MAX_DOCUMENT_BYTES/.test(error.message) &&
        /RAG_MIN_SIMILARITY/.test(error.message) &&
        /KB_JSON_BODY_LIMIT/.test(error.message) &&
        /DB_POOL_SIZE/.test(error.message),
    )
  })

  it('rejects an overlap that is not smaller than the chunk size', () => {
    assert.throws(() => loadConfig({ KB_CHUNK_WORDS: '100', KB_CHUNK_OVERLAP_WORDS: '100' }), /KB_CHUNK_OVERLAP_WORDS/)
  })

  it('lets a test inject a configuration', () => {
    setConfig(loadConfig({ RAG_MAX_RESULTS: '3' }))
    assert.equal(getConfig().rag.maxResults, 3)
    setConfig(undefined)
    assert.equal(getConfig().rag.maxResults, 5)
  })
})
