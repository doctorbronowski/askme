import { useEffect, useRef, useState, type FormEvent } from 'react'
import { apiUrl, fetchCapabilities, type Capabilities } from '../api.ts'
import {
  basePath, initialBaseSlug, isDocument, isDocumentList, isDraftDirty, isRecord, parseBaseList,
  type DocumentDetail, type DocumentList, type DocumentSummary, type KnowledgeBaseInfo,
} from '../knowledge/knowledgeModel.ts'
import { safeSourceUrl } from '../safeSourceUrl.ts'
import SiteNav from './SiteNav.tsx'
import './KnowledgePage.css'

async function knowledgeRequest(path: string, options: RequestInit = {}): Promise<unknown> {
  const response = await fetch(apiUrl(`knowledge${path}`), {
    ...options,
    headers: {
      'X-Hypori-Request': '1',
      ...(options.method && options.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
    },
  })
  if (response.status === 204) return null
  let result: unknown
  try {
    result = await response.json()
  } catch {
    throw new Error('The knowledge service returned an invalid response.')
  }
  if (!response.ok) {
    throw new Error(isRecord(result) && typeof result.error === 'string'
      ? result.error : 'The knowledge request failed. Please try again.')
  }
  return result
}

function message(error: unknown): string {
  return error instanceof TypeError
    ? 'Could not reach the knowledge service. Check that the local app is running.'
    : error instanceof Error ? error.message : 'Something went wrong. Please try again.'
}

function ArticleModal({ article, sourceHref, onClose }: {
  article: DocumentDetail
  sourceHref: string | null | undefined
  onClose: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
  }, [])

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: backdrop click is a pointer convenience; Escape and the Close button cover keyboard users.
    <dialog
      ref={dialogRef}
      className="knowledge-modal"
      aria-labelledby="article-modal-title"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) dialogRef.current?.close()
      }}
    >
      <div className="knowledge-modal-body">
        <div className="knowledge-modal-header">
          <h3 id="article-modal-title">{article.title}</h3>
          <button type="button" className="knowledge-modal-close" onClick={() => dialogRef.current?.close()}>Close</button>
        </div>
        <p className="knowledge-modal-meta">{article.chunkCount} chunks{article.publishedAt ? ` · Published ${article.publishedAt}` : ''}</p>
        {sourceHref && <p className="knowledge-modal-meta"><a href={sourceHref} target="_blank" rel="noopener noreferrer">Open source</a></p>}
        {article.sourceUrl && !sourceHref && <p className="knowledge-modal-meta">Source URL is not a valid HTTP(S) link.</p>}
        <div className="knowledge-article-text">{article.content}</div>
      </div>
    </dialog>
  )
}

