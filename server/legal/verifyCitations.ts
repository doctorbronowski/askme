import { getConfig } from '../config.ts'
import { extractLegalCitations } from './citations.ts'
import type { CourtListenerResult } from './courtListener.ts'
import { checkCitationIdentity, type IdentityMismatchReason } from './legalRetrieval.ts'
import type { LegalStore } from './legalStore.ts'

type CitationStatus = 'match' | 'case_mismatch' | 'year_mismatch' | 'court_mismatch' | 'not_found' | 'unverified'

interface CitationResult {
  id: string
  citation: string
  page: number
  caseName: string | null
  citedYear: number | null
  status: CitationStatus
  reason: string | null
}

interface VerificationDependencies {
  store: Pick<LegalStore, 'findCaseByCitation' | 'listCaseAliases'>
  lookupCitations: (citations: string[], signal?: AbortSignal) => Promise<Map<string, CourtListenerResult>>
}

function unavailableReason(result: CourtListenerResult | undefined): string {
  if (!result || result.status === 'unavailable') return 'CourtListener is unavailable; try again later.'
  if (result.status === 'ambiguous') return 'CourtListener returned multiple possible cases.'
  if (result.status === 'unsupported') return 'This citation is not supported by CourtListener.'
  if (result.status === 'match') return 'CourtListener returned incomplete or conflicting case information.'
  return "CourtListener's citation lookup returned no match; this does not prove the citation is fake."
}

export async function verifyCitations(
  pages: Array<{ page: number; text: string }>,
  dependencies: VerificationDependencies,
  signal?: AbortSignal,
): Promise<{ occurrences: CitationResult[]; unsupportedCitations: string[] }> {
  const config = getConfig().legal
  const extracted = extractLegalCitations(pages, {
    maxOccurrences: config.maxOccurrences, claimContextChars: config.claimContextChars, requireAdjacentCaseName: true,
  })
  const occurrences = extracted.occurrences
  const citations = [...new Set(occurrences.map(occurrence => occurrence.normalizedCitation))]
  signal?.throwIfAborted()
  const [external, localEntries] = await Promise.all([
    citations.length ? dependencies.lookupCitations(citations, signal) : Promise.resolve(new Map<string, CourtListenerResult>()),
    Promise.all(citations.map(async citation => {
      const record = await dependencies.store.findCaseByCitation(citation)
      const aliases = record ? await dependencies.store.listCaseAliases(record.id) : []
      return [citation, { record, aliases }] as const
    })),
  ])
  signal?.throwIfAborted()
  const local = new Map(localEntries)

  const results = occurrences.map((occurrence): CitationResult => {
    const base = {
      id: occurrence.id, citation: occurrence.normalizedCitation, page: occurrence.page,
      caseName: occurrence.caseName, citedYear: occurrence.year,
    }
    const lookup = external.get(occurrence.normalizedCitation)
    if (lookup && lookup.citation !== occurrence.normalizedCitation) {
      return { ...base, status: 'unverified', reason: 'CourtListener returned information for a different citation.' }
    }
    if (lookup?.status !== 'match' || lookup.cases.length !== 1) {
      return { ...base, status: lookup?.status === 'not_found' ? 'not_found' : 'unverified', reason: unavailableReason(lookup) }
    }
    const remote = lookup.cases[0]
    const localData = local.get(occurrence.normalizedCitation)
    const remoteRecord = {
      caseName: remote.caseName?.trim() || null,
      decisionDate: remote.decisionDate && /^\d{4}(?:-|$)/u.test(remote.decisionDate) ? remote.decisionDate : null,
    }
    const remoteCheck = checkCitationIdentity(occurrence, remoteRecord, [], 'courtlistener')
    const localCheck = checkCitationIdentity(occurrence, localData?.record ?? null, localData?.aliases ?? [], 'legal_database')
    const isDefinite = (reason: IdentityMismatchReason) => !reason.code.endsWith('_unavailable')
    const remoteMismatch = remoteCheck.reasons.filter(isDefinite)
    const localMismatch = localCheck.reasons.filter(isDefinite)
    const disagrees = (code: 'case_name' | 'year') =>
      localMismatch.some(reason => reason.code === code) !== remoteMismatch.some(reason => reason.code === code)
    if (localData?.record && (
      (occurrence.caseName && remoteRecord.caseName && disagrees('case_name')) ||
      (occurrence.year && remoteRecord.decisionDate && disagrees('year'))
    )) {
      return { ...base, status: 'unverified', reason: 'The local database and CourtListener disagree; review this citation.' }
    }
    const reasons = [...remoteMismatch, ...localMismatch]
    const primary = reasons.find(reason => reason.code === 'case_name') ??
      reasons.find(reason => reason.code === 'year') ?? reasons[0]
    if (primary) {
      const status = primary.code === 'case_name' ? 'case_mismatch'
        : primary.code === 'year' ? 'year_mismatch' : 'court_mismatch'
      return { ...base, status, reason: primary.message }
    }
    if (!occurrence.caseName || !occurrence.year || !remoteRecord.caseName || !remoteRecord.decisionDate ||
        remoteCheck.reasons.length || localCheck.reasons.length) {
      return { ...base, status: 'unverified', reason: 'The citation was found, but its case name or year could not be verified.' }
    }
    return { ...base, status: 'match', reason: null }
  })
  return { occurrences: results, unsupportedCitations: extracted.unsupportedCitations }
}
