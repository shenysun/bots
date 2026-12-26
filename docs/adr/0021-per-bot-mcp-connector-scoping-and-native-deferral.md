# Per-Bot MCP Connector Scoping, Lifecycle Hygiene, and Native Deferral Posture

External remote MCP services (`MCP Connector`) remain user-owned account records in `bots_mcp_connectors` and mount selectively onto individual `Bot` instances via `bots_bot_connectors`. No database migration is introduced.

## Single-owner scoping and strict validation

`BotDto.connectorIds` is the sole canonical DTO field for Bot-to-connector mounting in `@bots/protocol` and `ClientState`. `McpConnectorDto` does not duplicate a `mountedBotIds` array. UI surfaces derive mounted Bots for a connector directly from `ClientState.bots`, avoiding dual-broadcast ordering windows between `bots.updated` and `connectors.updated`.

Server mutations enforce strict validation and clean lifecycle parity across MySQL and in-memory repositories:

- `setBotConnectors` validates every requested `connectorId` inside the repository transaction (owned by `userId`, not soft-deleted) and throws a typed `ConnectorNotFoundError` before mutating `bots_bot_connectors`. Returning `null` is reserved strictly for a missing or unowned target `Bot`.
- `updateBot` and `createDerivedBot` accept optional `connectorIds` and validate plus persist both `bots_bots` and `bots_bot_connectors` inside a single repository transaction, eliminating partial Bot writes and pre-check TOCTOU races in `update_self_bot` and `create_bot`. Internal single-connector auto-mount flows (post-create, post-OAuth callback, and `setup_connector` reuse) use an idempotent `attachConnectorToBot` repository operation so attaching one connector never races against unrelated concurrent deletes.
- `deleteBot` and `resetBotToDefaults` clear `bots_bot_connectors` rows for that `Bot` while keeping user-owned account connectors intact, matching `Skill` unmounting semantics (`ADR-0007`).
- `deleteConnector` captures active affected Bot IDs inside its transaction before deleting `bots_bot_connectors` rows and returns `{ deleted, affectedBotIds }`. `listBotIdsByConnectorId` returns active non-deleted Bot IDs mounting a connector. Every connector write path that alters runtime server config or mounting (`bots.setConnectors`, `connectors.update`, `connectors.delete`, `connectors.test` and `test_connector` when transport auto-negotiation persists a change, `connectors.oauth.start` when reusing an existing slug, `connectors.oauth.revoke`, `update_connector`, and `delete_connector`) awaits `releaseLeasesForBot` for every affected active Bot before broadcasting `bots.updated` or `connectors.updated` (`CODING_STANDARDS.md §1`).
- `@bots/protocol` exports `COMPUTER_MCP_SERVER_NAME` and `RESERVED_MCP_SERVER_SLUGS` (`self_config`, `computer`, `artifacts`) so both server slug validation and UI runtime-status classification share one source of truth with zero reverse dependency on MCP modules. Legacy rows that already hold a reserved slug (such as `artifacts`) remain shadowed at runtime without a database migration and surface as an explicit conflict status (`名称冲突`) in UI rather than showing as active.

## Default scoping and UI trust boundary

Chat-initiated setup (`setup_connector` and inline `ConnectorSetupCard`) mounts only to the requesting `Bot`. Account-level creation in `ConnectorModal` defaults to unmounted (`[]`) so adding a connector never expands turn-1 tool prompts for unrelated Bots.

`Profile Drawer` remains read-only and renders an explicit mounted-connector section with mounted/account count, empty state, per-connector `approvalMode`, a shortcut to `ConnectorModal`, and truthful runtime status derived from `(enabled, authType, oauthStatus, slug)` via a shared UI helper. `ConnectorModal` reuses the same status helper and labels on `ConnectorCardItem`, displays mounted Bot badges per connector, and provides serialized per-Bot mount toggles backed by the existing `bots.setConnectors` WebSocket RPC, locking toggles per `botId` while an update is in flight so rapid clicks cannot overwrite each other. Deciding which Bots hold live access to a credentialed external MCP connector is treated as an explicit trust-boundary control alongside `connector.enabled` and `Desktop Host` remote-use authorization.

## Deferred tool loading posture

Phase 1 ships per-`Bot` scoping only, matching issue #111 triage. External HTTP and SSE server configs keep `alwaysLoad` omitted (unlike in-process SDK servers that set `alwaysLoad: true`) so Claude Agent SDK native deferral remains eligible when tool search is active. Building a custom `search_tools` meta-tool gateway or wiring SDK `ENABLE_TOOL_SEARCH` / tool-search allowlists is deferred until users exceed 50+ mounted tools per Bot and a live SDK probe verifies tool-search interaction with `options.tools` and `canUseTool`.

## Considered Options

- **Duplicate `mountedBotIds` on `McpConnectorDto` (mirroring `SkillDto`)**: Rejected. `ClientState` already holds both `bots` and `connectors`; duplicating the join edge across two DTOs forces dual `bots.updated` + `connectors.updated` broadcasts on every Bot scoping change and risks client state drift.
- **Keep `Profile Drawer` manual mount toggles**: Rejected. Commit `e8536b5` removed manual mount toggles from `Profile Drawer` to preserve its minimal read-only status role; keeping `Profile Drawer` read-only and placing deterministic Bot-scope controls in `ConnectorModal` satisfies both read-only status inspection and explicit trust-boundary scoping.
- **Pre-validate `connectorIds` in `update_self_bot` / `create_bot` handlers before separate repository writes**: Rejected. A concurrent connector deletion between pre-check and `setBotConnectors` still leaves a partially updated or newly created Bot; combining both writes in one repository transaction removes the race.
- **Build a server-side `search_tools` meta-tool gateway in Phase 1**: Rejected under issue #111 triage trim and `CODING_STANDARDS.md §5`. Per-Bot scoping delivers immediate prompt reduction without reimplementing tool discovery.
- **Allow unverified `ToolSearch` bypass in `createExternalMcpCanUseTool`**: Rejected. Installed `@anthropic-ai/claude-agent-sdk` types (`v0.3.282`) do not declare a `ToolSearch` tool contract or enable `ENABLE_TOOL_SEARCH` by default; gating an unverified built-in tool name without a live SDK probe creates false confidence.
