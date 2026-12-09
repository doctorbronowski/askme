import { z } from 'zod'
import { errorMessage, type ProviderId } from '../ask/answerModel.ts'

export const LEGAL_MODES = ['llm', 'rag', 'verified'] as const
export type LegalMode = typeof LEGAL_MODES[number]
export const MODE_LABELS: Record<LegalMode, string> = {
  llm: 'Model only',
  rag: 'Local opinions',
  verified: 'Local opinions + CourtListener',
}

const CountSchema = z.number().int().nonnegative()
export const CapabilitiesSchema = z.object({
  enabled: z.literal(true),
  corpus: z.object({ documentCount: CountSchema, chunkCount: CountSchema, caseCount: CountSchema }),
  opinions: z.array(z.object({ id: z.number().int().positive(), title: z.string().min(1) }))
    .refine(opinions => new Set(opinions.map(opinion => opinion.id)).size === opinions.length),
  limits: z.object({
    uploadBytes: CountSchema.min(1),
    maxPages: CountSchema.min(1),
    maxOccurrences: CountSchema.min(1),
    uploadMode: z.enum(['sample', 'authenticated']),
    maxSelectedOpinions: CountSchema.min(1),
  }),
  courtListener: z.object({
    configured: z.boolean(),
    remainingRequests: z.object({ minute: CountSchema, hour: CountSchema, day: CountSchema }),
  }),
})
export type LegalCapabilities = z.infer<typeof CapabilitiesSchema>

const NullableText = z.string().nullable()
export const CitationCapabilitiesSchema = z.object({
  uploadBytes: CountSchema.min(1), maxPages: CountSchema.min(1), maxOccurrences: CountSchema.min(1),
  uploadMode: z.enum(['sample', 'authenticated', 'public']),
})
export type CitationCapabilities = z.infer<typeof CitationCapabilitiesSchema>
const CitationResponseSchema = z.object({
  occurrences: z.array(z.object({
    id: z.string().regex(/^p\d+-\d+$/), citation: z.string().min(1), page: CountSchema.min(1),
    caseName: NullableText, citedYear: z.number().int().nullable(),
    status: z.enum(['match', 'case_mismatch', 'year_mismatch', 'court_mismatch', 'not_found', 'unsupported', 'unverified']),
    reason: NullableText,
  })),
  unsupportedCitations: z.array(z.string()),
})
export type CitationResponse = z.infer<typeof CitationResponseSchema>
export function parseCitationResponse(value: unknown): CitationResponse {
  const parsed = CitationResponseSchema.safeParse(value)
  if (!parsed.success || new Set(parsed.data.occurrences.map(item => item.id)).size !== parsed.data.occurrences.length ||
    parsed.data.occurrences.some(item => item.status === 'match' ? item.reason !== null : !item.reason)) {
    throw new Error('The legal service returned an invalid citation verification response.')
  }
  return parsed.data
}
const CourtListenerResultSchema = z.object({
  citation: z.string().max(200),
  status: z.enum(['match', 'ambiguous', 'not_found', 'unsupported', 'unavailable']),
  cases: z.array(z.object({
    id: z.number().int().positive(),
    caseName: NullableText,
    caseNameFull: NullableText,
    decisionDate: NullableText,
    url: NullableText,
    citations: z.array(z.string().max(200)).max(100),
  })).max(100),
  reason: z.enum(['not_configured', 'quota', 'rate_limited', 'upstream', 'invalid_response']).optional(),
  retryAfterMs: z.number().finite().positive().optional(),
})
const OccurrenceSchema = z.object({
  id: z.string().regex(/^p\d+-\d+$/),
  citation: z.string(),
  normalizedCitation: z.string(),
  page: z.number().int().positive(),
  caseName: NullableText,
  citedYear: z.number().int().nullable(),
  claimContext: z.string(),
  identityStatus: z.enum(['match', 'mismatch', 'ambiguous', 'unresolved', 'not_found', 'unsupported', 'unavailable', 'not_checked']),
  identityMismatchReasons: z.array(z.object({
    code: z.enum(['case_name', 'year', 'court', 'case_name_unavailable', 'year_unavailable']),
    message: z.string().min(1),
  })).max(5),
  courtListener: CourtListenerResultSchema.nullable(),
  retrievalStatus: z.enum(['ok', 'empty_collection', 'no_relevant_sources', 'incomplete', 'case_not_found', 'not_selected', 'not_run']),
  identity: z.object({
    caseName: NullableText, decisionDate: NullableText, court: NullableText,
    source: z.enum(['legal_database', 'courtlistener']).nullable(),
  }),
  claimStatus: z.enum(['supported', 'contradicted', 'unclear', 'unavailable']),
  assessmentError: z.string().min(1).nullable(),
  explanation: NullableText,
  evidence: z.array(z.object({
    id: z.string(), title: z.string(), excerpt: z.string(), sourceUrl: NullableText,
    publishedAt: NullableText, opinionType: z.string(), sourceLocator: NullableText,
    score: z.number().finite(),
  })),
})
const ResponseSchema = z.object({
  mode: z.enum(LEGAL_MODES),
  provider: z.enum(['ollama', 'groq', 'openrouter', 'gemini']),
  occurrences: z.array(OccurrenceSchema),
  unsupportedCitations: z.array(z.string()),
})
export type LegalResponse = z.infer<typeof ResponseSchema>
export type LegalOccurrence = z.infer<typeof OccurrenceSchema>
export type LegalRun = { state: 'idle' | 'pending' | 'running' | 'cancelled' }
  | { state: 'success'; response: LegalResponse }
  | { state: 'error'; error: string }

