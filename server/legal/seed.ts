import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chunkText } from '../chunkingService.ts'
import { getConfig } from '../config.ts'
import { closeKnowledgePool } from '../database.ts'
import { createKnowledgeService, parseHttpUrl, validateDocument } from '../knowledgeService.ts'
import { resolveBase } from '../knowledgeBases.ts'
import { configuredEmbeddingProvider, EMBEDDING_DIMENSIONS, resolveEmbeddingProvider } from '../embeddingService.ts'
import { createLegalStore } from './legalStore.ts'

type OpinionType = 'majority' | 'plurality' | 'concurrence' | 'dissent'

interface RawOpinion {
  opinionType: OpinionType
  sourceLocator?: string | null
  textFile: string
  retrievedAt: string
  sha256: string
}

interface RawCase {
  id: string
  canonicalCitation: string
  citations?: string[]
  aliases?: string[]
  caseName: string
  court: string
  decisionDate: string
  sourceUrl: string
  courtlistenerClusterId?: string | null
  opinions: RawOpinion[]
}

interface RawManifest {
  version: 1
  cases: RawCase[]
}

interface SeedSection {
  title: string
  content: string
  sourceLocator: string | null
  contentSha256: string
  chunks: string[]
}

interface PreparedOpinion {
  opinionType: OpinionType
  retrievedAt: string
  sections: SeedSection[]
}

interface PreparedCase extends Omit<RawCase, 'opinions' | 'aliases' | 'citations' | 'courtlistenerClusterId'> {
  aliases: string[]
  citations: string[]
  courtlistenerClusterId: string | null
  opinions: PreparedOpinion[]
}

export interface LegalSeedPlan {
  cases: PreparedCase[]
  documentCount: number
  chunkCount: number
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/i
const CASE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,99}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim() || Array.from(value.trim()).length > maxLength) {
    throw new Error(`${name} must be a non-empty string of at most ${maxLength} characters.`)
  }
  return value.trim()
}

function validDate(value: unknown, name: string): string {
  const date = requireString(value, name, 32)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`${name} must use YYYY-MM-DD format.`)
  const parsed = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`${name} must be a valid calendar date.`)
  }
  return date
}

export function normalizeUsCitation(value: unknown, name = 'citation'): string {
  const citation = requireString(value, name, 80)
  const match = /^(\d+)\s+U\.?\s*S\.?\s+(\d+)$/i.exec(citation)
  if (!match) throw new Error(`${name} must be a U.S. Reports citation such as "384 U.S. 436".`)
  return `${Number(match[1])} U.S. ${Number(match[2])}`
}

export function normalizeCaseAlias(value: unknown): string {
  const alias = requireString(value, 'case alias', 255)
  const normalized = alias.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
  if (!normalized || Array.from(normalized).length > 190) {
    throw new Error('Normalized case aliases must be between 1 and 190 characters.')
  }
  return normalized
}

function splitByUtf8Bytes(text: string, maxBytes: number): string[] {
  const sections: string[] = []
  let current = ''
  const flush = () => {
    if (current) sections.push(current)
    current = ''
  }
  for (const token of text.match(/\s+|\S+/gu) ?? []) {
    if (Buffer.byteLength(token, 'utf8') <= maxBytes) {
      if (current && Buffer.byteLength(current + token, 'utf8') > maxBytes) flush()
      current += token
      continue
    }
    flush()
    for (const character of token) {
      if (current && Buffer.byteLength(current + character, 'utf8') > maxBytes) flush()
      current += character
    }
  }
  flush()
  return sections
}

