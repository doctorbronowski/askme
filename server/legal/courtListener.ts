import { z } from 'zod'
import { getConfig } from '../config.ts'
import { createCourtListenerStore, type CourtListenerStore } from './courtListenerStore.ts'

const OpinionLinkSchema = z.union([
  z.string().max(2048),
  z.object({
    resource_uri: z.string().max(2048).optional(),
    absolute_url: z.string().max(2048).optional(),
  }).strip(),
])

const ClusterCitationSchema = z.union([
  z.string().max(200),
  z.object({
    volume: z.string().trim().max(20),
    reporter: z.string().trim().max(100),
    page: z.string().trim().max(40),
  }).strip().transform((citation) => `${citation.volume} ${citation.reporter} ${citation.page}`.trim()),
])

const ClusterSchema = z.object({
  id: z.number().int().positive(),
  case_name: z.string().max(500).optional(),
  case_name_full: z.string().max(2_000).optional(),
  date_filed: z.string().max(32).nullable().optional(),
  absolute_url: z.string().max(2048).optional(),
  citations: z.array(ClusterCitationSchema).max(100).default([]),
  sub_opinions: z.array(OpinionLinkSchema).max(100).default([]),
}).strip()

const CitationResultSchema = z.object({
  citation: z.string().max(200),
  normalized_citations: z.array(z.string().max(200)).max(20).default([]),
  start_index: z.number().int().nonnegative().optional(),
  end_index: z.number().int().nonnegative().optional(),
  status: z.number().int(),
  error_message: z.string().max(2_000).optional(),
  clusters: z.array(ClusterSchema).max(100).default([]),
}).strip()

const ResponseSchema = z.union([
  z.array(CitationResultSchema),
  z.object({ results: z.array(CitationResultSchema) }).strip(),
  CitationResultSchema,
])

const SafeCachedResultSchema = z.object({
  status: z.enum(['match', 'ambiguous', 'not_found', 'unsupported']),
  cases: z.array(z.object({
    id: z.number().int().positive(),
    caseName: z.string().nullable(),
    caseNameFull: z.string().nullable(),
    decisionDate: z.string().nullable(),
    url: z.string().url().nullable(),
    citations: z.array(z.string().max(200)).max(100),
  }).strict()).max(100),
}).strict()

export interface CourtListenerCase {
  id: number
  caseName: string | null
  caseNameFull: string | null
  decisionDate: string | null
  url: string | null
  citations: string[]
}

export interface CourtListenerResult {
  citation: string
  status: 'match' | 'ambiguous' | 'not_found' | 'unsupported' | 'unavailable'
  cases: CourtListenerCase[]
  reason?: 'not_configured' | 'quota' | 'rate_limited' | 'upstream' | 'invalid_response'
  retryAfterMs?: number
}

interface SafeCachedResult {
  status: CourtListenerResult['status']
  cases: CourtListenerCase[]
}

export interface CourtListenerCapabilities {
  configured: boolean
  requests: { minute: number; hour: number; day: number }
  remainingRequests: { minute: number; hour: number; day: number }
  citationsRemainingThisMinute: number
}

interface CourtListenerOptions {
  token?: string
  store?: CourtListenerStore
  fetch?: typeof fetch
  now?: () => number
}

function canonicalCitation(value: string): string | null {
  const match = /^(\d{1,4})\s+(U\.?\s*S\.?|Umbrella)\s+(\d{1,5})$/iu.exec(value.trim())
  return match ? `${Number(match[1])} ${match[2].toLowerCase() === 'umbrella' ? 'Umbrella' : 'U.S.'} ${Number(match[3])}` : null
}

function collapseClusters(clusters: Array<z.infer<typeof ClusterSchema>>): CourtListenerCase[] {
  const collapsed = new Map<string, CourtListenerCase>()
  for (const cluster of clusters) {
    const caseName = cluster.case_name?.trim() || null
    const decisionDate = cluster.date_filed ?? null
    const key = caseName && decisionDate
      ? `${caseName.toLocaleLowerCase('en-US')}|${decisionDate}`
      : `cluster:${cluster.id}`
    const url = cluster.absolute_url?.startsWith('/opinion/')
      ? `https://www.courtlistener.com${cluster.absolute_url}`
      : null
    const candidate: CourtListenerCase = {
      id: cluster.id,
      caseName,
      caseNameFull: cluster.case_name_full?.trim() || null,
      decisionDate,
      url,
      citations: cluster.citations,
    }
    const existing = collapsed.get(key)
    if (!existing || candidate.citations.length > existing.citations.length) collapsed.set(key, candidate)
  }
  return [...collapsed.values()]
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) throw new Error('CourtListener returned an empty response.')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('CourtListener response exceeded the configured size limit.')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

