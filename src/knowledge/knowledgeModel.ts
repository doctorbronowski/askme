// Pure helpers for the knowledge admin page: response types, validators and path builders.
// Kept free of browser and Vite APIs so the server test runner can exercise them.

export interface KnowledgeBaseLimits {
  maxDocuments: number
  maxChunksPerDocument: number
  maxDocumentBytes: number
}

export interface KnowledgeBaseInfo {
  id: number
  slug: string
  name: string
  documentCount: number
  limits: KnowledgeBaseLimits
  // Whether the server accepts importing an article from a URL for this base.
  urlImport: boolean
}

export interface DocumentSummary {
  id: number
  title: string
  sourceUrl: string | null
  publishedAt: string | null
  chunkCount: number
}

export interface DocumentDetail extends DocumentSummary {
  content: string
}

export interface DocumentList {
  documents: DocumentSummary[]
  page: number
  pageSize: number
  total: number
}

export const DEFAULT_BASE_SLUG = 'general'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function isDocument(value: unknown): value is DocumentSummary {
  return isRecord(value) && isPositiveInteger(value.id) &&
    typeof value.title === 'string' && (value.sourceUrl === null || typeof value.sourceUrl === 'string') &&
    (value.publishedAt === null || typeof value.publishedAt === 'string') &&
    typeof value.chunkCount === 'number' && Number.isSafeInteger(value.chunkCount) && value.chunkCount >= 0
}

export function isDocumentList(value: unknown): value is DocumentList {
  return isRecord(value) && Array.isArray(value.documents) && value.documents.every(isDocument) &&
    isPositiveInteger(value.page) && isPositiveInteger(value.pageSize) &&
    typeof value.total === 'number' && Number.isSafeInteger(value.total) && value.total >= 0 &&
    value.documents.length <= Number(value.pageSize)
}

export function isKnowledgeBase(value: unknown): value is KnowledgeBaseInfo {
  if (!isRecord(value) || !isPositiveInteger(value.id) || typeof value.slug !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(value.slug) ||
    typeof value.name !== 'string' || !value.name.trim() || typeof value.urlImport !== 'boolean' ||
    typeof value.documentCount !== 'number' || !Number.isSafeInteger(value.documentCount) || value.documentCount < 0) return false
  const limits = value.limits
  return isRecord(limits) && isPositiveInteger(limits.maxDocuments) &&
    isPositiveInteger(limits.maxChunksPerDocument) && isPositiveInteger(limits.maxDocumentBytes)
}

// Throws when the server's base list is malformed, so the page can show one clear error.
export function parseBaseList(value: unknown): KnowledgeBaseInfo[] {
  if (!isRecord(value) || !Array.isArray(value.bases) || !value.bases.every(isKnowledgeBase)) {
    throw new Error('The knowledge service returned an invalid knowledge base list.')
  }
  const bases = value.bases as KnowledgeBaseInfo[]
  if (new Set(bases.map((base) => base.slug)).size !== bases.length) {
    throw new Error('The knowledge service returned an invalid knowledge base list.')
  }
  return bases
}

// The page always opens on the general base, never on a remembered or URL-supplied selection.
export function initialBaseSlug(bases: KnowledgeBaseInfo[]): string | null {
  return bases.find((base) => base.slug === DEFAULT_BASE_SLUG)?.slug ?? bases[0]?.slug ?? null
}

// Path below /api/knowledge for one base's endpoints.
export function basePath(slug: string, suffix = ''): string {
  return `/bases/${encodeURIComponent(slug)}${suffix}`
}

export function isDraftDirty(draft: { title: string; content: string; sourceUrl: string; publishedAt: string; importUrl: string }): boolean {
  return Object.values(draft).some((field) => field.trim() !== '')
}
