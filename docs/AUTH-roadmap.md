# Roadmap de autenticación y despliegue — Company Rules MCP

> Estado: Fase 0 implementada (rate limit, Helmet/CSP, `/docs` protegido, tokens con expiración/scope, `lastUsedAt` throttled, cookie `__Host-`, Origin guard, `/healthz`, tests). Pendientes de fases posteriores: auditoría, `sessionVersion`, `project`/`environment`, pepper y OAuth. · Fecha: 2026-11-30
>
> Contexto: hoy corre local; se va a exponer en AWS. Hay una GitHub Organization, una sola instancia y los consumidores previstos son Cursor (interactivo) y OpenCode/CI (headless). El objetivo es evitar costos de productos de identidad externos.

## Respuesta directa a las dudas

**¿Cada GitHub alcanza para autenticar a los humanos?**
Sí. Se crea una **GitHub OAuth App** propia (gratis, no hay una “por defecto”) y el login se hace con Authorization Code + PKCE. Luego se valida que el usuario sea miembro activo de la organización y, opcionalmente, de un team (`rules-admin` / `rules-editor`). No hace falta Auth0, Okta ni ningún proveedor pago.

**¿Sirve el token de GitHub como credencial de `/mcp`?**
No. El access token de GitHub está emitido para la API de GitHub, no para nuestro MCP. Usarlo como bearer sería *token passthrough* y viola el principio de *audience binding* de MCP. Además es un token de larga duración y con permisos amplios. GitHub se usa **solo para autenticar humanos**; para agentes se usan tokens propios del MCP.

**¿Qué usamos para agentes entonces?**
En el corto plazo, **PATs del MCP** con scopes, expiración, revocación y auditoría. Cursor y OpenCode permiten configurar headers, así que la UX es aceptable. Si más adelante se habilitan tools de escritura o crece el onboarding, se self-hostea **Zitadel** (OAuth 2.1) y `/mcp` pasa a Resource Server.

## Decisiones de base

1. **Humanos:** GitHub OAuth App como IdP. Sin passwords propias en producción (salvo un break-glass deshabilitado por defecto).
2. **Agentes (ahora):** PATs scoped y con expiración. Un token por persona/agente/proyecto; nunca uno compartido por toda la empresa.
3. **Agentes (futuro):** OAuth 2.1 self-hosted con Zitadel (o Keycloak) cuando aparezcan writes o haga falta onboarding estándar de clientes MCP.
4. **Infra:** AWS Lightsail (1 GB) + Docker + Caddy para mínimo costo. ECS Fargate + ALB + EFS queda como migración futura si hace falta alta disponibilidad.
5. **No hacer:** aceptar tokens de GitHub en `/mcp`; usar cookies de sesión en `/mcp`; guardar tokens en claro; exponer `/docs` sin protección.

## Arquitectura objetivo (fases 1–2)

```text
Dev ──login──▶ GitHub OAuth App ──callback──▶ company-rules (BFF)
                                              │
                                              ├── cookie de sesión (__Host-)
                                              ├── /api/*   roles admin/editor
                                              └── /mcp     Bearer PAT (rules:read)

Cursor / OpenCode / CI ──Authorization: Bearer crl_...──▶ /mcp
```

Más adelante, el bloque de agentes pasa a:

```text
Cursor / OpenCode ──OAuth 2.1 (PKCE / client credentials)──▶ Zitadel
                                                               │ JWT aud=https://mcp...
                                                               ▼
                                                          /mcp (Resource Server)
```

---

## Fase 0 — Hardening antes de exponer (≈1 semana)

Objetivo: que el servidor pueda estar en internet sin depender de que la URL sea secreta.

