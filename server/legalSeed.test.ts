import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { loadConfig, setConfig } from './config.ts'
import { buildLegalSeedPlan, normalizeCaseAlias, normalizeUsCitation, parseSeedArgs } from './legal/seed.ts'

afterEach(() => setConfig(undefined))

function seedManifest(text: string, sha256 = createHash('sha256').update(text).digest('hex')) {
  return {
    version: 1,
    cases: [{
      id: 'case-one',
      canonicalCitation: '384 U.S. 436',
      citations: ['384 U. S. 436'],
      aliases: ['Miranda v. Arizona'],
      caseName: 'Miranda v. Arizona',
      court: 'Supreme Court of the United States',
      decisionDate: '1966-06-13',
      sourceUrl: 'https://example.com/opinion',
      opinions: [{
        opinionType: 'majority',
        textFile: 'opinions/case-one.txt',
        retrievedAt: '2026-12-05',
        sha256,
      }],
    }],
  }
}

describe('legal seed input validation', () => {
  it('normalizes U.S. citations and case aliases', () => {
    assert.equal(normalizeUsCitation(' 00384 U. S. 0436 '), '384 U.S. 436')
    assert.equal(normalizeCaseAlias('Miranda v. Arizona'), 'miranda v arizona')
    assert.throws(() => normalizeUsCitation('384 F.2d 436'), /U\.S\. Reports/)
    assert.throws(() => normalizeCaseAlias('x'.repeat(191)), /190 characters/)
  })

  it('parses only the supported flags and rejects duplicates or unknown options', () => {
    assert.deepEqual(parseSeedArgs(['--dry-run']), { dryRun: true, forceReembed: false })
    assert.deepEqual(parseSeedArgs(['--force-reembed']), { dryRun: false, forceReembed: true })
    assert.throws(() => parseSeedArgs(['--dry-run', '--dry-run']), /duplicate/)
    assert.throws(() => parseSeedArgs(['--force']), /Unknown/)
  })

  it('checks source hashes and splits long opinion text without truncating bytes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'legal-seed-'))
    try {
      const opinionDirectory = join(directory, 'opinions')
      const text = `${'Miranda warned that a suspect has rights. '.repeat(60)}\nEnd of opinion.\n`
      await mkdir(opinionDirectory)
      await writeFile(join(opinionDirectory, 'case-one.txt'), text)
      setConfig(loadConfig({
        LEGAL_SEED_SECTION_BYTES: '1000',
        KB_LEGAL_MAX_DOCUMENT_BYTES: '2000',
      }))
      const plan = await buildLegalSeedPlan(seedManifest(text), directory)
      const sections = plan.cases[0].opinions[0].sections
      assert.ok(sections.length > 1)
      assert.equal(sections.map((section) => section.content).join(''), text)
      assert.ok(sections.every((section) => Buffer.byteLength(section.content, 'utf8') <= 1000))
      assert.ok(sections.every((section) => section.title.includes('(part ')))
      assert.ok(sections.every((section) => section.sourceLocator?.startsWith('section ')))
      assert.equal(plan.documentCount, sections.length)
      assert.equal(plan.chunkCount, sections.reduce((count, section) => count + section.chunks.length, 0))
      await assert.rejects(buildLegalSeedPlan(seedManifest(text, '0'.repeat(64)), directory), /SHA-256 mismatch/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
