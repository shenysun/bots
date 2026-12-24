# Config-driven Model Tiering for Bots and Routines

Persist coarse-grained `Model Tier` values (`fast`, `balanced`, `deep`, or `null`) on `bots_bots` and `bots_routines`, never raw provider model IDs. Server configuration (`llm.tiers.fast`, `llm.tiers.balanced`, `llm.tiers.deep` and matching `BOTS_LLM_TIER_FAST`, `BOTS_LLM_TIER_BALANCED`, `BOTS_LLM_TIER_DEEP` environment variables) maps each tier to a concrete model identifier. Every unset value and every unmapped tier falls back to the global `llm.model` (`BOTS_LLM_MODEL`).

A single resolver computes `model = tiers[routineTier ?? botTier] ?? defaultModel` per turn. `Routine` overrides apply to both direct `Thread` turns and multi-responder `Group` relays, and survive automatic `continueAfterApply` continuations so a `Routine` that updates a `Bot` finishes its follow-up under the same override. When a `Bot` changes tier mid-thread, the orchestrator preserves `sdkSessionId` and passes the new `options.model` on the next `query()` call, matching the Claude Agent SDK contract.

Users select or clear tiers through `Self-Configuration` MCP tools (`update_self_bot`, `create_bot`, `create_routine`, `update_routine`); `reset_self_bot` clears `modelTier` back to `null`. `Profile Drawer` and `RoutinesDrawer` display read-only stored tier badges without form controls, preserving `CODING_STANDARDS.md §5`. Marketplace `Bot Listing` snapshots omit `modelTier`, and installed clones start with `modelTier: null`.

## Considered Options

- **Persist raw provider model IDs on `bots_bots` and `bots_routines`**: Rejected because rows couple to proxy-specific model identifiers, break on model upgrades, and invite unvalidated free-form model inputs.
- **Reject mutations when a tier has no configured mapping**: Rejected for runtime portability; deployments share schemas while differing in configured model tiers. Runtime fallback keeps turns runnable without failing stored configurations. A non-blocking warning in the MCP tool result can surface unmapped selections without introducing a hard error contract.
- **Include `modelTier` in `Bot Listing` snapshots**: Rejected to preserve the existing snapshot allowlist and keep installed clones inheriting the installer's default cost posture.
- **Add per-model tuning controls (temperature, thinking budget, max tokens) in drawers**: Rejected under `CODING_STANDARDS.md §5` and issue #73 scope.
