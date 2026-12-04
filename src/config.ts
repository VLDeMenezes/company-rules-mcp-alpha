import path from 'node:path'
import { z } from 'zod'

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATA_DIR: z.string().trim().min(1).default('./data'),
  INITIAL_ADMIN_EMAIL: z.email(),
  INITIAL_ADMIN_PASSWORD: z.string().min(8),
  INITIAL_ADMIN_GITHUB_USERNAME: z.string().trim().min(1).default('admin'),
  SESSION_SECRET: z.string().min(32),
  /**
   * Fastify trustProxy value. Use `1` (or `true`) behind a single AWS ALB so
   * rate limiting and logs see the real client IP.
   */
  TRUST_PROXY: z.string().trim().default('false'),
  /** Public origin used for cookie/Origin validation, e.g. https://rules.example.com. */
  PUBLIC_BASE_URL: z.url().optional(),
  /** Comma-separated list of browser origins allowed to call the API cross-origin. */
  CORS_ORIGINS: z.string().trim().default(''),
  /** Swagger UI is disabled in production unless explicitly enabled. */
  DOCS_ENABLED: z.enum(['true', 'false']).optional(),
})

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production'
  host: string
  port: number
  /** Absolute path to the directory that holds users.json, mcp-tokens.json and rules/. */
  dataDir: string
  sessionSecret: string
  /** Fastify trustProxy setting: false, true, or a trusted hop count. */
  trustProxy: boolean | number
  /** Canonical public origin, used for CSRF/Origin checks. */
  publicBaseUrl: string | null
  /** Exact browser origins allowed by CORS. Empty means same-origin only. */
  corsOrigins: string[]
  docsEnabled: boolean
  initialAdmin: {
    email: string
    password: string
    githubUsername: string
  }
}

function parseTrustProxy(value: string): boolean | number {
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^\d+$/.test(value)) return Number(value)
  throw new Error('TRUST_PROXY must be "true", "false" or a non-negative integer hop count')
}

function parseOrigins(value: string): string[] {
  return value
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0)
    .map((origin) => {
      const url = new URL(origin)
      if (url.origin !== origin) {
        throw new Error(`CORS_ORIGINS entry "${origin}" must be an origin without path, query or hash`)
      }
      return url.origin
    })
}

/**
 * Loads and validates configuration from an environment object (defaults to
 * `process.env`). Throws a readable error listing every invalid variable.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = configSchema.safeParse(env)

  if (!parsed.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(parsed.error)}`)
  }

  let trustProxy: boolean | number
  let corsOrigins: string[]

  try {
    trustProxy = parseTrustProxy(parsed.data.TRUST_PROXY)
    corsOrigins = parseOrigins(parsed.data.CORS_ORIGINS)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid value'
    throw new Error(`Invalid environment configuration:\n${message}`)
  }

  const publicBaseUrl =
    parsed.data.PUBLIC_BASE_URL === undefined ? null : new URL(parsed.data.PUBLIC_BASE_URL).origin

  if (parsed.data.NODE_ENV === 'production' && publicBaseUrl === null) {
    throw new Error(
      'Invalid environment configuration:\nPUBLIC_BASE_URL is required in production (for example https://rules.example.com)',
    )
  }

  const docsEnabled =
    parsed.data.DOCS_ENABLED === undefined
      ? parsed.data.NODE_ENV !== 'production'
      : parsed.data.DOCS_ENABLED === 'true'

  return {
    nodeEnv: parsed.data.NODE_ENV,
    host: parsed.data.HOST,
    port: parsed.data.PORT,
    dataDir: path.resolve(parsed.data.DATA_DIR),
    sessionSecret: parsed.data.SESSION_SECRET,
    trustProxy,
    publicBaseUrl,
    corsOrigins,
    docsEnabled,
    initialAdmin: {
      email: parsed.data.INITIAL_ADMIN_EMAIL.trim().toLowerCase(),
      password: parsed.data.INITIAL_ADMIN_PASSWORD,
      githubUsername: parsed.data.INITIAL_ADMIN_GITHUB_USERNAME,
    },
  }
}

const WEAK_INITIAL_PASSWORDS = new Set([
  'change-me-please',
  'changeme',
  'password',
  'admin',
  '12345678',
  '123456789',
])

/**
 * Refuses to seed a production admin with a default or short password. When
 * users already exist the initial password is never used, so the check is
 * skipped to avoid breaking existing deployments.
 */
export function assertInitialAdminPasswordIsStrong(config: AppConfig, usersExist: boolean): void {
  if (config.nodeEnv !== 'production' || usersExist) return

  const password = config.initialAdmin.password
  if (password.length < 12 || WEAK_INITIAL_PASSWORDS.has(password.toLowerCase())) {
    throw new Error(
      'INITIAL_ADMIN_PASSWORD is too weak for production: use at least 12 characters and avoid default values',
    )
  }
}
