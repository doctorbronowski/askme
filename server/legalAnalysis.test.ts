import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { z } from 'zod'
import { loadConfig, setConfig } from './config.ts'
import type { FAQAnswerOptions, FAQAnswerProvider } from './faqProvider.ts'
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
  const calls: Array<{ question: string; knowledge?: { sources: Array<{ id: string; text: string }> }; systemPrompt?: string; responseFormat?: FAQAnswerOptions['responseFormat'] }> = []
  let count = 0
  const provider: FAQAnswerProvider = {
    async generateAnswer(question, _history, knowledge, requestOptions) {
      calls.push({ question, knowledge, systemPrompt: requestOptions?.systemPrompt, responseFormat: requestOptions?.responseFormat })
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
    const format = calls[0].responseFormat
    assert.ok(format && format !== 'json')
    const responseSchema = z.fromJSONSchema(format.schema)
    const assessment = {
      id: 'p1-1',
      status: 'supported',
      explanation: 'The opinion supports the proposition.',
      evidence: [{ sourceId: 'Ep1-1-1', quote: 'A suspect may consult an attorney' }],
    }
    assert.ok(responseSchema.safeParse({ assessments: [assessment] }).success)
    assert.equal(responseSchema.safeParse({
      assessments: [{ ...assessment, evidence: [{ sourceId: 'Ep1-1-1' }] }],
    }).success, false)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls.map((call) => call.knowledge?.sources.map(({ id }) => id)), [['Ep1-1-1'], ['Ep1-2-1']])
    assert.ok(calls[0].question.includes('"allowedEvidenceSourceIds":["Ep1-1-1"]'))
    assert.equal(result.occurrences[0].retrievalStatus, 'ok')
    assert.equal(result.occurrences[0].courtListener, null)
  })

  it('deduplicates CourtListener lookups but compares every occurrence and retries malformed model JSON once', async () => {
    setConfig(loadConfig({ LEGAL_LLM_MAX_RETRIES: '1', LEGAL_LLM_BATCH_SIZE: '3' }))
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
    assert.ok(calls[1].question.includes('Your previous response failed validation: Model response was not valid JSON.'))
  })

  it('distinguishes an incorrect cited year from a citation naming a different case in both retrieval modes', async () => {
    setConfig(loadConfig({}))
    for (const mode of ['rag', 'verified'] as const) {
      const { provider } = createProvider()
      const result = await analyzeLegalBrief(
        [{ page: 1, text: [
          'Miranda v. Arizona, 384 U.S. 436 (1967).',
          'Gideon v. Wainwright, 384 U.S. 436 (1963).',
          'Miranda v. Arizona, 384 U.S. 436 (1966).',
        ].join(' ') }],
        mode,
        {
          provider, providerId: 'ollama',
          async retrieveOccurrence(entry) { return retrievalFor(entry.id) },
          async lookupCitations() {
            assert.equal(mode, 'verified')
            return new Map([['384 U.S. 436', {
              citation: '384 U.S. 436', status: 'match',
              cases: [{
                id: 100, caseName: miranda.caseName, caseNameFull: null,
                decisionDate: miranda.decisionDate, url: null, citations: ['384 U.S. 436'],
              }],
            }]])
          },
        },
      )
      const [wrongYear, wrongCase, correct] = result.occurrences
      assert.equal(wrongYear.identityStatus, 'mismatch')
      assert.ok(wrongYear.identityMismatchReasons.length > 0)
      assert.ok(wrongYear.identityMismatchReasons.every(reason => reason.code === 'year'))
      assert.ok(wrongYear.identityMismatchReasons.every(reason => reason.message.includes('1967') && reason.message.includes('1966')))
      assert.equal(wrongCase.identityStatus, 'mismatch')
      assert.ok(wrongCase.identityMismatchReasons.some(reason =>
        reason.code === 'case_name' && reason.message.includes('Gideon v. Wainwright') && reason.message.includes('Miranda v. Arizona')))
      assert.equal(correct.identityStatus, 'match')
      assert.deepEqual(correct.identityMismatchReasons, [])
      if (mode === 'verified') {
        assert.equal(wrongYear.courtListener?.status, 'match')
        assert.equal(wrongCase.courtListener?.status, 'match')
        assert.ok(wrongYear.identityMismatchReasons.some(reason => reason.message.includes('CourtListener')))
      }
    }
  })

  it('uses no retrieval or CourtListener in LLM-only mode and refuses to invent evidence', async () => {
    setConfig(loadConfig({}))
    const { provider, calls } = createProvider()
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
    assert.equal(result.occurrences[0].courtListener, null)
    assert.equal(result.occurrences[0].claimStatus, 'supported')
    assert.deepEqual(result.occurrences[0].evidence, [])
    assert.deepEqual(calls[0].knowledge?.sources, [])
    const format = calls[0].responseFormat
    assert.ok(format && format !== 'json')
    const schema = z.fromJSONSchema(format.schema)
    const assessment = { id: 'p1-1', status: 'unclear', explanation: 'Uncertain.', evidence: [] }
    assert.ok(schema.safeParse({ assessments: [assessment] }).success)
    assert.equal(schema.safeParse({ assessments: [{
      ...assessment, evidence: [{ sourceId: 'Cp1-1', quote: 'Invented evidence.' }],
    }] }).success, false)
    assert.equal(calls[0].question.includes('quote a short exact substring'), false)
  })

  it('returns normalized CourtListener status and case details without including them in model requests', async () => {
    setConfig(loadConfig({}))
    const externalCase = {
      id: 100, caseName: 'Miranda v. Arizona', caseNameFull: 'External full case title',
      decisionDate: '1966-06-13', url: 'https://www.courtlistener.com/opinion/100/',
      citations: ['384 U.S. 436', '86 S. Ct. 1602'],
    }
    const lookups: Array<CourtListenerResult | undefined> = [
      { citation: '384 U.S. 436', status: 'match', cases: [externalCase] },
      { citation: '384 U.S. 436', status: 'ambiguous', cases: [
        externalCase, { ...externalCase, id: 101, caseName: null, caseNameFull: null, decisionDate: null, url: null, citations: [] },
      ] },
      { citation: '384 U.S. 436', status: 'not_found', cases: [] },
      { citation: '384 U.S. 436', status: 'unsupported', cases: [] },
      { citation: '384 U.S. 436', status: 'unavailable', cases: [], reason: 'quota', retryAfterMs: 1000 },
      undefined,
    ]
    for (const lookup of lookups) {
      const { provider, calls } = createProvider()
      let lookupCalls = 0
      const result = await analyzeLegalBrief(
        [{ page: 1, text: 'Miranda v. Arizona, 384 U.S. 436 (1967).' }],
        'verified',
        {
          provider, providerId: 'ollama',
          async retrieveOccurrence(entry) { return retrievalFor(entry.id) },
          async lookupCitations(citations) {
            lookupCalls++
            assert.deepEqual(citations, ['384 U.S. 436'])
            return lookup ? new Map([[lookup.citation, lookup]]) : new Map()
          },
        },
      )
      assert.equal(lookupCalls, 1)
      assert.deepEqual(result.occurrences[0].courtListener, lookup ?? {
        citation: '384 U.S. 436', status: 'unavailable', cases: [], reason: 'invalid_response',
      })
      assert.equal(result.occurrences[0].claimStatus, 'supported')
      if (lookup?.status === 'match') assert.equal(result.occurrences[0].identityStatus, 'mismatch')
      assert.equal(calls[0].question.includes(externalCase.caseNameFull), false)
      assert.equal(calls[0].question.includes(externalCase.url), false)
      assert.deepEqual(calls[0].knowledge?.sources, [{ id: 'Ep1-1-1', text: retrievalFor('p1-1').passages[0].excerpt }])
    }
  })

  it('still rejects invented evidence when a model-only provider ignores the constrained schema', async () => {
    setConfig(loadConfig({ LEGAL_LLM_MAX_RETRIES: '0' }))
    const result = await analyzeLegalBrief(
      [{ page: 1, text: 'Brown v. Board of Education, 347 U.S. 483 (1954).' }],
      'llm',
      {
        providerId: 'ollama',
        provider: { async generateAnswer() {
          return JSON.stringify({ assessments: [{
            id: 'p1-1', status: 'supported', explanation: 'Test.',
            evidence: [{ sourceId: 'Cp1-1', quote: 'Invented evidence.' }],
          }] })
        } },
        async retrieveOccurrence() { throw new Error('LLM mode must not retrieve.') },
        async lookupCitations() { throw new Error('LLM mode must not look up citations.') },
      },
    )
    assert.equal(result.occurrences[0].claimStatus, 'unavailable')
    assert.match(result.occurrences[0].assessmentError ?? '', /LLM-only response must not cite legal-corpus evidence/)
    assert.equal(result.occurrences[0].explanation, null)
    assert.deepEqual(result.occurrences[0].evidence, [])
  })

  it('batches model-only claims separately and respects both the default boundary and an explicit smaller size', async () => {
    for (const [env, sizes] of [
      [{}, [10, 1]],
      [{ LEGAL_LLM_ONLY_BATCH_SIZE: '3' }, [3, 3, 3, 2]],
    ] as const) {
      setConfig(loadConfig(env))
      const { provider, calls } = createProvider()
      const result = await analyzeLegalBrief(
        [{ page: 1, text: Array(11).fill('347 U.S. 483.').join(' ') }],
        'llm',
        {
          provider, providerId: 'openrouter',
          async retrieveOccurrence() { throw new Error('LLM mode must not retrieve.') },
          async lookupCitations() { throw new Error('LLM mode must not look up citations.') },
        },
      )
      assert.equal(result.occurrences.length, 11)
      assert.deepEqual(calls.map(call => [...call.question.matchAll(/"id":"(p\d+-\d+)"/gu)].length), sizes)
      assert.ok(result.occurrences.every(o => o.identityStatus === 'not_checked' && o.evidence.length === 0))
    }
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

  it('rejects brief-source IDs, altered quotations, and empty or missing quotations even with schema-constrained requests', async () => {
    setConfig(loadConfig({ LEGAL_LLM_MAX_RETRIES: '0' }))
    for (const evidence of [
      { sourceId: 'Cp1-1', quote: 'A suspect may consult an attorney' },
      { sourceId: 'Ep1-1-1', quote: 'A suspect can consult an attorney' },
      { sourceId: 'Ep1-1-1', quote: '' },
      { sourceId: 'Ep1-1-1' },
    ]) {
      const result = await analyzeLegalBrief(
        [{ page: 1, text: 'Miranda v. Arizona, 384 U.S. 436 (1966).' }],
        'rag',
        {
          providerId: 'groq',
          provider: {
            async generateAnswer() {
              return JSON.stringify({ assessments: [{
                id: 'p1-1', status: 'supported', explanation: 'Test assessment.', evidence: [evidence],
              }] })
            },
          },
          async retrieveOccurrence(entry) { return retrievalFor(entry.id) },
          async lookupCitations() { throw new Error('RAG mode must not call CourtListener.') },
        },
      )
      assert.equal(result.occurrences[0].claimStatus, 'unavailable')
      assert.match(result.occurrences[0].assessmentError ?? '', /Could not validate legal analysis response/)
      assert.equal(result.occurrences[0].explanation, null)
      assert.equal(result.occurrences[0].evidence[0].excerpt, retrievalFor('p1-1').passages[0].excerpt)
    }
  })

  it('isolates exhausted quotation failures and returns all nine occurrences in both retrieval modes', async () => {
    for (const mode of ['rag', 'verified'] as const) {
      setConfig(loadConfig({}))
      const calls: string[] = []
      const valid = createProvider()
      const result = await analyzeLegalBrief(
        [{ page: 1, text: Array(9).fill('Miranda v. Arizona, 384 U.S. 436 (1966).').join('\n') }],
        mode,
        {
          providerId: 'ollama',
          provider: {
            async generateAnswer(question, history, knowledge, options) {
              const id = /"id":"(p\d+-\d+)"/u.exec(question)?.[1]
              assert.ok(id)
              calls.push(id)
              if (id === 'p1-3') {
                return JSON.stringify({ assessments: [{
                  id, status: 'supported', explanation: 'Do not display this invalid assessment.',
                  evidence: [{ sourceId: `E${id}-1`, quote: 'A suspect can consult an attorney' }],
                }] })
              }
              return valid.provider.generateAnswer(question, history, knowledge, options)
            },
          },
          async retrieveOccurrence(entry) { return retrievalFor(entry.id) },
          async lookupCitations() {
            assert.equal(mode, 'verified')
            return new Map([['384 U.S. 436', {
              citation: '384 U.S. 436', status: 'match',
              cases: [{
                id: 100, caseName: miranda.caseName, caseNameFull: null,
                decisionDate: miranda.decisionDate, url: null, citations: ['384 U.S. 436'],
              }],
            }]])
          },
        },
      )
      assert.deepEqual(calls, ['p1-1', 'p1-2', 'p1-3', 'p1-3', 'p1-4', 'p1-5', 'p1-6', 'p1-7', 'p1-8', 'p1-9'])
      assert.equal(result.occurrences.length, 9)
      for (const entry of result.occurrences) {
        assert.equal(entry.identityStatus, 'match')
        assert.equal(entry.retrievalStatus, 'ok')
        if (entry.id === 'p1-3') {
          assert.equal(entry.claimStatus, 'unavailable')
          assert.match(entry.assessmentError ?? '', /changed the exact quotation for claim p1-3/)
          assert.equal(entry.explanation, null)
          assert.equal(entry.evidence[0].excerpt, retrievalFor(entry.id).passages[0].excerpt)
        } else {
          assert.equal(entry.claimStatus, 'supported')
          assert.equal(entry.assessmentError, null)
        }
      }
    }
  })

  it('retains valid batched claims across a malformed corrective response and continues later batches', async () => {
    setConfig(loadConfig({ LEGAL_LLM_BATCH_SIZE: '4' }))
    let calls = 0
    const valid = createProvider()
    const result = await analyzeLegalBrief(
      [{ page: 1, text: Array(5).fill('384 U.S. 436.').join(' ') }],
      'rag',
      {
        providerId: 'ollama',
        provider: {
          async generateAnswer(question, history, knowledge, options) {
            calls++
            if (calls === 1) return JSON.stringify({ assessments: [
              {
                id: 'p1-1', status: 'supported', explanation: 'Valid assessment.',
                evidence: [{ sourceId: 'Ep1-1-1', quote: 'A suspect may consult an attorney' }],
              },
              {
                id: 'p1-2', status: 'supported', explanation: 'Invalid quotation.',
                evidence: [{ sourceId: 'Ep1-2-1', quote: 'Changed quotation.' }],
              },
              {
                id: 'p1-3', status: 'supported', explanation: 'Missing quotation.',
                evidence: [{ sourceId: 'Ep1-3-1' }],
              },
            ] })
            if (calls === 2) return 'not JSON'
            return valid.provider.generateAnswer(question, history, knowledge, options)
          },
        },
        async retrieveOccurrence(entry) { return retrievalFor(entry.id) },
        async lookupCitations() { throw new Error('RAG must not call CourtListener.') },
      },
    )
    assert.equal(calls, 3)
    assert.equal(result.occurrences.length, 5)
    assert.deepEqual(result.occurrences.map(entry => entry.claimStatus),
      ['supported', 'unavailable', 'unavailable', 'unavailable', 'supported'])
    assert.deepEqual(result.occurrences.filter(entry => entry.assessmentError !== null).map(entry => entry.id),
      ['p1-2', 'p1-3', 'p1-4'])
    assert.equal(result.occurrences[0].explanation, 'Valid assessment.')
    assert.ok(result.occurrences.slice(1, 4).every(entry => entry.explanation === null))
  })

  it('rejects unknown or duplicate batch IDs without blocking subsequent batches', async () => {
    for (const extraId of ['p9-9', 'p1-1']) {
      setConfig(loadConfig({ LEGAL_LLM_ONLY_BATCH_SIZE: '2', LEGAL_LLM_MAX_RETRIES: '0' }))
      const valid = createProvider()
      let calls = 0
      const result = await analyzeLegalBrief(
        [{ page: 1, text: '347 U.S. 483. 347 U.S. 483. 347 U.S. 483.' }],
        'llm',
        {
          providerId: 'ollama',
          provider: {
            async generateAnswer(question, history, knowledge, options) {
              calls++
              if (calls === 1) return JSON.stringify({ assessments: ['p1-1', 'p1-2', extraId].map(id => ({
                id, status: 'supported', explanation: 'Invalid batch identity.', evidence: [],
              })) })
              return valid.provider.generateAnswer(question, history, knowledge, options)
            },
          },
          async retrieveOccurrence() { throw new Error('LLM must not retrieve.') },
          async lookupCitations() { throw new Error('LLM must not call CourtListener.') },
        },
      )
      assert.equal(calls, 2)
      assert.deepEqual(result.occurrences.map(entry => entry.claimStatus), ['unavailable', 'unavailable', 'supported'])
      assert.ok(result.occurrences.slice(0, 2).every(entry => entry.assessmentError?.includes('unknown or duplicate claim ID')))
      assert.equal(result.occurrences[2].assessmentError, null)
    }
  })

  it('does not convert provider failures or cancellation into citation validation errors', async () => {
    for (const cancel of [false, true]) {
      setConfig(loadConfig({}))
      const controller = new AbortController()
      const failure = new Error(cancel ? 'Analysis cancelled.' : 'Provider unavailable.')
      let calls = 0
      await assert.rejects(analyzeLegalBrief(
        [{ page: 1, text: '384 U.S. 436. 384 U.S. 436.' }],
        'rag',
        {
          providerId: 'ollama',
          provider: {
            async generateAnswer() {
              calls++
              if (!cancel) throw failure
              controller.abort(failure)
              return 'not JSON'
            },
          },
          async retrieveOccurrence(entry) { return retrievalFor(entry.id) },
          async lookupCitations() { throw new Error('RAG must not call CourtListener.') },
        },
        controller.signal,
      ), error => error === failure)
      assert.equal(calls, 1)
    }
  })
})
