import { getConfig } from './config.ts'

export const EMBEDDING_DIMENSIONS = 768
export const OLLAMA_MODEL_NAME = 'nomic-embed-text'
export const GEMINI_API_MODEL = 'gemini-embedding-001'
export const GEMINI_MODEL_ID = `${GEMINI_API_MODEL}@768`

export type EmbeddingKind = 'query' | 'document'

export interface EmbeddingProvider {
  identity(): Promise<string>
  embed(text: string, kind: EmbeddingKind, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<number[]>
  batchEmbed(texts: string[], kind: EmbeddingKind, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<number[][]>
}

export class OllamaEmbeddingProvider implements EmbeddingProvider {
  private baseUrl: string

  constructor(baseUrl?: string) {
    this.baseUrl = (baseUrl ?? process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434').replace(/\/+$/, '')
  }

  async identity(): Promise<string> {
    return getOllamaModelIdentity({ baseUrl: this.baseUrl })
  }

  async embed(text: string, kind: EmbeddingKind, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<number[]> {
    return getOllamaEmbedding(text, kind, { baseUrl: this.baseUrl, ...options })
  }

  async batchEmbed(texts: string[], kind: EmbeddingKind, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<number[][]> {
    const results: number[][] = []
    for (const text of texts) {
      results.push(await this.embed(text, kind, options))
    }
    return results
  }
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  private apiKey: string

  constructor(apiKey?: string) {
    this.apiKey = apiKey ?? process.env.GEMINI_API_KEY ?? ''
    if (!this.apiKey) {
      throw new Error('GEMINI_API_KEY environment variable is not set.')
    }
  }

  async identity(): Promise<string> {
    return GEMINI_MODEL_ID
  }

  async embed(text: string, kind: EmbeddingKind, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<number[]> {
    return getGeminiEmbedding(text, kind, { apiKey: this.apiKey, ...options })
  }

  async batchEmbed(texts: string[], kind: EmbeddingKind, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<number[][]> {
    return getGeminiBatchEmbedding(texts, kind, { apiKey: this.apiKey, ...options })
  }
}

export function resolveEmbeddingProvider(
  storedModelIdentity: string | null,
  options: { ollamaBaseUrl?: string; geminiApiKey?: string; preferredProvider?: 'ollama' | 'gemini' } = {},
): EmbeddingProvider {
  if (storedModelIdentity?.startsWith('nomic-embed-text')) {
    return new OllamaEmbeddingProvider(options.ollamaBaseUrl)
  }
  if (storedModelIdentity?.startsWith('gemini-embedding')) {
    return new GeminiEmbeddingProvider(options.geminiApiKey)
  }
  if (storedModelIdentity) {
    throw new Error(`Unknown embedding model: ${storedModelIdentity}`)
  }

  // For empty collection: use preferred provider if set, else prefer Gemini if available
  if (options.preferredProvider === 'ollama') {
    return new OllamaEmbeddingProvider(options.ollamaBaseUrl)
  }
  if (options.preferredProvider === 'gemini' || options.geminiApiKey) {
    return new GeminiEmbeddingProvider(options.geminiApiKey)
  }

  return new OllamaEmbeddingProvider(options.ollamaBaseUrl)
}

// The provider new embeddings should use: KNOWLEDGE_EMBEDDING_PROVIDER, else Gemini when a key exists, else Ollama.
export function configuredEmbeddingProvider(
  env: { KNOWLEDGE_EMBEDDING_PROVIDER?: string; GEMINI_API_KEY?: string } = process.env,
): 'ollama' | 'gemini' {
  const preferred = env.KNOWLEDGE_EMBEDDING_PROVIDER?.trim()
  if (preferred === 'ollama' || preferred === 'gemini') return preferred
  if (preferred) throw new Error('KNOWLEDGE_EMBEDDING_PROVIDER must be "ollama" or "gemini".')
  return env.GEMINI_API_KEY ? 'gemini' : 'ollama'
}

export async function getOllamaModelIdentity(
  options: { baseUrl?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const baseUrl = (options.baseUrl ?? process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434')
    .replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? getConfig().timeouts.embeddingProviderMs
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Embedding timeout must be a positive number.')
  }
  const timeoutSignal = AbortSignal.timeout(Math.min(4_294_967_295, Math.ceil(timeoutMs)))
  const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal
  let response: Response
  try {
    response = await fetch(`${baseUrl}/api/tags`, { signal, redirect: 'error' })
  } catch (error) {
    if (options.signal?.aborted) options.signal.throwIfAborted()
    if (timeoutSignal.aborted) throw new Error('Ollama model lookup timed out.')
    throw new Error(`Ollama model lookup failed at ${baseUrl}: ${describeFetchError(error)}`)
  }
  if (!response.ok) throw new Error(`Ollama model lookup failed with HTTP ${response.status}.`)
  let data: unknown
  try {
    data = await response.json()
  } catch {
    if (options.signal?.aborted) options.signal.throwIfAborted()
    if (timeoutSignal.aborted) throw new Error('Ollama model lookup timed out.')
    throw new Error('Ollama returned invalid model metadata.')
  }
  if (typeof data !== 'object' || data === null || !('models' in data) || !Array.isArray(data.models)) {
    throw new Error('Ollama returned invalid model metadata.')
  }
  const model: unknown = data.models.find((item: unknown) =>
    typeof item === 'object' && item !== null && 'name' in item &&
    (item.name === OLLAMA_MODEL_NAME || item.name === `${OLLAMA_MODEL_NAME}:latest`),
  )
  if (typeof model !== 'object' || model === null || !('digest' in model) ||
    typeof model.digest !== 'string' || !/^[a-f0-9]{64}$/i.test(model.digest)) {
    throw new Error('The embedding model or its digest is unavailable in Ollama.')
  }
  return `${OLLAMA_MODEL_NAME}@${model.digest.toLowerCase()}`
}

export async function getOllamaEmbedding(
  text: string,
  kind: EmbeddingKind = 'document',
  options: { baseUrl?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<number[]> {
  if (!text.trim()) throw new Error('Embedding text must not be empty.')
  const baseUrl = (options.baseUrl ?? process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434')
    .replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? getConfig().timeouts.embeddingProviderMs
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Embedding timeout must be a positive number.')
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    let response: Response
    try {
      response = await fetch(`${baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: OLLAMA_MODEL_NAME,
          input: `${kind === 'query' ? 'search_query: ' : 'search_document: '}${text}`,
          truncate: false,
        }),
        signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
        redirect: 'error',
      })
    } catch (fetchError) {
      throw new Error(`Ollama embedding request failed: ${describeFetchError(fetchError)}`)
    }
    if (!response.ok) {
      throw new Error(`Ollama embedding request failed with HTTP ${response.status}.`)
    }
    let data: unknown
    try {
      data = await response.json()
    } catch {
      throw new Error('Ollama returned invalid embedding JSON.')
    }
    if (typeof data !== 'object' || data === null || !('embeddings' in data)) {
      throw new Error('Ollama returned an invalid embedding.')
    }
    const embeddings: unknown = data.embeddings
    if (!Array.isArray(embeddings) || embeddings.length !== 1) {
      throw new Error('Ollama returned an invalid embedding.')
    }
    const vector: unknown = embeddings[0]
    if (
      !Array.isArray(vector) ||
      vector.length !== EMBEDDING_DIMENSIONS ||
      !vector.every((value: unknown) => typeof value === 'number' && Number.isFinite(value))
    ) {
      throw new Error(`Ollama returned an invalid ${EMBEDDING_DIMENSIONS}-dimension embedding.`)
    }
    return vector
  } catch (error) {
    if (options.signal?.aborted) options.signal.throwIfAborted()
    if (controller.signal.aborted) {
      throw new Error('Ollama embedding request timed out.')
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

// Node's fetch reports "fetch failed" and hides the real reason (e.g. ENOTFOUND, ETIMEDOUT) in `cause`.
function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = error.cause
  if (!(cause instanceof Error)) return error.message
  const code = (cause as NodeJS.ErrnoException).code
  return `${error.message} (${[code, cause.message].filter(Boolean).join(': ')})`
}

function l2Normalize(vector: number[]): number[] {
  const magnitude = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0))
  if (magnitude === 0) return vector
  return vector.map((v) => v / magnitude)
}

export async function getGeminiEmbedding(
  text: string,
  kind: EmbeddingKind = 'document',
  options: { apiKey?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<number[]> {
  if (!text.trim()) throw new Error('Embedding text must not be empty.')
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured.')

  const timeoutMs = options.timeoutMs ?? getConfig().timeouts.embeddingProviderMs
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Embedding timeout must be a positive number.')
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const taskType = kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT'
    let response: Response
    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_API_MODEL}:embedContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: `models/${GEMINI_API_MODEL}`,
            content: { parts: [{ text }] },
            outputDimensionality: EMBEDDING_DIMENSIONS,
            taskType,
          }),
          signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
          redirect: 'error',
        },
      )
    } catch (fetchError) {
      throw new Error(`Gemini API request failed: ${describeFetchError(fetchError)}`)
    }

    if (response.status === 429) {
      throw new Error('Gemini API rate limit exceeded. Please try again later.')
    }
    if (!response.ok) {
      throw new Error(`Gemini embedding request failed with HTTP ${response.status}.`)
    }

    let data: unknown
    try {
      data = await response.json()
    } catch {
      throw new Error('Gemini returned invalid embedding JSON.')
    }

    if (typeof data !== 'object' || data === null || !('embedding' in data)) {
      throw new Error('Gemini returned an invalid embedding response.')
    }

    const embedding: unknown = data.embedding
    if (typeof embedding !== 'object' || embedding === null || !('values' in embedding)) {
      throw new Error('Gemini returned an invalid embedding.')
    }

    const values: unknown = embedding.values
    if (
      !Array.isArray(values) ||
      values.length !== EMBEDDING_DIMENSIONS ||
      !values.every((value: unknown) => typeof value === 'number' && Number.isFinite(value))
    ) {
      throw new Error(`Gemini returned an invalid ${EMBEDDING_DIMENSIONS}-dimension embedding.`)
    }

    return l2Normalize(values)
  } catch (error) {
    if (options.signal?.aborted) options.signal.throwIfAborted()
    if (controller.signal.aborted) {
      throw new Error('Gemini embedding request timed out.')
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

export async function getGeminiBatchEmbedding(
  texts: string[],
  kind: EmbeddingKind = 'document',
  options: { apiKey?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<number[][]> {
  if (texts.length === 0) return []

  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured.')

  const timeoutMs = options.timeoutMs ?? getConfig().timeouts.embeddingProviderMs
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Embedding timeout must be a positive number.')
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const taskType = kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT'
    const requests = texts.map((text) => ({
      model: `models/${GEMINI_API_MODEL}`,
      content: { parts: [{ text }] },
      outputDimensionality: EMBEDDING_DIMENSIONS,
      taskType,
    }))

    let response: Response
    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_API_MODEL}:batchEmbedContents?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requests }),
          signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
          redirect: 'error',
        },
      )
    } catch (fetchError) {
      throw new Error(`Gemini batch API request failed: ${describeFetchError(fetchError)}`)
    }

    if (response.status === 429) {
      throw new Error('Gemini API rate limit exceeded. Please try again later.')
    }
    if (!response.ok) {
      throw new Error(`Gemini batch embedding request failed with HTTP ${response.status}.`)
    }

    let data: unknown
    try {
      data = await response.json()
    } catch {
      throw new Error('Gemini returned invalid batch embedding JSON.')
    }

    if (
      typeof data !== 'object' || data === null || !('embeddings' in data) ||
      !Array.isArray(data.embeddings)
    ) {
      throw new Error('Gemini returned invalid batch embedding response.')
    }

    const embeddings: number[][] = []
    for (const embedding of data.embeddings) {
      if (typeof embedding !== 'object' || embedding === null || !('values' in embedding)) {
        throw new Error('Gemini returned an invalid embedding in batch.')
      }

      const values: unknown = embedding.values
      if (
        !Array.isArray(values) ||
        values.length !== EMBEDDING_DIMENSIONS ||
        !values.every((value: unknown) => typeof value === 'number' && Number.isFinite(value))
      ) {
        throw new Error(`Gemini returned an invalid ${EMBEDDING_DIMENSIONS}-dimension embedding.`)
      }

      embeddings.push(l2Normalize(values))
    }

    if (embeddings.length !== texts.length) {
      throw new Error(`Gemini returned ${embeddings.length} embeddings but ${texts.length} were requested.`)
    }

    return embeddings
  } catch (error) {
    if (options.signal?.aborted) options.signal.throwIfAborted()
    if (controller.signal.aborted) {
      throw new Error('Gemini batch embedding request timed out.')
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

export async function getEmbedding(
  text: string,
  type: 'query' | 'document' = 'document',
  options: { baseUrl?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<number[]> {
  return getOllamaEmbedding(text, type, options)
}

export async function getEmbeddingModelIdentity(
  options: { baseUrl?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  return getOllamaModelIdentity(options)
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error('Vectors must have matching, nonzero dimensions.')
  }
  if (!a.every(Number.isFinite) || !b.every(Number.isFinite)) {
    throw new Error('Vectors must contain only finite numbers.')
  }
  const scaleA = a.reduce((max, value) => Math.max(max, Math.abs(value)), 0)
  const scaleB = b.reduce((max, value) => Math.max(max, Math.abs(value)), 0)
  if (scaleA === 0 || scaleB === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let index = 0; index < a.length; index++) {
    const x = a[index] / scaleA
    const y = b[index] / scaleB
    dot += x * y
    normA += x * x
    normB += y * y
  }
  return Math.max(-1, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))))
}
