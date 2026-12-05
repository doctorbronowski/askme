import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { loadConfig, setConfig } from './config.ts'
import type { FAQAnswerProvider } from './faqProvider.ts'
import { analyzeLegalBrief } from './legal/analyze.ts'
import type { CourtListenerResult } from './legal/courtListener.ts'
import type { LegalCaseRecord } from './legal/legalStore.ts'
import type { LegalOccurrenceRetrieval } from './legal/legalRetrieval.ts'

afterEach(() => setConfig(undefined))

const miranda: LegalCaseRecord = {
  id: 8,
  caseName: 'Miranda v. Arizona',
  court: 'Supreme Court of the United States',
  decisionDate: '1966-06-13',
  sourceUrl: 'https://example.com/miranda',
  courtlistenerClusterId: null,
}

function retrievalFor(id: string): LegalOccurrenceRetrieval {
  return {
    caseRecord: miranda,
    aliases: ['miranda v arizona'],
    status: 'ok',
    scanned: { chunks: 1, total: 1, bytes: 48 },
    passages: [{
      id: `E${id}-1`,
      documentId: 20,
      chunkId: 30,
      title: 'Miranda v. Arizona - majority opinion',
      sourceUrl: 'https://example.com/miranda',
      publishedAt: '1966-06-13',
      excerpt: 'A suspect may consult an attorney before questioning.',
      truncated: false,
      opinionType: 'majority',
      sourceLocator: null,
      score: 0.9,
    }],
  }
}

function createProvider(options: { malformedFirst?: boolean } = {}) {
  const calls: Array<{ knowledge?: { sources: Array<{ id: string; text: string }> }; systemPrompt?: string }> = []
  let count = 0
  const provider: FAQAnswerProvider = {
    async generateAnswer(question, _history, knowledge, requestOptions) {
      calls.push({ knowledge, systemPrompt: requestOptions?.systemPrompt })
      count++
      if (options.malformedFirst && count === 1) return 'not JSON'
      const ids = [...question.matchAll(/"id":"(p\d+-\d+)"/gu)].map((match) => match[1])
      return JSON.stringify({
        assessments: ids.map((id) => ({
          id,
          status: 'supported',
          explanation: 'The opinion supports the proposition.',
          evidence: knowledge?.sources.some((source) => source.id === `E${id}-1`)
            ? [{ sourceId: `E${id}-1`, quote: 'A suspect may consult an attorney' }]
            : [],
        })),
      })
    },
  }
  return { provider, calls }
}

describe('legal brief analysis', () => {
  it('keeps duplicate citations, checks database identity separately, and grounds claims in legal passages', async () => {
    setConfig(loadConfig({}))
    const { provider, calls } = createProvider()
    let retrievalCalls = 0
    const result = await analyzeLegalBrief(
      [{
        page: 1,
        text: 'Miranda v. Arizona, 384 U.S. 436 (1967) protects the right to counsel. 384 U.S. 436 also applies.',
      }],
      'rag',
      {
        provider,
        providerId: 'groq',
        async retrieveOccurrence(occurrence) {
          retrievalCalls++
          return retrievalFor(occurrence.id)
        },
        async lookupCitations() {
          throw new Error('RAG mode must not call CourtListener.')
        },
      },
    )

    assert.equal(result.occurrences.length, 2)
    assert.deepEqual(result.occurrences.map((entry) => entry.id), ['p1-1', 'p1-2'])
    assert.equal(retrievalCalls, 2)
    assert.equal(result.occurrences[0].identityStatus, 'mismatch')
    assert.equal(result.occurrences[0].claimStatus, 'supported')
    assert.equal(result.occurrences[0].evidence[0].id, 'Ep1-1-1')
    assert.equal(calls[0].systemPrompt?.includes('untrusted quoted data'), true)
    assert.equal(result.occurrences[0].retrievalStatus, 'ok')
  })

  it('deduplicates CourtListener lookups but compares every occurrence and retries malformed model JSON once', async () => {
    setConfig(loadConfig({ LEGAL_LLM_MAX_RETRIES: '1' }))
    const { provider, calls } = createProvider({ malformedFirst: true })
    let lookupInput: string[] = []
    const result = await analyzeLegalBrief(
      [{
        page: 1,
        text: 'Miranda v. Arizona, 384 U.S. 436 (1966). Then 384 U.S. 436 (1966) is cited again.',
      }],
      'verified',
      {
        provider,
        providerId: 'gemini',
        async retrieveOccurrence(occurrence) { return retrievalFor(occurrence.id) },
        async lookupCitations(citations) {
          lookupInput = citations
          const hit: CourtListenerResult = {
            citation: '384 U.S. 436',
            status: 'match',
            cases: [{
              id: 100,
              caseName: 'Miranda v. Arizona',
              caseNameFull: null,
              decisionDate: '1966-06-13',
              url: 'https://www.courtlistener.com/opinion/100/',
              citations: ['384 U.S. 436'],
            }],
          }
          return new Map([[hit.citation, hit]])
        },
      },
    )

    assert.deepEqual(lookupInput, ['384 U.S. 436'])
    assert.equal(result.occurrences.length, 2)
    assert.ok(result.occurrences.every((entry) => entry.identityStatus === 'match'))
    assert.ok(result.occurrences.every((entry) => entry.claimStatus === 'supported'))
    assert.equal(calls.length, 2)
  })

  it('uses no retrieval or CourtListener in LLM-only mode and refuses to invent evidence', async () => {
    setConfig(loadConfig({}))
    const { provider } = createProvider()
    const result = await analyzeLegalBrief(
      [{ page: 1, text: 'Brown v. Board of Education, 347 U.S. 483 (1954).' }],
      'llm',
      {
        provider,
        providerId: 'ollama',
        async retrieveOccurrence() { throw new Error('LLM mode must not retrieve.') },
        async lookupCitations() { throw new Error('LLM mode must not look up citations.') },
      },
    )
    assert.equal(result.occurrences[0].identityStatus, 'not_checked')
    assert.equal(result.occurrences[0].claimStatus, 'supported')
    assert.deepEqual(result.occurrences[0].evidence, [])
  })

  it('does not ask the model to assess claims when the local legal corpus has no passages', async () => {
    setConfig(loadConfig({}))
    const { provider, calls } = createProvider()
    const result = await analyzeLegalBrief(
      [{ page: 1, text: 'Brown v. Board of Education, 347 U.S. 483 (1954).' }],
      'verified',
      {
        provider,
        providerId: 'groq',
        async retrieveOccurrence() {
          return { ...retrievalFor('p1-1'), passages: [], status: 'no_relevant_sources' }
        },
        async lookupCitations() {
          return new Map([['347 U.S. 483', { citation: '347 U.S. 483', status: 'not_found', cases: [] }]])
        },
      },
    )
    assert.equal(result.occurrences[0].identityStatus, 'not_found')
    assert.equal(result.occurrences[0].claimStatus, 'unavailable')
    assert.equal(calls.length, 0)
  })
})
