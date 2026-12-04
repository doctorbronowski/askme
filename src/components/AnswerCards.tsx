import type { CompareSide, KnowledgeSource } from '../ask/answerApi.ts'
import { safeSourceUrl } from '../safeSourceUrl.ts'

export function KnowledgeSources({ sources }: { sources?: KnowledgeSource[] }) {
  if (!sources || sources.length === 0) return null
  return (
    <section className="knowledge-sources" aria-label="Knowledge sources">
      <h3>Sources consulted</h3>
      <ul>
        {sources.map((source) => {
          const url = safeSourceUrl(source.sourceUrl)
          return (
            <li key={`${source.documentId}-${source.chunkId}`}>
              <span className="source-id">[{source.id}]</span>{' '}
              {url ? (
                <a href={url} target="_blank" rel="noopener noreferrer">{source.title}</a>
              ) : source.title}
              {source.publishedAt && <span className="source-date"> · {source.publishedAt}</span>}
              <details>
                <summary>View excerpt{source.truncated ? ' (shortened)' : ''}</summary>
                <p className="source-excerpt">{source.excerpt}</p>
              </details>
            </li>
          )
        })}
      </ul>
      <p>Retrieval is approximate; a listed source may not fully support the answer.</p>
    </section>
  )
}

export function CompareCard({ id, label, side }: { id: string; label: string; side: CompareSide }) {
  const failed = 'error' in side
  return (
    <section
      className={`response-card answer-card${failed ? ' error-card' : ''}`}
      aria-labelledby={id}
    >
      <div className="answer-heading">
        <span className="response-icon" aria-hidden="true">
          {failed ? '!' : '✳'}
        </span>
        <div>
          <span className="answer-label">{label}</span>
          <h2 id={id}>{failed ? 'We hit a snag' : 'Here’s what we found'}</h2>
        </div>
      </div>
      <p className="answer-copy">{failed ? side.error : side.answer}</p>
      {!failed && side.incomplete && (
        <p className="answer-notice" role="note">
          Only part of the knowledge base could be searched before its time or size limit was reached, so relevant sources may be missing.
        </p>
      )}
      {!failed && <KnowledgeSources sources={side.sources} />}
    </section>
  )
}
