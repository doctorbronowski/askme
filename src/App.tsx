import { useRef, useState, type FormEvent } from 'react'
import { apiUrl, appPath, currentRoute } from './api.ts'
import ProviderSelector, { type ProviderId } from './components/ProviderSelector.tsx'
import SiteNav from './components/SiteNav.tsx'
import TriggerPage from './components/TriggerPage.tsx'
import './App.css'

const MAX_QUESTION_LENGTH = 500
const MAX_CONTEXT_MESSAGES = 10
interface AnswerResponse {
  answer?: unknown
  error?: unknown
}

interface FAQMessage {
  role: 'user' | 'assistant'
  content: string
}

interface FAQTurn {
  id: string
  question: string
  answer: string
}

function AskAwayApp() {
  const nextTurnId = useRef(0)
  const [question, setQuestion] = useState('')
  const [conversation, setConversation] = useState<FAQTurn[]>([])
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [provider, setProvider] = useState<ProviderId>('ollama')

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
      const response = await fetch(apiUrl('answer'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ question: trimmedQuestion, history, provider }),
      })
      const result = (await response.json()) as AnswerResponse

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

      const id = `turn-${nextTurnId.current++}`
      setConversation((currentConversation) => [
        ...currentConversation,
        { id, question: trimmedQuestion, answer },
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
                    <p className="answer-disclaimer">
                      AI can make mistakes. For important topics, double-check with a trusted
                      source.
                    </p>
                  </section>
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
          <a className="project-card" href={appPath('trigger')}>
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

  return <Dashboard />
}

export default App
