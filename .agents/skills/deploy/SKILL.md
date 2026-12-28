---
name: deploy
description: Deploy and operate Bots on a remote Docker host. Use when releasing a new version, updating production YAML/env config, switching domains/HTTPS, inspecting production logs or health, or backing up MySQL.
---

# Deploy — Bots Docker Production Workflow

Operate the single-host Docker Compose stack (`mysql:8.4` + `server` + `caddy`) defined by `Dockerfile`, `docker-compose.yml`, and `infra/deploy/Caddyfile`.

## 1. Load Target Config

Read `config/deploy.local.yaml` (gitignored; template at `config/deploy.example.yaml`) to get:
- `sshHost` (SSH alias or `user@host`)
- `remoteDir` (e.g. `/opt/bots`)
- `domain` (public HTTPS domain)
- `serverConfigFile` (default `config/bots.production.yaml`)

If `config/deploy.local.yaml` does not exist, ask the user for those values and create it before running any remote command.

## 2. Release / Update Code

Sync source to the remote host while preserving remote secrets and runtime config:

```bash
rsync -az --delete \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude '**/node_modules' \
  --exclude '**/dist' \
  --exclude '**/release' \
  --exclude 'apps/desktop' \
  --exclude 'tests' \
  --exclude 'docs' \
  --exclude '.claude' \
  --exclude '.agents' \
  --exclude '.impeccable' \
  --exclude '.playwright-mcp' \
  --exclude '.turbo' \
  --exclude '.env' \
  --exclude '.env.*' \
  --exclude 'config/bots.*.yaml' \
  --exclude 'config/deploy.*.yaml' \
  ./ "${sshHost}:${remoteDir}/"
```

Then rebuild and restart remotely (the `server` image runs Drizzle `migrate.js` automatically before starting):

```bash
ssh "${sshHost}" "cd ${remoteDir} && docker compose up -d --build"
```

## 3. Production Configuration Rules

- **Business config (`${remoteDir}/${serverConfigFile}`)**: mounted read-only at `/app/config` (`llm`, `tiers`, `sandbox.e2b`, `memory.mem0`, `orchestrator.budgets`, `attachments`, `voice`, `push`). After editing, run `docker compose restart server`.
  - Schema is strict (`Zod .strict()`): comment out parent keys (e.g. `# anthropic:`) when all child keys are commented, otherwise YAML parses them as `null` and fails startup.
- **Infra env (`${remoteDir}/.env`)**: keep only `SITE_ADDRESS`, `MYSQL_ROOT_PASSWORD`, `MYSQL_PASSWORD`, and `CONNECTOR_ENCRYPTION_KEY`. Environment variables override YAML, so leave `BOTS_LLM_*` and `PUBLIC_BASE_URL` in YAML.
- **Domain / HTTPS change**: update `SITE_ADDRESS` in `.env` and `server.publicBaseUrl` in `${serverConfigFile}`, then run `docker compose up -d server caddy`.
- **Secrets hygiene**: keep `.env` and `bots.production.yaml` at mode `600`, and omit raw secret values from chat output.

## 4. Logs & MySQL Backup

- **Logs / status**: `ssh "${sshHost}" "cd ${remoteDir} && docker compose ps && docker compose logs --tail=50 server"`
- **MySQL dump**: `ssh "${sshHost}" "cd ${remoteDir} && source .env && docker compose exec -T mysql mysqldump -ubots -p\"\$MYSQL_PASSWORD\" bots" > bots-backup-$(date +%F).sql`

## 5. Verification (Required Before Done)

A deploy or config change is complete only when all three hold:
1. `docker compose ps` shows `mysql` and `server` both `healthy`, and `caddy` `Up`.
2. `curl -sf https://${domain}/healthz` returns `{"ok":true,"service":"bots-server","devLoginEnabled":false,"storageMode":"mysql"}`.
3. `curl -sI https://${domain}/` returns HTTP `200`.
