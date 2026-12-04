import crypto from 'node:crypto'
import express, { type Request, type Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import { getConfig } from './config.ts'

declare global {
  namespace Express {
    interface Request {
      knowledgeUnlocked?: boolean
    }
  }
}

export interface KnowledgeAuthOptions {
  password?: string
  sessionSecret?: string
  sessionHoursMs?: number
  trustProxy?: boolean
  basePath?: string
}

const SESSION_COOKIE_NAME = '__knowledge_session'

/**
 * Sign a value with HMAC-SHA256 and return in format "value.signature"
 */
function signValue(value: string, secret: string): string {
  const hmac = crypto.createHmac('sha256', secret)
  hmac.update(value)
  const signature = hmac.digest('hex')
  return `${value}.${signature}`
}

/**
 * Verify a signed value in format "value.signature"
 */
function unsignValue(signed: string, secret: string): string | null {
  const lastDot = signed.lastIndexOf('.')
  if (lastDot === -1) return null

  const value = signed.slice(0, lastDot)
  const providedSignature = signed.slice(lastDot + 1)

  const hmac = crypto.createHmac('sha256', secret)
  hmac.update(value)
  const expectedSignature = hmac.digest('hex')

  // Constant-time comparison
  if (providedSignature.length !== expectedSignature.length) return null

  let matches = true
  for (let i = 0; i < providedSignature.length; i++) {
    if (providedSignature[i] !== expectedSignature[i]) matches = false
  }

  return matches ? value : null
}

export function validateAuthConfig(options: KnowledgeAuthOptions): {
  enabled: boolean
  reason?: string
} {
  if (!options.password || !options.sessionSecret) {
    return { enabled: false, reason: 'Password or session secret not configured' }
  }

  if (options.sessionSecret.length < 32) {
    return { enabled: false, reason: 'Session secret must be at least 32 characters' }
  }

  return { enabled: true }
}

export function createAuthRouter(options: KnowledgeAuthOptions = {}): express.Router {
  const router = express.Router()
  const { password, sessionSecret, sessionHoursMs = getConfig().unlock.sessionHours * 60 * 60 * 1000, trustProxy, basePath = '' } = options

  const config = validateAuthConfig(options)
  if (!config.enabled) {
    // If auth is not configured, still provide endpoints but they return 403
    router.post('/unlock', (_req: Request, res: Response) => {
      res.status(403).json({ error: 'Uploading is disabled on this server.' })
    })
    router.post('/lock', (_req: Request, res: Response) => {
      res.status(403).json({ error: 'Uploading is disabled on this server.' })
    })
    return router
  }

  // Rate limiter for unlock attempts (KNOWLEDGE_UNLOCK_RATE_LIMIT per KNOWLEDGE_UNLOCK_RATE_WINDOW_MS per IP)
  // When trustProxy is enabled via app.set('trust proxy'), express automatically handles X-Forwarded-For via req.ip
  // The express-rate-limit library has strict IPv6 validation for custom keyGenerators, so we let it use the default
  void trustProxy // Suppress unused variable warning (passed through options for consistency)
  const unlockSettings = getConfig().unlock
  const unlockLimiter = rateLimit({
    windowMs: unlockSettings.rateWindowMs,
    limit: unlockSettings.rateLimit,
    skip: (req) => req.method !== 'POST',
    standardHeaders: false,
    store: undefined,
    // When trustProxy is enabled, express automatically handles X-Forwarded-For via req.ip
    // The library validates custom keyGenerators strictly, so we let it use the default
    message: 'Too many unlock attempts. Please try again later.',
  })

  router.use(unlockLimiter)

  router.post('/unlock', express.json({ limit: unlockSettings.bodyLimit }), async (req: Request, res: Response) => {
    if (!password || !sessionSecret) {
      res.status(403).json({ error: 'Uploading is disabled on this server.' })
      return
    }

    if (typeof req.body !== 'object' || req.body === null || typeof req.body.password !== 'string') {
      res.status(400).json({ error: 'Request must include a password.' })
      return
    }

    const { password: providedPassword } = req.body
    if (providedPassword.length === 0 || providedPassword.length > unlockSettings.maxPasswordChars) {
      res.status(401).json({ error: 'Invalid password.' })
      return
    }

    // Constant-time comparison using crypto.timingSafeEqual
    // Both strings must be the same length for timingSafeEqual, so hash them first
    const hashedProvided = crypto.createHash('sha256').update(providedPassword).digest()
    const hashedPassword = crypto.createHash('sha256').update(password).digest()

    let matches = false
    try {
      matches = crypto.timingSafeEqual(hashedProvided, hashedPassword)
    } catch {
      // If lengths don't match, timingSafeEqual throws
      matches = false
    }

    if (!matches) {
      res.status(401).json({ error: 'Invalid password.' })
      return
    }

    // Password correct - set session cookie
    const expiry = Date.now() + sessionHoursMs
    const payload = `${expiry}`
    const signed = signValue(payload, sessionSecret)
    const cookieValue = `s:${signed}`

    const secureCookie = req.protocol === 'https'
    const cookiePath = basePath || '/'
    res.cookie(SESSION_COOKIE_NAME, cookieValue, {
      httpOnly: true,
      sameSite: 'strict',
      secure: secureCookie,
      path: cookiePath,
      expires: new Date(expiry),
    })

    res.json({ success: true })
  })

  router.post('/lock', (req: Request, res: Response) => {
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'strict',
      secure: req.protocol === 'https',
      path: basePath || '/',
    })
    res.json({ success: true })
  })

  return router
}

