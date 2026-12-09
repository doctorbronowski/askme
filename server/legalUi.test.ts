import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { alignLegalOccurrences, CapabilitiesSchema, CitationCapabilitiesSchema, LEGAL_MODES, parseCitationResponse, parseLegalResponse, runLegalModes, type LegalResponse, type LegalRun } from '../src/legal/legalModel.ts'
import { conversationHistory, parseAnswerLimits } from '../src/ask/answerModel.ts'

function response(mode: 'llm' | 'rag' | 'verified'): LegalResponse {
  return {
    mode, provider: 'gemini', unsupportedCitations: [],
    occurrences: [{
      id: 'p1-1', citation: '347 U.S. 483', normalizedCitation: '347 U.S. 483', page: 1,
      caseName: 'Brown v. Board of Education', citedYear: 1954, claimContext: 'Test proposition.',
      identityStatus: mode === 'llm' ? 'not_checked' : 'match', retrievalStatus: mode === 'llm' ? 'not_run' : 'ok',
      identityMismatchReasons: [],
      courtListener: mode === 'verified' ? {
        citation: '347 U.S. 483', status: 'match',
        cases: [{ id: 100, caseName: 'Brown v. Board of Education', caseNameFull: null, decisionDate: '1954-05-17', url: null, citations: ['347 U.S. 483'] }],
      } : null,
      identity: { caseName: null, decisionDate: null, court: null, source: null },
      claimStatus: 'contradicted', assessmentError: null, explanation: 'Test explanation.', evidence: [],
    }],
  }
}

