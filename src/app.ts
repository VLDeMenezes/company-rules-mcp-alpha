import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import fastifyStatic from '@fastify/static'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import Fastify, { type FastifyInstance } from 'fastify'
import { fileURLToPath } from 'node:url'
import { ZodError } from 'zod'
import { createOriginGuard } from './auth/origin.guard.js'
import { createSessionGuards } from './auth/session.guard.js'
import type { AppConfig } from './config.js'
import { mountMcpServer } from './mcp/mcp.server.js'
import { openApiDocument } from './openapi.js'
import { authRoutes } from './routes/auth.routes.js'
import { rulesRoutes } from './routes/rules.routes.js'
import { tokensRoutes } from './routes/tokens.routes.js'
import { usersRoutes } from './routes/users.routes.js'
import { StorageError } from './storage/errors.js'
import { createRulesRepo, type RulesRepo } from './storage/rules.repo.js'
import { createTokensRepo, type TokensRepo } from './storage/tokens.repo.js'
import { createUsersRepo, type UsersRepo } from './storage/users.repo.js'

export interface BuildAppOptions {
  config: AppConfig
  usersRepo?: UsersRepo
  rulesRepo?: RulesRepo
  tokensRepo?: TokensRepo
  logger?: boolean
}

function trustProxyOption(
  value: boolean | number,
): boolean | ((address: string, hop: number) => boolean) {
  if (value === 0) return false
  if (typeof value === 'number') return (_address, hop) => hop < value
  return value
}

function errorStatusCode(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return null

  const statusCode = (error as { statusCode?: unknown }).statusCode
  return typeof statusCode === 'number' ? statusCode : null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Bad request'
}

function formatZodError(error: ZodError): string {
  return error.issues
    .map((issue) =>
      issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
    )
    .join('; ')
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = options

  const usersRepo = options.usersRepo ?? createUsersRepo({ dataDir: config.dataDir })
  const rulesRepo = options.rulesRepo ?? createRulesRepo({ dataDir: config.dataDir })
  const tokensRepo = options.tokensRepo ?? createTokensRepo({ dataDir: config.dataDir })

  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            redact: {
              paths: [
                'req.headers.authorization',
                'req.headers.cookie',
                'res.headers["set-cookie"]',
              ],
              censor: '[REDACTED]',
            },
          },
    trustProxy: trustProxyOption(config.trustProxy),
    bodyLimit: 1_048_576,
    requestTimeout: 30_000,
    keepAliveTimeout: 72_000,
  })

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        fontSrc: ["'self'", 'https:', 'data:'],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        imgSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", 'https:'],
        connectSrc: ["'self'"],
        upgradeInsecureRequests: config.nodeEnv === 'production' ? [] : null,
      },
    },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'no-referrer' },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    hsts:
      config.nodeEnv === 'production'
        ? { maxAge: 15552000, includeSubDomains: true, preload: false }
        : false,
  })

  await app.register(cookie, { secret: config.sessionSecret })

  await app.register(rateLimit, {
    global: true,
    max: 300,
    timeWindow: '1 minute',
    allowList: (request) => request.url === '/healthz',
    addHeaders: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
      'retry-after': true,
    },
  })

  if (config.corsOrigins.length > 0) {
    await app.register(cors, {
      origin: (origin, callback) => {
        // No Origin means a non-browser client (curl, CI, MCP CLI).
        callback(null, origin === undefined || config.corsOrigins.includes(origin))
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Mcp-Session-Id',
        'MCP-Protocol-Version',
        'Last-Event-ID',
      ],
      exposedHeaders: ['Mcp-Session-Id'],
      maxAge: 600,
    })
  }

  app.addHook(
    'onRequest',
    createOriginGuard({
      publicBaseUrl: config.publicBaseUrl,
      allowedOrigins: config.corsOrigins,
    }),
  )

  app.decorateRequest('currentUser', null)

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof StorageError) {
      if (error.code === 'NOT_FOUND') {
        return reply.code(404).send({ error: { code: 'NOT_FOUND', message: error.message } })
      }
      if (error.code === 'CONFLICT') {
        return reply.code(409).send({ error: { code: 'CONFLICT', message: error.message } })
      }

      request.log.error(error)
      return reply
        .code(500)
        .send({ error: { code: 'INTERNAL', message: 'Internal server error' } })
    }

    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: { code: 'VALIDATION', message: formatZodError(error) },
      })
    }

    const statusCode = errorStatusCode(error)
    if (statusCode === 429) {
      return reply.code(429).send({
        error: { code: 'RATE_LIMITED', message: errorMessage(error) },
      })
    }
    if (statusCode !== null && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({
        error: { code: 'BAD_REQUEST', message: errorMessage(error) },
      })
    }

    request.log.error(error)
    return reply
      .code(500)
      .send({ error: { code: 'INTERNAL', message: 'Internal server error' } })
  })

  const guards = createSessionGuards({
    usersRepo,
    secureCookies: config.nodeEnv === 'production',
  })

  // The REST routes validate with Zod and do not declare Fastify JSON schemas,
  // so the OpenAPI document is maintained explicitly in src/openapi.ts.
  // Swagger UI is opt-in in production because it documents internal contracts.
  if (config.docsEnabled) {
    await app.register(swagger, {
      mode: 'static',
      specification: { document: openApiDocument },
    })

    await app.register(swaggerUi, {
      routePrefix: '/docs',
      staticCSP: {
        'default-src': ["'self'"],
        'base-uri': ["'self'"],
        'font-src': ["'self'", 'https:', 'data:'],
        'frame-ancestors': ["'none'"],
        'img-src': ["'self'", 'data:', 'validator.swagger.io'],
        'object-src': ["'none'"],
        'script-src': ["'self'"],
        'script-src-attr': ["'none'"],
        'style-src': ["'self'", 'https:'],
        ...(config.nodeEnv === 'production' ? { 'upgrade-insecure-requests': [] } : {}),
      },
      uiConfig: {
        docExpansion: 'list',
        deepLinking: true,
        displayRequestDuration: true,
        filter: true,
        persistAuthorization: true,
        tryItOutEnabled: true,
      },
    })
  }

  await app.register(authRoutes, { prefix: '/api/auth', usersRepo, guards })
  await app.register(rulesRoutes, { prefix: '/api/rules', rulesRepo, guards })
  await app.register(usersRoutes, { prefix: '/api/users', usersRepo, guards })
  await app.register(tokensRoutes, { prefix: '/api/tokens', tokensRepo, guards })

  mountMcpServer(app, { rulesRepo, tokensRepo })

  // Unauthenticated liveness probe for container orchestrators / load balancers.
  // It must not expose configuration, data or dependency details.
  app.get('/healthz', { config: { rateLimit: false } }, async (_request, reply) => {
    reply.header('cache-control', 'no-store')
    return reply.code(200).send({ status: 'ok' })
  })

  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL('../public', import.meta.url)),
    prefix: '/',
  })

  return app
}
