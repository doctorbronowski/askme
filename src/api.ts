import type { AnswerLimits } from './ask/answerModel.ts'
export { parseAnswerLimits, type AnswerLimits } from './ask/answerModel.ts'

// BASE_URL is "/" in dev and "/askme/" in production builds.
export function apiUrl(path: string): string {
  return `${import.meta.env.BASE_URL}api/${path}`
}

export function appPath(path: string): string {
  return `${import.meta.env.BASE_URL}${path}`
}

export function currentRoute(): string {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '')
  const pathname = window.location.pathname
  const route = pathname.startsWith(base) ? pathname.slice(base.length) : pathname
  return route.replace(/\/+$/, '') || '/'
}

export interface Capabilities {
  ragAvailable: boolean
  ragUnavailableReason: string | null
  embeddingProvider?: 'ollama' | 'gemini'
  answerLimits?: AnswerLimits
}

export async function fetchCapabilities(signal?: AbortSignal): Promise<Capabilities> {
  const response = await fetch(apiUrl('capabilities'), { signal })
  if (!response.ok) {
    return {
      ragAvailable: false,
      ragUnavailableReason: 'Failed to check capabilities.',
    }
  }
  return response.json()
}


