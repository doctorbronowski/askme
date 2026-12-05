export interface CitationOccurrence {
  id: string
  citation: string
  normalizedCitation: string
  page: number
  startIndex: number
  endIndex: number
  caseName: string | null
  year: number | null
  claimContext: string
}

export interface CitationExtraction {
  occurrences: CitationOccurrence[]
  unsupportedCitations: string[]
}

const US_CITATION = /\b(\d{1,4})\s+U\.?\s*S\.?\s+(\d{1,5})\b/giu
const OTHER_REPORTER = /\b\d{1,4}\s+(?:F\.\s?\d{1,2}d?|S\.\s?Ct\.|L\.\s?Ed\.(?:\s?2d)?)\s+\d{1,5}\b/giu
const CASE_NAME = /[A-Z][\p{L}\p{N}.'&’()-]*(?:\s+[A-Z][\p{L}\p{N}.'&’()-]*){0,6}\s+v\.\s+[A-Z][\p{L}\p{N}.'&’()-]*(?:\s+[A-Z][\p{L}\p{N}.'&’()-]*){0,6}/gu

export class CitationExtractionError extends Error {
  readonly status = 413

  constructor(message: string) {
    super(message)
    this.name = 'CitationExtractionError'
  }
}

function normalize(volume: string, page: string): string {
  return `${Number(volume)} U.S. ${Number(page)}`
}

function findCaseName(textBefore: string): string | null {
  const candidates = [...textBefore.slice(-240).matchAll(CASE_NAME)]
  const value = candidates.at(-1)?.[0]?.trim().replace(/\s+/g, ' ')
  return value || null
}

function getYear(textAfter: string): number | null {
  const year = /^\s*\((\d{4})\)/u.exec(textAfter)?.[1]
  return year ? Number(year) : null
}

function contextWindow(text: string, start: number, end: number, maxChars: number): string {
  let left = Math.max(0, start - Math.floor(maxChars / 2))
  let right = Math.min(text.length, left + maxChars)
  if (right - end < Math.floor(maxChars / 4)) left = Math.max(0, right - maxChars)
  right = Math.min(text.length, left + maxChars)
  return text.slice(left, right).replace(/\s+/g, ' ').trim()
}

export function extractLegalCitations(
  pages: Array<{ page: number; text: string }>,
  options: { maxOccurrences: number; claimContextChars: number },
): CitationExtraction {
  const occurrences: CitationOccurrence[] = []
  const unsupportedCitations = new Set<string>()

  for (const { page, text } of pages) {
    US_CITATION.lastIndex = 0
    let pageOccurrence = 0
    while (true) {
      const match = US_CITATION.exec(text)
      if (!match) break
      pageOccurrence++
      const citationEnd = match.index + match[0].length
      occurrences.push({
        id: `p${page}-${pageOccurrence}`,
        citation: match[0],
        normalizedCitation: normalize(match[1], match[2]),
        page,
        startIndex: match.index,
        endIndex: citationEnd,
        caseName: findCaseName(text.slice(0, match.index)),
        year: getYear(text.slice(citationEnd)),
        claimContext: contextWindow(text, match.index, citationEnd, options.claimContextChars),
      })
      if (occurrences.length > options.maxOccurrences) {
        throw new CitationExtractionError(`The brief contains more than ${options.maxOccurrences} U.S. Reports citations.`)
      }
    }

    OTHER_REPORTER.lastIndex = 0
    while (true) {
      const match = OTHER_REPORTER.exec(text)
      if (!match) break
      unsupportedCitations.add(match[0])
    }
  }
  return { occurrences, unsupportedCitations: [...unsupportedCitations] }
}
