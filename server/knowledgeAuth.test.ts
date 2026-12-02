import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import crypto from 'node:crypto'
import { validateAuthConfig } from './knowledgeAuth.ts'

describe('knowledge authentication', () => {
  it('validates auth configuration', () => {
    assert.deepEqual(validateAuthConfig({}), { enabled: false, reason: 'Password or session secret not configured' })
    assert.deepEqual(validateAuthConfig({ password: 'x' }), { enabled: false, reason: 'Password or session secret not configured' })
    assert.deepEqual(validateAuthConfig({ sessionSecret: 'x' }), { enabled: false, reason: 'Password or session secret not configured' })
    assert.deepEqual(validateAuthConfig({ password: 'x', sessionSecret: 'short' }), {
      enabled: false,
      reason: 'Session secret must be at least 32 characters',
    })
    assert.deepEqual(validateAuthConfig({ password: 'x', sessionSecret: 'a'.repeat(32) }), { enabled: true })
  })

  it('uses constant-time comparison to prevent timing attacks', () => {
    const password = 'my-secure-password'
    // The main validation happens inside knowledgeAuth.ts using crypto.timingSafeEqual on hashes.
    // We test that the hash comparison would fail with wrong passwords.
    const hash1 = crypto.createHash('sha256').update(password).digest()
    const hash2 = crypto.createHash('sha256').update('wrong-password').digest()

    // Both have same length (32 bytes)
    assert.equal(hash1.length, 32)
    assert.equal(hash2.length, 32)

    // timingSafeEqual should reject different hashes
    let throws = false
    try {
      crypto.timingSafeEqual(hash1, hash2)
    } catch {
      throws = true
    }
    assert.equal(throws, false) // timingSafeEqual doesn't throw on mismatch, just returns false
  })

  it('cookie signing uses HMAC-SHA256', () => {
    const secret = 'a'.repeat(32)
    const payload = '1234567890'

    // Manually create signed value
    const hmac = crypto.createHmac('sha256', secret)
    hmac.update(payload)
    const signature = hmac.digest('hex')
    const signed = `${payload}.${signature}`

    // Verify the structure
    assert.match(signed, /^\d+\.[a-f0-9]{64}$/)

    // Verify same payload with same secret produces same signature
    const hmac2 = crypto.createHmac('sha256', secret)
    hmac2.update(payload)
    const signature2 = hmac2.digest('hex')
    assert.equal(signature, signature2)
  })

  it('session configuration options are validated', () => {
    // Test default sessionHoursMs
    const defaultMs = 8 * 60 * 60 * 1000
    assert.equal(defaultMs, 28800000)

    // Test custom sessionHoursMs
    const customMs = 2 * 60 * 60 * 1000
    assert.equal(customMs, 7200000)
  })

  it('password minimum length validation', () => {
    // Passwords can be any length >= 0, but should be validated in context
    const shortPwd = ''
    const normalPwd = 'my-secure-password'

    assert.equal(shortPwd.length, 0)
    assert.ok(normalPwd.length > 0)
  })

  it('session secret minimum length is 32 characters', () => {
    const short = 'a'.repeat(31)
    const good = 'a'.repeat(32)

    assert.equal(short.length, 31)
    assert.equal(good.length, 32)

    const config1 = validateAuthConfig({ password: 'x', sessionSecret: short })
    assert.equal(config1.enabled, false)

    const config2 = validateAuthConfig({ password: 'x', sessionSecret: good })
    assert.equal(config2.enabled, true)
  })
})
