import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  basePath, initialBaseSlug, isDocumentList, isDraftDirty, parseBaseList, type KnowledgeBaseInfo,
} from '../src/knowledge/knowledgeModel.ts'

const general: KnowledgeBaseInfo = {
  id: 1, slug: 'general', name: 'General', documentCount: 9, urlImport: true,
  limits: { maxDocuments: 200, maxChunksPerDocument: 80, maxDocumentBytes: 100_000 },
}
const legal: KnowledgeBaseInfo = {
  id: 2, slug: 'legal', name: 'Legal', documentCount: 0, urlImport: false,
  limits: { maxDocuments: 200, maxChunksPerDocument: 400, maxDocumentBytes: 1_000_000 },
}

describe('knowledge admin model', () => {
  it('accepts the base list the server returns and rejects malformed or ambiguous lists', () => {
    assert.deepEqual(parseBaseList({ bases: [general, legal] }), [general, legal])
    for (const bad of [
      null, [], {}, { bases: 'general' }, { bases: [{ ...general, urlImport: undefined }] },
      { bases: [{ ...general, slug: 'Bad Slug' }] }, { bases: [{ ...general, name: '  ' }] },
      { bases: [{ ...general, documentCount: -1 }] }, { bases: [{ ...general, limits: { ...general.limits, maxDocuments: 0 } }] },
      { bases: [{ ...general, limits: null }] }, { bases: [general, { ...legal, slug: 'general' }] },
    ]) assert.throws(() => parseBaseList(bad), /invalid knowledge base list/)
    assert.deepEqual(parseBaseList({ bases: [] }), [])
  })

  it('always opens on general, wherever it appears, and never on a remembered choice', () => {
    assert.equal(initialBaseSlug([legal, general]), 'general')
    assert.equal(initialBaseSlug([legal]), 'legal')
    assert.equal(initialBaseSlug([]), null)
  })

  it('builds per-base paths and escapes the slug', () => {
    assert.equal(basePath('legal'), '/bases/legal')
    assert.equal(basePath('legal', '/documents/7'), '/bases/legal/documents/7')
    assert.equal(basePath('a/b?c'), '/bases/a%2Fb%3Fc')
  })

  it('validates document pages including the page-size bound', () => {
    const document = { id: 4, title: 'T', sourceUrl: null, publishedAt: '2024-01-02', chunkCount: 3 }
    assert.ok(isDocumentList({ documents: [document], page: 1, pageSize: 10, total: 1 }))
    assert.ok(!isDocumentList({ documents: [document, document], page: 1, pageSize: 1, total: 2 }))
    assert.ok(!isDocumentList({ documents: [{ ...document, id: 0 }], page: 1, pageSize: 10, total: 1 }))
    assert.ok(!isDocumentList({ documents: [], page: 0, pageSize: 10, total: 0 }))
  })

  it('treats whitespace-only fields as an empty draft', () => {
    const empty = { title: '', content: ' \n', sourceUrl: '', publishedAt: '', importUrl: '' }
    assert.equal(isDraftDirty(empty), false)
    assert.equal(isDraftDirty({ ...empty, importUrl: 'https://example.com' }), true)
    assert.equal(isDraftDirty({ ...empty, content: 'text' }), true)
  })
})
