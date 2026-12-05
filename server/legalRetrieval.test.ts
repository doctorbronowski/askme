import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { loadConfig, setConfig } from './config.ts'
import type { CitationOccurrence } from './legal/citations.ts'
import { createLegalRetrieval } from './legal/legalRetrieval.ts'
import type { LegalCaseRecord, LegalDocumentLink, LegalStore } from './legal/legalStore.ts'
import type { RetrieveOptions, RetrievalResult } from './retrievalService.ts'

afterEach(() => setConfig(undefined))

const miranda: LegalCaseRecord = {
  id: 8,
  caseName: 'Miranda v. Arizona',
  court: 'Supreme Court of the United States',
  decisionDate: '1966-06-13',
  sourceUrl: 'https://example.com/miranda',
  courtlistenerClusterId: null,
}

const occurrence: CitationOccurrence = {
  id: 'p1-1',
  citation: '384 U.S. 436',
  normalizedCitation: '384 U.S. 436',
  page: 1,
  startIndex: 0,
  endIndex: 12,
  caseName: 'Miranda v. Arizona',
  year: 1966,
  claimContext: 'Miranda v. Arizona protects the right to counsel.',
}

function fakeStore(values: {
  caseRecord: LegalCaseRecord | null
  aliases?: string[]
  links?: LegalDocumentLink[]
}) {
  const store = {
    async findCaseByCitation() { return values.caseRecord },
    async listCaseAliases() { return values.aliases ?? [] },
    async listDocumentsForCase() { return values.links ?? [] },
  } satisfies Pick<LegalStore, 'findCaseByCitation' | 'listCaseAliases' | 'listDocumentsForCase'>
  return store
}

function retrievalResult(matches: RetrievalResult['matches']): RetrievalResult {
  return { status: 'ok', matches, scanned: { chunks: matches.length, total: matches.length, bytes: 500 } }
}

describe('legal opinion retrieval', () => {
  it('scopes shared retrieval to linked legal documents and preserves opinion metadata', async () => {
    setConfig(loadConfig({}))
    const links: LegalDocumentLink[] = [
      { documentId: 31, opinionType: 'majority', sourceLocator: 'Part 1' },
      { documentId: 32, opinionType: 'dissent', sourceLocator: 'Page 7' },
    ]
    let retrievalInput: { question: string; options?: RetrieveOptions } | undefined
    const service = createLegalRetrieval({
      store: fakeStore({ caseRecord: miranda, aliases: ['miranda v arizona'], links }),
      async baseResolver(slug) {
        assert.equal(slug, 'legal')
        return { id: 2, slug: 'legal', name: 'Legal', limits: loadConfig({}).kb.limitsFor('legal') }
      },
      async retrieve(question, options) {
        retrievalInput = { question, options }
        return retrievalResult([
          {
            chunkId: 101, documentId: 31, chunkIndex: 0, title: 'Miranda opinion',
            sourceUrl: miranda.sourceUrl, publishedAt: miranda.decisionDate,
            content: 'A suspect may consult an attorney before questioning.',
            score: 0.9, truncated: false,
          },
          {
            chunkId: 102, documentId: 999, chunkIndex: 0, title: 'Unlinked document',
            sourceUrl: null, publishedAt: null, content: 'Must not be exposed.',
            score: 0.99, truncated: false,
          },
        ])
      },
    })

    const result = await service.retrieveOccurrence(occurrence)
    assert.equal(retrievalInput?.question, occurrence.claimContext)
    assert.equal(retrievalInput?.options?.baseId, 2)
    assert.deepEqual(retrievalInput?.options?.documentIds, [31, 32])
    assert.deepEqual(result.aliases, ['miranda v arizona'])
    assert.equal(result.passages.length, 1)
    assert.deepEqual(result.passages[0], {
      id: 'Ep1-1-1',
      documentId: 31,
      chunkId: 101,
      title: 'Miranda opinion',
      sourceUrl: miranda.sourceUrl,
      publishedAt: miranda.decisionDate,
      excerpt: 'A suspect may consult an attorney before questioning.',
      truncated: false,
      opinionType: 'majority',
      sourceLocator: 'Part 1',
      score: 0.9,
    })
  })

  it('returns explicit missing-case and unlinked-opinion results without scanning', async () => {
    setConfig(loadConfig({}))
    let retrievalCalls = 0
    const baseResolver = async () => ({
      id: 2,
      slug: 'legal',
      name: 'Legal',
      limits: loadConfig({}).kb.limitsFor('legal'),
    })
    const noCase = createLegalRetrieval({
      store: fakeStore({ caseRecord: null }),
      baseResolver,
      async retrieve() {
        retrievalCalls++
        return retrievalResult([])
      },
    })
    assert.equal((await noCase.retrieveOccurrence(occurrence)).status, 'case_not_found')

    const noOpinion = createLegalRetrieval({
      store: fakeStore({ caseRecord: miranda, links: [] }),
      baseResolver,
      async retrieve() {
        retrievalCalls++
        return retrievalResult([])
      },
    })
    assert.equal((await noOpinion.retrieveOccurrence(occurrence)).status, 'empty_collection')
    assert.equal(retrievalCalls, 0)
  })
})
