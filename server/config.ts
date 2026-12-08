// Central, validated runtime configuration. Every tunable limit or timeout lives here and is
// read from an environment variable; unset (or blank) variables use the built-in default.
// All values are server-side only: never expose them through VITE_ variables.

export const CEILINGS = {
  maxDocuments: 10_000,
  maxChunksPerDocument: 5_000,
  maxDocumentBytes: 10_000_000,
} as const

export interface KnowledgeBaseLimits {
  maxDocuments: number
  maxChunksPerDocument: number
  maxDocumentBytes: number
}

type EmbeddingProviderName = 'ollama' | 'gemini'

// The general default is 200 documents: retrieval scans in bounded batches with scan byte/time budgets
// (Phase 4), measured on MySQL 8.4 and MariaDB 10.11. The default scan byte budget is sized for a
// full 200x80 general scan; set KB_GENERAL_MAX_DOCUMENTS=20 to return to the earlier cap.
const BUILT_IN_LIMITS: Record<string, KnowledgeBaseLimits> = {
  general: { maxDocuments: 200, maxChunksPerDocument: 80, maxDocumentBytes: 100_000 },
  legal: { maxDocuments: 200, maxChunksPerDocument: 400, maxDocumentBytes: 1_000_000 },
}
const FALLBACK_LIMITS: KnowledgeBaseLimits = BUILT_IN_LIMITS.general

export const SLUG_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

export interface AppConfig {
  kb: {
    maxChunkBytes: number
    maxEmbeddingJsonBytes: number
    chunkWords: number
    chunkOverlapWords: number
    embedTotalBudgetMs: number
    embedCallTimeoutMs: number
    reembedTimeoutMs: number
    reembedMaxChunks: number
    lockWaitSeconds: number
    documentsPageSize: number
    jsonBodyLimit: string
    jsonBodyLimitBytes: number
    limitsFor(slug: string): KnowledgeBaseLimits
  }
  rag: {
    maxResults: number
    maxContextBytes: number
    minSimilarity: number
    maxQuestionChars: number
    scanMaxBytes: number
    scanBatchRows: number
    scanTimeBudgetMs: number
    incompletePolicy: 'fail' | 'partial'
  }
  answer: {
    jsonBodyLimit: string
    apiJsonBodyLimit: string
    maxHistoryMessages: number
    maxHistoryMessageChars: number
    rateLimit: number
    rateWindowMs: number
  }
  articleImport: {
    maxResponseBytes: number
    maxRedirects: number
    timeoutMs: number
    maxTags: number
  }
  unlock: {
    rateLimit: number
    rateWindowMs: number
    bodyLimit: string
    maxPasswordChars: number
    sessionHours: number
  }
  timeouts: {
    ollamaMs: number
    knowledgeOllamaMs: number
    knowledgeRequestMs: number
    healthCheckMs: number
    hostedProviderMs: number
    embeddingProviderMs: number
    embeddingIdentityCheckMs: number
  }
  db: { poolSize: number }
  legalSeed: {
    manifestPath: string
    sectionBytes: number
  }
  legal: {
    enabled: boolean
    uploadMode: 'sample' | 'authenticated' | 'public'
    sampleSha256: string
    uploadMaxBytes: number
    pdfMaxPages: number
    pdfMaxTextChars: number
    pdfParseTimeoutMs: number
    maxOccurrences: number
    claimContextChars: number
    rateLimit: number
    rateWindowMs: number
    maxConcurrentAnalyses: number
    analysisDeadlineMs: number
    llmTimeoutMs: number
    llmMaxRetries: number
    llmBatchSize: number
    llmOnlyBatchSize: number
    maxEvidencePassages: number
    maxContextBytes: number
    minSimilarity: number
    maxClaimQueryChars: number
  }
  courtListener: {
    timeoutMs: number
    maxCitationsPerRequest: number
    maxCharsPerRequest: number
    citationsPerMinute: number
    requestsPerMinute: number
    requestsPerHour: number
    requestsPerDay: number
    negativeCacheTtlMs: number
    defaultRetryAfterMs: number
    maxConcurrency: number
    cacheTtlMs: number
    cacheMaxEntries: number
    maxResponseBytes: number
  }
  askMeRagBaseSlug: string
  legalBaseSlug: string
  knowledgeEmbeddingProvider?: EmbeddingProviderName
}

