# ADR-0030: Artifact Gallery Client Covers, Bounded Revision Cache, and Interactive Selection Bridge

## Context

`ADR-0009` establishes `Artifact` as a single entity rendered inside an opaque-origin sandbox (`sandbox="allow-scripts"`, no `allow-same-origin`, zero-network inline CSP) with parity across Web, `pnpm dev:memory`, and Electron. `ADR-0013` adds the nonce-authenticated `window.botsState` bridge and read-only `Share Link` snapshots.

Spec #107 introduces the unified `Artifact Gallery` and direct annotation follow-ups back to the chat composer. Three architectural choices affect security boundaries, memory safety, and cross-package coupling:

1. How cover thumbnails are rendered and cached without breaking zero-ops multi-platform parity.
2. How text selection works inside opaque-origin HTML `Artifact` previews without weakening `ADR-0009`.
3. How annotation follow-ups are modeled and delivered to the `Bot`.

## Decision

### 1. Client-side on-demand cover previews with bounded LRU revision caching

- Do not generate or store thumbnails in `apps/server`. Per `ADR-0009`, `Artifact` rendering stays zero-ops and identical across Web, `pnpm dev:memory`, and Electron; per `ADR-0022`, `apps/server` must not add `playwright-core` or embedded Chromium dependencies.
- `Artifact Gallery` reads the already-synced `ClientState.artifacts` list and performs instant client-side search (`title`, `summary`, resolved source `Thread`/`Group` name, and resolved `creatorBotId` or `lastAuthorBotId` `Bot` name) plus kind and `Space` filtering.
- Cover cards render a lightweight metadata cover by default. When a card enters the viewport (`IntersectionObserver`), the gallery lazily fetches its latest revision through the existing `artifacts.get` RPC (bounded to at most 3 concurrent fetches):
  - `html`: scaled `mode: 'readonly'` sandboxed iframe (`sandbox="allow-scripts"`, zero host `postMessage` traffic, zero state writes, zero-network CSP), unmounted when leaving the viewport and capped at 8 simultaneously mounted HTML previews.
  - `svg`: zero-script `<iframe sandbox="" referrerpolicy="no-referrer">` using `buildSandboxedSvgSrcdoc`.
  - `markdown`: compact stripped plain-text excerpt (no full markdown render per card).
  - `mermaid`: metadata cover only in the grid (avoids dynamically importing the `mermaid` bundle while browsing; full diagram renders in the viewer).
- Add bounded LRU eviction to `ClientState.artifactRevisionsByKey` (`ARTIFACT_REVISION_CACHE_MAX_ENTRIES = 24`, byte cap `4 MiB`, touch-on-hit) so scrolling large galleries cannot grow client memory unboundedly when individual revisions reach 256 KB.

### 2. Nonce-authenticated interactive HTML selection bridge

- Keep `sandbox="allow-scripts"` without `allow-same-origin` (`ADR-0009`). Host code never accesses `iframe.contentDocument`.
- Extend `ArtifactBridgeGuestMessageSchema` in `@bots/protocol` with one additive message type: `{ channel: 'bots-state', type: 'selection.changed', artifactId, nonce, text }` (`text` capped at 1,000 characters).
- In `buildArtifactBridgeScript`, inject a debounced (150 ms) `selectionchange` listener strictly when `mode === 'interactive'`. Readonly contexts (`mode === 'readonly'`, used by public `Share Link` pages and Gallery cover iframes) omit the listener and emit zero `postMessage` frames.
- Host validation in `ArtifactPreviewContent.vue` enforces the existing `ADR-0013` chain: `event.source === iframeEl.contentWindow`, Zod schema validation, exact `artifactId`, and active `nonce`.
- For host-rendered views (`markdown`, `mermaid`, and `source` view of any kind), use a single `document` `selectionchange` listener scoped to the preview container ref. `svg` preview stays zero-script (`sandbox=""`) and supports whole-artifact notes or source-view quotes.

### 3. Transient session-scoped composer annotations serialized into `chat.send`

- Do not add a `bots_artifact_annotations` database table or extend `ChatSendParamsSchema` and server transcript projection (`CODING_STANDARDS.md §5`).
- Pending annotations live in transient client state keyed by `sessionId` (max 5 items per session; quote and note each capped at 1,000 characters) so switching sessions never leaks context to another `Bot` or `Group`. If an `Artifact` is deleted while a pending chip references it, the chip is automatically pruned from client state.
- On submit, `ChatComposer` serializes attached annotations into a newline-safe structured Markdown prefix (`[Artifact: <title> | id=<id> | v<version> | <kind>]`, quoted `> ` lines, and optional note) prepended to the user message and validated against the existing 32,000-character `chat.send` limit.

## Considered Options

- **Server-side headless Chromium thumbnail generation and storage**: Rejected. Violates `ADR-0009` zero-ops parity and `ADR-0022` ban on `playwright-core` in `apps/server`, breaks `pnpm dev:memory`, and adds invalidation complexity across 50 revisions and `Artifact State`.
- **Adding `allow-same-origin` to HTML preview iframes to read `contentDocument.getSelection()`**: Rejected. Breaks `ADR-0009` opaque-origin isolation and exposes host cookies, storage, and credentials to `Bot`-generated HTML.
- **Persisting annotations in MySQL and adding `artifactAnnotations` to `ChatSendParamsSchema`**: Rejected. Creates a second CRUD state machine and touches `ws`, `orchestrator`, and `transcript` subsystems to pass ephemeral follow-up text that the `Bot` can act on directly via `artifact_get` and `artifact_update`.
- **Rendering `mermaid` diagrams inside every Gallery cover card**: Rejected. Dynamically imports the full `mermaid` bundle on grid load and hurts scroll performance.
