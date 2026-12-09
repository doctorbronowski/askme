import { EMBEDDING_DIMENSIONS, getEmbedding, getEmbeddingModelIdentity, type EmbeddingProvider } from '../server/embeddingService.ts'
import { loadConfig, setConfig } from '../server/config.ts'
import { createRetrievalService, createStaticRetrievalStore, type StoredChunk } from '../server/retrievalService.ts'

const profiles = {
  general: { documents: 200, chunksPerDocument: 80 },
  legal: { documents: 200, chunksPerDocument: 400 },
} as const
const profileName = process.argv[2] ?? 'general'
const profile = profileName === 'general'
  ? profiles.general
  : profileName === 'legal'
    ? profiles.legal
    : undefined
if (!profile) throw new Error('Usage: benchmark-retrieval.ts [general|legal]')

setConfig(loadConfig({
  ...process.env,
  KB_GENERAL_MAX_DOCUMENTS: String(profile.documents),
  KB_GENERAL_MAX_CHUNKS_PER_DOCUMENT: String(profile.chunksPerDocument),
  // Measure the cost of a complete scan; production budgets would otherwise stop it early.
  RAG_SCAN_MAX_BYTES: '2000000000',
  RAG_SCAN_TIME_BUDGET_MS: '600000',
  RAG_INCOMPLETE_POLICY: 'fail',
}))

const model = await getEmbeddingModelIdentity()
const sample = await getEmbedding('A local test document about community gardens.')
const question = await getEmbedding('How is the garden maintained?', 'query')
if (await getEmbeddingModelIdentity() !== model) throw new Error('Model changed during benchmark setup.')
const rows: StoredChunk[] = []
for (let document = 1; document <= profile.documents; document++) {
  for (let index = 0; index < profile.chunksPerDocument; index++) {
    const adjusted = sample.map((value, dimension) => value + ((index + document + dimension) % 13) * 0.000001)
    rows.push({
      chunkId: (document - 1) * profile.chunksPerDocument + index + 1,
      documentId: document,
      chunkIndex: index,
      title: `Sample article ${document}`,
      content: Array.from({ length: 200 }, (_, word) => `w${(word + index + document) % 1000}`).join(' '),
      sourceUrl: null,
      publishedAt: null,
      embedding: JSON.stringify(adjusted),
      embeddingModel: model,
      embeddingDimensions: EMBEDDING_DIMENSIONS,
    })
  }
}
const provider: EmbeddingProvider = {
  async identity() { return model },
  async embed() { return question },
  async batchEmbed(texts) { return texts.map(() => sample) },
}
const retrieval = createRetrievalService({
  store: createStaticRetrievalStore(rows),
  provider,
})
globalThis.gc?.()
const before = process.memoryUsage()
const times: number[] = []
let last: Awaited<ReturnType<typeof retrieval.retrieve>> | undefined
for (let iteration = 0; iteration < 3; iteration++) {
  const start = performance.now()
  last = await retrieval.retrieve('How is the garden maintained?')
  times.push(performance.now() - start)
}
const after = process.memoryUsage()
console.log(JSON.stringify({
  profile: profileName,
  documents: profile.documents,
  chunksPerDocument: profile.chunksPerDocument,
  chunks: rows.length,
  status: last?.status,
  scanned: last?.scanned,
  serializedInputBytes: rows.reduce((sum, row) => sum + Buffer.byteLength(row.content) + Buffer.byteLength(row.embedding), 0),
  retrievalMs: times.map((duration) => Math.round(duration * 100) / 100),
  rowsPerSecond: times.map((duration) => Math.round(rows.length * 1000 / duration)),
  heapBeforeBytes: before.heapUsed,
  heapAfterBytes: after.heapUsed,
  rssBeforeBytes: before.rss,
  rssAfterBytes: after.rss,
  peakRssKiB: process.resourceUsage().maxRSS,
  hostedEmbeddingQuota: 'Not applicable; this harness uses local Ollama embeddings during setup.',
  note: 'In-memory store; excludes MySQL I/O and live query-embedding latency.',
}))
