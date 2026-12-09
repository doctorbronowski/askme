import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { loadConfig, setConfig } from './config.ts'
import { createCourtListener } from './legal/courtListener.ts'
import type { CourtListenerStore, CourtListenerUsage } from './legal/courtListenerStore.ts'

afterEach(() => setConfig(undefined))

function fakeStore() {
  const cache = new Map<string, unknown>()
  let allowed = true
  let reservations = 0
  const usage: CourtListenerUsage = { minuteCount: 0, hourCount: 0, dayCount: 0, totalCount: 0 }
  const store: CourtListenerStore = {
    async getCached(citations) {
      const entries = new Map<string, unknown>()
      for (const citation of citations) {
        const value = cache.get(citation)
        if (value !== undefined) entries.set(citation, value)
      }
      return entries
    },
    async setCached(citation, value) { cache.set(citation, value) },
    async reserveRequest() {
      reservations++
      usage.minuteCount++
      usage.hourCount++
      usage.dayCount++
      usage.totalCount++
      return { allowed, usage }
    },
    async getUsage() { return usage },
  }
  return {
    store,
    cache,
    setAllowed(value: boolean) { allowed = value },
    get reservations() { return reservations },
  }
}

function apiResult(
  status: number,
  clusters: Array<Record<string, unknown>> = [],
  citation = '372 U.S. 335',
) {
  return [{
    citation,
    normalized_citations: [citation],
    start_index: 0,
    end_index: citation.length,
    status,
    error_message: '',
    clusters,
  }]
}

function cluster(id: number, caseName = 'Gideon v. Wainwright', dateFiled = '1963-03-18') {
  return {
    id,
    case_name: caseName,
    case_name_full: caseName,
    date_filed: dateFiled,
    absolute_url: `/opinion/${id}/`,
    citations: ['372 U.S. 335'],
    sub_opinions: [],
    headmatter: '<script>discarded</script>',
  }
}

