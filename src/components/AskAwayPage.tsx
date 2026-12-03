import { useEffect, useRef, useState, type FormEvent } from 'react'
import { fetchCapabilities, type Capabilities } from '../api.ts'
import {
  errorMessage,
  requestAnswer,
  type CompareSide,
  type FAQMessage,
  type KnowledgeSource,
} from '../ask/answerApi.ts'
import { CompareCard, KnowledgeSources } from './AnswerCards.tsx'
import ProviderSelector, { type ProviderId } from './ProviderSelector.tsx'
import SiteNav from './SiteNav.tsx'

const MAX_QUESTION_LENGTH = 500
const MAX_CONTEXT_MESSAGES = 10

interface FAQTurn {
  id: string
  question: string
  answer: string
  sources?: KnowledgeSource[]
  comparison?: { without: CompareSide; with: CompareSide }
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

export default AskAwayApp
