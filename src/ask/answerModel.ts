export type ProviderId = 'ollama' | 'groq' | 'openrouter' | 'gemini'

export interface AnswerLimits {
  maxQuestionChars: number
  maxHistoryMessages: number
  maxHistoryMessageChars: number
}

export interface FAQMessage {
  role: 'user' | 'assistant'
  content: string
}

export function parseAnswerLimits(value: unknown): AnswerLimits {
  if (typeof value !== 'object' || value === null ||
    !('maxQuestionChars' in value) || typeof value.maxQuestionChars !== 'number' || !Number.isSafeInteger(value.maxQuestionChars) || value.maxQuestionChars <= 0 ||
    !('maxHistoryMessages' in value) || typeof value.maxHistoryMessages !== 'number' || !Number.isSafeInteger(value.maxHistoryMessages) || value.maxHistoryMessages < 0 ||
    !('maxHistoryMessageChars' in value) || typeof value.maxHistoryMessageChars !== 'number' || !Number.isSafeInteger(value.maxHistoryMessageChars) || value.maxHistoryMessageChars <= 0) {
    throw new Error('The answer service returned invalid conversation limits.')
  }
  return { maxQuestionChars: value.maxQuestionChars, maxHistoryMessages: value.maxHistoryMessages, maxHistoryMessageChars: value.maxHistoryMessageChars }
}

export function conversationHistory(turns: Array<{ question: string; answer: string }>, limits: AnswerLimits): FAQMessage[] {
  const turnLimit = Math.floor(limits.maxHistoryMessages / 2)
  if (turnLimit === 0) return []
  return turns.filter(turn => turn.question.length <= limits.maxHistoryMessageChars && turn.answer.length <= limits.maxHistoryMessageChars)
    .slice(-turnLimit)
    .flatMap(turn => [{ role: 'user' as const, content: turn.question }, { role: 'assistant' as const, content: turn.answer }])
}

export function errorMessage(error: unknown): string {
  return error instanceof TypeError
    ? 'Could not reach the service. Check that the local app is running and try again.'
    : error instanceof Error ? error.message : 'Something went wrong. Please try again.'
}
