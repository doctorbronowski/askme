import type { RowDataPacket } from 'mysql2'
import { getKnowledgePool } from './database.ts'
import { getConfig, SLUG_PATTERN, type KnowledgeBaseLimits } from './config.ts'

export interface KnowledgeBase {
  id: number
  slug: string
  name: string
  limits: KnowledgeBaseLimits
}

export class BaseResolutionError extends Error {
  status = 404
  constructor() { super('Unknown knowledge base.') }
}

interface BaseRow extends RowDataPacket {
  id: number
  slug: string
  name: string
}

export async function resolveBase(slug: string): Promise<KnowledgeBase> {
  if (!SLUG_PATTERN.test(slug)) throw new BaseResolutionError()
  const [rows] = await getKnowledgePool().execute<BaseRow[]>(
    'SELECT id, slug, name FROM knowledge_bases WHERE slug = ?',
    [slug],
  )
  if (rows.length !== 1) throw new BaseResolutionError()
  return {
    id: Number(rows[0].id),
    slug: rows[0].slug,
    name: rows[0].name,
    limits: getConfig().kb.limitsFor(slug),
  }
}

export async function resolveBaseById(id: number): Promise<KnowledgeBase> {
  if (!Number.isSafeInteger(id) || id <= 0) throw new BaseResolutionError()
  const [rows] = await getKnowledgePool().execute<BaseRow[]>(
    'SELECT id, slug, name FROM knowledge_bases WHERE id = ?',
    [id],
  )
  if (rows.length !== 1) throw new BaseResolutionError()
  return {
    id: Number(rows[0].id),
    slug: rows[0].slug,
    name: rows[0].name,
    limits: getConfig().kb.limitsFor(rows[0].slug),
  }
}
