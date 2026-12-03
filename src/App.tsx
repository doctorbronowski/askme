import { useEffect, useRef, useState, type FormEvent } from 'react'
import { apiUrl, appPath, currentRoute, fetchCapabilities, type Capabilities } from './api.ts'
import KnowledgePage from './components/KnowledgePage.tsx'
import ProviderSelector, { type ProviderId } from './components/ProviderSelector.tsx'
import SiteNav from './components/SiteNav.tsx'
import TriggerPage from './components/TriggerPage.tsx'
import { safeSourceUrl } from './safeSourceUrl.ts'
import './App.css'

const MAX_QUESTION_LENGTH = 500
const MAX_CONTEXT_MESSAGES = 10
interface AnswerResponse {
  answer?: unknown
  error?: unknown
  status?: unknown
  sources?: unknown
  details?: unknown
  diagnostics?: unknown
}

interface KnowledgeSource {
  id: string
  documentId: number
  chunkId: number
  title: string
  sourceUrl: string | null
  publishedAt: string | null
  excerpt: string
  truncated: boolean
}

function isKnowledgeSource(value: unknown): value is KnowledgeSource {
  if (typeof value !== 'object' || value === null) return false
  const source = value as Record<string, unknown>
  return typeof source.id === 'string' && /^S[1-5]$/.test(source.id) &&
    typeof source.documentId === 'number' && Number.isSafeInteger(source.documentId) && source.documentId > 0 &&
    typeof source.chunkId === 'number' && Number.isSafeInteger(source.chunkId) && source.chunkId > 0 &&
    typeof source.title === 'string' && !!source.title.trim() &&
    (source.sourceUrl === null || typeof source.sourceUrl === 'string') &&
    (source.publishedAt === null || typeof source.publishedAt === 'string') &&
    typeof source.excerpt === 'string' && !!source.excerpt.trim() &&
    typeof source.truncated === 'boolean'
}

interface FAQMessage {
  role: 'user' | 'assistant'
  content: string
}

type CompareSide = { answer: string; sources?: KnowledgeSource[] } | { error: string }

interface FAQTurn {
  id: string
  question: string
  answer: string
  sources?: KnowledgeSource[]
  comparison?: { without: CompareSide; with: CompareSide }
}

function errorMessage(error: unknown): string {
  return error instanceof TypeError
    ? 'Could not reach the answer service. Check that the local app is running and try again.'
    : error instanceof Error
      ? error.message
      : 'Something went wrong. Please try again.'
}

async function requestAnswer(
  question: string,
  history: FAQMessage[],
  provider: ProviderId,
  useKnowledge: boolean,
): Promise<{ answer: string; sources?: KnowledgeSource[] }> {
  const response = await fetch(apiUrl('answer'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(useKnowledge ? { 'X-Hypori-Request': '1' } : {}),
    },
    body: JSON.stringify({ question, history, provider, ...(useKnowledge ? { useKnowledge: true } : {}) }),
  })
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    throw new Error(response.ok
      ? 'The answer service returned an invalid response. Please try again.'
      : `The answer service returned an unexpected response (HTTP ${response.status}). Check that the local app and API are running.`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('The answer service returned an invalid response. Please try again.')
  }
  const result = parsed as AnswerResponse

  if (!response.ok) {
    const errorMsg = typeof result.error === 'string' ? result.error : 'We could not get an answer. Please try again.'
    const details = typeof result.details === 'string' ? `\n\nDetails: ${result.details}` : ''
    const diagnostics = typeof result.diagnostics === 'string' ? `\n\nDiagnostics: ${result.diagnostics}` : ''
    throw new Error(errorMsg + details + diagnostics)
  }

  const answer = result.answer
  if (typeof answer !== 'string' || !answer.trim()) {
    throw new Error('The answer service returned an empty response. Please try again.')
  }

  let sources: KnowledgeSource[] | undefined
  if (useKnowledge) {
    if (!Array.isArray(result.sources) || result.sources.length > 5 ||
      !result.sources.every(isKnowledgeSource) ||
      !['answered', 'insufficient'].includes(String(result.status)) ||
      (result.status === 'answered') !== (result.sources.length > 0)) {
      throw new Error('The knowledge answer service returned an invalid response. Please try again.')
    }
    sources = result.sources
  }
  return { answer, sources }
}

function KnowledgeSources({ sources }: { sources?: KnowledgeSource[] }) {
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

function CompareCard({ id, label, side }: { id: string; label: string; side: CompareSide }) {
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
      {!failed && <KnowledgeSources sources={side.sources} />}
    </section>
  )
}