function validateManifest(value: unknown): RawManifest {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.cases) || value.cases.length === 0) {
    throw new Error('Legal seed manifest must be version 1 and contain at least one case.')
  }
  const ids = new Set<string>()
  const canonicalCitations = new Set<string>()
  const cases: RawCase[] = value.cases.map((unknownCase, caseIndex) => {
    if (!isRecord(unknownCase)) throw new Error(`cases[${caseIndex}] must be an object.`)
    const id = requireString(unknownCase.id, `cases[${caseIndex}].id`, 100)
    if (!CASE_ID_PATTERN.test(id) || ids.has(id)) throw new Error(`cases[${caseIndex}].id must be unique and URL-safe.`)
    ids.add(id)
    const canonicalCitation = normalizeUsCitation(unknownCase.canonicalCitation, `cases[${caseIndex}].canonicalCitation`)
    if (canonicalCitations.has(canonicalCitation)) throw new Error(`Duplicate canonical citation: ${canonicalCitation}.`)
    canonicalCitations.add(canonicalCitation)
    const citations = unknownCase.citations === undefined
      ? []
      : Array.isArray(unknownCase.citations)
      ? unknownCase.citations.map((citation, index) => normalizeUsCitation(citation, `cases[${caseIndex}].citations[${index}]`))
      : (() => { throw new Error(`cases[${caseIndex}].citations must be an array.`) })()
    const aliases = unknownCase.aliases === undefined
      ? []
      : Array.isArray(unknownCase.aliases)
      ? unknownCase.aliases.map((alias, index) => {
        const source = requireString(alias, `cases[${caseIndex}].aliases[${index}]`, 255)
        const normalized = normalizeCaseAlias(source)
        if (normalized.length > 190) throw new Error(`cases[${caseIndex}].aliases[${index}] exceeds the database key limit after normalization.`)
        return source
      })
      : (() => { throw new Error(`cases[${caseIndex}].aliases must be an array.`) })()
    if (!Array.isArray(unknownCase.opinions) || unknownCase.opinions.length === 0) {
      throw new Error(`cases[${caseIndex}].opinions must contain at least one opinion.`)
    }
    const opinionKeys = new Set<string>()
    const opinions = unknownCase.opinions.map((unknownOpinion, opinionIndex): RawOpinion => {
      if (!isRecord(unknownOpinion)) throw new Error(`cases[${caseIndex}].opinions[${opinionIndex}] must be an object.`)
      const opinionType = unknownOpinion.opinionType
      if (!['majority', 'plurality', 'concurrence', 'dissent'].includes(String(opinionType))) {
        throw new Error(`cases[${caseIndex}].opinions[${opinionIndex}].opinionType is unsupported.`)
      }
      const textFile = requireString(unknownOpinion.textFile, 'opinion textFile', 512)
      if (isAbsolute(textFile) || textFile.split(/[\\/]/).includes('..')) {
        throw new Error(`cases[${caseIndex}].opinions[${opinionIndex}].textFile must stay within the manifest directory.`)
      }
      const sourceLocator = unknownOpinion.sourceLocator === undefined || unknownOpinion.sourceLocator === null
        ? null
        : requireString(unknownOpinion.sourceLocator, 'sourceLocator', 255)
      const retrievedAt = validDate(unknownOpinion.retrievedAt, 'retrievedAt')
      if (typeof unknownOpinion.sha256 !== 'string' || !SHA256_PATTERN.test(unknownOpinion.sha256)) {
        throw new Error(`cases[${caseIndex}].opinions[${opinionIndex}].sha256 must be a 64-character hexadecimal digest.`)
      }
      const opinionKey = JSON.stringify([opinionType, sourceLocator])
      if (opinionKeys.has(opinionKey)) throw new Error(`cases[${caseIndex}] has duplicate opinion type/source locator entries.`)
      opinionKeys.add(opinionKey)
      return {
        opinionType: opinionType as OpinionType,
        sourceLocator,
        textFile,
        retrievedAt,
        sha256: unknownOpinion.sha256.toLowerCase(),
      }
    })
    const courtlistenerClusterId = unknownCase.courtlistenerClusterId ?? null
    if (courtlistenerClusterId !== null &&
      (typeof courtlistenerClusterId !== 'string' || !/^[1-9]\d{0,19}$/.test(courtlistenerClusterId))) {
      throw new Error(`cases[${caseIndex}].courtlistenerClusterId must be a positive decimal string or null.`)
    }
    return {
      id,
      canonicalCitation,
      citations,
      aliases,
      caseName: requireString(unknownCase.caseName, 'caseName', 255),
      court: requireString(unknownCase.court, 'court', 100),
      decisionDate: validDate(unknownCase.decisionDate, 'decisionDate'),
      sourceUrl: parseHttpUrl(requireString(unknownCase.sourceUrl, 'sourceUrl', 2048)).href,
      courtlistenerClusterId,
      opinions,
    }
  })
  return { version: 1, cases }
}