function KnowledgePage() {
  const [bases, setBases] = useState<KnowledgeBaseInfo[]>([])
  const [basesLoading, setBasesLoading] = useState(true)
  const [basesError, setBasesError] = useState('')
  // Held in memory only, so every visit opens on the general base.
  const [slug, setSlug] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [sourceUrl, setSourceUrl] = useState('')
  const [publishedAt, setPublishedAt] = useState('')
  const [importUrl, setImportUrl] = useState('')
  const [permission, setPermission] = useState(false)
  const [formBusy, setFormBusy] = useState<'preview' | 'save' | null>(null)
  const [formError, setFormError] = useState('')
  const [notice, setNotice] = useState('')
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [list, setList] = useState<DocumentList | null>(null)
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [actionError, setActionError] = useState('')
  const [selected, setSelected] = useState<DocumentDetail | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [capabilities, setCapabilities] = useState<Capabilities>({ ragAvailable: true, ragUnavailableReason: null })
  const [capabilitiesLoading, setCapabilitiesLoading] = useState(true)
  const [isUnlocked, setIsUnlocked] = useState(false)
  const [unlockPassword, setUnlockPassword] = useState('')
  const [unlockError, setUnlockError] = useState('')
  const [reembedNotice, setReembedNotice] = useState('')
  const [reembedding, setReembedding] = useState(false)

  const base = bases.find((candidate) => candidate.slug === slug) ?? null

  // The base list carries each base's counts and limits, so reload it with every mutation or refresh.
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision triggers a reload.
  useEffect(() => {
    const controller = new AbortController()
    knowledgeRequest('/bases', { signal: controller.signal })
      .then((result) => {
        const parsed = parseBaseList(result)
        setBases(parsed)
        setBasesError('')
        setSlug((current) => current !== null && parsed.some((candidate) => candidate.slug === current) ? current : initialBaseSlug(parsed))
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setBasesError(message(error))
      })
      .finally(() => {
        if (!controller.signal.aborted) setBasesLoading(false)
      })
    return () => controller.abort()
  }, [revision])

  // Reload the current page after a mutation, an explicit refresh, or a base switch.
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision triggers a reload.
  useEffect(() => {
    if (slug === null) return
    const controller = new AbortController()
    setListLoading(true)
    setListError('')
    knowledgeRequest(`${basePath(slug, '/documents')}?page=${page}`, { signal: controller.signal })
      .then((result) => {
        if (!isDocumentList(result) || result.page !== page) throw new Error('The knowledge service returned an invalid article list.')
        setList(result)
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setListError(message(error))
      })
      .finally(() => {
        if (!controller.signal.aborted) setListLoading(false)
      })
    return () => controller.abort()
  }, [slug, page, revision])

  useEffect(() => {
    const controller = new AbortController()
    fetchCapabilities()
      .then((caps) => setCapabilities(caps))
      .catch((error) => {
        console.error('Failed to fetch capabilities:', error)
        setCapabilities({ ragAvailable: false, ragUnavailableReason: 'Could not check RAG availability.' })
      })
      .finally(() => setCapabilitiesLoading(false))
    return () => controller.abort()
  }, [])

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (formBusy || !base?.urlImport) return
    if ((title || content || sourceUrl || publishedAt) &&
      !window.confirm('Replace the current article draft with the imported preview?')) return
    setFormBusy('preview')
    setFormError('')
    setNotice('')
    try {
      const result = await knowledgeRequest(basePath(base.slug, '/import-preview'), {
        method: 'POST',
        body: JSON.stringify({ url: importUrl, permissionConfirmed: permission }),
      })
      if (!isRecord(result) || typeof result.title !== 'string' || typeof result.content !== 'string' ||
        typeof result.sourceUrl !== 'string') throw new Error('The import service returned an invalid preview.')
      setTitle(result.title)
      setContent(result.content)
      setSourceUrl(result.sourceUrl)
      setPublishedAt('')
      setNotice('Review the imported article below. It has not been saved yet.')
    } catch (error) {
      setFormError(message(error))
    } finally {
      setFormBusy(null)
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (formBusy || !base) return
    setFormBusy('save')
    setFormError('')
    setNotice('')
    try {
      const result = await knowledgeRequest(basePath(base.slug, '/documents'), {
        method: 'POST',
        body: JSON.stringify({ title, content, sourceUrl, publishedAt }),
      })
      if (!isRecord(result) || !Number.isSafeInteger(result.id) || Number(result.id) <= 0 ||
        !Number.isSafeInteger(result.chunkCount) || Number(result.chunkCount) <= 0) {
        throw new Error('The save response was invalid. Check the RAG knowledge base before retrying.')
      }
      setTitle('')
      setContent('')
      setSourceUrl('')
      setPublishedAt('')
      setNotice(`Article saved to ${base.name} with ${result.chunkCount} chunks.`)
      setPage(1)
      setRevision((value) => value + 1)
    } catch (error) {
      setFormError(`${message(error)} Check ${base.name} before retrying.`)
    } finally {
      setFormBusy(null)
    }
  }

  async function inspect(id: number) {
    if (actionBusy || !base) return
    setActionBusy(true)
    setActionError('')
    try {
      const result = await knowledgeRequest(basePath(base.slug, `/documents/${id}`))
      if (!isDocument(result) || !isRecord(result) || typeof result.content !== 'string') {
        throw new Error('The knowledge service returned an invalid article.')
      }
      setSelected({ ...result, content: result.content })
    } catch (error) {
      setActionError(message(error))
    } finally {
      setActionBusy(false)
    }
  }

  async function remove(document: DocumentSummary) {
    if (actionBusy || !base || !window.confirm(`Delete "${document.title}" and all its chunks from "${base.name}"? This cannot be undone.`)) return
    setActionBusy(true)
    setActionError('')
    try {
      const result = await knowledgeRequest(basePath(base.slug, `/documents/${document.id}`), { method: 'DELETE', body: '{}' })
      if (result !== null) throw new Error('The deletion response was invalid.')
      setSelected((current) => current?.id === document.id ? null : current)
      if (page > 1 && list?.documents.length === 1) setPage((value) => value - 1)
      // Always reload: the base summary's article count comes from the base list, not the page.
      setRevision((value) => value + 1)
    } catch (error) {
      setActionError(`${message(error)} Refresh ${base.name} before retrying.`)
    } finally {
      setActionBusy(false)
    }
  }

  async function reembedWithProvider(target: 'ollama' | 'gemini') {
    if (actionBusy || !base || !window.confirm(`Re-embed every chunk in "${base.name}" with ${target}? This replaces the stored embeddings for that knowledge base only.`)) return
    setActionBusy(true)
    setReembedding(true)
    setActionError('')
    setReembedNotice('')
    try {
      const result = await knowledgeRequest(basePath(base.slug, '/reembed'), { method: 'POST', body: JSON.stringify({ target }) })
      if (!isRecord(result) || !Number.isSafeInteger(result.chunkCount) || typeof result.newModel !== 'string') {
        throw new Error('The re-embed response was invalid. Check the RAG knowledge base before retrying.')
      }
      setReembedNotice(`Re-embedded ${result.chunkCount} chunks in ${base.name} with ${result.newModel}.`)
    } catch (error) {
      setActionError(message(error))
    } finally {
      setActionBusy(false)
      setReembedding(false)
    }
  }

  const selectedUrl = selected && safeSourceUrl(selected.sourceUrl)
  const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1
  const switching = formBusy !== null || actionBusy

  function switchBase(next: string) {
    if (next === slug || switching) return
    if (isDraftDirty({ title, content, sourceUrl, publishedAt, importUrl }) &&
      !window.confirm('Discard the unsaved article draft and switch knowledge bases?')) return
    // Nothing from the previous base may stay on screen or be submitted to the new one.
    setSlug(next)
    setPage(1)
    setList(null)
    setSelected(null)
    setTitle('')
    setContent('')
    setSourceUrl('')
    setPublishedAt('')
    setImportUrl('')
    setPermission(false)
    setFormError('')
    setNotice('')
    setActionError('')
    setListError('')
    setReembedNotice('')
  }

  async function handleUnlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setUnlockError('')
    try {
      const response = await fetch(apiUrl('knowledge/auth/unlock'), {
        method: 'POST',
        headers: {
          'X-Hypori-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ password: unlockPassword }),
      })
      if (response.ok) {
        setIsUnlocked(true)
        setUnlockPassword('')
      } else {
        const result = await response.json().catch(() => ({}))
        setUnlockError(typeof result.error === 'string' ? result.error : 'Invalid password')
      }
    } catch (_error) {
      setUnlockError('Could not unlock the RAG knowledge base. Check that the app is running.')
    }
  }

  // One selector, rendered in the editing panel once unlocked and in the article container while locked.
  const baseSelector = base && (
    <>
      <label htmlFor="base-select">Choose a knowledge base</label>
      <select
        id="base-select"
        className="knowledge-select"
        value={base.slug}
        disabled={switching}
        aria-describedby="base-summary"
        onChange={(event) => switchBase(event.target.value)}
      >
        {bases.map((candidate) => (
          <option key={candidate.slug} value={candidate.slug}>{candidate.name}</option>
        ))}
      </select>
      <p id="base-summary" className="knowledge-base-summary">
        {base.documentCount.toLocaleString()} of {base.limits.maxDocuments.toLocaleString()} articles
        {' · '}up to {base.limits.maxChunksPerDocument.toLocaleString()} chunks and {base.limits.maxDocumentBytes.toLocaleString()} bytes per article
      </p>
      {base.documentCount >= base.limits.maxDocuments && (
        <p className="knowledge-notice" role="status">This knowledge base is full. Delete an article before adding another.</p>
      )}
    </>
  )

  return (
    <main className="faq-page">
      <SiteNav current="knowledge" />
      <div className="knowledge-content">
        <div className="intro">
          <span className="eyebrow"><span className="eyebrow-dot" aria-hidden="true" />LOCAL KNOWLEDGE</span>
          <h1>RAG knowledge <span>base.</span></h1>
          <p>Browse the knowledge bases and, once unlocked, add, delete or re-embed articles. General feeds Ask Me; Legal feeds the Legal Citation Verifier.</p>
        </div>
        {capabilitiesLoading && (
          <section className="knowledge-panel">
            <p>Checking RAG availability...</p>
          </section>
        )}
        {!capabilitiesLoading && !capabilities.ragAvailable && (
          <section className="knowledge-panel" style={{ borderColor: '#d32f2f', backgroundColor: '#ffebee' }}>
            <h2>RAG Not Available</h2>
            <p style={{ color: '#d32f2f' }}>
              {capabilities.ragUnavailableReason || 'The RAG knowledge base is not available'}
            </p>
          </section>
        )}
        {!capabilitiesLoading && capabilities.ragAvailable && !base && (basesLoading || basesError) && (
          <section className="knowledge-panel" aria-label="Knowledge bases">
            {basesLoading && <p role="status">Loading knowledge bases...</p>}
            {basesError && <p className="knowledge-error" role="alert">{basesError}</p>}
          </section>
        )}
        {!capabilitiesLoading && capabilities.ragAvailable && !isUnlocked && (
          <section className="knowledge-panel" aria-labelledby="unlock-title">
            <h2 id="unlock-title">Unlock editing</h2>
            <p>Anyone can browse and inspect articles in every knowledge base. Enter the admin password to add, delete or re-embed articles.</p>
            {unlockError && <p className="knowledge-error" role="alert">{unlockError}</p>}
            <form onSubmit={handleUnlock}>
              <fieldset>
                <label htmlFor="unlock-password">Admin Password</label>
                <input
                  id="unlock-password"
                  type="password"
                  required
                  value={unlockPassword}
                  onChange={(event) => setUnlockPassword(event.target.value)}
                />
                <button type="submit">Unlock</button>
              </fieldset>
            </form>
          </section>
        )}
        {!capabilitiesLoading && capabilities.ragAvailable && isUnlocked && (
          <section className="knowledge-panel" style={{ backgroundColor: '#e8f5e9' }}>
            <p style={{ color: '#2e7d32' }}>✓ Editing unlocked</p>
            <button type="button" className="knowledge-secondary" onClick={() => {
              void fetch(apiUrl('knowledge/auth/lock'), { method: 'POST' }).catch(() => undefined)
              setIsUnlocked(false)
            }}>Lock</button>
          </section>
        )}
        {isUnlocked && base && (
          <section className="knowledge-panel" aria-labelledby="base-title">
            <h2 id="base-title">Knowledge base</h2>
            <p>The knowledge base you pick here controls where new articles are added and which articles you view, inspect, delete or re-embed below.</p>
            {baseSelector}
          </section>
        )}
        {isUnlocked && base && (
          <>
        {base.urlImport ? (
        <section className="knowledge-panel" aria-labelledby="import-title">
          <h2 id="import-title">Import an article into {base.name}</h2>
          <p>Only import content you have permission to use. Fetching a URL contacts its website. Review the extracted text before saving. JSON is imported as the complete text.</p>
          <form onSubmit={preview}>
            <fieldset disabled={formBusy !== null}>
              <label htmlFor="import-url">Article URL</label>
              <input id="import-url" type="url" maxLength={2048} required value={importUrl} onChange={(event) => {
                setImportUrl(event.target.value)
                setPermission(false)
              }} />
              <label className="knowledge-checkbox">
                <input type="checkbox" required checked={permission} onChange={(event) => setPermission(event.target.checked)} />
                I have permission to import and use this article.
              </label>
              <button type="submit">{formBusy === 'preview' ? 'Fetching preview...' : 'Fetch preview'}</button>
            </fieldset>
          </form>
        </section>
        ) : (
        <section className="knowledge-panel" aria-labelledby="import-title">
          <h2 id="import-title">Import an article into {base.name}</h2>
          <p>Importing from a URL is not available for {base.name}. Paste the text below instead.</p>
        </section>
        )}
        <section className="knowledge-panel" aria-labelledby="article-title">
          <h2 id="article-title">Add an article to {base.name}</h2>
          <p>Paste your own text or edit an imported preview. Articles are limited to {base.limits.maxDocumentBytes.toLocaleString()} UTF-8 bytes.</p>
          {formError && <p className="knowledge-error" role="alert">{formError}</p>}
          {notice && <p className="knowledge-notice" role="status">{notice}</p>}
          <form onSubmit={save}>
            <fieldset disabled={formBusy !== null}>
              <label htmlFor="article-name">Title</label>
              <input id="article-name" required maxLength={255} value={title} onChange={(event) => setTitle(event.target.value)} />
              <label htmlFor="article-content">Article text</label>
              <textarea id="article-content" required rows={12} value={content} onChange={(event) => setContent(event.target.value)} />
              <span className="knowledge-help">{new TextEncoder().encode(content).length.toLocaleString()} / {base.limits.maxDocumentBytes.toLocaleString()} UTF-8 bytes</span>
              <label htmlFor="article-source">Source URL (optional)</label>
              <input id="article-source" type="url" maxLength={2048} value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} />
              <label htmlFor="article-date">Publication date (optional)</label>
              <input id="article-date" type="date" min="1000-01-01" max="9999-12-31" value={publishedAt} onChange={(event) => setPublishedAt(event.target.value)} />
              <button type="submit">{formBusy === 'save' ? 'Saving and embedding...' : 'Save article'}</button>
            </fieldset>
          </form>
        </section>
        </>
        )}
        {capabilities.ragAvailable && base && (
        <section className="knowledge-panel" aria-labelledby="collection-title">
          <h2 id="collection-title">{base.name}</h2>
          {!isUnlocked && baseSelector}
          {listLoading && <p role="status">Loading articles...</p>}
          {listError && <p className="knowledge-error" role="alert">{listError}</p>}
          {actionError && <p className="knowledge-error" role="alert">{actionError}</p>}
          {isUnlocked && reembedNotice && <p className="knowledge-notice" role="status">{reembedNotice}</p>}
          {isUnlocked && (
            <div className="knowledge-actions knowledge-toolbar">
              <button type="button" className="knowledge-secondary" onClick={() => setRevision((value) => value + 1)} disabled={listLoading}>Refresh</button>
              {capabilities.embeddingProvider && (
                <button type="button" className="knowledge-secondary" onClick={() => reembedWithProvider(capabilities.embeddingProvider as 'ollama' | 'gemini')} disabled={actionBusy}>
                  {reembedding ? 'Re-embedding...' : `Re-embed with ${capabilities.embeddingProvider}`}
                </button>
              )}
            </div>
          )}
          {!listLoading && !listError && list && (
            <>
              {list.documents.length === 0 && <p>No articles on this page.</p>}
              <ul className="knowledge-list">
                {list.documents.map((document) => (
                  <li key={document.id}>
                    <div className="knowledge-item-text"><strong>{document.title}</strong><br /><span>{document.chunkCount} chunks{document.publishedAt ? ` · ${document.publishedAt}` : ''}</span></div>
                    <div className="knowledge-actions">
                      <button type="button" className="knowledge-secondary" disabled={actionBusy} onClick={() => inspect(document.id)}>Inspect</button>
                      {isUnlocked && (
                        <button type="button" className="knowledge-danger" disabled={actionBusy} onClick={() => remove(document)}>Delete</button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              <nav className="knowledge-pagination" aria-label="Article pages">
                <button type="button" className="knowledge-secondary" disabled={page <= 1 || actionBusy} onClick={() => setPage((value) => value - 1)}>Previous</button>
                <span>Page {page} of {pages}</span>
                <button type="button" className="knowledge-secondary" disabled={page >= pages || actionBusy} onClick={() => setPage((value) => value + 1)}>Next</button>
              </nav>
            </>
          )}
        </section>
        )}
        {selected && (
          <ArticleModal article={selected} sourceHref={selectedUrl} onClose={() => setSelected(null)} />
        )}
      </div>
    </main>
  )
}

export default KnowledgePage
