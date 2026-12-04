# Despliegue en AWS — Lightsail + Docker + Caddy

> Decisión: para este servicio (una sola instancia, tráfico bajo, datos en archivos) la opción más barata y simple es **una instancia Lightsail** con Docker y Caddy delante. ECS Fargate + ALB + EFS queda como camino de migración cuando haga falta alta disponibilidad o deploys gestionados.

## Por qué Lightsail y no ECS

| Opción | Costo aproximado | Complejidad | Comentario |
| --- | --- | --- | --- |
| **Lightsail 1 GB + Docker + Caddy** | **~US$7/mes** + dominio | Baja | Una VM, disco persistente incluido, IP estática gratis mientras está asociada. |
| ECS Fargate + ALB + EFS | ~US$30–40/mes | Media/alta | Fargate, ALB y EFS se facturan por separado; sobra para una tarea idle. |

Con ~US$100 de créditos, Lightsail rinde aproximadamente **12 meses**; la combinación con ECS rinde **2–3 meses**. Los precios cambian: verificá la calculadora de AWS antes de contratar.

Ventajas de Lightsail para este caso:

- El filesystem es persistente sin EFS: `./data` vive en el disco de la instancia.
- No hay NAT Gateway, target groups, task definitions ni service discovery.
- Caddy obtiene y renueva TLS automáticamente.
- Un solo `docker compose` reproduce el entorno.

Limitaciones a aceptar: una sola AZ, sin auto-scaling, y el deploy implica un pequeño corte mientras se reconstruye el contenedor. Para este servidor de reglas es aceptable.

## Requisitos

- Cuenta AWS con los créditos disponibles.
- Un dominio (o subdominio) que puedas apuntar por DNS, por ejemplo `rules.tuempresa.com`.
- Acceso SSH con clave a la instancia.
- El repo clonable desde la instancia (o build local + `docker save`/registry).

## 1. Crear la instancia

1. En Lightsail, elegí la región más cercana a los usuarios (por ejemplo `us-east-1`).
2. Creá una instancia **Linux/Unix → Ubuntu 24.04 LTS**, plan **1 GB RAM (~US$7/mes)**. El plan de 512 MB puede funcionar, pero Docker + Caddy + Node quedan justos.
3. Asociá una **IP estática** a la instancia (gratis mientras esté asociada).
4. En **Networking → IPv4 Firewall** dejá solo:
   - `22/tcp` restringido a tu IP (o a la de tu VPN).
   - `80/tcp` y `443/tcp` abiertos a `0.0.0.0/0`.
   - **No** abras `3000` a internet: el contenedor publica el puerto solo en `127.0.0.1`.

## 2. DNS

Creá un registro `A`:

```text
rules.tuempresa.com -> <IP estática de Lightsail>
```

Esperá la propagación antes de pedir el certificado. Caddy necesita que el dominio resuelva a la instancia y que `80`/`443` estén abiertos.

## 3. Instalar Docker, Git y Caddy

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y ca-certificates curl gnupg git

# Docker (script oficial)
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
newgrp docker

# Caddy (repo oficial)
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

## 4. Swap en instancias de 1 GB (recomendado)

El build compila TypeScript dentro de la instancia y puede quedarse sin memoria en 1 GB. Agregá 2 GB de swap antes de construir:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
```

Si preferís no compilar en la instancia, construí la imagen en tu máquina o en CI, publicala en un registry (Docker Hub, ECR o Lightsail Container) y en la instancia usá `docker compose -f docker-compose.prod.yml pull` en lugar de `--build`.

## 5. Bajar el proyecto y configurar secretos

```bash
sudo mkdir -p /opt/company-rules-mcp
sudo chown "$USER:$USER" /opt/company-rules-mcp
git clone <TU_REPO> /opt/company-rules-mcp
cd /opt/company-rules-mcp

cp .env.example .env.production
chmod 600 .env.production
```

Editá `.env.production` con valores reales. Ejemplo:

```dotenv
NODE_ENV=production
HOST=0.0.0.0
PORT=3000
DATA_DIR=/data

INITIAL_ADMIN_EMAIL=admin@tuempresa.com
INITIAL_ADMIN_PASSWORD=<openssl rand -base64 24>
INITIAL_ADMIN_GITHUB_USERNAME=admin

SESSION_SECRET=<openssl rand -base64 48>

TRUST_PROXY=1
PUBLIC_BASE_URL=https://rules.tuempresa.com
CORS_ORIGINS=
DOCS_ENABLED=false
```

Generá los secretos en la misma instancia:

```bash
openssl rand -base64 48   # SESSION_SECRET
openssl rand -base64 24   # INITIAL_ADMIN_PASSWORD
```

Notas:

- `INITIAL_ADMIN_*` solo se usa si `data/users.json` **no existe**. Igual guardá una contraseña fuerte: si algún día se pierde `data/`, el seed vuelve a ejecutarse.
- `PUBLIC_BASE_URL` es obligatorio en producción y debe ser el origen HTTPS exacto, sin path.
- `TRUST_PROXY=1` es correcto porque Caddy es el único proxy delante de la app.
- `DOCS_ENABLED=false` mantiene Swagger UI apagado. Habilitalo solo si lo vas a proteger por firewall/VPN.
- `CORS_ORIGINS` vacío = same-origin. Los clientes MCP (Cursor, OpenCode, Codex, CI) no necesitan CORS.
- Nunca commitees `.env.production`: ya está cubierto por `.gitignore`.

## 6. Levantar la app

```bash
mkdir -p data
sudo chown -R 1000:1000 data   # el contenedor corre como node (UID 1000)

docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs -f app
```

El contenedor escucha en `127.0.0.1:3000`; todavía no es accesible desde internet. Eso es intencional.

## 7. Configurar Caddy

```bash
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile   # reemplazá rules.example.com por tu dominio
sudo systemctl reload caddy
sudo systemctl status caddy
```

Caddy pide el certificado a Let's Encrypt en el primer request HTTPS. Si falla, revisá DNS, firewall y los logs con `journalctl -u caddy -n 100 --no-pager`.

## 8. Verificar el despliegue

```bash
curl -fsS https://rules.tuempresa.com/healthz
# {"status":"ok"}

curl -s -o /dev/null -w '%{http_code}\n' https://rules.tuempresa.com/docs/
# 404 (docs deshabilitado en producción)

curl -sI https://rules.tuempresa.com/ | grep -iE 'strict-transport|content-security|x-frame|referrer'
```

Comprobá que el login emite la cookie `__Host-`:

```bash
curl -si https://rules.tuempresa.com/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@tuempresa.com","password":"<password>"}' \
  | grep -i '^set-cookie'
# __Host-crr_session=...; Path=/; Secure; HttpOnly; SameSite=Strict
```

Creá un token MCP desde la UI o por API y probá el endpoint:

```bash
curl -s https://rules.tuempresa.com/mcp \
  -H "Authorization: Bearer mcp_..." \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

En Cursor/OpenCode/Codex configurá `https://rules.tuempresa.com/mcp` con `Authorization: Bearer mcp_...` (ver ejemplos en el README).

## 9. Backups

Los datos viven en `/opt/company-rules-mcp/data` (usuarios, tokens y reglas Markdown). Como mínimo:

```bash
sudo mkdir -p /var/backups/company-rules

# Backup consistente: parar la app unos segundos.
cd /opt/company-rules-mcp
docker compose -f docker-compose.prod.yml stop app
sudo tar czf "/var/backups/company-rules/data-$(date +%F-%H%M).tar.gz" -C /opt/company-rules-mcp data
docker compose -f docker-compose.prod.yml start app

# Retener 14 días
sudo find /var/backups/company-rules -type f -mtime +14 -delete
```

Programalo con cron (`sudo crontab -e`), por ejemplo todos los días a las 03:15. Guardá una copia fuera de la instancia (S3 o tu equipo); un backup en el mismo disco no protege de perder la instancia. Si usás S3, cifrá el archivo o habilitá SSE-S3/SSE-KMS.

Antes de actualizar, creá también un **snapshot manual de Lightsail**. Los snapshots automáticos se facturan aparte; con un backup diario a S3 suele alcanzar.

Restore:

```bash
cd /opt/company-rules-mcp
docker compose -f docker-compose.prod.yml stop app
sudo tar xzf /var/backups/company-rules/data-AAAA-MM-DD-HHMM.tar.gz -C /opt/company-rules-mcp
sudo chown -R 1000:1000 data
docker compose -f docker-compose.prod.yml start app
```

## 10. Actualizar y volver atrás

```bash
cd /opt/company-rules-mcp
git pull
docker compose -f docker-compose.prod.yml up -d --build
```

Si algo sale mal:

```bash
git log --oneline -5
git checkout <commit-o-tag-anterior>
docker compose -f docker-compose.prod.yml up -d --build
```

El volumen `./data` no se toca al reconstruir la imagen. Aun así, hacé backup antes de cada actualización.

## 11. Costos y alarmas

- Instancia Lightsail 1 GB: ~US$7/mes.
- IP estática: gratis mientras esté asociada.
- Dominio: ~US$10–15/año según registrador.
- Transferencia: los planes Lightsail incluyen una cuota mensual; el tráfico de este servicio es mínimo.
- **Presupuesto:** creá un AWS Budget con alerta a US$10/mes para no quemar los créditos sin darte cuenta.

## Checklist de seguridad post-deploy

- [ ] Firewall de Lightsail: solo `22` (tu IP), `80` y `443`.
- [ ] `3000` no está publicado a internet (el compose lo ata a `127.0.0.1`).
- [ ] `.env.production` con permisos `600` y fuera de git.
- [ ] `DOCS_ENABLED=false` y `CORS_ORIGINS` vacío salvo necesidad real.
- [ ] `PUBLIC_BASE_URL` coincide exactamente con el origen HTTPS.
- [ ] `TRUST_PROXY=1` y Caddy es el único proxy.
- [ ] HTTPS válido y HSTS presente.
- [ ] Login emite `__Host-crr_session` con `Secure`, `HttpOnly`, `SameSite=Strict`.
- [ ] Tokens MCP con `expiresAt` y scope `rules:read`; revocar los que no se usen.
- [ ] Backup diario probado (restore en un entorno temporal).
- [ ] Presupuesto/alarma de costos configurados.

## Migración futura a ECS

Cuando haga falta alta disponibilidad, deploys sin corte o más de una instancia:

1. Subir la imagen a ECR.
2. Crear un servicio ECS Fargate con desired count 1 y health check `/healthz`.
3. Montar EFS en `/data`.
4. Poner un ALB con ACM delante (idle timeout ≥ 300 s para streaming MCP).
5. Mover secretos a SSM Parameter Store / Secrets Manager.
6. Reapuntar el DNS y mantener Lightsail como rollback hasta validar.

El código no cambia: la app ya lee todo de variables de entorno y escribe en `DATA_DIR`.
