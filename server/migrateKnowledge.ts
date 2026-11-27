import { createConnection } from 'mysql2/promise'
import { migrateKnowledgeSchema } from './knowledgeSchema.ts'

if (process.env.DB_NAME && process.env.DB_NAME !== 'hypori_knowledge') {
  throw new Error('DB_NAME must be hypori_knowledge.')
}
const port = Number(process.env.DB_PORT || 3306)
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('DB_PORT must be an integer between 1 and 65535.')
}
if (!process.env.DB_ADMIN_USER || !process.env.DB_ADMIN_PASSWORD) {
  throw new Error('DB_ADMIN_USER and DB_ADMIN_PASSWORD must be configured for migrations.')
}

const connection = await createConnection({
  host: process.env.DB_HOST || '127.0.0.1',
  port,
  database: 'hypori_knowledge',
  user: process.env.DB_ADMIN_USER,
  password: process.env.DB_ADMIN_PASSWORD,
})
try {
  await migrateKnowledgeSchema(connection)
  console.log('Knowledge schema migration 001 is ready.')
} finally {
  await connection.end()
}
