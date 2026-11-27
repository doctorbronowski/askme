import type { FAQAnswerProvider, FAQMessage } from './faqProvider.ts'

interface OllamaChatResponse {
  message?: {
    content?: string
  }
}

export class OllamaProvider implements FAQAnswerProvider {
  private readonly baseUrl: string
  private readonly model: string
  private readonly timeoutMs: number

  constructor(
    baseUrl: string,
    model: string,
    timeoutMs: number,
  ) {
    this.baseUrl = baseUrl
    this.model = model
    this.timeoutMs = timeoutMs
  }

  async generateAnswer(question: string, history: FAQMessage[] = []): Promise<string> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const response = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          stream: false,
          messages: [
            {
              role: 'system',
              content:
                'You answer questions clearly and concisely. If you are unsure, say so. Do not claim to access information that is not available.',
            },
            ...history.map((message) => ({
              role: message.role,
              content: message.content,
            })),
            {
              role: 'user',
              content: question,
            },
          ],
        }),
        signal: controller.signal,
      })

      if (!response.ok) {
        throw new Error(`Ollama returned HTTP ${response.status}`)
      }

      const body = (await response.json()) as OllamaChatResponse
      const answer = body.message?.content?.trim()

      if (!answer) {
        throw new Error('Ollama returned an empty answer')
      }

      return answer
    } finally {
      clearTimeout(timeout)
    }
  }
}
