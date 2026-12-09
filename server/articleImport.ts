import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readability } from '@mozilla/readability'
import ipaddr from 'ipaddr.js'
import { JSDOM } from 'jsdom'
import { getConfig } from './config.ts'
import { KnowledgeError, parseHttpUrl } from './knowledgeService.ts'

interface Address {
  address: string
  family: 4 | 6
}
interface ImportResponse {
  status: number
  location?: string
  contentType?: string
  contentEncoding?: string
  body: Buffer
}

function isPublicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false
  const parsed = ipaddr.process(address)
  if (parsed.range() !== 'unicast') return false
  if (parsed.kind() === 'ipv6' && !parsed.match(ipaddr.parse('2000::'), 3)) return false
  return true
}

export async function resolveAddress(
  hostname: string,
  signal: AbortSignal,
  resolveHost: (host: string) => Promise<{ address: string; family: number }[]> =
    (host) => lookup(host, { all: true, verbatim: true }),
): Promise<Address> {
  signal.throwIfAborted()
  const host = hostname.replace(/^\[|\]$/g, '')
  const literalFamily = isIP(host)
  let addresses: Address[]
  if (literalFamily === 4 || literalFamily === 6) {
    addresses = [{ address: host, family: literalFamily }]
  } else {
    const records = await Promise.race([
      resolveHost(host),
      new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new KnowledgeError('Article import timed out.', 504)), { once: true })
      }),
    ])
    addresses = records.map((record) => {
      if ((record.family !== 4 && record.family !== 6) || isIP(record.address) !== record.family) {
        throw new KnowledgeError('Article DNS lookup returned an invalid address.', 502)
      }
      return { address: record.address, family: record.family }
    })
  }
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new KnowledgeError('The article URL must resolve only to public IP addresses.')
  }
  return addresses[0]
}

export function requestPage(url: URL, address: Address, signal: AbortSignal): Promise<ImportResponse> {
  const maxResponseBytes = getConfig().articleImport.maxResponseBytes
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        signal,
        family: address.family,
        lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
        headers: {
          Accept: 'text/html, text/plain;q=0.9, application/json;q=0.9',
          'Accept-Encoding': 'identity',
          'User-Agent': 'HyporiKnowledgeImporter/1.0',
        },
      },
      (response) => {
        const status = response.statusCode ?? 0
        if ([301, 302, 303, 307, 308].includes(status)) {
          resolve({ status, location: response.headers.location, body: Buffer.alloc(0) })
          response.destroy()
          return
        }
        const length = response.headers['content-length']
        if (length && (!/^\d+$/.test(length) || Number(length) > maxResponseBytes)) {
          reject(new KnowledgeError('The article response is too large.', 413))
          response.destroy()
          return
        }
        let size = 0
        const buffers: Buffer[] = []
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxResponseBytes) {
            reject(new KnowledgeError('The article response is too large.', 413))
            response.destroy()
          } else {
            buffers.push(chunk)
          }
        })
        response.on('aborted', () => reject(new KnowledgeError('The article response was incomplete.', 502)))
        response.on('error', reject)
        response.on('end', () => {
          if (!response.complete) {
            reject(new KnowledgeError('The article response was incomplete.', 502))
            return
          }
          resolve({
            status,
            contentType: response.headers['content-type'],
            contentEncoding: response.headers['content-encoding'],
            body: Buffer.concat(buffers),
          })
        })
      },
    )
    request.on('error', reject)
    request.end()
  })
}

export async function importArticle(input: unknown, dependencies: {
  resolve?: typeof resolveAddress
  request?: typeof requestPage
} = {}) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new KnowledgeError('An article URL and permission confirmation are required.')
  }
  const { url: rawUrl, permissionConfirmed } = input as Record<string, unknown>
  if (typeof rawUrl !== 'string' || permissionConfirmed !== true) {
    throw new KnowledgeError('Confirm that you have permission to use the article and provide its URL.')
  }
  let url = parseHttpUrl(rawUrl.trim())
  const importLimits = getConfig().articleImport
  const maxDocumentBytes = getConfig().kb.limitsFor('general').maxDocumentBytes
  const signal = AbortSignal.timeout(importLimits.timeoutMs)
  const resolve = dependencies.resolve ?? resolveAddress
  const request = dependencies.request ?? requestPage
  try {
    for (let redirects = 0; redirects <= importLimits.maxRedirects; redirects++) {
      signal.throwIfAborted()
      const address = await resolve(url.hostname, signal)
      if (!isPublicAddress(address.address)) {
        throw new KnowledgeError('The article URL must resolve only to public IP addresses.')
      }
      const response = await request(url, address, signal)
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (!response.location || redirects === importLimits.maxRedirects) {
          throw new KnowledgeError('The article URL has too many redirects or an invalid redirect.', 502)
        }
        let redirected: URL
        try {
          redirected = new URL(response.location, url)
        } catch {
          throw new KnowledgeError('The article URL returned an invalid redirect.', 502)
        }
        url = parseHttpUrl(redirected.href)
        continue
      }
      if (response.status !== 200) throw new KnowledgeError(`Article fetch failed with HTTP ${response.status}.`, 502)
      if (response.body.length > importLimits.maxResponseBytes) throw new KnowledgeError('The article response is too large.', 413)
      if (response.contentEncoding && response.contentEncoding.toLowerCase() !== 'identity') {
        throw new KnowledgeError('Compressed article responses are not supported.', 415)
      }
      const contentType = response.contentType?.toLowerCase() ?? ''
      const isJson = /^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;|$)/.test(contentType)
      if ((!/^(text\/html|text\/plain)(?:\s*;|$)/.test(contentType) && !isJson) ||
        (/charset\s*=/.test(contentType) && !/charset\s*=\s*"?utf-8"?\s*(?:;|$)/.test(contentType))) {
        throw new KnowledgeError('Only UTF-8 HTML, plain-text, and JSON articles are supported.', 415)
      }
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(response.body)
      } catch {
        throw new KnowledgeError('The article is not valid UTF-8.', 415)
      }
      let title = url.hostname
      let content = text.trim()
      if (contentType.startsWith('text/html')) {
        let tags = 0
        for (let index = text.indexOf('<'); index !== -1; index = text.indexOf('<', index + 1)) {
          if (++tags > importLimits.maxTags) throw new KnowledgeError('The article contains too much markup to process.', 413)
        }
        const dom = new JSDOM(text, { url: url.href })
        try {
          const article = new Readability(dom.window.document, { maxElemsToParse: importLimits.maxTags }).parse()
          if (!article?.textContent?.trim() || !article.title?.trim()) {
            throw new KnowledgeError('Could not extract a readable article. Paste the article text instead.', 422)
          }
          title = article.title.trim()
          content = article.textContent.trim()
        } finally {
          dom.window.close()
        }
      }
      if (!content) throw new KnowledgeError('The article contains no readable text.', 422)
      if (Array.from(title).length > 255 || Buffer.byteLength(content, 'utf8') > maxDocumentBytes) {
        throw new KnowledgeError('The extracted article exceeds the ingestion size limit.', 413)
      }
      if (isJson) {
        try {
          JSON.parse(content)
        } catch {
          throw new KnowledgeError('The article contains invalid JSON.', 422)
        }
      }
      return { title, content, sourceUrl: url.href }
    }
    throw new KnowledgeError('The article URL has too many redirects.', 502)
  } catch (error) {
    if (error instanceof KnowledgeError) throw error
    if (signal.aborted) throw new KnowledgeError('Article import timed out.', 504)
    throw new KnowledgeError('Unable to fetch or extract the article. Check the URL and try again.', 502)
  }
}
