import { useEffect, useRef, useState } from 'react'
import ExpandMoreIcon from '@mui/icons-material/ExpandMore'
import { Alert, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress } from '@mui/material'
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
  court_mismatch: 'Incorrect court', not_found: 'No match in CourtListener',
  unsupported: 'Reporter or format not recognized', unverified: 'Unable to verify',
}

function LegalPage() {
  const [capabilities, setCapabilities] = useState<CitationCapabilities | null>(null)
  const [capabilityError, setCapabilityError] = useState('')
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<CitationResponse | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [sampleOpen, setSampleOpen] = useState(false)
  const active = useRef<AbortController | null>(null)
  const mounted = useRef(true)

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

  async function checkCitations() {
    if (!capabilities || busy) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setResult(null)
    setError('')
    setNotice('')
    try {
      const sample = await fetch(appPath('sample_court_brief.pdf'), { signal: controller.signal })
      if (!sample.ok) throw new Error('Could not load the sample brief. Please try again.')
      const blob = await sample.blob()
      if (!blob.size || blob.size > capabilities.uploadBytes) {
        throw new Error(`The sample brief must be nonempty and no larger than ${capabilities.uploadBytes.toLocaleString()} bytes.`)
      }
      const file = new File([blob], 'sample_court_brief.pdf', { type: 'application/pdf' })
      const response = await requestCitationVerification(file, controller.signal)
      if (!controller.signal.aborted) {
        setResult(response)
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
        <div className="legal-layout">
          <div className="legal-query">
            {capabilityError ? (
              <Alert severity="error" action={<Button color="inherit" onClick={() => setRevision(value => value + 1)}>Retry</Button>}>{capabilityError}</Alert>
            ) : !capabilities && <p role="status">Loading verifier capabilities...</p>}
            <form className="legal-controls" onSubmit={event => { event.preventDefault(); void checkCitations() }}>
              <h2>Citation verification</h2>
              <p className="legal-help">Citation strings are sent to CourtListener; no AI model is used.</p>
              <p>A sample brief will be used.</p>
              <div className="legal-actions">
                <Button type="button" variant="outlined" onClick={() => setSampleOpen(true)}>View the brief</Button>
                <Button type="submit" variant="contained" disabled={!capabilities || busy}>Check citations</Button>
                {busy && <Button type="button" variant="outlined" onClick={() => active.current?.abort()}>Cancel check</Button>}
              </div>
            </form>
            <section className="legal-controls" aria-labelledby="legal-rag-title">
              <h2 id="legal-rag-title">RAG citation analysis</h2>
              <p>Coming soon.</p>
            </section>
          </div>
          <section className="legal-results" aria-label="Citation results">
            {busy && <LinearProgress aria-label="Citation check in progress" />}
            {error && <Alert severity="error">{error}</Alert>}
            {notice && <Alert severity="info">{notice}</Alert>}
            {!result && !busy && !error && !notice && <div className="results-empty">Your citation results will appear here.</div>}
            {result && <div className="legal-result-container">
              <h2>Results: sample_court_brief.pdf</h2>
              <p className="legal-help">A match confirms only the citation details that were checked. An unverified citation is not necessarily fake.</p>
              {result.unsupportedCitations.length > 0 && <Alert severity="warning">Unsupported citations (not checked): {result.unsupportedCitations.join(', ')}</Alert>}
              {result.occurrences.length === 0 && <Alert severity="info">No supported U.S. Reports citation occurrences were found.</Alert>}
              {result.occurrences.length > 0 && <>
                <p className="legal-help">Select a citation to see its details.</p>
                <div className="legal-result-headings" aria-hidden="true">
                  <span>Case title</span><span>Status</span>
                </div>
              </>}
              {result.occurrences.map(occurrence => <details className={`legal-occurrence${occurrence.status === 'not_found' || occurrence.status === 'unsupported' || occurrence.status === 'unverified' ? ' legal-occurrence-unverified' : ''}`} key={occurrence.id}>
                <summary>
                  <span className="legal-case-title">{occurrence.caseName ?? 'Case name not identified'} — {occurrence.citation}</span>
                  <Chip label={STATUS_LABELS[occurrence.status]} size="small"
                    color={occurrence.status === 'match' ? 'success' : 'error'} />
                  <ExpandMoreIcon className="legal-occurrence-chevron" aria-hidden="true" />
                </summary>
                <div className="legal-occurrence-details">
                  <p className="legal-help">Page {occurrence.page}{occurrence.citedYear ? ` | Cited year ${occurrence.citedYear}` : ''}</p>
                  {occurrence.reason && <p className="legal-text">{occurrence.reason}</p>}
                  {occurrence.status === 'not_found' && occurrence.citation === '573 U.S. 373' && occurrence.caseName === 'Riley v. California' &&
                    <p className="legal-text legal-note"><strong>NOTE:</strong> Volume 573 is missing from <a href="https://www.courtlistener.com/c/us/" target="_blank" rel="noopener noreferrer">CourtListener&apos;s listed U.S. Reports volumes</a> (the list jumps from 572 to 575), which may explain this lookup result.</p>}
                </div>
              </details>)}
            </div>}
          </section>
        </div>
      </section>
      <Dialog open={sampleOpen} onClose={() => setSampleOpen(false)} fullWidth maxWidth="lg" aria-labelledby="legal-sample-title">
        <DialogTitle id="legal-sample-title">Sample brief</DialogTitle>
        <DialogContent className="legal-sample-content">
          <iframe className="legal-sample-pdf" title="Sample court brief" src={appPath('sample_court_brief.pdf')} />
          <p className="legal-help">If the PDF does not appear, <a href={appPath('sample_court_brief.pdf')} target="_blank" rel="noopener noreferrer">open the sample brief</a>.</p>
        </DialogContent>
        <DialogActions><Button onClick={() => setSampleOpen(false)}>Close</Button></DialogActions>
      </Dialog>
    </main>
  )
}

export default LegalPage
