# Config-driven Model Tiering for Bots and Routines

Persist coarse-grained `Model Tier` values (`fast`, `balanced`, `deep`, or `null`) on `bots_bots` and `bots_routines`, never raw provider model IDs. Server configuration (`llm.tiers.fast`, `llm.tiers.balanced`, `llm.tiers.deep` and matching `BOTS_LLM_TIER_FAST`, `BOTS_LLM_TIER_BALANCED`, `BOTS_LLM_TIER_DEEP` environment variables) maps each tier to a concrete model identifier. Every unset value and every unmapped tier falls back to the global `llm.model` (`BOTS_LLM_MODEL`).

A single resolver computes `model = tiers[routineTier ?? botTier] ?? defaultModel` per turn. `Routine` overrides apply to both direct `Thread` turns and multi-responder `Group` relays, and survive automatic `continueAfterApply` continuations so a `Routine` that updates a `Bot` finishes its follow-up under the same override. When a `Bot` changes tier mid-thread, the orchestrator preserves `sdkSessionId` and passes the new `options.model` on the next `query()` call, matching the Claude Agent SDK contract.

Users select or clear tiers through `Self-Configuration` MCP tools (`update_self_bot`, `create_bot`, `create_routine`, `update_routine`); `reset_self_bot` clears `modelTier` back to `null`. `Profile Drawer` and `RoutinesDrawer` display read-only stored tier badges without form controls, preserving `CODING_STANDARDS.md §5`. Marketplace `Bot Listing` snapshots omit `modelTier`, and installed clones start with `modelTier: null`.

## Considered Options

- **Persist raw provider model IDs on `bots_bots` and `bots_routines`**: Rejected because rows couple to proxy-specific model identifiers, break on model upgrades, and invite unvalidated free-form model inputs.
- **Reject mutations when a tier has no configured mapping**: Rejected for runtime portability; deployments share schemas while differing in configured model tiers. Runtime fallback keeps turns runnable without failing stored configurations. A non-blocking warning in the MCP tool result can surface unmapped selections without introducing a hard error contract.
- **Include `modelTier` in `Bot Listing` snapshots**: Rejected to preserve the existing snapshot allowlist and keep installed clones inheriting the installer's default cost posture.
- **Add per-model tuning controls (temperature, thinking budget, max tokens) in drawers**: Rejected under `CODING_STANDARDS.md §5` and issue #73 scope.

## Preflight Validation Amendment (#128)

Omitted `llm.tiers.*` keys, omitted `llm.routerModel`, and unset `BOTS_LLM_TIER_*` or `BOTS_GROUP_ROUTER_MODEL` environment variables continue to fall back to `llm.model` to preserve deployment portability. Explicitly configured empty strings, whitespace-only strings, YAML `null` values, internal whitespace, or ASCII control characters on `llm.model`, `llm.routerModel`, or `llm.tiers.{fast,balanced,deep}` (and on all five matching environment variables `BOTS_LLM_MODEL`, `BOTS_GROUP_ROUTER_MODEL`, `BOTS_LLM_TIER_FAST`, `BOTS_LLM_TIER_BALANCED`, `BOTS_LLM_TIER_DEEP`) are invalid configuration and fail fast at config load time; deployments with empty placeholders such as `BOTS_LLM_TIER_FAST=""` or `BOTS_GROUP_ROUTER_MODEL=""` must unset or omit those variables instead.

Startup preflight runs synchronously without network calls or SDK subprocess probes. A conservative built-in denylist flags known non-chat models (`non_chat_model`) and models known to lack tool use (`missing_tool_use`) or image vision (`missing_vision`) while leaving unknown and proxy-prefixed model IDs unwarned. Capability mismatches (reported unconditionally as capability metadata) and partial tier mappings emit non-blocking warnings to process `stderr` on startup, in `Self-Configuration` MCP tool responses, and as read-only tier status codes on `connection.ready` (never exposing raw provider model IDs to clients).

## Per-Turn Composer Override Amendment (#116)

Public `chat.send` accepts an optional ephemeral `turnOverrides.modelTier` (`'fast' | 'balanced' | 'deep' | null`) that applies only to the submitted turn (including all responder steps of a `Group` relay and queued pending-message replay) without mutating `bots_bots.model_tier`. Passing `null` explicitly forces the server global default `llm.model` even when the target `Bot` persists a non-null `modelTier`; omitting the field inherits normal precedence. Effective resolution follows strict order: explicit `turnOverrides.modelTier` (where `null` resolves directly to `defaultModel`), else `routineModelTier`, else `bot.modelTier`, else `defaultModel`, with unmapped tiers continuing to fall back to `defaultModel` and `sdkSessionId` preserved mid-thread. Self-configuration `continueAfterApply` continuations do not inherit `turnOverrides`.
