import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Chip, LinearProgress } from '@mui/material'
import { appPath } from '../api.ts'
import { errorMessage } from '../ask/answerApi.ts'
import {
  fetchCitationCapabilities, requestCitationVerification,
  type CitationCapabilities, type CitationResponse,
} from '../legal/legalApi.ts'
import SiteNav from './SiteNav.tsx'
import './LegalPage.css'

const STATUS_LABELS: Record<CitationResponse['occurrences'][number]['status'], string> = {
  match: 'Match', case_mismatch: 'Wrong case for citation', year_mismatch: 'Incorrect year',
  court_mismatch: 'Incorrect court', not_found: 'No match in CourtListener', unverified: 'Unable to verify',
}

function LegalPage() {
  const [capabilities, setCapabilities] = useState<CitationCapabilities | null>(null)
  const [capabilityError, setCapabilityError] = useState('')
  const [revision, setRevision] = useState(0)
  const [file, setFile] = useState<File | null>(null)
  const [result, setResult] = useState<CitationResponse | null>(null)
  const [resultName, setResultName] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [sampleLoading, setSampleLoading] = useState(false)
  const active = useRef<AbortController | null>(null)
  const mounted = useRef(true)
  const fileInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; active.current?.abort() }
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision explicitly retries the capability request.
  useEffect(() => {
    const controller = new AbortController()
    setCapabilities(null)
    setCapabilityError('')
    fetchCitationCapabilities(controller.signal)
      .then(value => { if (!controller.signal.aborted) setCapabilities(value) })
      .catch(error => { if (!controller.signal.aborted) setCapabilityError(errorMessage(error)) })
    return () => controller.abort()
  }, [revision])

  function chooseFile(next: File | null) {
    setResult(null)
    setError('')
    setNotice('')
    setFile(null)
    if (!next || !capabilities) return
    if (!next.size || next.size > capabilities.uploadBytes) {
      setError(`Choose a nonempty PDF no larger than ${capabilities.uploadBytes.toLocaleString()} bytes.`)
      return
    }
    if (next.type && next.type !== 'application/pdf') {
      setError('Choose a PDF file.')
      return
    }
    setFile(next)
  }

  async function loadSample() {
    if (busy || sampleLoading) return
    const controller = new AbortController()
    active.current = controller
    setSampleLoading(true)
    setError('')
    try {
      const response = await fetch(appPath('sample_court_brief.pdf'), { signal: controller.signal })
      if (!response.ok) throw new Error('Could not load the sample brief. Download it and choose the PDF manually.')
      const blob = await response.blob()
      if (!controller.signal.aborted) {
        chooseFile(new File([blob], 'sample_court_brief.pdf', { type: 'application/pdf' }))
        if (fileInput.current) fileInput.current.value = ''
      }
    } catch (error) {
      if (!controller.signal.aborted) setError(errorMessage(error))
    } finally {
      if (mounted.current) setSampleLoading(false)
      if (active.current === controller) active.current = null
    }
  }

  async function checkCitations() {
    if (!file || !capabilities || busy || sampleLoading) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setResult(null)
    setError('')
    setNotice('')
    try {
      const response = await requestCitationVerification(file, controller.signal)
      if (!controller.signal.aborted) {
        setResult(response)
        setResultName(file.name)
      }
    } catch (error) {
      if (mounted.current) {
        if (controller.signal.aborted) setNotice('Citation check cancelled.')
        else setError(errorMessage(error))
      }
    } finally {
      if (mounted.current) setBusy(false)
      if (active.current === controller) active.current = null
    }
  }

  return (
    <main className="legal-page">
      <SiteNav current="legal" />
      <section className="legal-content" aria-label="Legal Citation Verifier">
        <h1>Legal Citation Verifier</h1>
        <p className="legal-intro">Check whether citations in a brief match case names and years. This does not assess legal arguments or whether a case remains good law. This is a software demonstration, not legal advice.</p>
        {capabilityError ? (
          <Alert severity="error" action={<Button color="inherit" onClick={() => setRevision(value => value + 1)}>Retry</Button>}>{capabilityError}</Alert>
        ) : !capabilities ? <p role="status">Loading verifier capabilities...</p> : (
          <p className="legal-help">U.S. Reports citations only. PDF limit: {capabilities.uploadBytes.toLocaleString()} bytes, {capabilities.maxPages} pages, {capabilities.maxOccurrences} citation occurrences. Citation strings are sent to CourtListener; no AI model is used.</p>
        )}
        <form className="legal-controls" onSubmit={event => { event.preventDefault(); void checkCitations() }}>
          <div className="legal-file-controls">
            <label htmlFor="legal-brief">Choose a PDF brief</label>
            <input ref={fileInput} id="legal-brief" type="file" accept=".pdf,application/pdf" disabled={busy || sampleLoading || !capabilities}
              onChange={event => chooseFile(event.target.files?.[0] ?? null)} />
            <div className="legal-actions">
              <Button type="button" variant="outlined" disabled={busy || sampleLoading || !capabilities} onClick={() => void loadSample()}>
                {sampleLoading ? 'Loading sample...' : 'Use sample brief'}
              </Button>
              <a href={appPath('sample_court_brief.pdf')} download>Download sample brief</a>
            </div>
            <p className="legal-help">{capabilities?.uploadMode === 'authenticated'
              ? <>Arbitrary PDFs require the existing admin session. <a href={appPath('knowledge')} target="_blank" rel="noopener noreferrer">Unlock RAG Knowledge Base</a>, then return here.</>
              : 'Only the approved sample PDF is accepted on this server; renaming another PDF will not bypass the check.'}</p>
            {file && <p role="status">Selected: {file.name} ({file.size.toLocaleString()} bytes)</p>}
          </div>
          <div className="legal-actions">
            <Button type="submit" variant="contained" disabled={!file || !capabilities || busy || sampleLoading}>Check citations</Button>
            {busy && <Button type="button" variant="outlined" onClick={() => active.current?.abort()}>Cancel check</Button>}
          </div>
        </form>
        {busy && <LinearProgress aria-label="Citation check in progress" />}
        {error && <Alert severity="error">{error}</Alert>}
        {notice && <Alert severity="info">{notice}</Alert>}
        {result && <section className="legal-results" aria-label="Citation results">
          <h2>Results: {resultName}</h2>
          <p className="legal-help">A match confirms only the citation details that were checked. An unverified citation is not necessarily fake.</p>
          {result.unsupportedCitations.length > 0 && <Alert severity="warning">Unsupported citations (not checked): {result.unsupportedCitations.join(', ')}</Alert>}
          {result.occurrences.length === 0 && <Alert severity="info">No supported U.S. Reports citation occurrences were found.</Alert>}
          {result.occurrences.map(occurrence => <article className={`legal-occurrence${occurrence.status === 'not_found' || occurrence.status === 'unverified' ? ' legal-occurrence-unverified' : ''}`} key={occurrence.id}>
            <h3>{occurrence.caseName ?? 'Case name not identified'} — {occurrence.citation}</h3>
            <p className="legal-help">Page {occurrence.page}{occurrence.citedYear ? ` | Cited year ${occurrence.citedYear}` : ''}</p>
            <Chip label={STATUS_LABELS[occurrence.status]} size="small"
              color={occurrence.status === 'match' ? 'success' : 'error'} />
            {occurrence.reason && <p className="legal-text">{occurrence.reason}</p>}
          </article>)}
        </section>}
      </section>
    </main>
  )
}

export default LegalPage