type Env = Record<string, string | undefined>
interface Range { min: number; max: number }
const MAX_BODY_LIMIT_BYTES = 100_000_000

function parseBodyLimitBytes(value: string): number {
  const match = /^([1-9]\d{0,6})(b|kb|mb)$/i.exec(value)
  if (!match) return 0
  const unit = match[2].toLowerCase()
  return Number(match[1]) * (unit === 'mb' ? 1_048_576 : unit === 'kb' ? 1_024 : 1)
}

class Collector {
  readonly errors: string[] = []
  readonly env: Env

  constructor(env: Env) {
    this.env = env
  }

  raw(name: string): string | undefined {
    const value = this.env[name]
    return value === undefined || value.trim() === '' ? undefined : value.trim()
  }

  int(name: string, fallback: number, { min, max }: Range): number {
    const value = this.raw(name)
    if (value === undefined) return fallback
    const parsed = Number(value)
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      this.errors.push(`${name} must be an integer between ${min} and ${max}.`)
      return fallback
    }
    return parsed
  }

  number(name: string, fallback: number, { min, max }: Range): number {
    const value = this.raw(name)
    if (value === undefined) return fallback
    const parsed = Number(value)
    if (!/^\d*\.?\d+$/.test(value) || !Number.isFinite(parsed) || parsed < min || parsed > max) {
      this.errors.push(`${name} must be a number between ${min} and ${max}.`)
      return fallback
    }
    return parsed
  }

  bool(name: string, fallback: boolean): boolean {
    const value = this.raw(name)
    if (value === undefined) return fallback
    if (value === 'true') return true
    if (value === 'false') return false
    this.errors.push(`${name} must be "true" or "false".`)
    return fallback
  }

  // Express body-size strings such as "768kb" or "2mb".
  size(name: string, fallback: string): string {
    const value = this.raw(name)
    if (value === undefined) return fallback
    const bytes = parseBodyLimitBytes(value)
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_BODY_LIMIT_BYTES) {
      this.errors.push(`${name} must be a body size between 1 byte and ${MAX_BODY_LIMIT_BYTES} bytes (for example 768kb or 2mb).`)
      return fallback
    }
    return value.toLowerCase()
  }

  optionalEnum<T extends string>(name: string, values: readonly T[]): T | undefined {
    const value = this.raw(name)
    if (value === undefined) return undefined
    const allowed = values.find((candidate) => candidate === value)
    if (allowed !== undefined) return allowed
    this.errors.push(`${name} must be one of: ${values.join(', ')}.`)
    return undefined
  }
}

function envBaseSlug(c: Collector, name: string, fallback: string): string {
  const value = c.raw(name) ?? fallback
  if (!SLUG_PATTERN.test(value)) c.errors.push(`${name} must be a valid knowledge base slug.`)
  return value
}

function limitsForSlug(slug: string, collector: Collector): KnowledgeBaseLimits {
  if (!SLUG_PATTERN.test(slug)) throw new Error('Invalid knowledge base slug.')
  const prefix = `KB_${slug.toUpperCase()}_`
  const base = BUILT_IN_LIMITS[slug] ?? FALLBACK_LIMITS
  // Resolution order: KB_<SLUG>_* -> KB_DEFAULT_* -> built-in defaults.
  const resolve = (suffix: string, builtIn: number, range: Range) =>
    collector.int(`${prefix}${suffix}`, collector.int(`KB_DEFAULT_${suffix}`, builtIn, range), range)
  return {
    maxDocuments: resolve('MAX_DOCUMENTS', base.maxDocuments, { min: 1, max: CEILINGS.maxDocuments }),
    maxChunksPerDocument: resolve('MAX_CHUNKS_PER_DOCUMENT', base.maxChunksPerDocument, { min: 1, max: CEILINGS.maxChunksPerDocument }),
    maxDocumentBytes: resolve('MAX_DOCUMENT_BYTES', base.maxDocumentBytes, { min: 1_000, max: CEILINGS.maxDocumentBytes }),
  }
}

