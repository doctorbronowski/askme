import { createFAQApp } from './app.ts'
import { OllamaProvider } from './ollamaProvider.ts'
import { createProviders } from './providers.ts'

const port = Number(process.env.API_PORT ?? 3001)
const ollamaBaseUrl = (process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434').replace(/\/$/, '')
const ollamaModel = process.env.OLLAMA_MODEL ?? 'llama3.2'
const ollamaTimeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS ?? 60_000)

const provider = new OllamaProvider(ollamaBaseUrl, ollamaModel, ollamaTimeoutMs)
const app = createFAQApp({
  provider,
  providerName: 'ollama',
  model: ollamaModel,
  providers: createProviders(provider, ollamaModel, process.env),
  async checkHealth() {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 3_000)

    try {
      const response = await fetch(`${ollamaBaseUrl}/api/tags`, {
        signal: controller.signal,
      })
      return response.ok
    } finally {
      clearTimeout(timeout)
    }
  },
})

app.listen(port, '127.0.0.1', () => {
  console.log(`FAQ API listening on http://127.0.0.1:${port}`)
})
