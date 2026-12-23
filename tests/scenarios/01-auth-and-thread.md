# Scenario S1: Auth & 1v1 `Thread` Streaming / Reload

- **Fixed specs**: `tests/specs/web-auth-and-thread.spec.ts` (`@smoke`), `tests/specs/web-live.spec.ts` (`@live`, opt-in)
- **Playwright project**: `web`

## 1. Sub-features

- **`S1-1` Dev-login & 1v1 `Thread` turn persistence**: Authenticate with dev-login, send a message to the default `Bot`, observe streamed reply in the `Thread`, reload the page, verify transcript recovery, and log out.
- **`S1-2` Email registration, sign-in & 1v1 `Thread` reload recovery**: Register a fresh account with email/password, log out, sign back in with the same credentials, exchange a 1v1 `Thread` turn, and verify persistence across browser reload.
- **`S1-3` Opt-in live Claude Agent SDK turn (`@live`)**: When `E2E_LIVE=1` is set with valid provider credentials, send an unscripted prompt through the real `ClaudeSdkInferenceRunner` and confirm the live reply persists across reload.

## 2. User-POV Entrypoints

- Web application root (`/`) on the isolated E2E Web origin (`http://127.0.0.1:5183` by default).
- Auth screen controls: dev-login button (`dev-login-btn`), register/login mode switch (`mode-register-btn`, `mode-login-btn`), credential form (`display-name-input`, `email-input`, `password-input`, `auth-submit-btn`).
- Main workspace shell: `desktop-sidebar` (`bot-item`, `logout-btn`), `Thread` composer (`chat-input`, `chat-send-btn`), and transcript viewport (`chat-scroll-area`, `assistant-message-text`).

## 3. Playwright Driving Steps

### Preconditions

- `pnpm build` completed and E2E preflight (`doctor`) reports `READY` on isolated ports (`3100` server / `5183` web).
- Default server runs with `ENABLE_DEV_LOGIN=true`, memory repository, and `ScriptedInferenceRunner` (unless `E2E_LIVE=1` for `S1-3`).

### Steps & Observable Outcomes

1. **`S1-1` (`tests/specs/web-auth-and-thread.spec.ts`)**:
   - Navigate to `/` and click `dev-login-btn`.
   - Observe the default `Bot` item visible in `desktop-sidebar` and `chat-input` ready.
   - Fill a unique prompt in `chat-input` and click `chat-send-btn`.
   - Observe streamed `assistant-message-text` matching `Scripted reply to: <prompt>`.
   - Reload the page (`page.reload()`) and observe both the user prompt in `chat-scroll-area` and the persisted `assistant-message-text`.
   - Click `logout-btn` and observe return to the auth view (`dev-login-btn` visible).
2. **`S1-2` (`tests/specs/web-auth-and-thread.spec.ts`)**:
   - Register a unique email and password via `mode-register-btn` and `registerSecret(password)`.
   - Confirm workspace loads (`chat-input` visible), click `logout-btn`, then sign back in via `mode-login-btn` with the registered credentials.
   - Send a unique prompt in the 1v1 `Thread`, verify streamed reply, reload, and verify both messages remain rendered.
3. **`S1-3` (`tests/specs/web-live.spec.ts`)**:
   - Skips explicitly when `E2E_LIVE` is not `'1'` (reported as `SKIPPED`, never `PASS`).
   - When `E2E_LIVE=1`, logs in via `dev-login-btn`, sends a unique token echo prompt, verifies the response contains the exact token and does not start with `Scripted reply to:`, and confirms persistence after `page.reload()`.

## 4. Gotchas

- **Credential hygiene**: Always pass synthetic test passwords to `registerSecret(password)` so `EvidenceGuardReporter` fails the run if any password leaks into text/JSON artifacts.
- **Honest `@live` reporting**: Default `pnpm test:e2e` and CI skip `S1-3`; never count skipped `@live` tests as passing live SDK coverage.
- **No port reuse**: If a daily dev server occupies `3100` or `5183`, `doctor` aborts before running any test rather than silently testing a stale process.