- [ ] Rate limit en `/api/auth/login`, `/api/tokens` y `/mcp` (store en memoria; single instance).
- [ ] Helmet/CSP, `nosniff`, `Referrer-Policy`, `frame-ancestors 'none'`.
- [ ] Proteger o deshabilitar `/docs` en producción.
- [ ] `trustProxy` configurado para el ALB; `PUBLIC_BASE_URL` desde config (no desde `Host`).
- [ ] Body limit, timeouts y logs con redacción de `Authorization`/cookies.
- [ ] Tokens MCP: `scopes`, `expiresAt`, `owner`, `project`, `environment`, prefijo + ID lookup, comparación en tiempo constante.
- [ ] Sacar `touchLastUsed` del hot path: cache en memoria + flush periódico o actualización throttled.
- [ ] `sessionVersion` + cookie `__Host-crr_session` + validación de `Origin` en métodos mutantes.
- [ ] Auditoría mínima: login, creación/revocación de tokens, llamadas MCP (token, tool, resultado, request id).
- [ ] Guard de arranque: rechazar password de admin de ejemplo o débil en producción.
- [ ] `GET /healthz` para el target group del ALB.
- [ ] Tests de authz, expiración y revocación.

**Criterio de aceptación:** un token vencido/revocado no accede; login limitado por rate limit; `/docs` no es público; no hay secretos en logs; los tests pasan.

## Fase 1 — Login con GitHub (≈1 semana)

Objetivo: eliminar passwords propias y usar la GitHub Organization como fuente de identidad.

- [ ] Crear GitHub OAuth App (callback HTTPS de producción y de desarrollo).
- [ ] Scopes: `read:user` y `read:org`. `allow_signup=false`.
- [ ] Flow: `state` + PKCE (`S256`), callback, exchange del code, `GET /user`, `GET /user/memberships/orgs/{org}` con `state=active`.
- [ ] Roles: team `rules-admin` → `admin`; team `rules-editor` → `editor`; sin team → denegar o `viewer`.
- [ ] Aprobar la OAuth App en la organización si hay restricción de third-party apps / SAML SSO.
- [ ] Migrar `users.json`: `githubId`, `githubUsername`, `role`, `active`; `passwordHash` opcional solo para break-glass.
- [ ] No persistir el access token de GitHub: se usa en el callback y se descarta.
- [ ] Revalidar membresía de org al login y, si se quiere offboarding inmediato, cache corto (5–10 min) o revalidación periódica.
- [ ] Self-service: cada usuario logueado puede crear su PAT personal (`rules:read`, 90 días) y verlo una sola vez.
- [ ] Tokens de servicio para CI: los crea un admin, con `owner=repo/equipo`, expiry y scope.
- [ ] Logout real: revocar sesión en servidor, no solo borrar cookie.

**Criterio de aceptación:** un miembro activo de la org entra; un no-miembro no; sacar a alguien del team/org o marcarlo `active:false` bloquea el acceso en el siguiente request; no queda ningún password hash en uso normal.

## Fase 2 — Despliegue en AWS (≈1 semana)

Objetivo: una URL HTTPS estable, con datos persistentes y secretos fuera de la imagen.

- [x] Dockerfile multi-stage, non-root, `npm ci --omit=dev`, sin secretos en la imagen.
- [x] `GET /healthz` para el healthcheck del contenedor/proxy.
- [x] `docker-compose.prod.yml` + `deploy/Caddyfile` de referencia.
- [ ] Instancia Lightsail 1 GB + IP estática + registro DNS.
- [ ] `.env.production` con permisos `600`, `PUBLIC_BASE_URL`, `TRUST_PROXY=1` y secretos generados.
- [ ] Caddy con TLS automático y streaming sin buffering (`flush_interval -1`).
- [ ] Backups diarios del volumen `data/` + prueba de restore.
- [ ] Snapshot manual de Lightsail antes de cada actualización.
- [ ] AWS Budget con alarma (por ejemplo US$10/mes).
- [ ] Runbook: rotar `SESSION_SECRET`, revocar todos los tokens, rollback por commit/tag.
- [x] Documentar el costo estimado y el procedimiento completo en `docs/DEPLOY-AWS.md`.