function freezeLimits(limits: KnowledgeBaseLimits): KnowledgeBaseLimits {
  return Object.freeze(limits)
}

export function loadConfig(env: Env = process.env): AppConfig {
  const c = new Collector(env)
  const ms = (name: string, fallback: number, max = 2_147_483_647): number => c.int(name, fallback, { min: 1, max })

  const chunkWords = c.int('KB_CHUNK_WORDS', 200, { min: 20, max: 2_000 })
  const chunkOverlapWords = c.int('KB_CHUNK_OVERLAP_WORDS', 30, { min: 0, max: 1_999 })
  if (chunkOverlapWords >= chunkWords) c.errors.push('KB_CHUNK_OVERLAP_WORDS must be smaller than KB_CHUNK_WORDS.')

  // Validate built-in and demo-assigned bases now; other slugs are validated on first use.
  const known = new Map<string, KnowledgeBaseLimits>()
  for (const slug of Object.keys(BUILT_IN_LIMITS)) known.set(slug, freezeLimits(limitsForSlug(slug, c)))
  const askMeRagBaseSlug = envBaseSlug(c, 'ASK_ME_RAG_BASE_SLUG', 'general')
  const legalBaseSlug = envBaseSlug(c, 'LEGAL_BASE_SLUG', 'legal')
  for (const slug of [askMeRagBaseSlug, legalBaseSlug]) {
    if (SLUG_PATTERN.test(slug) && !known.has(slug)) {
      known.set(slug, freezeLimits(limitsForSlug(slug, c)))
    }
  }
  const jsonBodyLimit = c.size('KB_JSON_BODY_LIMIT', '768kb')
  const legalSeedManifestPath = c.raw('LEGAL_SEED_MANIFEST_PATH') ?? 'data/legal/manifest.json'
  const legalBaseLimits = known.get(legalBaseSlug)
  const legalSeedSectionBytes = c.int('LEGAL_SEED_SECTION_BYTES', Math.min(900_000, legalBaseLimits?.maxDocumentBytes ?? 900_000), {
    min: 1_000,
    max: CEILINGS.maxDocumentBytes,
  })
  const legalUploadMode = c.optionalEnum('LEGAL_UPLOAD_MODE', ['sample', 'authenticated', 'public']) ?? 'sample'
  const legalSampleSha256 = c.raw('LEGAL_SAMPLE_SHA256') ??
    'ec4902c8067ea35a7fc5910fca30eee23fd6a1139772cddaa8d810b69cabea7f'

  const config: AppConfig = {
    kb: {
      maxChunkBytes: c.int('KB_MAX_CHUNK_BYTES', 32_000, { min: 1_000, max: 1_000_000 }),
      maxEmbeddingJsonBytes: c.int('KB_MAX_EMBEDDING_JSON_BYTES', 32_000, { min: 1_000, max: 1_000_000 }),
      chunkWords,
      chunkOverlapWords,
      embedTotalBudgetMs: ms('KB_EMBED_TOTAL_BUDGET_MS', 300_000, 3_600_000),
      embedCallTimeoutMs: ms('KB_EMBED_CALL_TIMEOUT_MS', 60_000, 600_000),
      reembedTimeoutMs: ms('KB_REEMBED_TIMEOUT_MS', 300_000, 3_600_000),
      reembedMaxChunks: c.int('KB_REEMBED_MAX_CHUNKS', 3_000, { min: 1, max: 10_000 }),
      lockWaitSeconds: c.int('KB_LOCK_WAIT_SECONDS', 5, { min: 0, max: 60 }),
      documentsPageSize: c.int('KB_DOCUMENTS_PAGE_SIZE', 10, { min: 1, max: 100 }),
      jsonBodyLimit,
      jsonBodyLimitBytes: parseBodyLimitBytes(jsonBodyLimit),
      limitsFor(slug) {
        const cached = known.get(slug)
        if (cached) return cached
        const lateCollector = new Collector(env)
        const limits = freezeLimits(limitsForSlug(slug, lateCollector))
        if (lateCollector.errors.length) throw new Error(lateCollector.errors.join(' '))
        known.set(slug, limits)
        return limits
      },
    },
    rag: {
      maxResults: c.int('RAG_MAX_RESULTS', 5, { min: 1, max: 50 }),
      maxContextBytes: c.int('RAG_MAX_CONTEXT_BYTES', 16_000, { min: 1_000, max: 1_000_000 }),
      minSimilarity: c.number('RAG_MIN_SIMILARITY', 0.6, { min: 0, max: 1 }),
      maxQuestionChars: c.int('RAG_MAX_QUESTION_CHARS', 500, { min: 1, max: 10_000 }),
      scanMaxBytes: c.int('RAG_SCAN_MAX_BYTES', 250_000_000, { min: 1_000_000, max: 2_000_000_000 }),
      scanBatchRows: c.int('RAG_SCAN_BATCH_ROWS', 500, { min: 1, max: 5_000 }),
      scanTimeBudgetMs: c.int('RAG_SCAN_TIME_BUDGET_MS', 20_000, { min: 100, max: 600_000 }),
      incompletePolicy: c.optionalEnum('RAG_INCOMPLETE_POLICY', ['fail', 'partial']) ?? 'fail',
    },
    answer: {
      jsonBodyLimit: c.size('ANSWER_JSON_BODY_LIMIT', '256kb'),
      apiJsonBodyLimit: c.size('API_JSON_BODY_LIMIT', '64kb'),
      maxHistoryMessages: c.int('ANSWER_MAX_HISTORY_MESSAGES', 10, { min: 0, max: 100 }),
      maxHistoryMessageChars: c.int('ANSWER_MAX_HISTORY_MESSAGE_CHARS', 4_000, { min: 1, max: 100_000 }),
      rateLimit: c.int('ANSWER_RATE_LIMIT', 10, { min: 1, max: 100_000 }),
      rateWindowMs: ms('ANSWER_RATE_WINDOW_MS', 60_000),
    },
    articleImport: {
      maxResponseBytes: c.int('ARTICLE_IMPORT_MAX_RESPONSE_BYTES', 30_000_000, { min: 1_000_000, max: 500_000_000 }),
      maxRedirects: c.int('ARTICLE_IMPORT_MAX_REDIRECTS', 3, { min: 0, max: 10 }),
      timeoutMs: ms('ARTICLE_IMPORT_TIMEOUT_MS', 15_000, 120_000),
      maxTags: c.int('ARTICLE_IMPORT_MAX_TAGS', 50_000, { min: 1_000, max: 1_000_000 }),
    },
    unlock: {
      rateLimit: c.int('KNOWLEDGE_UNLOCK_RATE_LIMIT', 5, { min: 1, max: 1_000 }),
      rateWindowMs: ms('KNOWLEDGE_UNLOCK_RATE_WINDOW_MS', 900_000, 86_400_000),
      bodyLimit: c.size('KNOWLEDGE_UNLOCK_BODY_LIMIT', '1kb'),
      maxPasswordChars: c.int('KNOWLEDGE_MAX_PASSWORD_CHARS', 1_000, { min: 8, max: 10_000 }),
      sessionHours: c.int('KNOWLEDGE_ADMIN_SESSION_HOURS', 8, { min: 1, max: 720 }),
    },
    timeouts: {
      ollamaMs: ms('OLLAMA_TIMEOUT_MS', 60_000),
      knowledgeOllamaMs: ms('KNOWLEDGE_OLLAMA_TIMEOUT_MS', 60_000),
      knowledgeRequestMs: ms('KNOWLEDGE_REQUEST_TIMEOUT_MS', 75_000),
      healthCheckMs: ms('HEALTH_CHECK_TIMEOUT_MS', 3_000, 120_000),
      hostedProviderMs: ms('HOSTED_PROVIDER_TIMEOUT_MS', 60_000),
      embeddingProviderMs: ms('EMBEDDING_PROVIDER_TIMEOUT_MS', 60_000),
      embeddingIdentityCheckMs: ms('EMBEDDING_IDENTITY_CHECK_TIMEOUT_MS', 5_000, 120_000),
    },
    db: { poolSize: c.int('DB_POOL_SIZE', 5, { min: 1, max: 50 }) },
    legalSeed: {
      manifestPath: legalSeedManifestPath,
      sectionBytes: legalSeedSectionBytes,
    },
    legal: {
      enabled: c.bool('LEGAL_ENABLED', false),
      uploadMode: legalUploadMode,
      sampleSha256: legalSampleSha256,
      uploadMaxBytes: c.int('LEGAL_UPLOAD_MAX_BYTES', 2_097_152, { min: 1_024, max: 20_000_000 }),
      pdfMaxPages: c.int('LEGAL_PDF_MAX_PAGES', 10, { min: 1, max: 500 }),
      pdfMaxTextChars: c.int('LEGAL_PDF_MAX_TEXT_CHARS', 40_000, { min: 100, max: 1_000_000 }),
      pdfParseTimeoutMs: ms('LEGAL_PDF_PARSE_TIMEOUT_MS', 10_000, 120_000),
      maxOccurrences: c.int('LEGAL_MAX_OCCURRENCES', 50, { min: 1, max: 500 }),
      claimContextChars: c.int('LEGAL_CLAIM_CONTEXT_CHARS', 400, { min: 50, max: 4_000 }),
      rateLimit: c.int('LEGAL_RATE_LIMIT', 6, { min: 1, max: 1_000 }),
      rateWindowMs: ms('LEGAL_RATE_WINDOW_MS', 60_000, 86_400_000),
      maxConcurrentAnalyses: c.int('LEGAL_MAX_CONCURRENT_ANALYSES', 1, { min: 1, max: 100 }),
      analysisDeadlineMs: ms('LEGAL_ANALYSIS_DEADLINE_MS', 120_000, 600_000),
      llmTimeoutMs: ms('LEGAL_LLM_TIMEOUT_MS', 60_000, 300_000),
      llmMaxRetries: c.int('LEGAL_LLM_MAX_RETRIES', 1, { min: 0, max: 3 }),
      llmBatchSize: c.int('LEGAL_LLM_BATCH_SIZE', 1, { min: 1, max: 10 }),
      llmOnlyBatchSize: c.int('LEGAL_LLM_ONLY_BATCH_SIZE', 10, { min: 1, max: 10 }),
      maxEvidencePassages: c.int('LEGAL_MAX_EVIDENCE_PASSAGES', 5, { min: 1, max: 20 }),
      maxContextBytes: c.int('LEGAL_MAX_CONTEXT_BYTES', 16_000, { min: 1_000, max: 1_000_000 }),
      minSimilarity: c.number('LEGAL_MIN_SIMILARITY', 0.6, { min: 0, max: 1 }),
      maxClaimQueryChars: c.int('LEGAL_MAX_CLAIM_QUERY_CHARS', 500, { min: 1, max: 10_000 }),
    },
    courtListener: {
      timeoutMs: ms('COURTLISTENER_TIMEOUT_MS', 15_000, 120_000),
      maxCitationsPerRequest: c.int('COURTLISTENER_MAX_CITATIONS_PER_REQUEST', 250, { min: 1, max: 250 }),
      maxCharsPerRequest: c.int('COURTLISTENER_MAX_CHARS_PER_REQUEST', 64_000, { min: 1_000, max: 1_000_000 }),
      citationsPerMinute: c.int('COURTLISTENER_CITATIONS_PER_MINUTE', 60, { min: 1, max: 10_000 }),
      requestsPerMinute: c.int('COURTLISTENER_REQUESTS_PER_MINUTE', 4, { min: 1, max: 10_000 }),
      requestsPerHour: c.int('COURTLISTENER_REQUESTS_PER_HOUR', 40, { min: 1, max: 100_000 }),
      requestsPerDay: c.int('COURTLISTENER_REQUESTS_PER_DAY', 100, { min: 1, max: 1_000_000 }),
      negativeCacheTtlMs: ms('COURTLISTENER_NEGATIVE_CACHE_TTL_MS', 3_600_000, 604_800_000),
      defaultRetryAfterMs: ms('COURTLISTENER_DEFAULT_RETRY_AFTER_MS', 60_000, 86_400_000),
      maxConcurrency: c.int('COURTLISTENER_MAX_CONCURRENCY', 2, { min: 1, max: 100 }),
      cacheTtlMs: ms('COURTLISTENER_CACHE_TTL_MS', 604_800_000, 2_592_000_000),
      cacheMaxEntries: c.int('COURTLISTENER_CACHE_MAX_ENTRIES', 500, { min: 1, max: 100_000 }),
      maxResponseBytes: c.int('COURTLISTENER_MAX_RESPONSE_BYTES', 5_000_000, { min: 1_000, max: 50_000_000 }),
    },
    askMeRagBaseSlug,
    legalBaseSlug,
    knowledgeEmbeddingProvider: c.optionalEnum('KNOWLEDGE_EMBEDDING_PROVIDER', ['ollama', 'gemini']),
  }

  if (!legalSeedManifestPath.trim()) c.errors.push('LEGAL_SEED_MANIFEST_PATH must not be empty.')
  if (legalBaseLimits && legalSeedSectionBytes > legalBaseLimits.maxDocumentBytes) {
    c.errors.push('LEGAL_SEED_SECTION_BYTES must not exceed the legal base max document size.')
  }
  if (!/^[a-f0-9]{64}$/i.test(legalSampleSha256)) c.errors.push('LEGAL_SAMPLE_SHA256 must be a 64-character hexadecimal digest.')
  if (config.courtListener.requestsPerMinute > config.courtListener.requestsPerHour ||
    config.courtListener.requestsPerHour > config.courtListener.requestsPerDay) {
    c.errors.push('COURTLISTENER request limits must be nondecreasing from minute to hour to day.')
  }
  if (config.rag.scanTimeBudgetMs * 2 > config.timeouts.knowledgeRequestMs) {
    c.errors.push('RAG_SCAN_TIME_BUDGET_MS must be at most half of KNOWLEDGE_REQUEST_TIMEOUT_MS so embedding and answer generation still fit the request deadline.')
  }
  if (c.errors.length) throw new Error(`Invalid configuration:\n- ${[...new Set(c.errors)].join('\n- ')}`)
  for (const value of Object.values(config)) {
    if (typeof value === 'object' && value !== null) Object.freeze(value)
  }
  return Object.freeze(config)
}

export function warnIfKnowledgeBodyLimitTooSmall(config: AppConfig): void {
  const largestConfiguredDocument = Math.max(
    config.kb.limitsFor(config.askMeRagBaseSlug).maxDocumentBytes,
    config.kb.limitsFor(config.legalBaseSlug).maxDocumentBytes,
  )
  if (config.kb.jsonBodyLimitBytes < Math.ceil(largestConfiguredDocument * 1.1)) {
    console.warn('KB_JSON_BODY_LIMIT is smaller than the largest configured document plus JSON overhead; larger uploads may be rejected.')
  }
}

let current: AppConfig | undefined

export function getConfig(): AppConfig {
  current ??= loadConfig(process.env)
  return current
}

// Used at startup (index.ts) to fail fast, and by tests to inject a specific configuration.
export function setConfig(config: AppConfig | undefined): void {
  current = config
}
