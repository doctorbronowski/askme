import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { afterEach, describe, it } from 'node:test'
import { loadConfig, setConfig } from './config.ts'
import { createCourtListener, type CourtListenerResult } from './legal/courtListener.ts'
import type { LegalCaseRecord } from './legal/legalStore.ts'
import { extractPdfText } from './legal/pdfText.ts'
import { verifyCitations } from './legal/verifyCitations.ts'
import { parseCitationResponse } from '../src/legal/legalModel.ts'

afterEach(() => setConfig(undefined))

const miranda: LegalCaseRecord = {
  id: 1, caseName: 'Miranda v. Arizona', decisionDate: '1966-06-13',
  court: 'Supreme Court of the United States', sourceUrl: 'https://example.com',
  courtlistenerClusterId: null,
}
const remote = {
  id: 1, caseName: miranda.caseName, caseNameFull: null, decisionDate: miranda.decisionDate,
  url: null, citations: ['384 U.S. 436'],
}

describe('citation-only verification', () => {
  it('identifies Miranda year and Gideon citation errors in the sample PDF', async () => {
    setConfig(loadConfig({}))
    const pdf = await readFile(new URL('../public/sample_court_brief.pdf', import.meta.url))
    const pages = await extractPdfText(pdf)
    const result = await verifyCitations(pages, {
      store: {
        async findCaseByCitation(citation) { return citation === '384 U.S. 436' ? miranda : null },
        async listCaseAliases() { return [] },
      },
      async lookupCitations(citations) {
        return new Map(citations.map(citation => [citation, citation === '384 U.S. 436'
          ? { citation, status: 'match', cases: [remote] }
          : citation === '33 Umbrella 422'
          ? { citation, status: 'unsupported', cases: [] }
          : { citation, status: 'not_found', cases: [] }]))
      },
    })
    const mirandaResult = result.occurrences.find(item => item.caseName === 'Miranda v. Arizona')
    const gideonResult = result.occurrences.find(item => item.caseName === 'Gideon v. Wainwright')
    const umbrellaResult = result.occurrences.find(item => item.citation === '33 Umbrella 422')
    assert.equal(result.occurrences.length, 9)
    assert.equal(mirandaResult?.status, 'year_mismatch')
    assert.equal(gideonResult?.status, 'case_mismatch')
    assert.equal(umbrellaResult?.caseName, 'Example v. Example')
    assert.equal(umbrellaResult?.citedYear, 2020)
    assert.equal(umbrellaResult?.status, 'unsupported')
    assert.match(umbrellaResult?.reason ?? '', /reporter or format/)
  })

  it('does not verify an Umbrella case if CourtListener unexpectedly returns a match', async () => {
    setConfig(loadConfig({}))
    const result = await verifyCitations([{ page: 1, text: 'Example v. Example, 33 Umbrella 422 (2020).' }], {
      store: {
        async findCaseByCitation() { throw new Error('Umbrella citations must not be checked against the U.S. case database.') },
        async listCaseAliases() { throw new Error('No aliases should be requested.') },
      },
      async lookupCitations() {
        return new Map([['33 Umbrella 422', { citation: '33 Umbrella 422', status: 'match', cases: [remote] }]])
      },
    })
    assert.equal(result.occurrences[0].status, 'unverified')
    assert.match(result.occurrences[0].reason ?? '', /not supported for case verification/)
  })

  it('sends the sample Umbrella citation and exposes the actual per-citation 400', async () => {
    setConfig(loadConfig({}))
    const pdf = await readFile(new URL('../public/sample_court_brief.pdf', import.meta.url))
    const pages = await extractPdfText(pdf)
    const submitted: string[] = []
    const courtListener = createCourtListener({
      token: 'test-token',
      store: {
        async getCached() { return new Map() },
        async setCached() {},
        async reserveRequest() {
          return { allowed: true, usage: { minuteCount: 1, hourCount: 1, dayCount: 1, totalCount: 1 } }
        },
        async getUsage() { return { minuteCount: 0, hourCount: 0, dayCount: 0, totalCount: 0 } },
      },
      async fetch(_input, init) {
        const body = new URLSearchParams(String(init?.body))
        submitted.push(body.toString())
        if (body.has('text')) {
          return Response.json((body.get('text') ?? '').split('\n').map(citation => ({
            citation, normalized_citations: [citation], status: 404, clusters: [],
          })))
        }
        assert.deepEqual([...body.entries()], [['volume', '33'], ['reporter', 'Umbrella'], ['page', '422']])
        return Response.json([{
          citation: '33 Umbrella 422', normalized_citations: [], status: 400, error_message: 'Unknown reporter.',
        }])
      },
    })
    const result = parseCitationResponse(await verifyCitations(pages, {
      store: { async findCaseByCitation() { return null }, async listCaseAliases() { return [] } },
      lookupCitations: courtListener.lookup,
    }))
    assert.equal(submitted.length, 2)
    assert.equal(result.occurrences.find(item => item.citation === '33 Umbrella 422')?.status, 'unsupported')
    assert.equal(result.occurrences.find(item => item.citation === '573 U.S. 373')?.status, 'not_found')
  })

  it('explains unavailable lookup outcomes without claiming CourtListener is down', async () => {
    setConfig(loadConfig({}))
    const reasons = [
      ['not_configured', /not configured/],
      ['quota', /rate limit/],
      ['rate_limited', /rate limit/],
      ['invalid_response', /unexpected response/],
      ['upstream', /could not be completed/],
    ] as const
    for (const [reason, expected] of reasons) {
      const result = await verifyCitations([{ page: 1, text: 'Example v. Example, 33 Umbrella 422 (2020).' }], {
        store: { async findCaseByCitation() { return null }, async listCaseAliases() { return [] } },
        async lookupCitations() {
          return new Map([['33 Umbrella 422', { citation: '33 Umbrella 422', status: 'unavailable', cases: [], reason }]])
        },
      })
      assert.equal(result.occurrences[0].status, 'unverified')
      assert.match(result.occurrences[0].reason ?? '', expected)
    }
  })

  it('distinguishes matches and mismatches for each occurrence while deduplicating lookups', async () => {
    setConfig(loadConfig({}))
    const calls: string[] = []
    const result = await verifyCitations([{ page: 1, text: [
      'Miranda v. Arizona, 384 U.S. 436 (1966).',
      'Miranda v. Arizona, 384 U.S. 436 (1967).',
      'Gideon v. Wainwright, 384 U.S. 436 (1963).',
      '384 U.S. 436 (1966).',
      '123 F.3d 456.',
    ].join(' ') }], {
      store: {
        async findCaseByCitation(citation) { calls.push(citation); return miranda },
        async listCaseAliases() { return ['Miranda'] },
      },
      async lookupCitations(citations) {
        assert.deepEqual(citations, ['384 U.S. 436'])
        return new Map([['384 U.S. 436', { citation: '384 U.S. 436', status: 'match', cases: [remote] }]])
      },
    })
    assert.deepEqual(calls, ['384 U.S. 436'])
    assert.deepEqual(result.occurrences.map(item => item.status), ['match', 'year_mismatch', 'case_mismatch', 'unverified'])
    assert.match(result.occurrences[1].reason ?? '', /1967.*1966/)
    assert.match(result.occurrences[2].reason ?? '', /Gideon.*Miranda/)
    assert.equal(result.occurrences[3].caseName, null)
    assert.deepEqual(result.unsupportedCitations, ['123 F.3d 456'])
  })

  it('does not call incomplete, missing, ambiguous or conflicting information a match', async () => {
    setConfig(loadConfig({}))
    async function check(lookup: CourtListenerResult, record: LegalCaseRecord | null = null, text = 'Miranda v. Arizona, 384 U.S. 436 (1966).') {
      const result = await verifyCitations([{ page: 1, text }], {
        store: { async findCaseByCitation() { return record }, async listCaseAliases() { return [] } },
        async lookupCitations() { return new Map([['384 U.S. 436', lookup]]) },
      })
      return result.occurrences[0]
    }
    const notFound = await check({ citation: '384 U.S. 436', status: 'not_found', cases: [] }, miranda)
    assert.equal(notFound.status, 'not_found')
    assert.match(notFound.reason ?? '', /citation lookup returned no match/)
    const unsupported = await check({ citation: '384 U.S. 436', status: 'unsupported', cases: [] })
    assert.equal(unsupported.status, 'unsupported')
    assert.match(unsupported.reason ?? '', /did not recognize the citation's reporter or format/)
    for (const status of ['unavailable', 'ambiguous'] as const) {
      const result = await check({ citation: '384 U.S. 436', status, cases: [] })
      assert.equal(result.status, 'unverified')
      assert.ok(result.reason)
    }
    const found: CourtListenerResult = { citation: '384 U.S. 436', status: 'match', cases: [remote] }
    assert.equal((await check(found, null, '384 U.S. 436 (1966).')).status, 'unverified')
    assert.equal((await check(found, null, 'Miranda v. Arizona, 384 U.S. 436.')).status, 'unverified')
    assert.equal((await check({ ...found, cases: [{ ...remote, decisionDate: null }] })).status, 'unverified')
    assert.equal((await check({ ...found, cases: [{ ...remote, caseName: null }] })).status, 'unverified')
    assert.equal((await check({ ...found, cases: [{ ...remote, decisionDate: 'unknown' }] })).status, 'unverified')
    const conflict = await check(found, { ...miranda, decisionDate: '1967-01-01' })
    assert.equal(conflict.status, 'unverified')
    assert.match(conflict.reason ?? '', /disagree/)
    const court = await check(found, { ...miranda, court: 'Different court' })
    assert.equal(court.status, 'court_mismatch')
    assert.match(court.reason ?? '', /Different court/)
    const mixedConflict = await check(
      { ...found, cases: [{ ...remote, decisionDate: '1967-01-01' }] },
      { ...miranda, caseName: 'Different v. Case' },
    )
    assert.equal(mixedConflict.status, 'unverified')
    assert.match(mixedConflict.reason ?? '', /disagree/)
    assert.equal((await check({ ...found, citation: '5 U.S. 137' })).status, 'unverified')
    assert.equal((await check({ citation: '5 U.S. 137', status: 'not_found', cases: [] })).status, 'unverified')
    assert.equal((await check({ ...found, cases: [] })).status, 'unverified')
  })
})
