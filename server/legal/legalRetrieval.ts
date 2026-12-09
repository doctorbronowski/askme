import { getConfig } from '../config.ts'
import { resolveBase } from '../knowledgeBases.ts'
import { createRetrievalService, type RetrievalResult } from '../retrievalService.ts'
import { createLegalStore, type LegalCaseRecord, type LegalDocumentLink, type LegalStore } from './legalStore.ts'
import type { CitationOccurrence } from './citations.ts'

export interface LegalPassage {
  id: string
  documentId: number
  chunkId: number
  title: string
  sourceUrl: string | null
  publishedAt: string | null
  excerpt: string
  truncated: boolean
  opinionType: string
  sourceLocator: string | null
  score: number
}

export interface LegalOccurrenceRetrieval {
  caseRecord: LegalCaseRecord | null
  aliases: string[]
  passages: LegalPassage[]
  status: RetrievalResult['status'] | 'case_not_found' | 'not_selected'
  scanned: RetrievalResult['scanned']
}

function normalizeCaseName(value: string): string {
  return value.toLocaleLowerCase('en-US').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
}

interface LegalRetrievalOptions {
  store?: Pick<LegalStore, 'findCaseByCitation' | 'listCaseAliases' | 'listDocumentsForCase'>
  retrieve?: ReturnType<typeof createRetrievalService>['retrieve']
  baseResolver?: typeof resolveBase
}

function fitPassages(
  matches: RetrievalResult['matches'],
  links: LegalDocumentLink[],
  occurrenceId: string,
): LegalPassage[] {
  const linkByDocument = new Map(links.map((link) => [link.documentId, link]))
  const limit = getConfig().legal.maxEvidencePassages
  const maxBytes = getConfig().legal.maxContextBytes
  const passages: LegalPassage[] = []
  let bytes = 0
  for (const match of matches) {
    const link = linkByDocument.get(match.documentId)
    if (!link || passages.length >= limit) continue
    const id = `E${occurrenceId}-${passages.length + 1}`
    const overhead = Buffer.byteLength(JSON.stringify({
      id,
      excerpt: '',
      title: match.title,
      sourceUrl: match.sourceUrl,
      publishedAt: match.publishedAt,
      opinionType: link.opinionType,
      sourceLocator: link.sourceLocator,
      score: match.score,
    }))
    const available = maxBytes - bytes - overhead
    if (available <= 0) break
    let excerpt = ''
    for (const character of match.content) {
      const next = excerpt + character
      const encoded = Buffer.byteLength(JSON.stringify(next).slice(1, -1), 'utf8')
      if (encoded > available) break
      excerpt = next
    }
    if (!excerpt) continue
    const truncated = match.truncated || excerpt.length < match.content.length
    const passage: LegalPassage = {
      id,
      documentId: match.documentId,
      chunkId: match.chunkId,
      title: match.title,
      sourceUrl: match.sourceUrl,
      publishedAt: match.publishedAt,
      excerpt,
      truncated,
      opinionType: link.opinionType,
      sourceLocator: link.sourceLocator,
      score: match.score,
    }
    bytes += Buffer.byteLength(JSON.stringify(passage), 'utf8')
    passages.push(passage)
  }
  return passages
}

