import type { FastifyReply, preHandlerAsyncHookHandler } from 'fastify'
import type { TokensRepo } from '../storage/tokens.repo.js'
import { hashToken } from './crypto.js'

const WWW_AUTHENTICATE = 'Bearer realm="company-rules"'
const WWW_AUTHENTICATE_INSUFFICIENT_SCOPE =
  'Bearer realm="company-rules", error="insufficient_scope", scope="rules:read"'

/** Matches `Bearer <token>` with a case-insensitive scheme and trimmed token. */
const BEARER_PATTERN = /^Bearer\s+(.+)$/i

/** Avoid writing lastUsedAt to disk on every MCP request. */
const LAST_USED_TOUCH_INTERVAL_MS = 5 * 60 * 1000

export interface McpAuthGuardOptions {
  tokensRepo: TokensRepo
}

function isExpired(expiresAt: string | null): boolean {
  if (expiresAt === null) return false

  const timestamp = Date.parse(expiresAt)
  return !Number.isFinite(timestamp) || timestamp <= Date.now()
}

/**
 * Extracts the bearer token from an `Authorization` header value. Returns
 * `null` for missing headers, other schemes and empty tokens.
 */
export function parseBearerToken(header: string | undefined): string | null {
  if (header === undefined) return null

  const match = BEARER_PATTERN.exec(header.trim())
  const token = match?.[1]?.trim()
  return token !== undefined && token.length > 0 ? token : null
}

/**
 * Fastify pre-handler for the read-only MCP endpoint. Only `Authorization:
 * Bearer <token>` credentials are accepted; session cookies are ignored so an
 * MCP client can never borrow a human session.
 */
export function createMcpAuthGuard(options: McpAuthGuardOptions): preHandlerAsyncHookHandler {
  const { tokensRepo } = options
  const lastTouchByToken = new Map<string, number>()

  async function reject(reply: FastifyReply): Promise<void> {
    await reply
      .code(401)
      .header('www-authenticate', WWW_AUTHENTICATE)
      .send({
        error: { code: 'UNAUTHORIZED', message: 'Missing or invalid MCP bearer token' },
      })
  }

  async function rejectScope(reply: FastifyReply): Promise<void> {
    await reply
      .code(403)
      .header('www-authenticate', WWW_AUTHENTICATE_INSUFFICIENT_SCOPE)
      .send({
        error: { code: 'FORBIDDEN', message: 'MCP token lacks the rules:read scope' },
      })
  }

  return async (request, reply) => {
    const token = parseBearerToken(request.headers.authorization)
    if (token === null) return reject(reply)

    const record = await tokensRepo.findActiveByTokenHash(hashToken(token))
    if (!record || isExpired(record.expiresAt)) return reject(reply)
    if (!record.scopes.includes('rules:read')) return rejectScope(reply)

    const now = Date.now()
    const lastTouch = lastTouchByToken.get(record.id)
    if (lastTouch === undefined || now - lastTouch >= LAST_USED_TOUCH_INTERVAL_MS) {
      lastTouchByToken.set(record.id, now)
      try {
        await tokensRepo.touchLastUsed(record.id)
      } catch {
        // lastUsedAt is informational; never fail an authenticated request over it.
      }
    }
  }
}
