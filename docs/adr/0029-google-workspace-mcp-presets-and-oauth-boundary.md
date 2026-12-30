# Google Workspace MCP Presets, Static OAuth Client Resolution, and Turn Memory Guard

Official Google Workspace remote MCP services differ from DCR-capable MCP providers in three structural ways: Google hosts one remote Streamable HTTP server per Workspace product (each an independent RFC 9728 / RFC 8707 Resource Server), rejects Dynamic Client Registration (DCR) and Client ID Metadata Documents (CIMD), and enforces a 2027-02-01 Workspace AI Tools Addendum capping retention of derived Gmail and Drive data at 30 days. This ADR records four architectural decisions for integrating Google Workspace into `MCP Connector` without adding database migrations or breaking `CODING_STANDARDS.md §5`.

## 1. Per-app `MCP Connector` rows over a multi-endpoint bundle table

Each official Google Workspace app (`google_calendar`, `google_gmail` in Phase 1; extensible to Drive, Tasks, Docs, Sheets, Slides, Chat) is created as a standard `bots_mcp_connectors` row with its own URL, slug, `approvalMode`, and encrypted OAuth state.

- Google binds OAuth access tokens per Resource Server via RFC 8707 `resource`, so each Workspace MCP endpoint requires its own token lifecycle.
- Representing each app as a standard `MCP Connector` reuses per-`Bot` mounting (`ADR-0021`), per-connector `approvalMode`, per-connector enable/disable toggles, and independent OAuth revocation with zero database migrations and zero custom tool-allowlist engines.
- Canonical machine-readable preset definitions and the exact 8-host official Google Workspace MCP allowlist live once in `@bots/protocol` (`CODING_STANDARDS.md §4`) and are consumed by both server handlers and UI catalog copy.

## 2. Explicit `oauthClientSource` precedence, dynamic server-default resolution, and BYO persistence

Because Google rejects RFC 7591 DCR, operators may configure a deployment-level static Google Cloud OAuth 2.0 Web Client (marked as an AI-powered agent client) in `bots.yaml` or environment variables (`GOOGLE_WORKSPACE_OAUTH_CLIENT_ID` and `GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET`, rejecting partial configuration).