function AskAwayApp() {
  const nextTurnId = useRef(0)
  const [question, setQuestion] = useState('')
  const [conversation, setConversation] = useState<FAQTurn[]>([])
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [provider, setProvider] = useState<ProviderId>('ollama')
  const [useKnowledge, setUseKnowledge] = useState(false)
  const [capabilities, setCapabilities] = useState<Capabilities>({ ragAvailable: true, ragUnavailableReason: null })
  const [capabilitiesLoading, setCapabilitiesLoading] = useState(true)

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

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmedQuestion = question.trim()

    if (!trimmedQuestion || isLoading) {
      return
    }

    setIsLoading(true)
    setError('')

    try {
      const history: FAQMessage[] = conversation
        .filter((turn) => !turn.comparison)
        .slice(-MAX_CONTEXT_MESSAGES / 2)
        .flatMap((turn) => [
          { role: 'user', content: turn.question },
          { role: 'assistant', content: turn.answer },
        ])
      const { answer, sources } = await requestAnswer(trimmedQuestion, history, provider, useKnowledge)

      const id = `turn-${nextTurnId.current++}`
      setConversation((currentConversation) => [
        ...currentConversation,
        { id, question: trimmedQuestion, answer, sources },
      ])
      setQuestion('')
    } catch (requestError) {
      setError(errorMessage(requestError))
    } finally {
      setIsLoading(false)
    }
  }

  async function handleCompare() {
    const trimmedQuestion = question.trim()
    if (!trimmedQuestion || isLoading) {
      return
    }

    setIsLoading(true)
    setError('')

    const settle = async (knowledge: boolean): Promise<CompareSide> => {
      try {
        return await requestAnswer(trimmedQuestion, [], provider, knowledge)
      } catch (requestError) {
        return { error: errorMessage(requestError) }
      }
    }

    try {
      const [without, withKnowledge] = await Promise.all([settle(false), settle(true)])
      if ('error' in without && 'error' in withKnowledge) {
        setError(withKnowledge.error)
        return
      }
      const id = `turn-${nextTurnId.current++}`
      setConversation((currentConversation) => [
        ...currentConversation,
        { id, question: trimmedQuestion, answer: '', comparison: { without, with: withKnowledge } },
      ])
      setQuestion('')
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <main className="faq-page">
      <SiteNav current="ask" />
      <section className="faq-content" aria-label="Ask Me">
        <form className="question-card" onSubmit={handleSubmit}>
          <ProviderSelector
            value={provider}
            disabled={isLoading}
            onChange={(nextProvider) => {
              if (
                conversation.length > 0 &&
                !window.confirm('Changing providers will clear this conversation. Continue?')
              ) {
                return
              }
              setConversation([])
              setError('')
              setProvider(nextProvider)
            }}
          />
          <div className="knowledge-option">
            <label htmlFor="use-knowledge">
              <input
                id="use-knowledge"
                type="checkbox"
                checked={useKnowledge && capabilities.ragAvailable}
                disabled={isLoading || !capabilities.ragAvailable || capabilitiesLoading}
                aria-describedby="knowledge-hint"
                onChange={(event) => {
                  if (conversation.length > 0 &&
                    !window.confirm('Changing knowledge mode will clear this conversation. Continue?')) return
                  setConversation([])
                  setError('')
                  setUseKnowledge(event.target.checked)
                }}
              />
              Use my RAG knowledge library
            </label>
            {capabilitiesLoading ? (
              <p id="knowledge-hint">Checking RAG availability...</p>
            ) : !capabilities.ragAvailable ? (
              <p id="knowledge-hint" style={{ color: '#d32f2f' }}>
                {capabilities.ragUnavailableReason || 'RAG is not available'}
              </p>
            ) : (
              <p id="knowledge-hint">
                {provider === 'ollama'
                  ? 'Optional. Searches your articles with local Ollama; follow-up searches use the current question only.'
                  : 'Optional. Your articles are searched locally, but the matching excerpts are sent to the selected provider over the internet. Follow-up searches use the current question only.'}
              </p>
            )}
          </div>
          <label htmlFor="question">
            {conversation.length > 0 ? 'What would you like to ask next?' : 'What’s on your mind?'}
          </label>
          <textarea
            id="question"
            name="question"
            value={question}
            onChange={(event) => {
              setQuestion(event.target.value)
              setError('')
            }}
            placeholder={
              conversation.length > 0 ? 'Ask a follow-up...' : 'Ask us anything...'
            }
            maxLength={MAX_QUESTION_LENGTH}
            rows={4}
            required
            aria-describedby="question-hint question-count"
            disabled={isLoading}
          />
          <div className="form-footer">
            <span id="question-hint">Be curious. Keep it kind.</span>
            <span id="question-count" aria-live="polite">
              {question.length}/{MAX_QUESTION_LENGTH}
            </span>
          </div>
          <button
            className="ask-button"
            type="submit"
            disabled={isLoading || !question.trim()}
          >
            {isLoading ? (
              <>
                <span className="spinner" aria-hidden="true" />
                Thinking...
              </>
            ) : (
              <>
                {conversation.length > 0 ? 'Ask a follow-up' : 'Get an answer'}{' '}
                <span aria-hidden="true">↗</span>
              </>
            )}
          </button>
          <button
            className="compare-button"
            type="button"
            onClick={handleCompare}
            disabled={isLoading || !question.trim()}
          >
            Compare with and without knowledge
          </button>
        </form>

        <div className="results-column">
          {isLoading && (
            <div className="response-card loading-card" role="status" aria-live="polite">
              <span className="response-icon" aria-hidden="true">
                ✳
              </span>
              <div>
                <h2>Putting a thought together...</h2>
                <p>This can take a little while while the model responds.</p>
              </div>
            </div>
          )}

          {error && (
            <div className="response-card error-card" role="alert">
              <span className="response-icon" aria-hidden="true">
                !
              </span>
              <div>
                <h2>We hit a snag</h2>
                <p>{error}</p>
              </div>
            </div>
          )}

          {conversation.length > 0 && (
            <section className="conversation" aria-label="Conversation">
              <div className="conversation-header">
                <span>
                  Conversation <span className="turn-count">{conversation.length}</span>
                </span>
                <button
                  className="clear-button"
                  type="button"
                  onClick={() => {
                    setConversation([])
                    setQuestion('')
                    setError('')
                  }}
                  disabled={isLoading}
                >
                  Clear conversation
                </button>
              </div>
              {[...conversation].reverse().map((turn) => (
                <div className="conversation-turn" key={turn.id}>
                  <div className="user-question">
                    <span className="user-label">YOU ASKED</span>
                    <p>{turn.question}</p>
                  </div>
                  {turn.comparison ? (
                    <>
                      <div className="compare-grid">
                        <CompareCard
                          id={`answer-title-${turn.id}-without`}
                          label="WITHOUT KNOWLEDGE"
                          side={turn.comparison.without}
                        />
                        <CompareCard
                          id={`answer-title-${turn.id}-with`}
                          label="WITH KNOWLEDGE"
                          side={turn.comparison.with}
                        />
                      </div>
                      <p className="answer-disclaimer compare-note">
                        Comparison turns are not used as context for follow-up questions. AI can make
                        mistakes; double-check important topics with a trusted source.
                      </p>
                    </>
                  ) : (
                    <section
                      className="response-card answer-card"
                      aria-labelledby={`answer-title-${turn.id}`}
                    >
                      <div className="answer-heading">
                        <span className="response-icon" aria-hidden="true">
                          ✳
                        </span>
                        <div>
                          <span className="answer-label">YOUR ANSWER</span>
                          <h2 id={`answer-title-${turn.id}`}>Here’s what we found</h2>
                        </div>
                      </div>
                      <p className="answer-copy">{turn.answer}</p>
                      <KnowledgeSources sources={turn.sources} />
                      <p className="answer-disclaimer">
                        AI can make mistakes. For important topics, double-check with a trusted
                        source.
                      </p>
                    </section>
                  )}
                </div>
              ))}
            </section>
          )}
          {conversation.length === 0 && !isLoading && !error && (
            <div className="results-empty">Your answers will appear here.</div>
          )}
        </div>
      </section>

    </main>
  )
}

