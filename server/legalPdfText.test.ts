import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { extractLegalCitations } from './legal/citations.ts'
import { extractPdfText, PdfTextError } from './legal/pdfText.ts'

const samplePdf = new URL('../public/sample_court_brief.pdf', import.meta.url)

describe('legal PDF text extraction', () => {
  it('extracts page-aware text from the approved sample in a worker', async () => {
    const pdf = await readFile(samplePdf)
    const pages = await extractPdfText(pdf)
    assert.equal(pages.length, 2)
    assert.match(pages[0].text, /Marbury v\. Madison/)
    assert.match(pages[1].text, /Gideon v\. Wainwright/)
    assert.match(pages[1].text, /Example v\. Example, 33 Umbrella 422 \(2020\)/)
    assert.doesNotMatch(pages[1].text, /Digital Privacy Association|998 U\.S\. 456/)
    const citations = extractLegalCitations(pages, { maxOccurrences: 50, claimContextChars: 400 })
    assert.equal(citations.occurrences.length, 8)
    assert.equal(citations.occurrences.filter(({ normalizedCitation }) => normalizedCitation === '384 U.S. 436').length, 2)
    assert.equal(citations.occurrences.find(({ normalizedCitation }) => normalizedCitation === '347 U.S. 483')?.caseName, 'Brown v. Board of Education')
    assert.equal(citations.occurrences.find(({ normalizedCitation }) => normalizedCitation === '585 U.S. 296')?.caseName, 'Carpenter v. United States')
  })

  it('rejects invalid PDFs and reports page and text caps explicitly', async () => {
    await assert.rejects(extractPdfText(Buffer.from('not a PDF')), (error) =>
      error instanceof PdfTextError && error.code === 'invalid_pdf' && error.status === 400,
    )
    const pdf = await readFile(samplePdf)
    await assert.rejects(extractPdfText(pdf, { maxPages: 1, maxTextChars: 40_000, timeoutMs: 10_000 }), /page limit/)
    await assert.rejects(extractPdfText(pdf, { maxPages: 10, maxTextChars: 100, timeoutMs: 10_000 }), /character limit/)
  })
})
