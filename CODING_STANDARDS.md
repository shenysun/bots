# Coding Standards

Judgement-call invariants enforced during `/code-review` and acceptance review. Mechanical checks (`< 600` lines per source file, banned type escapes, `console.log`, secrets, Drizzle journal continuity, and `src` + `tests` typechecking) run automatically via `pnpm check` and `.githooks/pre-commit`.

## 1. State-before-Broadcast

Persist every database mutation, `SessionStore` flush, and run lease transition (`await`) **before** emitting any WebSocket event (`chat.run.*`, `bots.*`, `threads.*`, `execution.target.updated`). A client reacting immediately upon receiving the frame must observe settled state and a released lock.

Async status broadcasts for a single user must be **ordered and monotonic in generation**: emit `execution.target.updated` frames in a settled, non-decreasing sequence (never fire-and-forget two updates that can interleave), and `await` the final broadcast before emitting the terminal completion event of the run (`chat.run.completed`). Otherwise a client can observe a stale target status arriving after the run already finished, or a completed run whose status frame is still in flight.

## 2. Two-phase Async Teardown

Track asynchronous teardown (`rm`, `kill`, `close`) in in-memory registries via an explicit `releasing: Promise<void>` entry until cleanup settles, deleting the map entry in `finally` only if the entry reference still matches. Concurrent acquirers `await` `releasing` before creating a replacement handle, and status queries treat `releasing` entries as inactive.

## 3. Immutable State Transitions

Return new objects and collections across state transitions (`client-core` stores, transcript projections, repository records) rather than mutating inputs or shared references in place.

## 4. Protocol-First Seam Contracts

Define every cross-process payload and error code in `@bots/protocol` Zod schemas first, and type both `@bots/server` handlers and `@bots/client-core` stores from those inferred types.

## 5. Agent-First, Thin Plumbing

Expose minimal tools and capabilities to the Bot so the Agent handles intent, natural-language routing, pasted structured payloads (e.g. `mcp.json`), configuration, and multi-step orchestration; keep server and UI layers as thin plumbing.

Do not build deterministic rule engines, regex/keyword intent parsers, input sniffers, command-allowlist parsers, or manual CRUD forms/state machines for decisions the Agent can make directly. Reserve deterministic code gates strictly for security and trust boundaries (`Execution Approval`, authentication, secret handling, and destructive confirmations).

## 6. Shared Test Fixtures for Cross-Feature State

In `@bots/ui` tests, build `ClientState` fixtures via `createTestClientState(overrides)` (`packages/ui/tests/support/test-client-state.ts`, derived from `INITIAL_CLIENT_STATE`) instead of hand-writing full `ClientState` object literals, so parallel specs adding fields to `ClientState` do not break unrelated UI test suites on merge.
