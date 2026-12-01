export const EMBEDDING_MODEL = 'nomic-embed-text'
export const EMBEDDING_DIMENSIONS = 768

export async function getEmbeddingModelIdentity(
  options: { baseUrl?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const baseUrl = (options.baseUrl ?? process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434')
    .replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? 60_000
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
    throw error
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
    (item.name === EMBEDDING_MODEL || item.name === `${EMBEDDING_MODEL}:latest`),
  )
  if (typeof model !== 'object' || model === null || !('digest' in model) ||
    typeof model.digest !== 'string' || !/^[a-f0-9]{64}$/i.test(model.digest)) {
    throw new Error('The embedding model or its digest is unavailable in Ollama.')
  }
  return `${EMBEDDING_MODEL}@${model.digest.toLowerCase()}`
}

export async function getEmbedding(
  text: string,
  type: 'query' | 'document' = 'document',
  options: { baseUrl?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<number[]> {
  if (!text.trim()) throw new Error('Embedding text must not be empty.')
  const baseUrl = (options.baseUrl ?? process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434')
    .replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? 60_000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Embedding timeout must be a positive number.')
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetch(`${baseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: EMBEDDING_MODEL,
        input: `${type === 'query' ? 'search_query: ' : 'search_document: '}${text}`,
        truncate: false,
      }),
      signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
      redirect: 'error',
    })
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
