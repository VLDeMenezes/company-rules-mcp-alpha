import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { generateMcpToken, hashToken } from '../auth/crypto.js'
import { getSessionUser, type SessionGuards } from '../auth/session.guard.js'
import type { McpToken, TokensRepo } from '../storage/tokens.repo.js'

const idParamsSchema = z.object({ id: z.string().min(1) })

const createTokenBodySchema = z.object({
  name: z.string().trim().min(1),
  /** New tokens expire by default; legacy tokens keep working until revoked. */
  expiresInDays: z.number().int().min(1).max(365).default(90),
  owner: z.string().trim().min(1).max(200).optional(),
})

export interface TokensRoutesOptions {
  tokensRepo: TokensRepo
  guards: SessionGuards
}

interface TokenView {
  id: string
  name: string
  active: boolean
  scopes: string[]
  expiresAt: string | null
  owner: string | null
  createdAt: string
  lastUsedAt: string | null
}

/** Public token representation: the hash never leaves the server. */
function toTokenView(token: McpToken): TokenView {
  return {
    id: token.id,
    name: token.name,
    active: token.active,
    scopes: token.scopes,
    expiresAt: token.expiresAt,
    owner: token.owner,
    createdAt: token.createdAt,
    lastUsedAt: token.lastUsedAt,
  }
}

export const tokensRoutes: FastifyPluginAsync<TokensRoutesOptions> = async (app, options) => {
  const { tokensRepo, guards } = options

  app.addHook('preHandler', guards.requireSession)
  app.addHook('preHandler', guards.requireRole('admin'))

  app.get('/', async () => {
    const tokens = await tokensRepo.list()
    return tokens.map(toTokenView)
  })

  app.post(
    '/',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = createTokenBodySchema.parse(request.body)
      const currentUser = getSessionUser(request)
      const token = generateMcpToken()
      const expiresAt = new Date(
        Date.now() + body.expiresInDays * 24 * 60 * 60 * 1000,
      ).toISOString()

      const created = await tokensRepo.create({
        name: body.name,
        tokenHash: hashToken(token),
        expiresAt,
        owner: body.owner ?? currentUser.email,
      })

      return reply.code(201).send({ token, ...toTokenView(created) })
    },
  )

  app.delete('/:id', async (request, reply) => {
    const { id } = idParamsSchema.parse(request.params)
    await tokensRepo.revoke(id)
    return reply.code(204).send()
  })
}
