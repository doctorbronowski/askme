import { useState } from 'react'
import { apiUrl } from '../api.ts'
import ProviderSelector, { type ProviderId } from './ProviderSelector.tsx'
import SiteNav from './SiteNav.tsx'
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
  const [provider, setProvider] = useState<ProviderId>('ollama')
  const [answerProvider, setAnswerProvider] = useState<ProviderId>('ollama')

  async function askQuestion(question: string) {
    if (isLoading) {
      return
    }

    setSelectedQuestion(question)
    setAnswer('')
    setError('')
    setIsLoading(true)
    setAnswerProvider(provider)

    try {
      const response = await fetch(apiUrl('answer'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ question, provider }),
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
      <SiteNav current="trigger" />
      <section className="trigger-content" aria-label="Trigger">
        <ProviderSelector
          value={provider}
          disabled={isLoading}
          onChange={(nextProvider) => {
            if (nextProvider !== provider) {
              setSelectedQuestion('')
              setAnswer('')
              setError('')
              setProvider(nextProvider)
            }
          }}
        />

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
                    <h2>Asking {answerProvider}...</h2>
                    <p>The model may take a moment to respond.</p>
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
                    <span className="answer-label">ANSWER FROM {answerProvider.toUpperCase()}</span>
                    <p className="trigger-answer-copy">{answer}</p>
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </section>

    </main>
  )
}

export default TriggerPage
