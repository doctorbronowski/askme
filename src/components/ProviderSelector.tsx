import { useEffect, useId, useRef, useState } from 'react'
import { apiUrl } from '../api.ts'
import type { ProviderId } from '../ask/answerModel.ts'
import './ProviderSelector.css'

export type { ProviderId } from '../ask/answerModel.ts'

interface Provider {
  id: ProviderId
  name: string
  model: string | null
  local: boolean
  configured: boolean
}

const FALLBACK_PROVIDERS: Provider[] = [
  { id: 'ollama', name: 'Ollama', model: null, local: true, configured: true },
  { id: 'groq', name: 'Groq', model: null, local: false, configured: false },
  { id: 'openrouter', name: 'OpenRouter', model: null, local: false, configured: false },
  { id: 'gemini', name: 'Gemini', model: null, local: false, configured: false },
]

const POLICY_URLS: Record<Exclude<ProviderId, 'ollama'>, string> = {
  groq: 'https://groq.com/privacy-policy/',
  openrouter: 'https://openrouter.ai/privacy',
  gemini: 'https://ai.google.dev/gemini-api/terms',
}

function isProvider(value: unknown): value is Provider {
  if (typeof value !== 'object' || value === null) return false
  if (!('id' in value) || !FALLBACK_PROVIDERS.some((provider) => provider.id === value.id)) {
    return false
  }
  return (
    'name' in value &&
    typeof value.name === 'string' &&
    'model' in value &&
    (typeof value.model === 'string' || value.model === null) &&
    'local' in value &&
    value.local === (value.id === 'ollama') &&
    'configured' in value &&
    typeof value.configured === 'boolean'
  )
}

interface ProviderSelectorProps {
  value: ProviderId
  onChange: (provider: ProviderId) => void
  disabled: boolean
  hostedNotice?: string
  onAvailabilityChange?: (available: boolean) => void
}

function ProviderSelector({ value, onChange, disabled, hostedNotice, onAvailabilityChange }: ProviderSelectorProps) {
  const id = useId()
  const [providers, setProviders] = useState<Provider[]>(FALLBACK_PROVIDERS)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const valueRef = useRef(value)
  const onChangeRef = useRef(onChange)
  valueRef.current = value
  onChangeRef.current = onChange

  useEffect(() => {
    const controller = new AbortController()

    async function loadProviders() {
      try {
        const response = await fetch(apiUrl('providers'), { signal: controller.signal })
        if (!response.ok) throw new Error('Provider list unavailable')
        const body: unknown = await response.json()
        if (
          typeof body !== 'object' ||
          body === null ||
          !('providers' in body) ||
          !Array.isArray(body.providers) ||
          body.providers.length === 0 ||
          !body.providers.every(isProvider) ||
          new Set(body.providers.map((provider: Provider) => provider.id)).size !==
            body.providers.length
        ) {
          throw new Error('Invalid provider list')
        }
        setProviders(body.providers)
        const current = body.providers.find((provider: Provider) => provider.id === valueRef.current)
        const fallback = body.providers.find((provider: Provider) => provider.configured)
        if (!current?.configured && fallback) onChangeRef.current(fallback.id)
      } catch {
        if (!controller.signal.aborted) {
          setError('Could not load providers. Only Ollama can be selected; check the app and reload.')
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }

    void loadProviders()
    return () => controller.abort()
  }, [])

  const selected = providers.find((provider) => provider.id === value)

  useEffect(() => {
    onAvailabilityChange?.(!loading && !!selected?.configured)
  }, [loading, selected?.configured, onAvailabilityChange])

  return (
    <div className="provider-selector">
      <label htmlFor={id}>AI provider</label>
      <select
        id={id}
        value={value}
        disabled={disabled || loading}
        onChange={(event) => {
          const provider = providers.find((entry) => entry.id === event.target.value)
          if (provider?.configured) onChange(provider.id)
        }}
        aria-describedby={`${id}-details`}
      >
        {providers.map((provider) => (
          <option key={provider.id} value={provider.id} disabled={!provider.configured}>
            {provider.name} ({provider.local ? 'local' : 'hosted'})
            {!provider.configured ? ' — unavailable' : ''}
          </option>
        ))}
      </select>
      <div id={`${id}-details`} className="provider-details" aria-live="polite">
        {loading ? (
          <p>Loading providers...</p>
        ) : error ? (
          <p role="alert">{error}</p>
        ) : (
          <p>
            {selected?.name} · {selected?.model ?? 'Model not configured'}
          </p>
        )}
        {value !== 'ollama' && (
          <p className="provider-notice">
            {hostedNotice ?? 'Your question and any conversation history will be sent over the internet.'}{' '}
            Free-tier limits apply, and charges may apply if your account or model is not free.{' '}
            <a href={POLICY_URLS[value]} target="_blank" rel="noreferrer">
              Provider privacy and terms
            </a>
          </p>
        )}
      </div>
    </div>
  )
}

export default ProviderSelector