export async function buildLegalSeedPlan(
  manifestValue: unknown,
  manifestDirectory: string,
): Promise<LegalSeedPlan> {
  const config = getConfig()
  const limits = config.kb.limitsFor(config.legalBaseSlug)
  const manifest = validateManifest(manifestValue)
  const casePlans: PreparedCase[] = []
  let documentCount = 0
  let chunkCount = 0

  for (const seedCase of manifest.cases) {
    const opinions: PreparedOpinion[] = []
    for (const opinion of seedCase.opinions) {
      const path = resolve(manifestDirectory, opinion.textFile)
      if (!path.startsWith(`${resolve(manifestDirectory)}${sep}`)) {
        throw new Error(`Opinion text path escapes the manifest directory: ${opinion.textFile}`)
      }
      const source = await readFile(path)
      const actualHash = createHash('sha256').update(source).digest('hex')
      if (actualHash !== opinion.sha256) {
        throw new Error(`SHA-256 mismatch for ${opinion.textFile}: expected ${opinion.sha256}, got ${actualHash}.`)
      }
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(source)
      } catch {
        throw new Error(`Opinion text is not valid UTF-8: ${opinion.textFile}.`)
      }
      if (!text.trim()) throw new Error(`Opinion text is empty: ${opinion.textFile}.`)
      const sections = splitByUtf8Bytes(text, config.legalSeed.sectionBytes)
      const preparedSections: SeedSection[] = []
      for (let index = 0; index < sections.length; index++) {
        const total = sections.length
        const locator = total > 1
          ? [opinion.sourceLocator, `section ${index + 1} of ${total}`].filter(Boolean).join('; ')
          : opinion.sourceLocator ?? null
        const title = total > 1
          ? `${seedCase.caseName} - ${opinion.opinionType} opinion (part ${index + 1} of ${total})`
          : `${seedCase.caseName} - ${opinion.opinionType} opinion`
        const document = validateDocument({ title, content: sections[index], sourceUrl: seedCase.sourceUrl, publishedAt: seedCase.decisionDate }, limits)
        const chunks = chunkText(document.content, config.kb.chunkWords, config.kb.chunkOverlapWords)
        if (chunks.length > limits.maxChunksPerDocument) {
          throw new Error(`${seedCase.canonicalCitation} part ${index + 1} has ${chunks.length} chunks; the legal base limit is ${limits.maxChunksPerDocument}.`)
        }
        if (chunks.some((chunk) => Buffer.byteLength(chunk, 'utf8') > config.kb.maxChunkBytes)) {
          throw new Error(`${seedCase.canonicalCitation} part ${index + 1} contains a chunk over KB_MAX_CHUNK_BYTES.`)
        }
        if (!chunks.length) throw new Error(`${seedCase.canonicalCitation} part ${index + 1} produced no chunks.`)
        preparedSections.push({
          title: document.title,
          content: document.content,
          sourceLocator: locator,
          contentSha256: createHash('sha256').update(document.content, 'utf8').digest('hex'),
          chunks,
        })
        documentCount++
        chunkCount += chunks.length
      }
      opinions.push({ opinionType: opinion.opinionType, retrievedAt: opinion.retrievedAt, sections: preparedSections })
    }
    casePlans.push({
      ...seedCase,
      citations: seedCase.citations ?? [],
      aliases: (seedCase.aliases ?? []).map(normalizeCaseAlias),
      courtlistenerClusterId: seedCase.courtlistenerClusterId ?? null,
      opinions,
    })
  }

  if (documentCount > limits.maxDocuments) {
    throw new Error(`The manifest expands to ${documentCount} documents; the legal base limit is ${limits.maxDocuments}.`)
  }
  return { cases: casePlans, documentCount, chunkCount }
}

export function parseSeedArgs(args: string[]): { dryRun: boolean; forceReembed: boolean } {
  let dryRun = false
  let forceReembed = false
  for (const arg of args) {
    if (arg === '--dry-run' && !dryRun) dryRun = true
    else if (arg === '--force-reembed' && !forceReembed) forceReembed = true
    else throw new Error(`Unknown or duplicate legal seed option: ${arg}`)
  }
  return { dryRun, forceReembed }
}

async function loadPlan(): Promise<LegalSeedPlan> {
  const manifestPath = resolve(process.cwd(), getConfig().legalSeed.manifestPath)
  const manifestDirectory = dirname(manifestPath)
  let value: unknown
  try {
    value = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`Could not read legal seed manifest at ${manifestPath}.`, { cause: error })
  }
  return buildLegalSeedPlan(value, manifestDirectory)
}

async function reembedLegalBase(
  baseId: number,
  store: ReturnType<typeof createLegalStore>,
  provider: ReturnType<typeof resolveEmbeddingProvider>,
  targetIdentity: string,
) {
  const config = getConfig()
  const documentIds = await store.listDocumentIds(baseId)
  for (const documentId of documentIds) {
    const chunks = await store.getDocumentChunks(baseId, documentId)
    if (chunks.length === 0) throw new Error(`Legal document ${documentId} has no chunks; refusing to re-embed an incomplete document.`)
    if (chunks.length > config.kb.limitsFor(config.legalBaseSlug).maxChunksPerDocument) {
      throw new Error(`Legal document ${documentId} exceeds the configured per-document chunk limit.`)
    }
    const deadline = performance.now() + config.kb.embedTotalBudgetMs
    const embeddings: Array<{ id: number; embedding: number[] }> = []
    for (const chunk of chunks) {
      const remaining = deadline - performance.now()
      if (remaining <= 0) throw new Error(`Re-embedding legal document ${documentId} exceeded the configured embedding budget.`)
      embeddings.push({
        id: chunk.id,
        embedding: await provider.embed(chunk.content, 'document', {
          timeoutMs: Math.min(config.kb.embedCallTimeoutMs, remaining),
        }),
      })
    }
    if (await provider.identity() !== targetIdentity) {
      throw new Error('The embedding model changed during legal re-embedding; no changes were saved for the current document.')
    }
    await store.updateDocumentEmbeddings(baseId, documentId, embeddings, targetIdentity)
    console.log(`Re-embedded legal document ${documentId} (${chunks.length} chunks).`)
  }
}

