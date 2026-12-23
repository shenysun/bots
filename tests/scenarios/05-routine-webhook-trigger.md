# Scenario S5: `Routine` Webhook `Trigger` Run in Bound `Thread`

- **Fixed spec**: `tests/specs/web-routine-webhook.spec.ts`
- **Playwright project**: `web`

## 1. Sub-features

- **`S5-1` Webhook `Routine` creation via `Self-Configuration`**: Create a Webhook-triggered `Routine` bound to the active 1v1 `Thread` and confirm it appears in the Routines drawer with `Webhook` trigger badge.
- **`S5-2` Webhook token rotation & unauthorized rejection**: Rotate the Webhook `Trigger` token via UI modal, register the rotated token with the credential guard, dismiss the modal, and confirm an invalid Bearer token is rejected with HTTP `401`.
- **`S5-3` External Webhook `POST`, bound `Thread` output & reload/status sync**: `POST` a valid JSON payload with the rotated Bearer token to `/api/webhooks/routines/:id`, verify HTTP `202`, observe the `Routine` trigger badge (`Webhook 例程`) and assistant reply in the bound `Thread`, verify reload persistence, and confirm `lastRunStatus` updates to `成功` in the Routines drawer.

## 2. User-POV Entrypoints

- Web `Thread` composer (`chat-input`, `chat-send-btn`) invoking `Self-Configuration` (`create_routine`).
- Sidebar Routines drawer trigger (`open-routines-drawer-btn`) → `routines-drawer` → `routine-card-*` (`routine-rotate-*`, `routine-status-*`, `close-routines-drawer-btn`) and rotation modal (`routine-rotate-dialog`, `rotated-webhook-url`, `rotated-webhook-token`, `dismiss-rotated-webhook-btn`).
- External HTTP Webhook `Trigger` endpoint: `POST /api/webhooks/routines/<routineId>` with `Authorization: Bearer <token>`.
- Bound `Thread` transcript displaying `routine-message-badge` (`routine-trigger-kind`, `routine-message-name`) and `assistant-message-text`.

## 3. Playwright Driving Steps

### Preconditions

- Built workspace (`pnpm build`) and `doctor` preflight `READY`.
- `ScriptedInferenceRunner` translates `[e2e:routine-webhook] <name> | <prompt>` into a real `request.selfConfigTools.invoke('create_routine', { name, prompt, triggerKind: 'webhook' })` call.

### Steps & Observable Outcomes

1. **`S5-1` (`tests/specs/web-routine-webhook.spec.ts`)**:
   - Register a fresh Web account (`registerSecret(password)`) and send `[e2e:routine-webhook] <routineName> | <routinePrompt>`.
   - Observe confirmation text `Created webhook routine "<routineName>".`.
   - Open `routines-drawer` via `open-routines-drawer-btn` and observe `routine-card-*` containing `<routineName>` and `Webhook`.
2. **`S5-2` Token rotation & auth boundary**:
   - Click `routine-rotate-*` to open `routine-rotate-dialog`, extract `rotated-webhook-url` and `rotated-webhook-token`, immediately call `registerSecret(webhookToken)`, and dismiss both modal and drawer.
   - Verify URL pathname matches `/api/webhooks/routines/...`.
   - Send `POST` with `Authorization: Bearer invalid-webhook-token-value` and assert HTTP `401`.
3. **`S5-3` Authorized Webhook `Trigger` execution**:
   - Send `POST` with `Authorization: Bearer <webhookToken>` and JSON body containing a unique `release` tag; assert HTTP `202` and `{ accepted: true, routineId }`.
   - Observe `routine-message-badge` in the bound `Thread` with `routine-trigger-kind` equal to `Webhook 例程` and `routine-message-name` equal to `<routineName>`, followed by `assistant-message-text` containing both `<routinePrompt>` and the `release` tag.
   - Reload the page (`page.reload()`) and confirm both badge and reply persist.
   - Re-open `routines-drawer` and confirm `routine-status-*` displays `成功`.

## 4. Gotchas

- **Webhook secret hygiene**: Rotated Webhook tokens use the `rtk_` prefix, which `EvidenceGuardReporter` explicitly flags if leaked into any text/JSON artifact; always call `registerSecret(webhookToken)` and dismiss the dialog before any failure snapshot could capture it.
- **Routine metadata tag stripping**: `ScriptedInferenceRunner` strips the `<bots_routine meta="..." />` prefix when generating deterministic replies while preserving the user-visible routine prompt and incoming payload.
- **Real HTTP URL routing**: The test hits `e2eConfig.serverUrl + parsedWebhookUrl.pathname` so it exercises the isolated E2E server directly regardless of external/custom port overrides.
