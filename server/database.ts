import { createPool } from 'mysql2/promise'
import { loadConfig } from './config.ts'

// PROD's default sql_mode is non-strict, which silently truncates oversized values. Every pooled
// connection switches to strict mode so a bug can never truncate stored text without an error.
const STRICT_SQL_MODE = 'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'

export function createKnowledgePool(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.DB_PORT || 3306)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('DB_PORT must be an integer between 1 and 65535.')
  }
  if (!env.DB_USER || !env.DB_PASSWORD) {
    throw new Error('DB_USER and DB_PASSWORD must be configured for the knowledge database.')
  }
  if (!env.DB_NAME) {
    throw new Error('DB_NAME must be configured for the knowledge database.')
  }
  const pool = createPool({
    host: env.DB_HOST || '127.0.0.1',
    port,
    database: env.DB_NAME,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    waitForConnections: true,
    connectionLimit: loadConfig(env).db.poolSize,
    charset: 'utf8mb4',
    dateStrings: true,
  })
  // The pool's "connection" event hands over a callback-style connection, not a promise one.
  pool.on('connection', (connection) => {
    (connection as unknown as { query(sql: string, callback: (error: Error | null) => void): void })
      .query(`SET SESSION sql_mode = '${STRICT_SQL_MODE}'`, (error) => {
        if (error) console.error('Could not enable strict SQL mode on a database connection.')
      })
  })
  return pool
}

let shared: ReturnType<typeof createKnowledgePool> | undefined

// One pool for the whole process; request handlers must use this instead of creating pools.
export function getKnowledgePool() {
  shared ??= createKnowledgePool()
  return shared
}

export async function closeKnowledgePool(): Promise<void> {
  const pool = shared
  if (!pool) return
  shared = undefined
  await pool.end()
}
