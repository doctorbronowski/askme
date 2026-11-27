import { useRef, useState, type FormEvent } from 'react'
import ProviderSelector, { type ProviderId } from './components/ProviderSelector.tsx'
import KnowledgePage from './components/KnowledgePage.tsx'
import TriggerPage from './components/TriggerPage.tsx'
import { safeSourceUrl } from './safeSourceUrl.ts'
import './App.css'

const MAX_QUESTION_LENGTH = 500
const MAX_CONTEXT_MESSAGES = 10
const EXAMPLE_QUESTIONS = [
  'What is the difference between weather and climate?',
  'How does a password manager work?',
  'Why is the sky blue?',
]

interface AnswerResponse {
  answer?: unknown
  error?: unknown
  status?: unknown
  sources?: unknown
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

interface FAQTurn {
  id: string
  question: string
  answer: string
  sources?: KnowledgeSource[]
}

function AskAwayApp() {
  const nextTurnId = useRef(0)
  const [question, setQuestion] = useState('')
  const [conversation, setConversation] = useState<FAQTurn[]>([])
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [provider, setProvider] = useState<ProviderId>('ollama')
  const [useKnowledge, setUseKnowledge] = useState(false)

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
        .slice(-MAX_CONTEXT_MESSAGES / 2)
        .flatMap((turn) => [
          { role: 'user', content: turn.question },
          { role: 'assistant', content: turn.answer },
        ])
      const response = await fetch('/api/answer', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(useKnowledge ? { 'X-Hypori-Request': '1' } : {}),
        },
        body: JSON.stringify({ question: trimmedQuestion, history, provider, ...(useKnowledge ? { useKnowledge: true } : {}) }),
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
        throw new Error(
          typeof result.error === 'string'
            ? result.error
            : 'We could not get an answer. Please try again.',
        )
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

      const id = `turn-${nextTurnId.current++}`
      setConversation((currentConversation) => [
        ...currentConversation,
        { id, question: trimmedQuestion, answer, sources },
      ])
      setQuestion('')
    } catch (requestError) {
      setError(
        requestError instanceof TypeError
          ? 'Could not reach the answer service. Check that the local app is running and try again.'
          : requestError instanceof Error
            ? requestError.message
            : 'Something went wrong. Please try again.',
      )
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <main className="faq-page">
      <header className="site-header">
        <a className="brand" href="/" aria-label="Curio home">
          <span className="brand-mark" aria-hidden="true">
            ?
          </span>
          <span>curio</span>
        </a>
        <span className="header-note">A little curiosity goes a long way</span>
      </header>

      <section className="faq-content" aria-labelledby="page-title">
        <div className="intro">
          <span className="eyebrow">
            <span className="eyebrow-dot" aria-hidden="true" />
            YOUR AI QUESTION DESK
          </span>
          <h1 id="page-title">
            Ask away.
            <br />
            <span>We’re all ears.</span>
          </h1>
          <p>
            Big question, small question, question you just thought of in the
            shower. Type it in and let’s figure it out.
          </p>
        </div>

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
              if (nextProvider !== 'ollama') setUseKnowledge(false)
            }}
          />
          <div className="knowledge-option">
            <label htmlFor="use-knowledge">
              <input
                id="use-knowledge"
                type="checkbox"
                checked={useKnowledge}
                disabled={isLoading || provider !== 'ollama'}
                aria-describedby="knowledge-hint"
                onChange={(event) => {
                  if (conversation.length > 0 &&
                    !window.confirm('Changing knowledge mode will clear this conversation. Continue?')) return
                  setConversation([])
                  setError('')
                  setUseKnowledge(event.target.checked)
                }}
              />
              Use my knowledge collection
            </label>
            <p id="knowledge-hint">
              {provider === 'ollama'
                ? 'Optional. Searches your articles with local Ollama; follow-up searches use the current question only.'
                : 'Knowledge answers are available only with local Ollama.'}
            </p>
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
        </form>

        {conversation.length === 0 && !error && !isLoading && (
          <div className="suggestions">
            <p>Need a place to start?</p>
            <div className="suggestion-list">
              {EXAMPLE_QUESTIONS.map((example) => (
                <button
                  className="suggestion"
                  key={example}
                  type="button"
                  onClick={() => setQuestion(example)}
                >
                  {example}
                </button>
              ))}
            </div>
          </div>
        )}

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
            {conversation.map((turn, index) => (
              <div className="conversation-turn" key={turn.id}>
                <div className="user-question">
                  <span className="user-label">YOU ASKED</span>
                  <p>{turn.question}</p>
                </div>
                <section
                  className="response-card answer-card"
                  aria-labelledby={`answer-title-${index}`}
                >
                  <div className="answer-heading">
                    <span className="response-icon" aria-hidden="true">
                      ✳
                    </span>
                    <div>
                      <span className="answer-label">YOUR ANSWER</span>
                      <h2 id={`answer-title-${index}`}>Here’s what we found</h2>
                    </div>
                  </div>
                  <p className="answer-copy">{turn.answer}</p>
                  {turn.sources && turn.sources.length > 0 && (
                    <section className="knowledge-sources" aria-label="Knowledge sources">
                      <h3>Sources consulted</h3>
                      <ul>
                        {turn.sources.map((source) => {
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
                  )}
                  <p className="answer-disclaimer">
                    AI can make mistakes. For important topics, double-check with a trusted
                    source.
                  </p>
                </section>
              </div>
            ))}
          </section>
        )}
      </section>

      <footer className="site-footer">
        <span>Made for the endlessly curious.</span>
        <span className="local-badge">
          <span className="local-dot" aria-hidden="true" />
          App running locally
        </span>
      </footer>
    </main>
  )
}

