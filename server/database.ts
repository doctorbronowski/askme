import { createPool } from 'mysql2/promise'

export function createKnowledgePool(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.DB_PORT || 3306)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('DB_PORT must be an integer between 1 and 65535.')
  }
  if (!env.DB_USER || !env.DB_PASSWORD) {
    throw new Error('DB_USER and DB_PASSWORD must be configured for the knowledge database.')
  }
  if (env.DB_NAME && env.DB_NAME !== 'hypori_knowledge') {
    throw new Error('DB_NAME must be hypori_knowledge.')
  }
  return createPool({
    host: env.DB_HOST || '127.0.0.1',
    port,
    database: 'hypori_knowledge',
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    waitForConnections: true,
    connectionLimit: 5,
    dateStrings: true,
  })
}
