import assert from 'node:assert/strict'
import { EMBEDDING_DIMENSIONS, cosineSimilarity, getEmbedding, getEmbeddingModelIdentity, type EmbeddingProvider } from '../server/embeddingService.ts'
import { createRetrievalService, createStaticRetrievalStore, MIN_SIMILARITY } from '../server/retrievalService.ts'

const documents = [
  { id: 'garden', content: 'The community greenhouse waters its tomato plants at dawn on Mondays and Thursdays. Volunteers check the soil before turning on the irrigation.' },
  { id: 'train', content: 'The Lakeside commuter train leaves Oak Station at 8:15 every weekday morning and arrives at River Station twenty minutes later.' },
  { id: 'library', content: 'The Northside library closes on Sundays. Its book repair workshop meets on the first Saturday of each month.' },
  { id: 'bees', content: 'Honeybees communicate the direction of food sources to their hive through a waggle dance. The dance encodes the direction relative to the sun.' },
  { id: 'deploy', content: 'The deployment process builds the application, runs automated tests, and requires a manual approval before publishing a release.' },
]

const cases: Array<{ question: string; expected: string | null }> = [
  { question: 'When are the greenhouse tomatoes watered?', expected: 'garden' },
  { question: 'How do volunteers decide whether the plants need irrigation?', expected: 'garden' },
  { question: 'What time does the commuter train depart Oak Station?', expected: 'train' },
  { question: 'When is the book repair workshop?', expected: 'library' },
  { question: 'How do bees tell their hive where food is?', expected: 'bees' },
  { question: 'What must happen before the application release is published?', expected: 'deploy' },
  { question: 'What is the boiling point of mercury?', expected: null },
  { question: 'Who won the football championship in 1998?', expected: null },
  { question: 'How do I tune the strings of a violin?', expected: null },
  { question: 'What causes a volcanic eruption?', expected: null },
  { question: 'How do you make a chocolate cake?', expected: null },
  { question: 'Which planets have rings?', expected: null },
]

async function main() {
  const identity = await getEmbeddingModelIdentity()
  const vectors = await Promise.all(documents.map((document) => getEmbedding(document.content)))
  assert.equal(await getEmbeddingModelIdentity(), identity, 'Model changed while building the evaluation set.')
  const rows = documents.map((document, index) => ({
    chunkId: index + 1,
    documentId: index + 1,
    chunkIndex: 0,
    title: document.id,
    content: document.content,
    sourceUrl: null,
    publishedAt: null,
    embedding: JSON.stringify(vectors[index]),
    embeddingModel: identity,
    embeddingDimensions: EMBEDDING_DIMENSIONS,
  }))
  let latestQuery: number[] = []
  const provider: EmbeddingProvider = {
    identity: getEmbeddingModelIdentity,
    embed: async (text, kind, options) => {
      const vector = await getEmbedding(text, kind, options)
      if (kind === 'query') latestQuery = vector
      return vector
    },
    batchEmbed: async (texts, kind, options) =>
      Promise.all(texts.map((text) => getEmbedding(text, kind, options))),
  }
  const retrieval = createRetrievalService({
    store: createStaticRetrievalStore(rows),
    provider,
  })
  let correct = 0
  let unrelatedRejected = 0
  for (const test of cases) {
    const result = await retrieval.retrieve(test.question)
    const scores = documents
      .map((document, index) => ({ id: document.id, score: cosineSimilarity(latestQuery, vectors[index]) }))
      .sort((a, b) => b.score - a.score)
    if (test.expected) {
      assert.equal(result.status, 'ok', `Expected a match for: ${test.question}`)
      assert.equal(result.matches[0].title, test.expected, `Wrong top match for: ${test.question}`)
      correct++
    } else {
      assert.equal(result.status, 'no_relevant_sources', `Expected no match for: ${test.question}`)
      unrelatedRejected++
    }
    console.log(JSON.stringify({ expected: test.expected, nearest: scores[0].id, score: Number(scores[0].score.toFixed(4)) }))
  }
  console.log(JSON.stringify({ threshold: MIN_SIMILARITY, correctTopMatches: correct, unrelatedRejected }))
}

await main()