async function runSeed(args: string[]): Promise<void> {
  const { dryRun, forceReembed } = parseSeedArgs(args)
  const plan = await loadPlan()
  if (dryRun) {
    console.log(JSON.stringify({
      mode: 'dry-run',
      forceReembed,
      cases: plan.cases.length,
      documents: plan.documentCount,
      chunks: plan.chunkCount,
      entries: plan.cases.map((seedCase) => ({
        id: seedCase.id,
        canonicalCitation: seedCase.canonicalCitation,
        documents: seedCase.opinions.reduce((sum, opinion) => sum + opinion.sections.length, 0),
        chunks: seedCase.opinions.reduce(
          (sum, opinion) => sum + opinion.sections.reduce((subtotal, section) => subtotal + section.chunks.length, 0),
          0,
        ),
      })),
    }, null, 2))
    return
  }

  try {
    const base = await resolveBase(getConfig().legalBaseSlug)
    const store = createLegalStore()
    const provider = resolveEmbeddingProvider(null, {
      preferredProvider: configuredEmbeddingProvider(),
    })
    const targetIdentity = await provider.identity()
    if (forceReembed) await reembedLegalBase(base.id, store, provider, targetIdentity)
    const identities = await store.getBaseEmbeddingIdentities(base.id)
    if (identities.some((identity) =>
      identity.modelIdentity !== targetIdentity || identity.dimensions !== EMBEDDING_DIMENSIONS)) {
      throw new Error('The legal base uses a different embedding identity. Rerun with --force-reembed before adding seed documents.')
    }
    const knowledge = createKnowledgeService({
      provider,
      resolveBase: async (id) => {
        if (id !== base.id) throw new Error('Legal seed attempted to ingest outside the resolved legal base.')
        return base
      },
    })

    for (const seedCase of plan.cases) {
      const caseId = await store.saveCase({
        canonicalCitation: seedCase.canonicalCitation,
        citations: seedCase.citations,
        aliases: seedCase.aliases,
        caseName: seedCase.caseName,
        court: seedCase.court,
        decisionDate: seedCase.decisionDate,
        sourceUrl: seedCase.sourceUrl,
        courtlistenerClusterId: seedCase.courtlistenerClusterId,
      })
      for (const opinion of seedCase.opinions) {
        for (const section of opinion.sections) {
          const linked = await store.findLinkedDocument(
            caseId,
            opinion.opinionType,
            section.sourceLocator,
            section.contentSha256,
          )
          if (linked !== null) {
            console.log(`Already seeded ${seedCase.canonicalCitation}: ${section.title}.`)
            continue
          }
          const prior = await store.findLinkedOpinion(caseId, opinion.opinionType, section.sourceLocator)
          if (prior && prior.contentSha256 !== section.contentSha256) {
            throw new Error(`${section.title} differs from the seeded source. Review and remove the old linked document before seeding the changed text.`)
          }
          const existingDocument = await store.findExistingDocument(
            base.id,
            section.title,
            seedCase.sourceUrl,
            section.contentSha256,
          )
          const documentId = existingDocument ?? (await knowledge.ingest(base.id, {
            title: section.title,
            content: section.content,
            sourceUrl: seedCase.sourceUrl,
            publishedAt: seedCase.decisionDate,
          })).id
          await store.linkDocument(
            base.id,
            caseId,
            documentId,
            opinion.opinionType,
            section.sourceLocator,
            section.contentSha256,
          )
          console.log(`${existingDocument ? 'Recovered' : 'Seeded'} ${seedCase.canonicalCitation}: ${section.title}.`)
        }
      }
    }

    const invalidLinks = await store.countDocumentsOutsideLegalBase(base.id)
    if (invalidLinks !== 0) throw new Error(`Legal seed audit found ${invalidLinks} linked documents outside the legal base.`)
    if (await provider.identity() !== targetIdentity) {
      throw new Error('The embedding model changed during legal seeding; verify the legal base before retrying.')
    }
    const finalIdentities = await store.getBaseEmbeddingIdentities(base.id)
    if (finalIdentities.some((identity) =>
      identity.modelIdentity !== targetIdentity || identity.dimensions !== EMBEDDING_DIMENSIONS)) {
      throw new Error('The legal base contains inconsistent embedding identities after seeding.')
    }
    console.log(`Legal seed complete: ${plan.cases.length} cases, ${plan.documentCount} source sections, ${plan.chunkCount} chunks.`)
  } finally {
    await closeKnowledgePool()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSeed(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
