# ADR-0013: Stateful Artifacts and Capability-URL Share Links

## Context
`ADR-0009` keeps `Artifact` and pinned `Space` views static and isolated inside an opaque-origin sandbox (`sandbox="allow-scripts"`, no `allow-same-origin`, zero-network inline CSP). Users now need two capabilities on top of `Artifact`:
1. Persisted mini-app state shared between the user's `Space` UI and `Bot`s across reloads.
2. Optional user-initiated read-only sharing of an `html` `Artifact` externally without exposing the owner's session or private data.

## Decision

### 1. Separate bounded state table with parent-row lock ordering
- Store `Artifact State` in `bots_artifact_states` (migration `0016`), separate from `bots_artifact_revisions`. HTML updates and 50-revision history pruning never reset or drop saved state.
- Bounds: UTF-8 JSON object root, max 64 KB, max nesting depth 8. Updates use RFC 7396 JSON Merge Patch with monotonic `version` and optional `expectedVersion` optimistic concurrency control (`ARTIFACT_STATE_CONFLICT`). Unwritten Artifacts report `version: 0`, `state: {}`, `updatedBy: null`, `updatedAt: null`.
- All MySQL mutations that touch child state or share rows (`state.patch`, `share.create`, `share.revoke`, and `deleteArtifactForUser`) lock the parent `bots_artifacts` row with `SELECT ... FOR UPDATE` first inside the transaction, serializing first-time upserts and share creation against concurrent deletes and preventing orphan rows.
- `artifacts.state.updated` broadcasts follow `State-before-Broadcast` and omit `sourceSessionId` and `runId`, so background `Bot` state patches never hijack desktop focus via `shouldAutoOpenArtifactUpdate`.

### 2. Shared `@bots/protocol` `window.botsState` bridge with per-document nonce
- Place the zero-dependency `buildSandboxedHtmlSrcdoc` and `window.botsState` inline bridge helper in `@bots/protocol` so `@bots/server` and `@bots/ui` share one implementation without introducing a new workspace package.
- Bridge mode returns `{ srcdoc, nonce }`. Each generated document receives a fresh random `nonce`, invalidated on reload or document switch.
- Host listeners accept opaque `"null"` origins only when `event.source === iframe.contentWindow`, `nonce === activeNonce`, `artifactId === activeArtifactId`, and the payload matches the Zod schema. This blocks forged messages from self-navigated sandboxed iframes.
- `window.botsState.ready()` uses a ready handshake with update buffering so updates arriving during iframe load are not lost. `client-core` drops snapshots with `version < currentVersion`.
- Host pushes state changes over `postMessage` (`targetOrigin = '*'`) without regenerating `srcdoc`, preserving DOM, scroll, and focus state. Write rate is capped at 20 writes/second.

### 3. Frozen snapshot capability-URL Share Links (`html` only in v1)
- Store at most one active link per `Artifact` in `bots_artifact_shares` (migration `0017`) with `token_hash` (SHA-256 hex of `shr_` + 24 random bytes base64url, verified via `timingSafeEqual`), `token_prefix`, `snapshot_version`, `snapshot_content`, and `snapshot_state_json`. Storing `snapshot_content` prevents links from breaking after 50-revision pruning.
- Revoking a share link physically deletes the row (no `revoked_at` column). Links have no automatic expiry; rotating replaces the row and immediately invalidates the old URL (HTTP 404).
- Share/revoke stays strictly inside the UI confirmation boundary (`CODING_STANDARDS.md §5`); there are no MCP share/revoke tools. Confirmation copy must state that full HTML source and full JSON state are readable by anyone with the link, and that revoke only blocks future requests.
- `GET /api/shared/artifacts/:token` serves a self-contained HTML shell with attribute-encoded `srcdoc="..."`, `sandbox="allow-scripts"`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and outer CSP `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-ancestors 'none';` (required so `about:srcdoc` inherits inline script execution without opening network access).
- Protect `GET /api/shared/artifacts/:token` with bounded IP-based rate limiting returning HTTP `429` (`RATE_LIMITED`).

## Consequences
- Positive: single `Artifact` entity preserved; zero new packages; zero external network access inside `Artifact`s; future edits remain private after a link is created; self-navigation and attribute-breakout XSS vectors are closed.
- Trade-off: non-`html` `Artifact`s (`markdown`, `svg`, `mermaid`) cannot be shared via public links in v1; users must rotate a link manually to publish newer revisions or state.
- Follow-up: live auto-updating share links, optional TTLs, `replace` state mode, and non-`html` share rendering remain deferred.
