
const OLLAMA_URL = 'http://localhost:11434';
const EMBEDDING_MODEL = 'nomic-embed-text';

async function getEmbedding(
  text: string,
  type: 'query' | 'document' = 'document'
): Promise<number[]> {
  const prefix = type === 'query'
    ? 'search_query: '
    : 'search_document: ';

  const response = await fetch(
    `${OLLAMA_URL}/api/embed`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: EMBEDDING_MODEL,
        input: prefix + text
      })
    }
  );

  if (!response.ok) {
    throw new Error(
      `Ollama error: ${response.status}`
    );
  }

  const data = await response.json();

  return data.embeddings[0];
}

function cosineSimilarity(
  a: number[],
  b: number[]
): number {
  if (a.length !== b.length) {
    throw new Error('Vector dimensions must match');
  }

  const dotProduct = a.reduce(
    (sum, val, i) => sum + val * b[i], 0
  );

  const magnitudeA = Math.sqrt(
    a.reduce((sum, val) => sum + val * val, 0)
  );

  const magnitudeB = Math.sqrt(
    b.reduce((sum, val) => sum + val * val, 0)
  );

  if (!magnitudeA || !magnitudeB) return 0;

  return dotProduct / (magnitudeA * magnitudeB);
}

async function main() {
  const query = 'How can I store application data?';

  const documents = [
    'React is a library for building user interfaces.',
    'HTML and CSS are used to create web pages.',
    'TypeScript adds static typing to JavaScript.',
    'Dogs need regular exercise and a healthy diet.',
    'The Renaissance began in Italy.',
    'Node.js allows JavaScript to run on a server.',
    'PostgreSQL is a relational database that allows developers to persist, retrieve, and manage application data using SQL.',
    'A bicycle has two wheels.'
  ];

  const queryEmbedding = await getEmbedding(
    query, 'query'
  );

  console.log(`Query: ${query}`);
  console.log(
    `Embedding dimensions: ${queryEmbedding.length}`
  );

  const results = [];

  for (const document of documents) {
    const embedding = await getEmbedding(document);

    const similarity = cosineSimilarity(
      queryEmbedding,
      embedding
    );

    results.push({
      document,
      similarity
    });
  }

  results.sort(
    (a, b) => b.similarity - a.similarity
  );

  console.table(
    results.map(result => ({
      similarity: result.similarity.toFixed(4),
      document: result.document
    }))
  );
}

main().catch(console.error);