function Dashboard() {
  return (
    <main className="dashboard-page">
      <header className="dashboard-header">
        <a className="brand" href="/" aria-label="Curio dashboard">
          <span className="brand-mark" aria-hidden="true">
            ?
          </span>
          <span>curio</span>
        </a>
        <span className="header-note">Your local AI playground</span>
      </header>

      <section className="dashboard-content" aria-labelledby="dashboard-title">
        <span className="eyebrow">
          <span className="eyebrow-dot" aria-hidden="true" />
          LOCAL AI PROJECTS
        </span>
        <h1 id="dashboard-title">
          A space for
          <br />
          <span>curious ideas.</span>
        </h1>
        <p className="dashboard-description">
          Small experiments, powered by local or hosted AI.
        </p>

        <section className="project-list" aria-label="Projects">
          <a className="project-card" href="/askaway">
            <span className="project-icon" aria-hidden="true">
              ?
            </span>
            <span className="project-copy">
              <span className="project-status">
                <span className="local-dot" aria-hidden="true" />
                READY TO EXPLORE
              </span>
              <span className="project-title">Ask Away</span>
              <span className="project-description">
                Ask a question, get an answer, and follow the conversation wherever it goes.
              </span>
            </span>
            <span className="project-arrow" aria-hidden="true">
              ↗
            </span>
          </a>
          <a className="project-card" href="/trigger">
            <span className="project-icon trigger-project-icon" aria-hidden="true">
              ↗
            </span>
            <span className="project-copy">
              <span className="project-status">
                <span className="local-dot" aria-hidden="true" />
                READY TO EXPLORE
              </span>
              <span className="project-title">Trigger</span>
              <span className="project-description">
                Choose a button to ask a preset question and get a fresh answer.
              </span>
            </span>
            <span className="project-arrow" aria-hidden="true">
              ↗
            </span>
          </a>
          <a className="project-card" href="/knowledge">
            <span className="project-icon" aria-hidden="true">+</span>
            <span className="project-copy">
              <span className="project-status">
                <span className="local-dot" aria-hidden="true" />
                LOCAL KNOWLEDGE
              </span>
              <span className="project-title">Knowledge Library</span>
              <span className="project-description">
                Add and manage the articles Ask Away can use for grounded answers.
              </span>
            </span>
            <span className="project-arrow" aria-hidden="true">↗</span>
          </a>
        </section>

        <p className="dashboard-footnote">
          More local AI projects can find a home here soon.
        </p>
      </section>

      <footer className="site-footer">
        <span>Made for the endlessly curious.</span>
        <span className="local-badge">
          <span className="local-dot" aria-hidden="true" />
          App running locally
        </span>
      </footer>
    </main>
  )
}

function App() {
  const path = window.location.pathname.replace(/\/+$/, '') || '/'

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
