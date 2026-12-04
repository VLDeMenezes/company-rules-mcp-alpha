import type { FastifyRequest, onRequestHookHandler } from 'fastify'

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export interface OriginGuardOptions {
  /** Canonical public origin, or null in development when it is derived from the request. */
  publicBaseUrl: string | null
  /** Extra browser origins explicitly allowed by CORS. */
  allowedOrigins: string[]
}

function requestOrigin(request: FastifyRequest): string {
  return `${request.protocol}://${request.headers.host ?? ''}`
}

/**
 * Returns true when a mutating request is either not browser-originated or
 * comes from the canonical origin / an explicitly allowed CORS origin.
 *
 * Browsers always send `Origin` on cross-origin POST/PUT/PATCH/DELETE. SameSite
 * cookies already block most CSRF, but this check also protects deployments
 * where the cookie policy is relaxed or the API is called from another origin.
 */
export function isOriginAllowed(request: FastifyRequest, options: OriginGuardOptions): boolean {
  const origin = request.headers.origin
  if (origin === undefined) return true
  if (origin === 'null') return false
  if (options.allowedOrigins.includes(origin)) return true

  return origin === (options.publicBaseUrl ?? requestOrigin(request))
}

export function createOriginGuard(options: OriginGuardOptions): onRequestHookHandler {
  return async (request, reply) => {
    if (!MUTATING_METHODS.has(request.method)) return
    if (!request.url.startsWith('/api/')) return
    if (isOriginAllowed(request, options)) return

    await reply.code(403).send({
      error: { code: 'FORBIDDEN', message: 'Cross-origin request rejected' },
    })
  }
}