export function parseLegalResponse(value: unknown, mode: LegalMode, provider: ProviderId): LegalResponse {
  const parsed = ResponseSchema.safeParse(value)
  if (!parsed.success || parsed.data.mode !== mode || parsed.data.provider !== provider) {
    throw new Error('The legal service returned an invalid analysis response.')
  }
  const result = parsed.data
  if (new Set(result.occurrences.map(o => o.id)).size !== result.occurrences.length ||
    result.occurrences.some(o =>
      new Set(o.evidence.map(source => source.id)).size !== o.evidence.length ||
      o.evidence.some(source => !source.id.startsWith(`E${o.id}-`)) ||
      (o.identityStatus === 'mismatch' ? o.identityMismatchReasons.length === 0 : o.identityMismatchReasons.length !== 0) ||
      (mode === 'verified' ? o.courtListener === null || o.courtListener.citation !== o.normalizedCitation : o.courtListener !== null) ||
      (o.assessmentError !== null && (o.claimStatus !== 'unavailable' || o.explanation !== null)) ||
      (o.retrievalStatus === 'not_selected' &&
        (o.claimStatus !== 'unavailable' || o.assessmentError !== null || o.explanation !== null || o.evidence.length > 0)) ||
      (mode === 'llm' && (o.evidence.length > 0 || o.identityStatus !== 'not_checked' || o.retrievalStatus !== 'not_run')))) {
    throw new Error('The legal service returned inconsistent citation or evidence IDs.')
  }
  return result
}

export async function runLegalModes(
  modes: readonly LegalMode[],
  request: (mode: LegalMode) => Promise<LegalResponse>,
  onResult: (mode: LegalMode, run: LegalRun) => void,
  signal: AbortSignal,
): Promise<void> {
  for (const mode of modes) {
    signal.throwIfAborted()
    onResult(mode, { state: 'running' })
    try {
      const response = await request(mode)
      signal.throwIfAborted()
      onResult(mode, { state: 'success', response })
    } catch (error) {
      signal.throwIfAborted()
      onResult(mode, { state: 'error', error: errorMessage(error) })
    }
  }
}

export function alignLegalOccurrences(responses: LegalResponse[]): LegalOccurrence[] {
  const occurrences = new Map<string, LegalOccurrence>()
  for (const response of responses) {
    for (const occurrence of response.occurrences) {
      const existing = occurrences.get(occurrence.id)
      if (existing && (existing.normalizedCitation !== occurrence.normalizedCitation || existing.page !== occurrence.page ||
        existing.claimContext !== occurrence.claimContext)) {
        throw new Error('Comparison results disagree about the brief. Please run a new comparison.')
      }
      occurrences.set(occurrence.id, occurrence)
    }
  }
  return [...occurrences.values()].sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
}
