import { apiUrl } from '../api.ts'
import type { ProviderId } from '../ask/answerModel.ts'
import {
  CapabilitiesSchema, CitationCapabilitiesSchema, parseCitationResponse, parseLegalResponse,
  type CitationCapabilities, type CitationResponse, type LegalCapabilities, type LegalMode, type LegalResponse,
} from './legalModel.ts'

export * from './legalModel.ts'

async function readResponse(response: Response): Promise<unknown> {
  let value: unknown
  try {
    value = await response.json()
  } catch {
    throw new Error(`The legal service returned an unexpected response (HTTP ${response.status}).`)
  }
  if (!response.ok) {
    if (response.status === 404) throw new Error('The legal verifier is disabled or unavailable on this server.')
    if (response.status === 401) throw new Error('Uploads are locked. Unlock the existing RAG Knowledge Base admin session, then retry here.')
    throw new Error(typeof value === 'object' && value !== null && 'error' in value && typeof value.error === 'string'
      ? value.error : `The legal request failed (HTTP ${response.status}). Please try again.`)
  }
  return value
}

export async function fetchLegalCapabilities(signal: AbortSignal): Promise<LegalCapabilities> {
  const value = await readResponse(await fetch(apiUrl('legal/capabilities'), {
    headers: { 'X-Hypori-Request': '1' }, signal,
  }))
  const parsed = CapabilitiesSchema.safeParse(value)
  if (!parsed.success) throw new Error('The legal service returned invalid capabilities.')
  return parsed.data
}

export async function fetchCitationCapabilities(signal: AbortSignal): Promise<CitationCapabilities> {
  const value = await readResponse(await fetch(apiUrl('legal/citation-capabilities'), {
    headers: { 'X-Hypori-Request': '1' }, signal,
  }))
  const parsed = CitationCapabilitiesSchema.safeParse(value)
  if (!parsed.success) throw new Error('The legal service returned invalid citation verifier capabilities.')
  return parsed.data
}

export async function requestCitationVerification(file: File, signal: AbortSignal): Promise<CitationResponse> {
  const body = new FormData()
  body.set('brief', file)
  const response = await fetch(apiUrl('legal/verify-citations'), {
    method: 'POST', headers: { 'X-Hypori-Request': '1' }, body, signal,
  })
  return parseCitationResponse(await readResponse(response))
}

export async function requestLegalAnalysis(file: File, mode: LegalMode, provider: ProviderId, signal: AbortSignal, opinionIds: readonly number[]): Promise<LegalResponse> {
  const body = new FormData()
  body.set('brief', file)
  body.set('mode', mode)
  body.set('provider', provider)
  if (mode !== 'llm') body.set('opinionIds', JSON.stringify(opinionIds))
  const response = await fetch(apiUrl('legal/analyze'), {
    method: 'POST', headers: { 'X-Hypori-Request': '1' }, body, signal,
  })
  return parseLegalResponse(await readResponse(response), mode, provider)
}
