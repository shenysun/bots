# Scenario S6: `Group` Multi-Bot Creation, Routing & Reload Persistence

- **Fixed specs**: `tests/specs/web-group-routing.spec.ts`
- **Playwright project**: `web`

## 1. Sub-features

- **`S6-1` Derived `Bot` creation & 3-member `Group` UI setup**: Create two derived `Bot` instances (`Coder`, `Reviewer`) via `Self-Configuration` (`create_bot`) in the default `Bot` `Thread`, confirm live sidebar updates, and create a 3-member `Group` (`Prime`, `Coder`, `Reviewer`) via the `Group` modal.
- **`S6-2` Reverse-order explicit `@`-mention relay & shared context**: Send `@Reviewer @Coder ...`, confirm `Reviewer` replies first and `Coder` replies second with prior speaker context (`(saw: Reviewer)`) delivered through `buildGroupTurnPrompt`.
- **`S6-3` Structured `@全员` pill routing**: Toggle the `@全员` pill (`mention-all-pill`), send an unmentioned prompt, and confirm all 3 members reply in `Group` member order (`Prime`, `Coder`, `Reviewer`).
- **`S6-4` Unmentioned auto-routing & last-speaker fallback**: Send a plain-word unmentioned prompt naming `Coder` and `Reviewer` (without `@`) to exercise `GroupResponderRouter`, then send a generic unmentioned prompt naming no `Bot` to verify `selectFallbackResponder` routes to the last assistant speaker (`Reviewer`).
- **`S6-5` Reload persistence & speaker attribution recovery**: Reload the Web page, reopen the `Group` from `desktop-sidebar`, and confirm all 8 ordered replies and `group-speaker-bar` attributions persist cleanly.

## 2. User-POV Entrypoints

- Web application root (`/`) on the isolated E2E Web origin (`http://127.0.0.1:5183` by default), using a freshly registered email account (`registerEmailAccount`).
- Desktop sidebar (`desktop-sidebar`): `bot-item`, `create-group-btn`, `group-item`.
- `Group` creation modal (`group-modal`): `group-name-input`, `group-member-option` (`aria-pressed`), `group-submit-btn`.
- `Group` composer & transcript: `mention-bar`, `mention-all-pill`, `chat-input`, `chat-send-btn`, `streaming-turn`, `assistant-message`, `group-speaker-bar`, `assistant-message-text`.

## 3. Playwright Driving Steps

### Preconditions

- `pnpm build` completed and E2E preflight (`pnpm test:e2e:doctor`) reports `READY` on isolated ports (`3100` server / `5183` web).
- Scripted E2E server runs with `ScriptedInferenceRunner` (supporting `[e2e:create-bot]` and `unwrapGroupTurnPrompt`) and `ScriptedGroupResponderRouter`.

### Steps & Observable Outcomes

1. **`S6-1` (`tests/specs/web-group-routing.spec.ts`)**:
   - Register a fresh email account via `registerEmailAccount` (registering the synthetic password via `registerSecret`).
   - Send `[e2e:create-bot] Coder | Implements TypeScript changes` and `[e2e:create-bot] Reviewer | Audits release readiness` in the default `Prime` `Thread`; confirm both `Bot` items appear live in `desktop-sidebar`.
   - Click `create-group-btn`, fill `group-name-input`, ensure all three `group-member-option` buttons (`Prime`, `Coder`, `Reviewer`) have `aria-pressed="true"`, and submit via `group-submit-btn`.
   - Confirm the modal closes, the new `group-item` appears in `desktop-sidebar`, and `mention-bar` is visible in the active `Group` stage.
2. **`S6-2` (`tests/specs/web-group-routing.spec.ts`)**:
   - Fill `@Reviewer @Coder Review release plan` into `chat-input` and click `chat-send-btn`.
   - Wait for 2 `assistant-message` entries and `streaming-turn` hidden; confirm `Reviewer` is first and `Coder` is second with `(saw: Reviewer)` in `assistant-message-text`.
3. **`S6-3` (`tests/specs/web-group-routing.spec.ts`)**:
   - Click `mention-all-pill` (confirm `aria-pressed="true"`), send `Share release readiness update`, and wait for 3 more replies (total 5) in member order: `Prime`, `Coder`, `Reviewer`.
4. **`S6-4` (`tests/specs/web-group-routing.spec.ts`)**:
   - Send `Please have Coder and Reviewer inspect the changelog` (no `@`) and confirm `Coder` then `Reviewer` reply (total 7).
   - Send `Any final blocker before we tag the release?` (no `Bot` named) and confirm fallback routes solely to `Reviewer` (total 8).
5. **`S6-5` (`tests/specs/web-group-routing.spec.ts`)**:
   - Run `page.reload()`, click the created `group-item` in `desktop-sidebar`, and assert all 8 `assistant-message` items retain their exact `group-speaker-bar` and `assistant-message-text` order.

## 4. Gotchas

- **Pre-selected members in `GroupModal`**: Opening create mode automatically pre-selects the first `min(2, bots.length)` `Bot` items (`aria-pressed="true"`). Always inspect `aria-pressed` before clicking `group-member-option` so already-selected members are not accidentally toggled off.
- **Click `chat-send-btn` for inline `@`-mentions**: Pressing `Enter` while the inline `@`-mention autocomplete popover is open selects a candidate instead of submitting the message; always click `chat-send-btn`.
- **Desktop sidebar scoping**: Scope `bot-item`, `group-item`, and `create-group-btn` locators under `[data-testid="desktop-sidebar"]` because the mobile drawer mounts a duplicate sidebar DOM tree.
- **Reload session restoration**: Reloading `/` resets to the default `Bot` `Thread`; explicitly click the `group-item` in `desktop-sidebar` after `page.reload()` to verify persisted `Group` history.
