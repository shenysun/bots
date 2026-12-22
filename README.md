# Bots

[![GitHub stars](https://img.shields.io/github/stars/shenysun/bots?style=social)](https://github.com/shenysun/bots/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-%3E%3D10-f69220?logo=pnpm&logoColor=white)](https://pnpm.io)

**English** | [简体中文](README.zh-CN.md)

A multi-bot AI workspace for Web and Desktop built around a **decoupled cloud brain and remote execution targets**: evolve bots in natural language, collaborate in 1v1 threads or multi-bot groups, and safely run file/shell tasks on your personal `Cloud Sandbox` or your own online `Desktop Host`.

**What makes it different:**

- **Decoupled cloud brain & remote execution** — reasoning runs centrally on `@anthropic-ai/claude-agent-sdk` with host file/shell tools disabled; side-effect tools route via MCP to your personal E2B `Cloud Sandbox` (auto-hibernate, wake on demand) or your online `Desktop Host` over a reverse `Machine Bridge` ([ADR-0001](docs/adr/0001-decoupled-brain-and-execution-target.md), [ADR-0004](docs/adr/0004-desktop-machine-bridge-and-in-band-approval.md)).
- **Natural-language Self-Configuration** — no admin forms; create new bots, tune personas, and toggle capabilities directly inside chat, with live read-only inspection in the `Profile Drawer`.
- **In-band cross-device `Execution Approval`** — read-only tools pass straight through on `Desktop Host`, while `write_file`, `edit_file`, and `shell` pause and broadcast an inline approval card across every connected client (Web, mobile browser, or Desktop) with one-off allow, per-thread category exemption, or deny.
- **1v1 `Thread` & multi-bot `Group` relay** — per-session mutual exclusion, mid-turn Stop cancellation, background continuation on disconnect, live multi-device sync, and LLM-routed multi-bot group relay.
- **Zero-parser multimodal `Attachment` pipeline** — upload via picker, drag-and-drop, or clipboard paste (`Cmd/Ctrl+V`), including attachment-only sends. Images stream straight into native model vision blocks (auto-resized if oversized while preserving originals); arbitrary files pass metadata + short-lived signed URLs for the agent to fetch and process with its own tools. Supports S3-compatible storage (AWS S3, Aliyun OSS, R2, MinIO), local disk, and in-memory dev mode ([ADR-0005](docs/adr/0005-multimodal-attachments-and-zero-parser-handoff.md)).
- **Layered memory & MCP connectors** — account-wide `User Memory` + per-bot `Bot Memory` (Mem0 Cloud or in-memory), plus external MCP connectors with OAuth 2.1 (PKCE + DCR) and `mcp.json` import.
- **WS-First gateway & thin Electron shell** — all business traffic runs over one typed multiplexed WebSocket (`req` / `res` / `event` + cursor replay); Web (`HttpOnly` cookie) and Electron Desktop (Bearer token + OS `safeStorage` + tray daemon) share 100% of `@bots/client-core` and `@bots/ui` ([ADR-0002](docs/adr/0002-ws-first-multiplexed-gateway.md)).

## Monorepo Layout

```text
apps/
  server/       Fastify + multiplexed WS gateway, orchestrator, MCP, Drizzle ORM (MySQL / Memory)
  web/          Vue 3 + Vite web client
  desktop/      Thin Electron shell + main-process Machine Bridge & Desktop Host executor
packages/
  protocol/     Zod schemas & shared domain types (@bots/protocol)
  client-core/  Cross-platform auth, WS client, state & attachment transport (@bots/client-core)
  ui/           Shared Vue UI component library for Web & Desktop (@bots/ui)
docs/
  adr/          Architecture Decision Records (ADR-0001 ~ ADR-0005)
config/
  bots.example.yaml  Configuration template
```

## Quick Start

### Prerequisites

- Node.js `>= 22.0.0`
- pnpm `>= 10.0.0`

### 1. Install dependencies

```bash
pnpm install
```

### 2. Configure model credentials

Copy the template into a gitignored local override:

```bash
cp config/bots.example.yaml config/bots.local.yaml
```

Fill in `llm.anthropic` (`apiKey` / `authToken` and optional `baseUrl`) in `config/bots.local.yaml`.

### 3. Start in zero-dependency memory mode

No MySQL or S3/OSS required — automatically uses in-memory repositories and in-memory attachment storage:

```bash
pnpm dev:memory
```

To run with MySQL persistence (and local disk or S3/OSS attachment storage), configure `database.mysqlUrl` in `config/bots.local.yaml` and run:

```bash
pnpm dev
```

## Common Commands

```bash
pnpm check       # Guardrails + full workspace build, typecheck, and test
pnpm build       # Build all packages and apps
pnpm typecheck   # TypeScript & vue-tsc checks across the workspace
pnpm test        # Run all Vitest unit, contract, and seam tests
```

## Architecture & Domain Docs

- Domain glossary: [GLOSSARY.md](GLOSSARY.md)
- Coding & concurrency standards: [CODING_STANDARDS.md](CODING_STANDARDS.md)
- Architecture Decision Records:
  - [ADR-0001 — Decoupled Cloud Brain & Remote Execution Target](docs/adr/0001-decoupled-brain-and-execution-target.md)
  - [ADR-0002 — WS-First Multiplexed Gateway](docs/adr/0002-ws-first-multiplexed-gateway.md)
  - [ADR-0003 — MySQL `bots_` Table Prefix](docs/adr/0003-mysql-with-table-prefix.md)
  - [ADR-0004 — Electron Machine Bridge & In-Band Execution Approval](docs/adr/0004-desktop-machine-bridge-and-in-band-approval.md)
  - [ADR-0005 — Multimodal Attachments & Zero-Parser Signed-URL Handoff](docs/adr/0005-multimodal-attachments-and-zero-parser-handoff.md)

## License

[MIT](LICENSE)
