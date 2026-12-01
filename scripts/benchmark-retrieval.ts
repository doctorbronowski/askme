import { getEmbedding, getEmbeddingModelIdentity } from '../server/embeddingService.ts'
import { MAX_CHUNKS, MAX_DOCUMENTS } from '../server/knowledgeService.ts'
import { createRetrievalService, type StoredChunk } from '../server/retrievalService.ts'

const model = await getEmbeddingModelIdentity()
const sample = await getEmbedding('A local test document about community gardens.')
const question = await getEmbedding('How is the garden maintained?', 'query')
if (await getEmbeddingModelIdentity() !== model) throw new Error('Model changed during benchmark setup.')
const rows: StoredChunk[] = []
for (let document = 1; document <= MAX_DOCUMENTS; document++) {
  for (let index = 0; index < MAX_CHUNKS; index++) {
    const adjusted = sample.map((value, dimension) => value + ((index + document + dimension) % 13) * 0.000001)
    rows.push({
      chunkId: (document - 1) * MAX_CHUNKS + index + 1,
      documentId: document,
      chunkIndex: index,
      title: `Sample article ${document}`,
      content: Array.from({ length: 200 }, (_, word) => `w${(word + index + document) % 1000}`).join(' '),
      sourceUrl: null,
      publishedAt: null,
      embedding: JSON.stringify(adjusted),
      embeddingModel: model,
      embeddingDimensions: 768,
    })
  }
}
const retrieval = createRetrievalService({
  store: { async load() { return rows } },
  embed: async () => question,
  getModelIdentity: async () => model,
})
globalThis.gc?.()
const before = process.memoryUsage()
const times: number[] = []
for (let iteration = 0; iteration < 3; iteration++) {
  const start = performance.now()
  await retrieval.retrieve('How is the garden maintained?')
  times.push(Math.round(performance.now() - start))
}
const after = process.memoryUsage()
console.log(JSON.stringify({
  chunks: rows.length,
  serializedInputBytes: rows.reduce((sum, row) => sum + Buffer.byteLength(row.content) + Buffer.byteLength(row.embedding), 0),
  retrievalMs: times,
  heapBeforeBytes: before.heapUsed,
  heapAfterBytes: after.heapUsed,
  rssBeforeBytes: before.rss,
  rssAfterBytes: after.rss,
  peakRssKiB: process.resourceUsage().maxRSS,
  note: 'In-memory store; excludes MySQL I/O and live query-embedding latency.',
}))
