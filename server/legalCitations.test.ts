import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { extractLegalCitations } from './legal/citations.ts'

describe('legal citation extraction', () => {
  it('keeps occurrences distinct and assigns stable page-local IDs', () => {
    const result = extractLegalCitations([
      {
        page: 1,
        text: 'Marbury v. Madison, 5 U.S. 137 (1803), followed by Riley v. California, 573 U. S. 373 (2014).',
      },
      { page: 2, text: 'Miranda v. Arizona, 384 U.S. 436 (1966), and again 384 U.S. 436 (1966).' },
    ], { maxOccurrences: 5, claimContextChars: 200 })

    assert.deepEqual(result.occurrences.map(({ id, normalizedCitation, caseName, year }) => ({
      id, normalizedCitation, caseName, year,
    })), [
      { id: 'p1-1', normalizedCitation: '5 U.S. 137', caseName: 'Marbury v. Madison', year: 1803 },
      { id: 'p1-2', normalizedCitation: '573 U.S. 373', caseName: 'Riley v. California', year: 2014 },
      { id: 'p2-1', normalizedCitation: '384 U.S. 436', caseName: 'Miranda v. Arizona', year: 1966 },
      { id: 'p2-2', normalizedCitation: '384 U.S. 436', caseName: 'Miranda v. Arizona', year: 1966 },
    ])
    assert.notEqual(result.occurrences[2].id, result.occurrences[3].id)
  })

  it('reports unsupported reporters and enforces the occurrence ceiling', () => {
    const input = [{ page: 1, text: 'A case is 12 F.3d 34; another is 384 U.S. 436.' }]
    const result = extractLegalCitations(input, { maxOccurrences: 2, claimContextChars: 200 })
    assert.deepEqual(result.unsupportedCitations, ['12 F.3d 34'])
    assert.throws(
      () => extractLegalCitations(input, { maxOccurrences: 0, claimContextChars: 200 }),
      /more than 0 U\.S\. Reports citations/,
    )
  })

  it('extracts Umbrella citations only when enabled, in document order', () => {
    const pages = [{ page: 1, text: 'Example v. Example, 033 umbrella 0422 (2020). Miranda v. Arizona, 384 U.S. 436 (1966). 12 F.3d 34.' }]
    const options = { maxOccurrences: 2, claimContextChars: 200, requireAdjacentCaseName: true }
    assert.deepEqual(extractLegalCitations(pages, options).occurrences.map(item => item.normalizedCitation), ['384 U.S. 436'])
    const result = extractLegalCitations(pages, { ...options, includeUmbrella: true })
    assert.deepEqual(result.occurrences.map(({ id, normalizedCitation, caseName, year }) => ({ id, normalizedCitation, caseName, year })), [
      { id: 'p1-1', normalizedCitation: '33 Umbrella 422', caseName: 'Example v. Example', year: 2020 },
      { id: 'p1-2', normalizedCitation: '384 U.S. 436', caseName: 'Miranda v. Arizona', year: 1966 },
    ])
    assert.deepEqual(result.unsupportedCitations, ['12 F.3d 34'])
    assert.throws(() => extractLegalCitations(pages, { ...options, includeUmbrella: true, maxOccurrences: 1 }), /more than 1 supported citation occurrences/)
  })

  it('keeps lowercase name connectors and excludes the preceding sentence', () => {
    const result = extractLegalCitations([{
      page: 1,
      text: 'Brown v. Board of Education, 347 U.S. 483 (1954). The Fourth Amendment. Carpenter v. United States, 585 U.S. 296 (2018). U.S. v. Nixon, 418 U.S. 683 (1974).',
    }], { maxOccurrences: 5, claimContextChars: 400 })
    assert.deepEqual(result.occurrences.map(({ caseName }) => caseName), [
      'Brown v. Board of Education',
      'Carpenter v. United States',
      'U.S. v. Nixon',
    ])
  })
})