describe('legal UI response and comparison workflow', () => {
  it('validates citation-only result status, explanations, and occurrence IDs', () => {
    assert.ok(CitationCapabilitiesSchema.safeParse({
      uploadBytes: 1024, maxPages: 10, maxOccurrences: 50, uploadMode: 'public',
    }).success)
    const occurrence = {
      id: 'p1-1', citation: '384 U.S. 436', page: 1, caseName: 'Miranda v. Arizona',
      citedYear: 1966, status: 'match', reason: null,
    }
    assert.equal(parseCitationResponse({ occurrences: [occurrence], unsupportedCitations: [] }).occurrences[0].status, 'match')
    assert.equal(parseCitationResponse({
      occurrences: [{ ...occurrence, status: 'not_found', reason: 'CourtListener citation lookup returned no match.' }],
      unsupportedCitations: [],
    }).occurrences[0].status, 'not_found')
    assert.equal(parseCitationResponse({
      occurrences: [{ ...occurrence, status: 'unsupported', reason: "CourtListener did not recognize the citation's reporter or format." }],
      unsupportedCitations: [],
    }).occurrences[0].status, 'unsupported')
    assert.throws(() => parseCitationResponse({
      occurrences: [{ ...occurrence, status: 'unsupported', reason: null }], unsupportedCitations: [],
    }), /invalid/)
    assert.throws(() => parseCitationResponse({ occurrences: [{ ...occurrence, status: 'unverified' }], unsupportedCitations: [] }), /invalid/)
    assert.throws(() => parseCitationResponse({ occurrences: [occurrence, occurrence], unsupportedCitations: [] }), /invalid/)
  })

  it('keeps lookup status independent of identity and rejects misplaced CourtListener results', () => {
    const verified = response('verified')
    verified.occurrences[0].identityStatus = 'mismatch'
    verified.occurrences[0].identityMismatchReasons = [{ code: 'year', message: 'The cited year does not match CourtListener.' }]
    const parsed = parseLegalResponse(verified, 'verified', 'gemini')
    assert.equal(parsed.occurrences[0].courtListener?.status, 'match')
    assert.equal(parsed.occurrences[0].identityStatus, 'mismatch')
    assert.throws(() => parseLegalResponse({
      ...verified, occurrences: [{ ...verified.occurrences[0], identityMismatchReasons: [] }],
    }, 'verified', 'gemini'), /inconsistent/)
    assert.throws(() => parseLegalResponse({
      ...verified, occurrences: [{ ...verified.occurrences[0], identityStatus: 'match' }],
    }, 'verified', 'gemini'), /inconsistent/)
    assert.throws(() => parseLegalResponse({
      ...verified, occurrences: [{ ...verified.occurrences[0], courtListener: null }],
    }, 'verified', 'gemini'), /inconsistent/)
    assert.throws(() => parseLegalResponse({
      ...verified, occurrences: [{
        ...verified.occurrences[0], courtListener: { ...verified.occurrences[0].courtListener, citation: '384 U.S. 436' },
      }],
    }, 'verified', 'gemini'), /inconsistent/)
    const rag = response('rag')
    assert.throws(() => parseLegalResponse({
      ...rag, occurrences: [{ ...rag.occurrences[0], courtListener: verified.occurrences[0].courtListener }],
    }, 'rag', 'gemini'), /inconsistent/)
  })

  it('validates opinion catalogs and distinguishes excluded claims from successful assessments', () => {
    const capabilities = {
      enabled: true, corpus: { documentCount: 2, chunkCount: 20, caseCount: 2 },
      opinions: [{ id: 31, title: 'Miranda opinion' }, { id: 32, title: 'Brown opinion' }],
      limits: { uploadBytes: 2097152, maxPages: 10, maxOccurrences: 50, uploadMode: 'sample', maxSelectedOpinions: 2 },
      courtListener: { configured: true, remainingRequests: { minute: 5, hour: 50, day: 500 } },
    }
    assert.ok(CapabilitiesSchema.safeParse(capabilities).success)
    assert.equal(CapabilitiesSchema.safeParse({ ...capabilities, opinions: [...capabilities.opinions, capabilities.opinions[0]] }).success, false)
    const result = response('rag')
    const excluded = {
      ...result.occurrences[0], retrievalStatus: 'not_selected',
      claimStatus: 'unavailable', explanation: null,
    }
    const parsed = parseLegalResponse({ ...result, occurrences: [excluded] }, 'rag', 'gemini')
    assert.equal(parsed.occurrences[0].retrievalStatus, 'not_selected')
    assert.throws(() => parseLegalResponse({
      ...result, occurrences: [{ ...excluded, claimStatus: 'supported' }],
    }, 'rag', 'gemini'), /inconsistent/)
    assert.throws(() => parseLegalResponse({ ...result, occurrences: [excluded] }, 'llm', 'gemini'), /invalid analysis/)
  })

  it('rejects wrong modes, duplicate occurrences, and cross-claim evidence', () => {
    const result = response('rag')
    assert.equal(parseLegalResponse(result, 'rag', 'gemini').occurrences.length, 1)
    assert.throws(() => parseLegalResponse(result, 'llm', 'gemini'), /invalid analysis/)
    assert.throws(() => parseLegalResponse({ ...result, occurrences: [...result.occurrences, ...result.occurrences] }, 'rag', 'gemini'), /inconsistent/)
    const evidence = [{ id: 'Ep2-1-1', title: 'Opinion', excerpt: 'Text.', sourceUrl: null, publishedAt: null, opinionType: 'majority', sourceLocator: null, score: 1 }]
    assert.throws(() => parseLegalResponse({ ...result, occurrences: [{ ...result.occurrences[0], evidence }] }, 'rag', 'gemini'), /inconsistent/)
  })

  it('runs comparisons sequentially and retains successes when another mode fails', async () => {
    const calls: string[] = []
    const results = new Map<string, LegalRun>()
    let inFlight = false
    await runLegalModes(LEGAL_MODES, async mode => {
      assert.equal(inFlight, false)
      inFlight = true
      calls.push(mode)
      await Promise.resolve()
      inFlight = false
      if (mode === 'rag') throw new Error('Provider rate limit reached.')
      return response(mode)
    }, (mode, run) => results.set(mode, run), new AbortController().signal)
    assert.deepEqual(calls, ['llm', 'rag', 'verified'])
    assert.equal(results.get('llm')?.state, 'success')
    assert.equal(results.get('rag')?.state, 'error')
    assert.equal(results.get('verified')?.state, 'success')
  })

  it('accepts citation-level errors alongside valid results and rejects success-shaped error entries', async () => {
    const result = response('rag')
    result.occurrences.push({
      ...result.occurrences[0], id: 'p1-2',
      claimStatus: 'unavailable', explanation: null,
      assessmentError: 'Could not validate legal analysis response: Model response changed the exact quotation for claim p1-2.',
    })
    const parsed = parseLegalResponse(result, 'rag', 'gemini')
    const runs: LegalRun[] = []
    await runLegalModes(['rag'], async () => parsed, (_mode, run) => runs.push(run), new AbortController().signal)
    assert.equal(runs.at(-1)?.state, 'success')
    assert.equal(parsed.occurrences[0].claimStatus, 'contradicted')
    assert.equal(parsed.occurrences[1].assessmentError, result.occurrences[1].assessmentError)
    for (const invalid of [
      { ...result.occurrences[1], claimStatus: 'supported' },
      { ...result.occurrences[1], explanation: 'Unvalidated model text.' },
    ]) {
      assert.throws(() => parseLegalResponse({ ...result, occurrences: [invalid] }, 'rag', 'gemini'), /inconsistent/)
    }
  })

  it('does not start queued modes or publish late results after cancellation', async () => {
    const controller = new AbortController()
    const calls: string[] = []
    const states: string[] = []
    await assert.rejects(runLegalModes(LEGAL_MODES, async mode => {
      calls.push(mode)
      controller.abort()
      return response(mode)
    }, (_mode, run) => states.push(run.state), controller.signal), /abort/i)
    assert.deepEqual(calls, ['llm'])
    assert.deepEqual(states, ['running'])
  })

  it('aligns by occurrence ID and rejects inconsistent claims across modes', () => {
    const llm = response('llm')
    const rag = response('rag')
    assert.equal(alignLegalOccurrences([llm, rag]).length, 1)
    assert.throws(() => alignLegalOccurrences([llm, { ...rag, occurrences: [{ ...rag.occurrences[0], claimContext: 'Different brief.' }] }]), /disagree/)
  })
})

describe('server-driven Ask Me limits', () => {
  it('handles zero and odd history limits without sending oversized turns', () => {
    const turns = [{ question: 'One?', answer: 'One.' }, { question: 'Two?', answer: 'Two.' }]
    const limits = parseAnswerLimits({ maxQuestionChars: 240, maxHistoryMessages: 3, maxHistoryMessageChars: 10 })
    assert.deepEqual(conversationHistory(turns, limits), [{ role: 'user', content: 'Two?' }, { role: 'assistant', content: 'Two.' }])
    assert.deepEqual(conversationHistory(turns, { ...limits, maxHistoryMessages: 0 }), [])
    assert.deepEqual(conversationHistory([...turns, { question: 'Long?', answer: 'This answer is too long.' }], limits),
      [{ role: 'user', content: 'Two?' }, { role: 'assistant', content: 'Two.' }])
    assert.throws(() => parseAnswerLimits({ ...limits, maxQuestionChars: 0 }), /invalid conversation limits/)
  })
})