- `StoredConnectorOAuthState` and `PendingOAuthFlow` record `oauthClientSource: 'server_default' | 'user_provided' | 'dcr'`.
- Client resolution order on `startAuthorizationFlow`:
  1. Caller-supplied `clientId` (`'user_provided'`, persisted encrypted with AES-256-GCM inside that connector's `encrypted_oauth_state`, matching existing BYO OAuth behavior).
  2. Existing stored `'user_provided'` client matching `(authorizationServerUrl, clientRedirectUri)`.
  3. Server-configured Google OAuth client (`'server_default'`) when the discovered authorization server is `accounts.google.com`. The server never writes its `clientSecret` into per-user database rows.
  4. RFC 7591 DCR (`'dcr'`) for non-Google servers.
- Every token exchange, refresh, and revocation for a `'server_default'` connector resolves live server credentials dynamically so secret rotation takes effect on server restart without database backfill, and removing server credentials raises a typed `OAUTH_CLIENT_NOT_CONFIGURED` error.
- `connectors.list` returns `oauthProvidersConfigured` (config presence only, refreshed on every WebSocket connect and reconnect). When `'google_workspace'` is absent, UI setup surfaces display the Google Cloud OAuth Client prerequisite upfront with reusable BYO Client ID and Secret inputs plus the exact callback URI.

## 3. Google OAuth offline refresh, persisted `requestedScope`, callback serialization, and `/mcp/v1self` default

- When the discovered authorization endpoint host is `accounts.google.com`, `ConnectorOAuthService.startAuthorizationFlow` appends `access_type=offline` and `prompt=consent` so Google issues a `refresh_token`.
- Both `PendingOAuthFlow` and `StoredConnectorOAuthState` persist `requestedScope` (and `resourceUrl`) and reuse `input.scope ?? existingState.requestedScope ?? resourceMetadata.scopes_supported?.join(' ')` across re-authorizations, preventing silent privilege escalation from `read_only` to full permissions.
- On OAuth callback from `accounts.google.com`, if Google omits `refresh_token`, the server preserves an existing stored `refresh_token` only when `(authorizationServerUrl, resourceUrl, clientId, requestedScope)` matches the connector's prior state; otherwise callback fails with recovery guidance instructing the user to revoke the prior grant in Google Account permissions and reconnect.
- Callback settlement serializes against any per-connector in-flight token refresh (`refreshInFlight`) and guards refresh writes with a state epoch check so a stale refresh cannot overwrite tokens written by a newer callback.
- Presets default to Google's `/mcp/v1self` endpoint because `ClaudeSdkInferenceRunner` does not implement MCP Form Elicitation (`onElicitation`). Bots separates Google OAuth scope (`只读（推荐）` enforced by Google versus `读写`) from connector `approvalMode: 'write_only'` and `Tainted Turn` (`ADR-0023`). Live discovery, consent, refresh, and tool listing against `/mcp/v1self` is a required pre-GA smoke gate because the planning environment cannot reach Google endpoints directly.

## 4. Run-scoped memory extraction suppression and explicit transcript retention boundary

- To prevent Google Workspace tool payloads from leaking into unexpirable `User Memory` or `Bot Memory` embeddings in Mem0 Cloud, each `ActiveRun` carries a mutable run-scoped `TurnMemorySuppressionGuard` handle alongside `TurnTaintTracker` (`ADR-0023`). The handle survives immutable `OpenedRun` stream copies, `Group` relay steps, and `AutoContinuationCoordinator` continuations.
- When `createExternalMcpCanUseTool` allows a tool call targeting an exact host in the official 8-host Google Workspace MCP allowlist (`gmailmcp.googleapis.com`, `calendarmcp.googleapis.com`, `drivemcp.googleapis.com`, `docsmcp.googleapis.com`, `sheetsmcp.googleapis.com`, `slidesmcp.googleapis.com`, `chatmcp.googleapis.com`, `tasksmcp.googleapis.com`), the guard is latched and `schedulePostTurnMemoryExtraction` skips automatic Mem0 extraction at turn settlement.
- **Explicit residual boundary**: Suppressing Mem0 extraction stops derived memory persistence, but `bots_transcript_entries` has no automated 30-day TTL and 1v1 Bot deletion currently leaves transcript rows in MySQL. UI setup surfaces display this retention posture before authorization; global 30-day transcript retention and deletion hygiene are tracked separately rather than hidden behind a false compliance claim.

## Considered Options

- **Multi-endpoint Workspace bundle table plus server-side tool allowlists**: Rejected. Conflicts with Google's per-server RFC 8707 audience-bound token model, requires new MySQL migrations, and duplicates per-Bot connector scoping (`ADR-0021`) and OAuth scope enforcement (`CODING_STANDARDS.md §5`).
- **Store server `clientSecret` inside each user's `encrypted_oauth_state`**: Rejected. Breaks operator secret rotation by stranding stale secrets in per-user rows.
- **Match Google Workspace hosts with a `*.googleapis.com` suffix rule**: Rejected. Too broad for a privacy boundary; an exact allowlist of the 8 official Workspace MCP hosts avoids suppressing memory on unrelated Google API connectors while still protecting manually added Drive connectors.
- **Attach a plain boolean field directly on `OpenedRun`**: Rejected. `SessionOrchestrator.publishRunEvent` shallow-copies `OpenedRun` on every streamed event, and `auto-continuation.ts` spawns a new run; a mutable handle matching `TurnTaintTracker` is required to avoid lost updates.
- **Build an MCP Form Elicitation protocol and UI bridge for `/mcp/v1` in Phase 1**: Rejected. Triples scope when Google publishes `/mcp/v1self` specifically for hosts without form elicitation.
