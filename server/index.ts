import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createFAQApp } from './app.ts'
import { timeoutSetting } from './knowledgeTimeouts.ts'
import { OllamaProvider } from './ollamaProvider.ts'
import { createProviders } from './providers.ts'

const production = process.env.NODE_ENV === 'production'
const port = Number(process.env.API_PORT ?? 3001)
const basePath = (process.env.APP_BASE_PATH ?? (production ? '/askme' : '')).replace(/\/$/, '')
const ollamaBaseUrl = (process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434').replace(/\/$/, '')
const ollamaModel = process.env.OLLAMA_MODEL ?? 'llama3.2'
const ollamaTimeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS ?? 60_000)

const knowledgeTimeoutMs = timeoutSetting(process.env.KNOWLEDGE_OLLAMA_TIMEOUT_MS, 60_000, 'KNOWLEDGE_OLLAMA_TIMEOUT_MS')
const requestTimeoutMs = timeoutSetting(process.env.KNOWLEDGE_REQUEST_TIMEOUT_MS, 75_000, 'KNOWLEDGE_REQUEST_TIMEOUT_MS')
const provider = new OllamaProvider(ollamaBaseUrl, ollamaModel, ollamaTimeoutMs, knowledgeTimeoutMs)
// Ollama cannot run on the production host, so only hosted providers are offered there.
const providers = createProviders(provider, ollamaModel, process.env).filter(
  (entry) => !production || !entry.local,
)
// The deploy helper writes the commit to .askme-release; capture it once at startup.
function readRelease(): string | undefined {
  try {
    const value = readFileSync(path.resolve(import.meta.dirname, '../.askme-release'), 'utf8').trim()
    return /^[0-9a-f]{40}$/.test(value) ? value : undefined
  } catch {
    return undefined
  }
}

const app = createFAQApp({
  release: readRelease(),
  provider,
  providerName: production ? 'hosted' : 'ollama',
  model: production ? 'hosted' : ollamaModel,
  providers,
  basePath,
  staticDirectory: production ? path.resolve(import.meta.dirname, '../dist') : undefined,
  trustProxy: production,
  answerRateLimit: production
    ? {
        windowMs: Number(process.env.ANSWER_RATE_WINDOW_MS ?? 60_000),
        limit: Number(process.env.ANSWER_RATE_LIMIT ?? 10),
      }
    : undefined,
  knowledgeRequestTimeoutMs: requestTimeoutMs,
  knowledgeAuth: process.env.KNOWLEDGE_ADMIN_PASSWORD ? {
    password: process.env.KNOWLEDGE_ADMIN_PASSWORD,
    sessionSecret: process.env.KNOWLEDGE_ADMIN_SESSION_SECRET,
    sessionHoursMs: Number(process.env.KNOWLEDGE_ADMIN_SESSION_HOURS ?? 8) * 60 * 60 * 1000,
  } : undefined,
  async checkHealth() {
    if (production) return providers.some((entry) => entry.provider !== null)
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

if (production) {
  // Passenger supplies the port or socket and hooks listen().
  app.listen(process.env.PORT ?? port, () => {
    console.log('FAQ app listening')
  })
} else {
  app.listen(port, '127.0.0.1', () => {
    console.log(`FAQ API listening on http://127.0.0.1:${port}`)
  })
}