function Dashboard() {
  return (
    <main className="dashboard-page">
      <SiteNav current="home" />
      <section className="dashboard-content" aria-label="Projects">
        <section className="project-list" aria-label="Projects">
          <a className="project-card" href={appPath('askaway')}>
            <span className="project-icon" aria-hidden="true">
              ?
            </span>
            <span className="project-copy">
              <span className="project-status">
                <span className="local-dot" aria-hidden="true" />
                READY TO EXPLORE
              </span>
              <span className="project-title">Ask A Question Demo</span>
              <span className="project-description">
                Ask a question, get an answer, and follow the conversation wherever it goes.
              </span>
            </span>
            <span className="project-arrow" aria-hidden="true">
              ↗
            </span>
          </a>
          {import.meta.env.DEV && (
          <a className="project-card" href={appPath('trigger')}>
            <span className="project-icon trigger-project-icon" aria-hidden="true">
              ↗
            </span>
            <span className="project-copy">
              <span className="project-status">
                <span className="local-dot" aria-hidden="true" />
                READY TO EXPLORE
              </span>
              <span className="project-title">Auto Input Demo</span>
              <span className="project-description">
                Choose a button to ask a preset question and get a fresh answer.
              </span>
            </span>
            <span className="project-arrow" aria-hidden="true">
              ↗
            </span>
          </a>
          )}
          <a className="project-card" href={appPath('knowledge')}>
            <span className="project-icon" aria-hidden="true">+</span>
            <span className="project-copy">
              <span className="project-status">
                <span className="local-dot" aria-hidden="true" />
                LOCAL KNOWLEDGE
              </span>
              <span className="project-title">Rag Knowledge Library</span>
              <span className="project-description">
                Add and manage the articles Ask Me can use for grounded answers.
              </span>
            </span>
            <span className="project-arrow" aria-hidden="true">↗</span>
          </a>
        </section>

      </section>
    </main>
  )
}

function App() {
  const path = currentRoute()

  if (path === '/askaway') {
    return <AskAwayApp />
  }

  if (path === '/trigger') {
    return <TriggerPage />
  }

  if (path === '/knowledge') {
    return <KnowledgePage />
  }

  return <Dashboard />
}

export default App
