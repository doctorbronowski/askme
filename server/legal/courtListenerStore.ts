import type { FieldPacket, RowDataPacket } from 'mysql2'
import { getConfig } from '../config.ts'
import { getKnowledgePool } from '../database.ts'

interface CacheRow extends RowDataPacket {
  normalized_citation: string
  response_json: string
}
interface CountRow extends RowDataPacket {
  minuteCount: number
  hourCount: number
  dayCount: number
  totalCount: number
}
type Connection = {
  query<T extends RowDataPacket[]>(sql: string, values?: (string | number | null)[]): Promise<[T, FieldPacket[]]>
  execute<T extends RowDataPacket[]>(sql: string, values?: (string | number | null)[]): Promise<[T, FieldPacket[]]>
  beginTransaction(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  release(): void
  destroy(): void
}

export interface CourtListenerCacheEntry {
  normalizedCitation: string
  value: unknown
}

export interface CourtListenerUsage {
  minuteCount: number
  hourCount: number
  dayCount: number
  totalCount: number
}

export interface CourtListenerStore {
  getCached(citations: string[]): Promise<Map<string, unknown>>
  setCached(citation: string, value: unknown, expiresAt: Date): Promise<void>
  reserveRequest(): Promise<{ allowed: boolean; usage: CourtListenerUsage }>
  getUsage(): Promise<CourtListenerUsage>
}

type Pool = {
  getConnection(): Promise<Connection>
  execute<T extends RowDataPacket[]>(sql: string, values?: (string | number | null)[]): Promise<[T, FieldPacket[]]>
}

function mapUsage(row?: CountRow): CourtListenerUsage {
  return {
    minuteCount: Number(row?.minuteCount ?? 0),
    hourCount: Number(row?.hourCount ?? 0),
    dayCount: Number(row?.dayCount ?? 0),
    totalCount: Number(row?.totalCount ?? 0),
  }
}

async function usage(connection: Connection): Promise<CourtListenerUsage> {
  const [rows] = await connection.query<CountRow[]>(
    `SELECT
       SUM(requested_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE)) AS minuteCount,
       SUM(requested_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 HOUR)) AS hourCount,
       SUM(requested_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY)) AS dayCount,
       COUNT(*) AS totalCount
     FROM courtlistener_request_log`,
  )
  return mapUsage(rows[0])
}

export function createCourtListenerStore(getPool: () => Pool = getKnowledgePool): CourtListenerStore {
  return {
    async getCached(citations) {
      if (!citations.length) return new Map()
      const placeholders = citations.map(() => '?').join(', ')
      const [rows] = await getPool().execute<CacheRow[]>(
        `SELECT normalized_citation, response_json
         FROM courtlistener_lookup_cache
         WHERE normalized_citation IN (${placeholders}) AND expires_at > UTC_TIMESTAMP()`,
        citations,
      )
      const entries = new Map<string, unknown>()
      for (const row of rows) {
        try {
          entries.set(row.normalized_citation, JSON.parse(row.response_json))
        } catch {
          console.error('CourtListener cache contained invalid JSON.')
        }
      }
      return entries
    },

    async setCached(citation, value, expiresAt) {
      const date = expiresAt.toISOString().slice(0, 19).replace('T', ' ')
      const pool = getPool()
      await pool.execute<RowDataPacket[]>(
        `INSERT INTO courtlistener_lookup_cache (normalized_citation, response_json, fetched_at, expires_at)
         VALUES (?, ?, UTC_TIMESTAMP(), ?)
         ON DUPLICATE KEY UPDATE response_json = VALUES(response_json),
           fetched_at = VALUES(fetched_at), expires_at = VALUES(expires_at)`,
        [citation, JSON.stringify(value), date],
      )
      const [countRows] = await pool.execute<CountRow[]>(
        'SELECT COUNT(*) AS totalCount FROM courtlistener_lookup_cache',
      )
      const excess = Number(countRows[0]?.totalCount ?? 0) - getConfig().courtListener.cacheMaxEntries
      if (excess > 0) {
        await pool.execute<RowDataPacket[]>(
          'DELETE FROM courtlistener_lookup_cache ORDER BY expires_at ASC LIMIT ?',
          [excess],
        )
      }
    },

    async reserveRequest() {
      const connection = await getPool().getConnection()
      let locked = false
      let transaction = false
      let destroyed = false
      let outcome: { allowed: boolean; usage: CourtListenerUsage } | undefined
      let failure: unknown
      try {
        const [lockRows] = await connection.query<Array<RowDataPacket & { acquired: number | null }>>(
          'SELECT GET_LOCK(?, ?) AS acquired',
          ['hypori_courtlistener_budget', getConfig().kb.lockWaitSeconds],
        )
        if (lockRows[0]?.acquired !== 1) throw new Error('Could not acquire the CourtListener request-budget lock.')
        locked = true
        await connection.beginTransaction()
        transaction = true
        await connection.execute<RowDataPacket[]>(
          'DELETE FROM courtlistener_request_log WHERE requested_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY)',
        )
        const current = await usage(connection)
        const limits = getConfig().courtListener
        if (current.minuteCount >= limits.requestsPerMinute ||
          current.hourCount >= limits.requestsPerHour ||
          current.dayCount >= limits.requestsPerDay) {
          await connection.commit()
          transaction = false
          outcome = { allowed: false, usage: current }
        } else {
          await connection.execute<RowDataPacket[]>(
            'INSERT INTO courtlistener_request_log (requested_at) VALUES (UTC_TIMESTAMP())',
          )
          await connection.commit()
          transaction = false
          outcome = {
            allowed: true,
            usage: {
              minuteCount: current.minuteCount + 1,
              hourCount: current.hourCount + 1,
              dayCount: current.dayCount + 1,
              totalCount: current.totalCount + 1,
            },
          }
        }
      } catch (error) {
        failure = error
        if (transaction) {
          try {
            await connection.rollback()
          } catch (rollbackError) {
            connection.destroy()
            destroyed = true
            failure = new AggregateError([error, rollbackError], 'CourtListener quota reservation failed and rollback could not be confirmed.')
          }
        }
      }
      if (locked && !destroyed) {
        try {
          const [lockRows] = await connection.query<Array<RowDataPacket & { acquired: number | null }>>(
            'SELECT RELEASE_LOCK(?) AS acquired',
            ['hypori_courtlistener_budget'],
          )
          if (lockRows[0]?.acquired !== 1) throw new Error('Could not release the CourtListener request-budget lock.')
        } catch (error) {
          connection.destroy()
          destroyed = true
          failure = failure === undefined
            ? new Error('Could not release the CourtListener request-budget lock.', { cause: error })
            : new AggregateError([failure, error], 'CourtListener quota reservation failed and lock release could not be confirmed.')
        }
      }
      if (!destroyed) connection.release()
      if (failure !== undefined) throw failure
      if (!outcome) throw new Error('CourtListener quota reservation did not complete.')
      return outcome
    },

    async getUsage() {
      const connection = await getPool().getConnection()
      try {
        return await usage(connection)
      } finally {
        connection.release()
      }
    },
  }
}