**Criterio de aceptación:** deploy reproducible; un restart del contenedor conserva reglas/usuarios/tokens; TLS válido; secretos solo en `.env.production`; rollback probado.

**Migración futura a ECS:** ECR + ECS Fargate (desired count 1) + ALB + ACM + EFS en `/data`, secretos en SSM/Secrets Manager y health check a `/healthz`. El código no cambia.

## Fase 3 — OAuth para agentes (cuando se justifique)

Disparadores: se habilitan tools de escritura, crece el número de agentes, o se quiere onboarding estándar de clientes MCP sin configurar headers a mano.

- [ ] Self-host Zitadel (más liviano) o Keycloak, con Postgres.
- [ ] `/mcp` como OAuth 2.1 Resource Server: `/.well-known/oauth-protected-resource`, JWKS, validación de `iss`, `aud`, `exp` y scopes.
- [ ] `401` con `resource_metadata` + `scope`; `403` con `insufficient_scope`.
- [ ] Cursor: Authorization Code + PKCE (DCR si el AS lo soporta). OpenCode/CI: client credentials.
- [ ] Mantener PATs scoped como fallback para CI mientras dure la migración.
- [ ] Un client/token por agente o proyecto; nunca compartido.

**Criterio de aceptación:** un token emitido para otro recurso no funciona en `/mcp`; un token sin `rules:read` recibe 403; revocar el client corta el acceso.

## Fase 4 — Tools de escritura (futuro)

- [ ] Endpoint separado (`/mcp/admin`) o servidor MCP separado; `/mcp` sigue read-only.
- [ ] Scopes `rules:write`, `rules:publish`, `rules:delete`; chequeo por tool, deny by default.
- [ ] Flujo recomendado: el agente **propone** un draft y un humano aprueba; no borra directo.
- [ ] Auditoría inmutable con actor, tool, argumentos, antes/después y request id.
- [ ] Migrar de JSON/EFS a Postgres (RDS) por concurrencia, auditoría y backups.

---

## Variables de entorno nuevas (aproximado)

```dotenv
# GitHub OAuth
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
GITHUB_ORG=company
GITHUB_CALLBACK_URL=https://admin.rules.company.com/api/auth/github/callback
GITHUB_ADMIN_TEAM=rules-admin
GITHUB_EDITOR_TEAM=rules-editor

# App
PUBLIC_BASE_URL=https://mcp.rules.company.com
TRUST_PROXY=true
TOKEN_PEPPER=
SESSION_SECRET=

# AWS / deploy
AWS_REGION=us-east-1
DATA_DIR=/data
```

## Riesgos y notas

- **Restricción de third-party apps en GitHub:** si la org la tiene activa, hay que aprobar la OAuth App; si no, la membership API puede devolver 403/404. Verificarlo antes de la Fase 1.
- **Tokens de GitHub:** se usan solo en el callback y no se guardan. No sirven para `/mcp`.
- **EFS + JSON:** funciona con una sola task y un mutex en proceso; no es HA. Si se necesita más de una instancia, migrar a Postgres.
- **MCP streaming:** el ALB debe permitir respuestas largas; ajustar idle timeout y probar Cursor/OpenCode contra el ALB, no solo contra localhost.
- **Offboarding:** `active:false` local es inmediato; la membresía de GitHub se revalida al login o con cache corto.
- **Costo:** el enfoque GitHub OAuth + PATs no agrega costo de identidad; el gasto principal es ALB + Fargate + EFS.

## Orden recomendado

1. Fase 0 (hardening) — no bloquea nada y reduce riesgo ya.
2. Fase 1 (GitHub OAuth) — mejora la seguridad humana sin costo externo.
3. Fase 2 (AWS) — recién cuando el server esté listo para exponerse.
4. Fase 3/4 — solo si aparecen writes o crece la operación de agentes.
