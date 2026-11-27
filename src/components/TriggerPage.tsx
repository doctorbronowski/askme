import { useState } from 'react'
import './TriggerPage.css'

const TRIGGER_QUESTIONS = [
  { label: 'Button 1', question: 'what is the capitol of South Dakota' },
  { label: 'Button 2', question: 'what is the capitol of Montana' },
  { label: 'Button 3', question: 'what is the capitol of Mississippi' },
] as const

interface AnswerResponse {
  answer?: unknown
  error?: unknown
}

function TriggerPage() {
  const [selectedQuestion, setSelectedQuestion] = useState('')
  const [answer, setAnswer] = useState('')
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)

  async function askQuestion(question: string) {
    if (isLoading) {
      return
    }

    setSelectedQuestion(question)
    setAnswer('')
    setError('')
    setIsLoading(true)

    try {
      const response = await fetch('/api/answer', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ question }),
      })

      let result: AnswerResponse
      try {
        result = (await response.json()) as AnswerResponse
      } catch {
        throw new Error('The answer service returned an invalid response. Please try again.')
      }

      if (!response.ok) {
        throw new Error(
          typeof result.error === 'string'
            ? result.error
            : 'We could not get an answer. Please try again.',
        )
      }

      if (typeof result.answer !== 'string' || !result.answer.trim()) {
        throw new Error('The answer service returned an empty response. Please try again.')
      }

      setAnswer(result.answer)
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
    <main className="trigger-page">
      <header className="site-header">
        <a className="brand" href="/" aria-label="Curio home">
          <span className="brand-mark" aria-hidden="true">
            ?
          </span>
          <span>curio</span>
        </a>
        <span className="header-note">A little curiosity goes a long way</span>
      </header>

      <section className="trigger-content" aria-labelledby="trigger-title">
        <div className="intro">
          <span className="eyebrow">
            <span className="eyebrow-dot" aria-hidden="true" />
            A ONE-CLICK QUESTION DEMO
          </span>
          <h1 id="trigger-title">
            Press a button.
            <br />
            <span>Get a little wiser.</span>
          </h1>
          <p>Each button asks Ollama a fresh question. Choose one to get started.</p>
        </div>

        <fieldset className="trigger-buttons">
          <legend className="visually-hidden">Preset questions</legend>
          {TRIGGER_QUESTIONS.map(({ label, question }) => (
            <button
              className="trigger-button"
              key={label}
              type="button"
              onClick={() => askQuestion(question)}
              disabled={isLoading}
            >
              {isLoading && selectedQuestion === question ? (
                <>
                  <span className="spinner" aria-hidden="true" />
                  Asking...
                </>
              ) : (
                label
              )}
            </button>
          ))}
        </fieldset>

        <section
          className="trigger-result"
          aria-label="Question and answer"
          aria-live="polite"
          aria-busy={isLoading}
        >
          {!selectedQuestion && (
            <p className="trigger-empty">Your question and answer will appear here.</p>
          )}

          {selectedQuestion && (
            <>
              <div className="trigger-question">
                <span className="user-label">QUESTION</span>
                <p>{selectedQuestion}</p>
              </div>
              {isLoading && (
                <div className="trigger-answer trigger-loading" role="status">
                  <span className="response-icon" aria-hidden="true">
                    ✳
                  </span>
                  <div>
                    <h2>Asking Ollama...</h2>
                    <p>The local model may take a moment to respond.</p>
                  </div>
                </div>
              )}
              {error && (
                <div className="trigger-answer trigger-error" role="alert">
                  <span className="response-icon" aria-hidden="true">
                    !
                  </span>
                  <div>
                    <h2>We hit a snag</h2>
                    <p>{error}</p>
                  </div>
                </div>
              )}
              {answer && (
                <div className="trigger-answer">
                  <span className="response-icon" aria-hidden="true">
                    ✳
                  </span>
                  <div>
                    <span className="answer-label">OLLAMA’S ANSWER</span>
                    <p className="trigger-answer-copy">{answer}</p>
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </section>

      <footer className="site-footer">
        <span>Made for the endlessly curious.</span>
        <span className="local-badge">
          <span className="local-dot" aria-hidden="true" />
          Running locally
        </span>
      </footer>
    </main>
  )
}

export default TriggerPage
