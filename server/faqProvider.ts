export interface FAQMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface FAQAnswerProvider {
  generateAnswer(question: string, history?: FAQMessage[]): Promise<string>
}