describe('CourtListener citation lookup', () => {
  it('uses the fixed HTTPS endpoint, validates and trims responses, and collapses duplicate clusters', async () => {
    setConfig(loadConfig({}))
    const db = fakeStore()
    let url = ''
    let body = ''
    let headers: HeadersInit | undefined
    const lookup = createCourtListener({
      token: 'test-token',
      store: db.store,
      async fetch(input, init) {
        url = String(input)
        body = String(init?.body)
        headers = init?.headers
        return Response.json(apiResult(300, [cluster(1), cluster(2)]))
      },
    })

    const result = await lookup.lookup(['00372 U. S. 0335', '372 U.S. 335'])
    assert.equal(url, 'https://www.courtlistener.com/api/rest/v4/citation-lookup/')
    assert.equal(new URLSearchParams(body).get('text'), '372 U.S. 335')
    assert.equal(new Headers(headers).get('authorization'), 'Token test-token')
    assert.equal(result.get('372 U.S. 335')?.status, 'match')
    assert.equal(result.get('372 U.S. 335')?.cases.length, 1)
    assert.equal(result.get('372 U.S. 335')?.cases[0].url, 'https://www.courtlistener.com/opinion/1/')
    assert.equal(JSON.stringify(db.cache.get('372 U.S. 335')).includes('headmatter'), false)
  })

  it('distinguishes not-found, unsupported, ambiguous, and unavailable outcomes', async () => {
    setConfig(loadConfig({}))
    const db = fakeStore()
    let response: Response = Response.json(apiResult(404))
    const lookup = createCourtListener({
      token: 'test-token',
      store: db.store,
      async fetch() { return response },
    })
    assert.equal((await lookup.lookup(['372 U.S. 335'])).get('372 U.S. 335')?.status, 'not_found')
    assert.equal((await lookup.lookup(['372 U.S. 335'])).get('372 U.S. 335')?.status, 'not_found')
    assert.equal(db.reservations, 1)

    response = Response.json(apiResult(400, [], '384 U.S. 436'))
    assert.equal((await lookup.lookup(['384 U.S. 436'])).get('384 U.S. 436')?.status, 'unsupported')
    response = Response.json(apiResult(300, [cluster(3), cluster(4, 'Gideon v. Wainwright', '1963-03-19')], '5 U.S. 137'))
    assert.equal((await lookup.lookup(['5 U.S. 137'])).get('5 U.S. 137')?.status, 'ambiguous')
    response = new Response('bad request', { status: 400 })
    assert.equal((await lookup.lookup(['573 U.S. 373'])).get('573 U.S. 373')?.status, 'unavailable')
    response = new Response('unavailable', { status: 503 })
    assert.equal((await lookup.lookup(['573 U.S. 373'])).get('573 U.S. 373')?.status, 'unavailable')
  })

  it('sends and correlates the Umbrella exception alongside U.S. citations', async () => {
    setConfig(loadConfig({}))
    const db = fakeStore()
    const bodies: string[] = []
    const lookup = createCourtListener({
      token: 'test-token',
      store: db.store,
      async fetch(_input, init) {
        const body = new URLSearchParams(String(init?.body))
        bodies.push(body.toString())
        if (body.has('text')) return Response.json(apiResult(404, [], '999 U.S. 123'))
        return Response.json([{ ...apiResult(400, [], '33 Umbrella 422')[0], normalized_citations: [] }])
      },
    })
    const result = await lookup.lookup(['999 U.S. 123', '033 umbrella 0422', '33 Umbrella 422', '12 F.3d 34'])
    assert.equal(new URLSearchParams(bodies[0]).get('text'), '999 U.S. 123')
    assert.deepEqual([...new URLSearchParams(bodies[1]).entries()], [['volume', '33'], ['reporter', 'Umbrella'], ['page', '422']])
    assert.equal(bodies.length, 2)
    assert.equal(result.get('33 Umbrella 422')?.status, 'unsupported')
    assert.equal(result.get('999 U.S. 123')?.status, 'not_found')
    assert.equal(result.has('12 F.3d 34'), false)
    assert.equal(db.cache.has('33 Umbrella 422'), false)
  })

  it('does not mistake an HTTP error or a different citation for an Umbrella 400', async () => {
    setConfig(loadConfig({}))
    let response = new Response('bad request', { status: 400 })
    const lookup = createCourtListener({
      token: 'test-token', store: fakeStore().store,
      async fetch() { return response },
    })
    assert.equal((await lookup.lookup(['33 Umbrella 422'])).get('33 Umbrella 422')?.status, 'unavailable')
    response = Response.json([{ ...apiResult(400, [], '34 Umbrella 422')[0], normalized_citations: [] }])
    const result = (await lookup.lookup(['33 Umbrella 422'])).get('33 Umbrella 422')
    assert.equal(result?.status, 'unavailable')
    assert.equal(result?.reason, 'invalid_response')
  })

  it('normalizes live citation objects and caches only their citation strings', async () => {
    setConfig(loadConfig({}))
    const db = fakeStore()
    let calls = 0
    const lookup = createCourtListener({
      token: 'test-token',
      store: db.store,
      async fetch() {
        calls++
        return Response.json([
          ...apiResult(200, [{
            ...cluster(1),
            citations: [{
              volume: '372',
              reporter: 'U.S.',
              page: '335',
              type: 2,
              date_created: '2026-12-05T00:00:00Z',
            }, '83 S. Ct. 792'],
          }]),
          ...apiResult(404, [], '999 U.S. 123'),
        ])
      },
    })
    const results = await lookup.lookup(['372 U.S. 335', '999 U.S. 123'])
    assert.equal(results.get('372 U.S. 335')?.status, 'match')
    assert.deepEqual(results.get('372 U.S. 335')?.cases[0].citations, ['372 U.S. 335', '83 S. Ct. 792'])
    assert.equal(results.get('999 U.S. 123')?.status, 'not_found')
    assert.equal(JSON.stringify(db.cache.get('372 U.S. 335')).includes('date_created'), false)
    assert.deepEqual(await lookup.lookup(['372 U.S. 335', '999 U.S. 123']), results)
    assert.equal(calls, 1)
  })

  it('reports an absent token and account quota exhaustion without making a request', async () => {
    setConfig(loadConfig({}))
    const db = fakeStore()
    let calls = 0
    const noToken = createCourtListener({
      token: '',
      store: db.store,
      async fetch() { calls++; return Response.json([]) },
    })
    assert.equal((await noToken.lookup(['372 U.S. 335'])).get('372 U.S. 335')?.reason, 'not_configured')
    assert.equal((await noToken.getCapabilities()).configured, false)

    db.setAllowed(false)
    const limited = createCourtListener({
      token: 'test-token',
      store: db.store,
      async fetch() { calls++; return Response.json([]) },
    })
    assert.equal((await limited.lookup(['372 U.S. 335'])).get('372 U.S. 335')?.reason, 'quota')
    assert.equal(calls, 0)
  })

  it('honors Retry-After and treats malformed oversized responses as unavailable', async () => {
    setConfig(loadConfig({ COURTLISTENER_MAX_RESPONSE_BYTES: '1000' }))
    const db = fakeStore()
    let response = new Response(null, { status: 429, headers: { 'Retry-After': '7' } })
    const lookup = createCourtListener({
      token: 'test-token',
      store: db.store,
      async fetch() { return response },
    })
    const limited = (await lookup.lookup(['372 U.S. 335'])).get('372 U.S. 335')
    assert.equal(limited?.reason, 'rate_limited')
    assert.equal(limited?.retryAfterMs, 7_000)

    response = new Response('x'.repeat(1_001), { status: 200 })
    assert.equal((await lookup.lookup(['384 U.S. 436'])).get('384 U.S. 436')?.reason, 'invalid_response')

    response = Response.json(apiResult(200, [{
      ...cluster(1),
      citations: [{ volume: '372', page: '335' }],
    }], '384 U.S. 436'))
    assert.equal((await lookup.lookup(['384 U.S. 436'])).get('384 U.S. 436')?.reason, 'invalid_response')
  })
})
