import { useState } from 'react'
import { errorMessage, requestAnswer, type CompareSide } from '../ask/answerApi.ts'
import { CompareCard } from './AnswerCards.tsx'
import ProviderSelector, { type ProviderId } from './ProviderSelector.tsx'
import QuestionDropdown from './QuestionDropdown.tsx'
import SiteNav from './SiteNav.tsx'

const PREBUILT_QUESTIONS = [
  'Who won the super bowl in 2026?',
  "I'm getting error NARCT-4087 in the application. How do I fix it?",
  'How many vacation days does a NotARealCompany Technologies employee receive after seven years of employment?',
  'If a NotARealCompany Technologies sales representative generates $125,000 in monthly sales, including two enterprise customer transactions, what is their total commission?',
  "I'm a software developer who has been employed at NotARealCompany Technologies for eight months. How much reimbursement can I receive for approved AI certifications?",
  "How many days off can I take to attend a family member's memorial service?",
  'Does NotARealCompany Technologies offer a six-month paid sabbatical after ten years of employment?',
  'What is the capital of Albania?',
]

interface ComparisonResult {
  question: string
  without: CompareSide
  with: CompareSide
}

function AskMeRagPage() {
  const [question, setQuestion] = useState('')
  const [provider, setProvider] = useState<ProviderId>('ollama')
  const [result, setResult] = useState<ComparisonResult | null>(null)
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)

  async function handleCompare() {
    if (!question || isLoading) return

    setIsLoading(true)
    setError('')

    const settle = async (useKnowledge: boolean): Promise<CompareSide> => {
      try {
        return await requestAnswer(question, [], provider, useKnowledge)
      } catch (requestError) {
        return { error: errorMessage(requestError) }
      }
    }

    try {
      const [without, withKnowledge] = await Promise.all([settle(false), settle(true)])
      if ('error' in without && 'error' in withKnowledge) {
        setResult(null)
        setError(withKnowledge.error)
        return
      }
      setResult({ question, without, with: withKnowledge })
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <main className="faq-page">
      <SiteNav current="askmerag" />
      <section className="faq-content" aria-label="Ask Me w/RAG">
        <form
          className="question-card"
          onSubmit={(event) => {
            event.preventDefault()
            void handleCompare()
          }}
        >
          <ProviderSelector
            value={provider}
            disabled={isLoading}
            onChange={(nextProvider) => {
              if (result && !window.confirm('Changing providers will clear this result. Continue?')) return
              setResult(null)
              setError('')
              setProvider(nextProvider)
            }}
          />
          <QuestionDropdown
            id="question"
            label="Choose a question"
            placeholder="Select a question..."
            options={PREBUILT_QUESTIONS}
            value={question}
            disabled={isLoading}
            describedBy="question-note"
            onChange={(nextQuestion) => {
              setQuestion(nextQuestion)
              setError('')
            }}
          />
          <p id="question-note" className="question-note">
            {provider === 'ollama'
              ? 'The answer using the RAG knowledge base searches your articles with local Ollama.'
              : 'The answer using the RAG knowledge base searches your articles locally, but the matching excerpts are sent to the selected provider over the internet.'}
          </p>
          <button className="ask-button" type="submit" disabled={isLoading || !question}>
            {isLoading ? (
              <>
                <span className="spinner" aria-hidden="true" />
                Thinking...
              </>
            ) : (
              <>
                Compare with and without RAG knowledge base <span aria-hidden="true">↗</span>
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

          {result && !isLoading && (
            <section className="conversation" aria-label="Result">
              <div className="conversation-turn">
                <div className="user-question">
                  <span className="user-label">YOU ASKED</span>
                  <p>{result.question}</p>
                </div>
                <div className="compare-grid">
                  <CompareCard id="answer-title-without" label="NOT USING RAG KNOWLEDGE BASE" side={result.without} />
                  <CompareCard id="answer-title-with" label="USING RAG KNOWLEDGE BASE" side={result.with} />
                </div>
                <p className="answer-disclaimer compare-note">
                  AI can make mistakes; double-check important topics with a trusted source.
                </p>
              </div>
            </section>
          )}

          {!result && !isLoading && !error && (
            <div className="results-empty">Your answers will appear here.</div>
          )}
        </div>
      </section>
    </main>
  )
}

export default AskMeRagPage