function makeResult(citation: string, cached: unknown): CourtListenerResult | null {
  const parsed = SafeCachedResultSchema.safeParse(cached)
  return parsed.success ? { citation, ...parsed.data } : null
}

function readRetryAfter(response: Response, fallback: number, now: number): number {
  const header = response.headers.get('retry-after')
  if (header) {
    const seconds = Number(header)
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(86_400_000, seconds * 1_000)
    const date = Date.parse(header)
    if (Number.isFinite(date) && date > now) return Math.min(86_400_000, date - now)
  }
  return fallback
}

function toApiResults(value: unknown): z.infer<typeof CitationResultSchema>[] {
  const parsed = ResponseSchema.parse(value)
  if (Array.isArray(parsed)) return parsed
  if ('results' in parsed) return parsed.results
  return [parsed]
}

export function createCourtListener(options: CourtListenerOptions = {}) {
  const config = getConfig().courtListener
  const token = options.token ?? process.env.COURTLISTENER_API_TOKEN?.trim() ?? ''
  const store = options.store ?? createCourtListenerStore()
  const fetcher = options.fetch ?? fetch
  const now = options.now ?? Date.now
  let activeRequests = 0
  let pendingCitations = 0
  const citationRequests: Array<{ time: number; count: number }> = []

  function unavailable(citation: string, reason: CourtListenerResult['reason'], retryAfterMs?: number): CourtListenerResult {
    return { citation, status: 'unavailable', cases: [], reason, ...(retryAfterMs ? { retryAfterMs } : {}) }
  }

  async function getCapabilities(): Promise<CourtListenerCapabilities> {
    const usage = await store.getUsage()
    const minuteCitations = citationRequests
      .filter((entry) => entry.time > now() - 60_000)
      .reduce((sum, entry) => sum + entry.count, 0)
    return {
      configured: Boolean(token),
      requests: { minute: usage.minuteCount, hour: usage.hourCount, day: usage.dayCount },
      remainingRequests: {
        minute: Math.max(0, config.requestsPerMinute - usage.minuteCount),
        hour: Math.max(0, config.requestsPerHour - usage.hourCount),
        day: Math.max(0, config.requestsPerDay - usage.dayCount),
      },
      citationsRemainingThisMinute: Math.max(0, config.citationsPerMinute - minuteCitations),
    }
  }

  async function lookupBatch(citations: string[], signal?: AbortSignal, umbrella = false): Promise<Map<string, CourtListenerResult>> {
    const canonical = [...new Set(citations.map(canonicalCitation).filter((value): value is string => value !== null))]
    const results = new Map<string, CourtListenerResult>()
    for (const citation of citations) {
      const normalized = canonicalCitation(citation)
      if (normalized && !results.has(normalized)) results.set(normalized, unavailable(normalized, 'upstream'))
    }
    if (!canonical.length) return results
    if (!token) {
      for (const citation of canonical) results.set(citation, unavailable(citation, 'not_configured'))
      return results
    }

    const cache = await store.getCached(canonical)
    const misses: string[] = []
    for (const citation of canonical) {
      const cached = makeResult(citation, cache.get(citation))
      if (cached) results.set(citation, cached)
      else misses.push(citation)
    }
    if (!misses.length) return results

    const text = misses.join('\n')
    if (misses.length > config.maxCitationsPerRequest || text.length > config.maxCharsPerRequest) {
      for (const citation of misses) results.set(citation, unavailable(citation, 'upstream'))
      return results
    }
    if (activeRequests >= config.maxConcurrency) {
      for (const citation of misses) results.set(citation, unavailable(citation, 'quota', config.defaultRetryAfterMs))
      return results
    }
    const currentTime = now()
    while (citationRequests.length && citationRequests[0].time <= currentTime - 60_000) citationRequests.shift()
    const usedCitations = citationRequests.reduce((sum, entry) => sum + entry.count, 0)
    if (usedCitations + pendingCitations + misses.length > config.citationsPerMinute) {
      for (const citation of misses) {
        results.set(citation, unavailable(citation, 'quota', Math.max(1, citationRequests[0]?.time + 60_000 - currentTime || config.defaultRetryAfterMs)))
      }
      return results
    }

    activeRequests++
    pendingCitations += misses.length
    let quotaReserved = false
    try {
      const reservation = await store.reserveRequest()
      pendingCitations -= misses.length
      if (!reservation.allowed) {
        for (const citation of misses) results.set(citation, unavailable(citation, 'quota', config.defaultRetryAfterMs))
        return results
      }
      quotaReserved = true
      citationRequests.push({ time: currentTime, count: misses.length })
      const body = umbrella
        ? new URLSearchParams({ volume: misses[0].split(' ')[0], reporter: 'Umbrella', page: misses[0].split(' ')[2] }).toString()
        : new URLSearchParams({ text }).toString()
      const signalWithTimeout = AbortSignal.timeout(config.timeoutMs)
      const requestSignal = signal ? AbortSignal.any([signal, signalWithTimeout]) : signalWithTimeout
      const response = await fetcher('https://www.courtlistener.com/api/rest/v4/citation-lookup/', {
        method: 'POST',
        headers: {
          Authorization: `Token ${token}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body,
        signal: requestSignal,
        redirect: 'error',
      })
      if (response.status === 429) {
        const retryAfterMs = readRetryAfter(response, config.defaultRetryAfterMs, now())
        for (const citation of misses) results.set(citation, unavailable(citation, 'rate_limited', retryAfterMs))
        return results
      }
      if (response.status === 401 || response.status === 403 || response.status >= 500) {
        for (const citation of misses) results.set(citation, unavailable(citation, 'upstream'))
        return results
      }
      if (!response.ok) {
        for (const citation of misses) results.set(citation, unavailable(citation, 'upstream'))
        return results
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(await readBoundedBody(response, getConfig().courtListener.maxResponseBytes))
      } catch {
        for (const citation of misses) results.set(citation, unavailable(citation, 'invalid_response'))
        return results
      }
      let apiResults: z.infer<typeof CitationResultSchema>[]
      try {
        apiResults = toApiResults(parsed)
      } catch {
        for (const citation of misses) results.set(citation, unavailable(citation, 'invalid_response'))
        return results
      }

      const byCitation = new Map<string, z.infer<typeof CitationResultSchema>>()
      for (const item of apiResults) {
        const keys = [item.citation, ...item.normalized_citations].map(canonicalCitation).filter((value): value is string => value !== null)
        for (const key of keys) if (misses.includes(key) && !byCitation.has(key)) byCitation.set(key, item)
      }
      for (const citation of misses) {
        const item = byCitation.get(citation)
        if (!item) {
          results.set(citation, unavailable(citation, 'invalid_response'))
          continue
        }
        const cases = collapseClusters(item.clusters)
        let status: CourtListenerResult['status']
        if (item.status === 404) status = 'not_found'
        else if (item.status === 400) status = 'unsupported'
        else if (item.status === 429) {
          results.set(citation, unavailable(citation, 'rate_limited', config.defaultRetryAfterMs))
          continue
        } else if (item.status === 200 && cases.length === 1) status = 'match'
        else if ((item.status === 200 || item.status === 300) && cases.length > 1) status = 'ambiguous'
        else if (item.status === 300 && cases.length === 1) status = 'match'
        else {
          results.set(citation, unavailable(citation, 'upstream'))
          continue
        }
        const result: SafeCachedResult = { status, cases }
        results.set(citation, { citation, ...result })
        if (status === 'not_found' || status === 'match' || status === 'ambiguous') {
          const ttl = status === 'not_found' ? getConfig().courtListener.negativeCacheTtlMs : getConfig().courtListener.cacheTtlMs
          try {
            await store.setCached(citation, result, new Date(now() + ttl))
          } catch {
            console.error('CourtListener lookup succeeded but could not be cached.')
          }
        }
      }
      return results
    } catch {
      if (!quotaReserved) pendingCitations -= misses.length
      if (signal?.aborted) signal.throwIfAborted()
      console.error('CourtListener lookup request failed.')
      for (const citation of misses) results.set(citation, unavailable(citation, 'upstream'))
      return results
    } finally {
      activeRequests--
    }
  }

  async function lookup(citations: string[], signal?: AbortSignal): Promise<Map<string, CourtListenerResult>> {
    const canonical = [...new Set(citations.map(canonicalCitation).filter((value): value is string => value !== null))]
    const results = new Map<string, CourtListenerResult>()
    const usCitations = canonical.filter(citation => !citation.includes(' Umbrella '))
    if (usCitations.length) {
      for (const [citation, result] of await lookupBatch(usCitations, signal)) results.set(citation, result)
    }
    for (const citation of canonical.filter(value => value.includes(' Umbrella '))) {
      signal?.throwIfAborted()
      for (const [key, result] of await lookupBatch([citation], signal, true)) results.set(key, result)
    }
    return results
  }

  return { lookup, getCapabilities }
}
