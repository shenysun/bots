# Bots

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-%3E%3D10-f69220?logo=pnpm&logoColor=white)](https://pnpm.io)

**English** | [简体中文](README.zh-CN.md)

A multi-bot AI workspace for Web, Desktop, and external channels built around a **decoupled cloud reasoning brain and remote execution targets**. Reasoning runs centrally on `@anthropic-ai/claude-agent-sdk` with host file/shell tools disabled; every side-effect tool call routes via MCP through explicit policy and approval gates to a personal E2B `Cloud Sandbox`, a persistent `Cloud Browser`, or the user's online `Desktop Host` over a reverse `Machine Bridge`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/diagrams/architecture-light.svg">
  <img alt="Bots decoupled runtime architecture and trust boundaries" src="docs/diagrams/architecture-light.svg">
</picture>

## Architecture & Capabilities

### Runtime & Execution

- **Decoupled Cloud Brain & Remote Targets** — `@anthropic-ai/claude-agent-sdk` runs statelessly in the cloud control plane with local host tools disabled. File, shell, and browser tools route over in-process MCP to an auto-hibernating E2B `Cloud Sandbox`, a persistent Playwright `Cloud Browser` (with live view and human handoff), or a tray-resident Electron `Desktop Host` connected over an outbound reverse `/ws/machine` bridge with connection-generation fencing and idempotent call tombstones ([ADR-0001](docs/adr/0001-decoupled-brain-and-execution-target.md), [ADR-0004](docs/adr/0004-desktop-machine-bridge-and-in-band-approval.md), [ADR-0008](docs/adr/0008-persistent-browser-execution.md), [ADR-0011](docs/adr/0011-cloud-browser-live-view-and-human-handoff.md)).
- **WS-First Multiplexed Gateway & Persistence** — All business traffic runs over one typed WebSocket (`req` / `res` / `event` frames + `seq` cursor replay) on Fastify, adhering to state-before-broadcast ordering. Persistence uses Drizzle ORM on MySQL (`bots_` table prefix) with full in-memory repository parity for zero-dependency local dev, paired with zero-parser HTTP streaming for multimodal attachments across S3-compatible storage (AWS S3, Aliyun OSS, R2, MinIO), local disk, or memory ([ADR-0002](docs/adr/0002-ws-first-multiplexed-gateway.md), [ADR-0003](docs/adr/0003-mysql-with-table-prefix.md), [ADR-0005](docs/adr/0005-multimodal-attachments-and-zero-parser-handoff.md)).
- **Multi-Bot Collaboration, Automation & Surfaces** — Supports 1v1 `Threads`, LLM-routed multi-bot `Group` relay, DB-claimed scheduled/webhook `Routines`, reusable DB-backed `Skills`, sandboxed interactive `Artifacts` (with gallery and capability share links), and paired `Omnichannel` adapters with per-binding host routing ([ADR-0006](docs/adr/0006-routines-and-event-triggers.md), [ADR-0007](docs/adr/0007-reusable-skills-and-native-sdk-loading.md), [ADR-0009](docs/adr/0009-interactive-artifacts-and-sandboxed-preview.md), [ADR-0013](docs/adr/0013-stateful-artifacts-and-capability-share-links.md), [ADR-0017](docs/adr/0017-omnichannel-adapters-and-owner-bound-approval.md), [ADR-0028](docs/adr/0028-inbound-only-channel-bindings-and-binding-host-routing.md), [ADR-0030](docs/adr/0030-artifact-gallery-client-covers-and-bridge-selection.md)).
- **Self-Configuration, Memory & MCP Connectors** — Bots are created and tuned in natural language without admin forms. Includes layered `User` / `Bot` memory, config-driven `Model Tiering`, and per-bot scoped external `MCP Connectors` with OAuth 2.1 (PKCE + DCR), `mcp.json` import, and Google Workspace presets ([ADR-0014](docs/adr/0014-config-driven-model-tiering.md), [ADR-0021](docs/adr/0021-per-bot-mcp-connector-scoping-and-native-deferral.md), [ADR-0029](docs/adr/0029-google-workspace-mcp-presets-and-oauth-boundary.md)).

### Security & Reliability Boundaries

- **Cross-Device In-Band `Execution Approval`** — Read-only tools pass straight through; mutating file, shell, and browser actions pause and broadcast an inline approval card across all connected owner sessions (Web, mobile, Desktop, or owner-bound external channel) with single-settlement guarantees ([ADR-0004](docs/adr/0004-desktop-machine-bridge-and-in-band-approval.md), [ADR-0017](docs/adr/0017-omnichannel-adapters-and-owner-bound-approval.md)).
- **Deterministic Trust Boundaries** — Default SSRF egress guard on `Cloud Sandbox` and `Browser Profile`, per-turn `Tainted Input` authority tracking, trash-safe deletion with destructive previews on `Desktop Host`, and masked `Execution Secrets` injected as ephemeral process environment variables ([ADR-0022](docs/adr/0022-ssrf-egress-guard-for-cloud-sandbox-and-browser-profile.md), [ADR-0023](docs/adr/0023-tainted-input-authority-boundary.md), [ADR-0024](docs/adr/0024-trash-safe-deletion-and-destructive-preview.md), [ADR-0026](docs/adr/0026-masked-execution-secrets-injection.md)).
- **Bounded Runs & Traceability** — Per-run step/cost budget caps, a loop circuit breaker across threads, groups, and unattended routines, and transcript-derived `Run Trace` sidecars ([ADR-0019](docs/adr/0019-transcript-derived-run-trace.md), [ADR-0025](docs/adr/0025-per-run-budget-caps-and-loop-circuit-breaker.md)).

### Verification Harness & Portability

- **Layered Verification Gates** — Static guardrails, Vitest unit/contract/seam suites, Playwright E2E, TLA+ formal state models (covering `Execution Approval`, `Machine Bridge` generation fencing, and `Thread` run-lease reconnect resync), and path-triggered reliability checklists enforced via git hooks and [verify](.agents/skills/verify/SKILL.md) ([ADR-0016](docs/adr/0016-layered-verification-and-tamper-resistant-gates.md), [CODING_STANDARDS.md](CODING_STANDARDS.md), [reliability-checklist.json](docs/verification/reliability-checklist.json)).
- **Declarative Portability** — Export and import individual bots or entire workspaces as deterministic, Git-friendly YAML `Workspace Bundles` with zero silent privilege escalation and atomic multi-table persistence, alongside scrubbed immutable `Bot Listing` snapshots ([ADR-0010](docs/adr/0010-bot-listing-immutable-snapshots-and-hybrid-voice.md), [ADR-0031](docs/adr/0031-declarative-workspace-bundle-export-import.md)).

## Monorepo Layout

```text
apps/
  server/       Fastify WS gateway, orchestrator, MCP policy gate, Drizzle ORM (MySQL / Memory)
  web/          Vue 3 + Vite web client
  desktop/      Thin Electron shell + main-process Machine Bridge & Desktop Host executor
packages/
  protocol/     Zod schemas & shared domain contracts (@bots/protocol)
  client-core/  Cross-platform auth, WS client, reconnect sync & attachment transport (@bots/client-core)
  ui/           Shared Vue UI library for Web & Desktop (@bots/ui)
tests/          Playwright E2E suites, fixtures & TLA+ state models (tests/models/)
scripts/        Static guardrails, diff reliability checker & verification gates
docs/
  adr/          Architecture Decision Records
  agents/       Issue tracking, triage labels & parallel spec merge workflow
  diagrams/     Architecture diagram sources & exported SVGs
  verification/ Path-triggered reliability checklist rules
config/
  bots.example.yaml  Configuration template
```

## Quick Start

### Prerequisites

- Node.js `>= 22.0.0`
- pnpm `>= 10.0.0`

### 1. Install dependencies & configure model credentials

```bash
pnpm install
cp config/bots.example.yaml config/bots.local.yaml
```

Fill in `llm.anthropic` (`apiKey` / `authToken` and optional `baseUrl`) in the gitignored `config/bots.local.yaml`.

### 2. Start locally

Run in zero-dependency memory mode (no MySQL or S3/OSS required):

```bash
pnpm dev:memory
```

Or configure `database.mysqlUrl` (MySQL 8+) in `config/bots.local.yaml` for full persistence:

```bash
pnpm dev
```

## Commands

```bash
pnpm check              # Guardrails, full workspace build, typecheck, unit tests & gate self-checks
pnpm test:e2e:smoke     # Playwright smoke E2E suite
pnpm test:e2e           # Full Playwright E2E suite
pnpm test:models        # Run TLA+ state models against source anchors
pnpm review:checklist   # Check diff against path-triggered reliability rules
```

## Documentation

- Domain glossary: [GLOSSARY.md](GLOSSARY.md)
- Coding & concurrency standards: [CODING_STANDARDS.md](CODING_STANDARDS.md)
- Architecture Decision Records: [docs/adr/](docs/adr/)
- Agent & spec workflow: [docs/agents/](docs/agents/)
- Verification & E2E guide: [tests/README.md](tests/README.md) · [reliability-checklist.json](docs/verification/reliability-checklist.json)

## License

[MIT](LICENSE)
