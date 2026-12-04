import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assertInitialAdminPasswordIsStrong,
  loadConfig,
} from '../src/config.js'
import { generateMcpToken, hashToken } from '../src/auth/crypto.js'
import { createTokensRepo } from '../src/storage/tokens.repo.js'
import { TEST_ADMIN, createTestApp, loginAs } from './helpers.js'
import { createMcpToken, mcpPost } from './mcp-helpers.js'

const TOOLS_LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' } as const

test('security headers are present on the panel and on MCP responses', async (t) => {
  const { app } = await createTestApp(t)
  const adminCookie = await loginAs(app, TEST_ADMIN.email, TEST_ADMIN.password)
  const { token } = await createMcpToken(app, adminCookie)

  const panel = await app.inject({ method: 'GET', url: '/' })
  assert.equal(panel.statusCode, 200)
  assert.match(String(panel.headers['content-security-policy']), /default-src 'self'/)
  assert.match(String(panel.headers['content-security-policy']), /frame-ancestors 'none'/)
  assert.equal(panel.headers['x-content-type-options'], 'nosniff')
  assert.equal(panel.headers['x-frame-options'], 'DENY')
  assert.equal(panel.headers['referrer-policy'], 'no-referrer')

  const mcp = await mcpPost(app, token, TOOLS_LIST)
  assert.equal(mcp.status, 200)
  assert.match(String(mcp.headers['content-security-policy']), /default-src 'self'/)
  assert.equal(mcp.headers['x-content-type-options'], 'nosniff')
  assert.equal(mcp.headers['x-frame-options'], 'DENY')
})

test('the health endpoint is public and never cached', async (t) => {
  const { app } = await createTestApp(t)

  const response = await app.inject({ method: 'GET', url: '/healthz' })

  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), { status: 'ok' })
  assert.equal(response.headers['cache-control'], 'no-store')
})

test('login is rate limited per IP', async (t) => {
  const { app } = await createTestApp(t)

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'nobody@company.com', password: 'wrong-password' },
    })
    assert.equal(response.statusCode, 401)
  }

  const limited = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'nobody@company.com', password: 'wrong-password' },
  })
  assert.equal(limited.statusCode, 429)
  assert.equal((limited.json() as { error: { code: string } }).error.code, 'RATE_LIMITED')
  assert.ok(limited.headers['retry-after'] !== undefined)
})

test('mutating API requests reject an untrusted Origin', async (t) => {
  const { app } = await createTestApp(t, {
    PUBLIC_BASE_URL: 'https://rules.example.com',
  })

  const rejected = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { origin: 'https://evil.example.com' },
    payload: { email: TEST_ADMIN.email, password: TEST_ADMIN.password },
  })
  assert.equal(rejected.statusCode, 403)
  assert.equal((rejected.json() as { error: { code: string } }).error.code, 'FORBIDDEN')

  const accepted = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { origin: 'https://rules.example.com' },
    payload: { email: TEST_ADMIN.email, password: TEST_ADMIN.password },
  })
  assert.equal(accepted.statusCode, 200)
})

test('CORS is disabled by default and uses an exact allowlist when configured', async (t) => {
  const withoutCors = await createTestApp(t)
  const noCors = await withoutCors.app.inject({
    method: 'OPTIONS',
    url: '/mcp',
    headers: {
      origin: 'https://app.example.com',
      'access-control-request-method': 'POST',
    },
  })
  assert.equal(noCors.headers['access-control-allow-origin'], undefined)

  const withCors = await createTestApp(t, { CORS_ORIGINS: 'https://app.example.com' })
  const allowed = await withCors.app.inject({
    method: 'OPTIONS',
    url: '/mcp',
    headers: {
      origin: 'https://app.example.com',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type',
    },
  })
  assert.equal(allowed.statusCode, 204)
  assert.equal(allowed.headers['access-control-allow-origin'], 'https://app.example.com')

  const denied = await withCors.app.inject({
    method: 'OPTIONS',
    url: '/mcp',
    headers: {
      origin: 'https://other.example.com',
      'access-control-request-method': 'POST',
    },
  })
  assert.equal(denied.headers['access-control-allow-origin'], undefined)
})

test('Swagger UI can be disabled with DOCS_ENABLED=false', async (t) => {
  const { app } = await createTestApp(t, { DOCS_ENABLED: 'false' })

  const response = await app.inject({ method: 'GET', url: '/docs/' })
  assert.equal(response.statusCode, 404)
})

test('production uses the __Host- session cookie', async (t) => {
  const { app } = await createTestApp(t, {
    NODE_ENV: 'production',
    PUBLIC_BASE_URL: 'https://rules.example.com',
    DOCS_ENABLED: 'false',
  })

  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: TEST_ADMIN.email, password: TEST_ADMIN.password },
  })
  assert.equal(response.statusCode, 200)

  const setCookie = response.headers['set-cookie']
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie
  assert.ok(raw)
  assert.match(raw, /^__Host-crr_session=/)
  assert.match(raw, /Secure/i)
})

test('expired MCP tokens are rejected', async (t) => {
  const { app, dataDir } = await createTestApp(t)
  const tokensRepo = createTokensRepo({ dataDir })
  const token = generateMcpToken()

  await tokensRepo.create({
    name: 'expired-agent',
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  })

  const response = await mcpPost(app, token, TOOLS_LIST)
  assert.equal(response.status, 401)
  assert.equal((response.payload as { error: { code: string } }).error.code, 'UNAUTHORIZED')
})

test('production config disables docs and requires a public base URL', () => {
  const production = loadConfig({
    NODE_ENV: 'production',
    INITIAL_ADMIN_EMAIL: 'admin@company.com',
    INITIAL_ADMIN_PASSWORD: 'a-strong-production-password',
    SESSION_SECRET: 'x'.repeat(32),
    PUBLIC_BASE_URL: 'https://rules.example.com',
    TRUST_PROXY: '1',
    CORS_ORIGINS: 'https://app.example.com',
  })

  assert.equal(production.docsEnabled, false)
  assert.equal(production.publicBaseUrl, 'https://rules.example.com')
  assert.equal(production.trustProxy, 1)
  assert.deepEqual(production.corsOrigins, ['https://app.example.com'])

  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: 'production',
        INITIAL_ADMIN_EMAIL: 'admin@company.com',
        INITIAL_ADMIN_PASSWORD: 'a-strong-production-password',
        SESSION_SECRET: 'x'.repeat(32),
      }),
    /PUBLIC_BASE_URL/,
  )
})

test('the initial production admin password cannot be a default value', () => {
  const config = loadConfig({
    NODE_ENV: 'production',
    INITIAL_ADMIN_EMAIL: 'admin@company.com',
    INITIAL_ADMIN_PASSWORD: 'change-me-please',
    SESSION_SECRET: 'x'.repeat(32),
    PUBLIC_BASE_URL: 'https://rules.example.com',
  })

  assert.throws(() => assertInitialAdminPasswordIsStrong(config, false), /too weak/)
  assert.doesNotThrow(() => assertInitialAdminPasswordIsStrong(config, true))
})
