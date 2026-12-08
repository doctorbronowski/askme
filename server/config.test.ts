import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { CEILINGS, getConfig, loadConfig, setConfig, warnIfKnowledgeBodyLimitTooSmall } from './config.ts'

describe('configuration', () => {
  afterEach(() => setConfig(undefined))

  it('uses the built-in defaults when nothing is set', () => {
    const config = loadConfig({})
    assert.deepEqual(config.kb.limitsFor('general'), { maxDocuments: 200, maxChunksPerDocument: 80, maxDocumentBytes: 100_000 })
    assert.deepEqual(config.kb.limitsFor('legal'), { maxDocuments: 200, maxChunksPerDocument: 400, maxDocumentBytes: 1_000_000 })
    assert.equal(config.rag.maxResults, 5)
    assert.equal(config.rag.maxContextBytes, 16_000)
    assert.equal(config.rag.minSimilarity, 0.6)
    assert.equal(config.rag.maxQuestionChars, 500)
    assert.equal(config.rag.scanMaxBytes, 250_000_000)
    assert.equal(config.timeouts.knowledgeRequestMs, 75_000)
    assert.equal(config.kb.jsonBodyLimit, '768kb')
    assert.equal(config.kb.jsonBodyLimitBytes, 768 * 1_024)
    assert.equal(config.kb.reembedMaxChunks, 3_000)
    assert.equal(config.askMeRagBaseSlug, 'general')
    assert.equal(config.legalBaseSlug, 'legal')
    assert.equal(config.knowledgeEmbeddingProvider, undefined)
    assert.equal(config.db.poolSize, 5)
    assert.equal(config.legalSeed.manifestPath, 'data/legal/manifest.json')
    assert.equal(config.legalSeed.sectionBytes, 900_000)
    assert.equal(config.legal.enabled, false)
    assert.equal(config.legal.uploadMode, 'sample')
    assert.equal(config.legal.sampleSha256, 'ec4902c8067ea35a7fc5910fca30eee23fd6a1139772cddaa8d810b69cabea7f')
    assert.equal(config.legal.rateLimit, 6)
    assert.equal(config.legal.analysisDeadlineMs, 120_000)
    assert.equal(config.courtListener.requestsPerMinute, 4)
    assert.equal(config.courtListener.requestsPerHour, 40)
    assert.equal(config.courtListener.requestsPerDay, 100)
    assert.ok(Object.isFrozen(config))
    assert.ok(Object.isFrozen(config.kb))
    assert.ok(Object.isFrozen(config.kb.limitsFor('general')))
  })

  it('validates demo base assignments and the re-embed chunk cap', () => {
    const config = loadConfig({
      ASK_ME_RAG_BASE_SLUG: 'contracts',
      LEGAL_BASE_SLUG: 'supreme_court',
      KNOWLEDGE_EMBEDDING_PROVIDER: 'ollama',
      KB_REEMBED_MAX_CHUNKS: '1200',
    })

    it('validates legal seed section size against the legal base document limit', () => {
      const config = loadConfig({ LEGAL_SEED_SECTION_BYTES: '500000' })
      assert.equal(config.legalSeed.sectionBytes, 500_000)
      assert.throws(() => loadConfig({ LEGAL_SEED_SECTION_BYTES: '1000001' }), /LEGAL_SEED_SECTION_BYTES/)
      assert.throws(() => loadConfig({
        KB_LEGAL_MAX_DOCUMENT_BYTES: '500000',
        LEGAL_SEED_SECTION_BYTES: '600000',
      }), /LEGAL_SEED_SECTION_BYTES/)
    })
    assert.equal(config.askMeRagBaseSlug, 'contracts')
    assert.equal(config.legalBaseSlug, 'supreme_court')
    assert.equal(config.knowledgeEmbeddingProvider, 'ollama')
    assert.equal(config.kb.reembedMaxChunks, 1_200)
    assert.throws(() => loadConfig({ ASK_ME_RAG_BASE_SLUG: 'Bad-Slug' }), /ASK_ME_RAG_BASE_SLUG/)
    assert.throws(() => loadConfig({ KB_REEMBED_MAX_CHUNKS: '0' }), /KB_REEMBED_MAX_CHUNKS/)
    assert.throws(() => loadConfig({
      ASK_ME_RAG_BASE_SLUG: 'contracts',
      KB_CONTRACTS_MAX_DOCUMENTS: 'invalid',
    }), /KB_CONTRACTS_MAX_DOCUMENTS/)
    assert.throws(() => loadConfig({ KNOWLEDGE_EMBEDDING_PROVIDER: 'invalid' }), /KNOWLEDGE_EMBEDDING_PROVIDER/)
  })

  it('reads and validates the retrieval scan settings', () => {
    const defaults = loadConfig({}).rag
    assert.equal(defaults.scanBatchRows, 500)
    assert.equal(defaults.scanTimeBudgetMs, 20_000)
    assert.equal(defaults.incompletePolicy, 'fail')
    const custom = loadConfig({ RAG_SCAN_BATCH_ROWS: '50', RAG_SCAN_TIME_BUDGET_MS: '5000', RAG_INCOMPLETE_POLICY: 'partial' }).rag
    assert.equal(custom.scanBatchRows, 50)
    assert.equal(custom.scanTimeBudgetMs, 5_000)
    assert.equal(custom.incompletePolicy, 'partial')
    assert.throws(() => loadConfig({ RAG_INCOMPLETE_POLICY: 'ignore' }), /RAG_INCOMPLETE_POLICY/)
    assert.throws(() => loadConfig({ RAG_SCAN_BATCH_ROWS: '0' }), /RAG_SCAN_BATCH_ROWS/)
    // The scan has to leave room for embedding and answer generation inside the request deadline.
    assert.throws(() => loadConfig({ KNOWLEDGE_REQUEST_TIMEOUT_MS: '30000' }), /RAG_SCAN_TIME_BUDGET_MS/)
    assert.equal(loadConfig({ KNOWLEDGE_REQUEST_TIMEOUT_MS: '30000', RAG_SCAN_TIME_BUDGET_MS: '15000' }).rag.scanTimeBudgetMs, 15_000)
  })

  it('treats blank variables as unset', () => {
    const config = loadConfig({ KB_GENERAL_MAX_DOCUMENTS: '', RAG_MAX_RESULTS: '  ' })
    assert.equal(config.kb.limitsFor('general').maxDocuments, 200)
    assert.equal(config.rag.maxResults, 5)
  })

  it('validates legal upload, analysis and CourtListener settings', () => {
    const config = loadConfig({
      LEGAL_ENABLED: 'true',
      LEGAL_UPLOAD_MODE: 'authenticated',
      LEGAL_RATE_LIMIT: '8',
      LEGAL_LLM_ONLY_BATCH_SIZE: '3',
      COURTLISTENER_REQUESTS_PER_MINUTE: '5',
      COURTLISTENER_REQUESTS_PER_HOUR: '50',
      COURTLISTENER_REQUESTS_PER_DAY: '125',
    })
    assert.equal(config.legal.enabled, true)
    assert.equal(config.legal.uploadMode, 'authenticated')
    assert.equal(config.legal.rateLimit, 8)
    assert.equal(config.legal.llmOnlyBatchSize, 3)
    assert.equal(config.courtListener.requestsPerDay, 125)
    assert.throws(() => loadConfig({ LEGAL_ENABLED: 'yes' }), /LEGAL_ENABLED/)
    assert.equal(loadConfig({ LEGAL_UPLOAD_MODE: 'public' }).legal.uploadMode, 'public')
    assert.throws(() => loadConfig({ LEGAL_UPLOAD_MODE: 'invalid' }), /LEGAL_UPLOAD_MODE/)
    assert.throws(() => loadConfig({ LEGAL_SAMPLE_SHA256: 'not-a-hash' }), /LEGAL_SAMPLE_SHA256/)
    assert.throws(() => loadConfig({ LEGAL_LLM_ONLY_BATCH_SIZE: '0' }), /LEGAL_LLM_ONLY_BATCH_SIZE/)
    assert.throws(() => loadConfig({ LEGAL_LLM_ONLY_BATCH_SIZE: '11' }), /LEGAL_LLM_ONLY_BATCH_SIZE/)
    assert.throws(() => loadConfig({
      COURTLISTENER_REQUESTS_PER_MINUTE: '8',
      COURTLISTENER_REQUESTS_PER_HOUR: '5',
    }), /request limits must be nondecreasing/)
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
    assert.throws(() => loadConfig({ KB_JSON_BODY_LIMIT: '9999999mb' }), /KB_JSON_BODY_LIMIT/)
  })

  it('warns when the configured knowledge body limit is too small for either assigned base', (context) => {
    const warnings: string[] = []
    context.mock.method(console, 'warn', (...args: Parameters<typeof console.warn>) => {
      if (args[0] !== undefined) warnings.push(String(args[0]))
    })
    warnIfKnowledgeBodyLimitTooSmall(loadConfig({}))
    assert.equal(warnings.length, 1)

    warnings.length = 0
    warnIfKnowledgeBodyLimitTooSmall(loadConfig({ KB_JSON_BODY_LIMIT: '2mb' }))
    assert.equal(warnings.length, 0)
  })

  it('lets a test inject a configuration', () => {
    setConfig(loadConfig({ RAG_MAX_RESULTS: '3' }))
    assert.equal(getConfig().rag.maxResults, 3)
    setConfig(undefined)
    assert.equal(getConfig().rag.maxResults, 5)
  })
})
