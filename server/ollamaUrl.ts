export function localOllamaUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('Knowledge answers require a valid local Ollama URL.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search || url.hash) {
    throw new Error('Knowledge answers require Ollama on the local loopback interface.')
  }
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
  return url.href.replace(/\/+$/, '')
}