/**
 * Middleware to check if a request has a valid session cookie.
 * Sets req.knowledgeUnlocked to true if valid, false otherwise.
 */
export function checkKnowledgeSession(options: { sessionSecret?: string } = {}) {
  const { sessionSecret } = options

  return (req: Request, _res: Response, next: express.NextFunction) => {
    req.knowledgeUnlocked = false

    if (!sessionSecret) {
      return next()
    }

    const cookieValue = req.cookies?.[SESSION_COOKIE_NAME]
    if (!cookieValue || typeof cookieValue !== 'string') {
      return next()
    }

    // Signed cookies from our signing function come as 's:value.signature' format
    if (!cookieValue.startsWith('s:')) {
      return next()
    }

    const signed = cookieValue.slice(2)
    const payload = unsignValue(signed, sessionSecret)

    if (payload === null) {
      // Signature verification failed
      return next()
    }

    const expiry = Number.parseInt(payload, 10)
    if (!Number.isSafeInteger(expiry) || expiry <= Date.now()) {
      // Session expired or invalid
      return next()
    }

    req.knowledgeUnlocked = true
    next()
  }
}

/**
 * Middleware to require a valid knowledge session and proper request headers.
 * Returns 401/403 if not properly authenticated.
 */
export function requireKnowledgeAuth() {
  return (req: Request, res: Response, next: express.NextFunction) => {
    if (!req.knowledgeUnlocked) {
      res.status(401).json({ error: 'Knowledge writes are locked. Send password to unlock.' })
      return
    }

    if (req.get('x-hypori-request') !== '1') {
      res.status(403).json({ error: 'Missing required X-Hypori-Request header.' })
      return
    }

    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.is('application/json')) {
      res.status(415).json({ error: 'Content-Type must be application/json.' })
      return
    }

    // Check same-origin via sec-fetch-site header and Origin header
    if (req.get('sec-fetch-site') === 'cross-site') {
      res.status(403).json({ error: 'Cross-site requests are not allowed.' })
      return
    }

    // Also validate Origin header matches Host if present
    const origin = req.get('origin')
    if (origin) {
      try {
        const originUrl = new URL(origin)
        const hostHeader = req.get('host')
        if (!hostHeader || originUrl.host !== hostHeader) {
          res.status(403).json({ error: 'Request origin does not match server host.' })
          return
        }
      } catch {
        res.status(403).json({ error: 'Invalid origin header.' })
        return
      }
    }

    next()
  }
}