export function createLegalRetrieval(options: LegalRetrievalOptions = {}) {
  const store = options.store ?? createLegalStore()
  const retrieve = options.retrieve ?? createRetrievalService().retrieve
  const baseResolver = options.baseResolver ?? resolveBase

  return {
    async retrieveOccurrence(
      occurrence: CitationOccurrence,
      signal?: AbortSignal,
      opinionIds?: readonly number[],
    ): Promise<LegalOccurrenceRetrieval> {
      const legalBase = await baseResolver(getConfig().legalBaseSlug)
      const caseRecord = await store.findCaseByCitation(occurrence.normalizedCitation)
      if (!caseRecord) {
        return {
          caseRecord: null,
          aliases: [],
          passages: [],
          status: 'case_not_found',
          scanned: { chunks: 0, total: 0, bytes: 0 },
        }
      }

      const [aliases, links] = await Promise.all([
        store.listCaseAliases(caseRecord.id),
        store.listDocumentsForCase(caseRecord.id),
      ])
      const documentIds = links.map((link) => link.documentId)
      if (documentIds.length === 0) {
        return {
          caseRecord,
          aliases,
          passages: [],
          status: 'empty_collection',
          scanned: { chunks: 0, total: 0, bytes: 0 },
        }
      }

      const selectedLinks = opinionIds === undefined ? links : links.filter(link => opinionIds.includes(link.documentId))
      if (selectedLinks.length === 0) {
        return {
          caseRecord,
          aliases,
          passages: [],
          status: 'not_selected',
          scanned: { chunks: 0, total: 0, bytes: 0 },
        }
      }

      const query = (occurrence.claimContext || occurrence.citation).slice(0, getConfig().legal.maxClaimQueryChars)
      const result = await retrieve(query, {
        baseId: legalBase.id,
        documentIds: selectedLinks.map(link => link.documentId),
        limits: legalBase.limits,
        signal,
        maxResults: getConfig().legal.maxEvidencePassages,
        maxContextBytes: getConfig().legal.maxContextBytes,
        minSimilarity: getConfig().legal.minSimilarity,
        maxQuestionChars: getConfig().legal.maxClaimQueryChars,
      })
      return {
        caseRecord,
        aliases,
        passages: fitPassages(result.matches, selectedLinks, occurrence.id),
        status: result.status,
        scanned: result.scanned,
      }
    },
  }
}

export interface IdentityMismatchReason {
  code: 'case_name' | 'year' | 'court' | 'case_name_unavailable' | 'year_unavailable'
  message: string
}

export function checkCitationIdentity(
  occurrence: CitationOccurrence,
  record: { caseName: string | null; decisionDate: string | null; court?: string } | null,
  aliases: readonly string[],
  source: 'legal_database' | 'courtlistener',
): { status: 'match' | 'mismatch' | 'unresolved'; reasons: IdentityMismatchReason[] } {
  if (!record) return { status: 'unresolved', reasons: [] }
  const reasons: IdentityMismatchReason[] = []
  const sourceName = source === 'courtlistener' ? 'CourtListener' : 'the local database'
  const names = (record.caseName === null ? aliases : [record.caseName, ...aliases]).map(normalizeCaseName)
  if (occurrence.caseName !== null && !names.includes(normalizeCaseName(occurrence.caseName))) {
    reasons.push({
      code: record.caseName === null ? 'case_name_unavailable' : 'case_name',
      message: record.caseName === null
        ? `No case name was returned by ${sourceName} to compare with "${occurrence.caseName}".`
        : `The brief names "${occurrence.caseName}", but ${sourceName} identifies "${record.caseName}" for this citation.`,
    })
  }
  if (occurrence.year !== null && (record.decisionDate === null || Number(record.decisionDate.slice(0, 4)) !== occurrence.year)) {
    reasons.push({
      code: record.decisionDate === null ? 'year_unavailable' : 'year',
      message: record.decisionDate === null
        ? `No decision date was returned by ${sourceName} to verify the cited year ${occurrence.year}.`
        : `The brief cites ${occurrence.year}, but ${sourceName} gives ${Number(record.decisionDate.slice(0, 4))} as the decision year.`,
    })
  }
  if (record.court !== undefined && normalizeCaseName(record.court) !== normalizeCaseName('Supreme Court of the United States')) {
    reasons.push({
      code: 'court',
      message: `The court recorded by ${sourceName} is "${record.court}", not the U.S. Supreme Court.`,
    })
  }
  return { status: reasons.length ? 'mismatch' : 'match', reasons }
}
