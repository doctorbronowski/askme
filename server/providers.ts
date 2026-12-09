import { getConfig } from './config.ts'
import type { FAQAnswerProvider } from './faqProvider.ts'
import { HostedProvider } from './hostedProvider.ts'

export type ProviderId = 'ollama' | 'groq' | 'openrouter' | 'gemini'

export interface ProviderEntry {
  id: ProviderId
  name: string
  model: string | null
  local: boolean
  provider: FAQAnswerProvider | null
}

export function createProviders(
  ollama: FAQAnswerProvider,
  ollamaModel: string,
  env: NodeJS.ProcessEnv,
  options: { hostedTimeoutMs?: number } = {},
): ProviderEntry[] {
  const hostedTimeoutMs = options.hostedTimeoutMs ?? getConfig().timeouts.hostedProviderMs
  const entries = [
    {
      id: 'groq',
      name: 'Groq',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      key: env.GROQ_API_KEY?.trim(),
      model: env.GROQ_MODEL?.trim(),
      freeConfirmed: env.GROQ_FREE_TIER_CONFIRMED === 'true',
    },
    {
      id: 'openrouter',
      name: 'OpenRouter',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      key: env.OPENROUTER_API_KEY?.trim(),
      model: env.OPENROUTER_MODEL?.trim(),
      freeConfirmed: true,
    },
    {
      id: 'gemini',
      name: 'Gemini',
      url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      key: env.GEMINI_API_KEY?.trim(),
      model: env.GEMINI_MODEL?.trim(),
      freeConfirmed: env.GEMINI_FREE_TIER_CONFIRMED === 'true',
    },
  ] as const

  return [
    {
      id: 'ollama',
      name: 'Ollama',
      model: ollamaModel,
      local: true,
      provider: ollama,
    },
    ...entries.map(
      ({ id, name, url, key, model, freeConfirmed }): ProviderEntry => {
        const freeModel =
          id !== 'openrouter' ||
          model === 'openrouter/free' ||
          (model !== undefined && /^[a-z0-9][a-z0-9._/-]*:free$/i.test(model))
        return {
          id,
          name,
          model: model || null,
          local: false,
          provider:
            key && model && freeConfirmed && freeModel
              ? new HostedProvider(url, key, model, hostedTimeoutMs)
              : null,
        }
      },
    ),
  ]
}
