import { apiUrl } from '../api.ts'
import type { ProviderId } from '../components/ProviderSelector.tsx'

export interface AnswerResponse {
  answer?: unknown
  error?: unknown
  status?: unknown
  sources?: unknown
  incomplete?: unknown
  code?: unknown
}

export interface KnowledgeSource {
  id: string
  documentId: number
  chunkId: number
  title: string
  sourceUrl: string | null
  publishedAt: string | null
  excerpt: string
  truncated: boolean
}

export function isKnowledgeSource(value: unknown): value is KnowledgeSource {
  if (typeof value !== 'object' || value === null) return false
  const source = value as Record<string, unknown>
  return typeof source.id === 'string' && /^S[1-5]$/.test(source.id) &&
    typeof source.documentId === 'number' && Number.isSafeInteger(source.documentId) && source.documentId > 0 &&
    typeof source.chunkId === 'number' && Number.isSafeInteger(source.chunkId) && source.chunkId > 0 &&
    typeof source.title === 'string' && !!source.title.trim() &&
    (source.sourceUrl === null || typeof source.sourceUrl === 'string') &&
    (source.publishedAt === null || typeof source.publishedAt === 'string') &&
    typeof source.excerpt === 'string' && !!source.excerpt.trim() &&
    typeof source.truncated === 'boolean'
}

export interface FAQMessage {
  role: 'user' | 'assistant'
  content: string
}

export type CompareSide = { answer: string; sources?: KnowledgeSource[]; incomplete?: boolean } | { error: string }

export function errorMessage(error: unknown): string {
  return error instanceof TypeError
    ? 'Could not reach the answer service. Check that the local app is running and try again.'
    : error instanceof Error
      ? error.message
      : 'Something went wrong. Please try again.'
}

export async function requestAnswer(
  question: string,
  history: FAQMessage[],
  provider: ProviderId,
  useKnowledge: boolean,
): Promise<{ answer: string; sources?: KnowledgeSource[]; incomplete?: boolean }> {
  const response = await fetch(apiUrl('answer'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(useKnowledge ? { 'X-Hypori-Request': '1' } : {}),
    },
    body: JSON.stringify({ question, history, provider, ...(useKnowledge ? { useKnowledge: true } : {}) }),
  })
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    throw new Error(response.ok
      ? 'The answer service returned an invalid response. Please try again.'
      : `The answer service returned an unexpected response (HTTP ${response.status}). Check that the local app and API are running.`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('The answer service returned an invalid response. Please try again.')
  }
  const result = parsed as AnswerResponse

  if (!response.ok) {
    throw new Error(typeof result.error === 'string' ? result.error : 'We could not get an answer. Please try again.')
  }

  const answer = result.answer
  if (typeof answer !== 'string' || !answer.trim()) {
    throw new Error('The answer service returned an empty response. Please try again.')
  }

  let sources: KnowledgeSource[] | undefined
  if (useKnowledge) {
    if (!Array.isArray(result.sources) || result.sources.length > 5 ||
      !result.sources.every(isKnowledgeSource) ||
      !['answered', 'insufficient'].includes(String(result.status)) ||
      (result.status === 'answered') !== (result.sources.length > 0)) {
      throw new Error('The knowledge answer service returned an invalid response. Please try again.')
    }
    sources = result.sources
    if (result.incomplete === true) {
      if (result.status !== 'answered') {
        throw new Error('The knowledge answer service returned an invalid response. Please try again.')
      }
      return { answer, sources, incomplete: true }
    }
  }
  return { answer, sources }
}
