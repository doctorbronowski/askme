export interface FAQMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface FAQAnswerProvider {
  generateAnswer(question: string, history?: FAQMessage[]): Promise<string>
}

export const FAQ_SYSTEM_PROMPT =
  'You answer questions clearly and concisely. If you are unsure, say so. Do not claim to access information that is not available.'
