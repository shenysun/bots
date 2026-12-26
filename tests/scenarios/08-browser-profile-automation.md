# Scenario S8: Desktop `Browser Profile` Live Web Automation

- **Fixed specs**: `tests/specs/desktop/browser-profile.spec.ts`
- **Playwright project**: `desktop`

## 1. Sub-features

- **`S8-1` Lazy `Browser Profile` creation & personal-browser baseline**: Launch Electron with a disposable `BOTS_USER_DATA_DIR`, register an account on `Desktop Host` (`Machine Bridge` online), sign into the same account on Web, enable remote-use authorization, verify `<BOTS_USER_DATA_DIR>/browser-profile` does not exist prior to the first browser tool call, and capture a recursive file snapshot of `~/.bots/browser-profile`.
- **`S8-2` Read-only browser tools without `Execution Approval`**: Run `[e2e:browser-navigate]` to the loopback fixture `/dashboard` (redirecting to `/login`, creating `<BOTS_USER_DATA_DIR>/browser-profile` lazily), `[e2e:browser-snapshot]` (`truncated=false`, extracting `[ref=eN]` for `Username`, `Passcode`, and `Sign In`), and `[e2e:browser-screenshot]` (`image/jpeg`, `images=1`, positive dimensions) with zero approval prompts.
- **`S8-3` Cross-client `Execution Approval` — Deny `browser_action`**: With no intervening snapshot, trigger `[e2e:browser-act] fill` on `Username`, confirm `execution-approval-card` renders `浏览器操作` on both Web and Desktop, click `approval-deny` on Web, and confirm both cards dismiss with `Browser act failed (APPROVAL_DENIED)`.
- **`S8-4` Session exemption (`allow_for_session`) & exempt multi-step login**: Retry filling `Username` in the same `Thread`, click `approval-allow-session` on Desktop, then fill `Passcode` and click `Sign In` in the same `Thread` with zero additional approval prompts.
- **`S8-5` Authenticated dashboard & personal-browser isolation**: Capture `[e2e:browser-snapshot]` on `/dashboard`, confirm authenticated `fixture-user` and the `localStorage` profile marker, and assert the recursive snapshot of `~/.bots/browser-profile` is unchanged.
- **`S8-6` Full Electron restart persistence (cookie + origin-bound `localStorage`)**: Close Electron with `preserveUserDataDir: true`, relaunch Electron against the same `BOTS_USER_DATA_DIR` while keeping the loopback fixture origin fixed, wait for `Desktop Host` to reconnect online, navigate to `/dashboard` and snapshot, and verify authenticated `/dashboard` with both persisted cookie and `localStorage` marker without re-authenticating.

## 2. User-POV Entrypoints

- Two simultaneous real clients signed into the same account: manually managed Electron `Desktop Host` (`launchDesktopApp(e2eConfig, { userDataDir })`) and Web Chromium page (`webPage` on `http://127.0.0.1:5183`).
- Web `AccountSettingsDrawer` (`desktop-sidebar` → `open-settings-drawer-btn` → `account-settings-drawer` → `machine-card-*` → `machine-remote-use-toggle-*`).
- Web `Thread` composer (`chat-input`, `chat-send-btn`), transcript replies (`assistant-message`, `assistant-message-text`, `streaming-turn`), and synchronized cross-client `Execution Approval` cards (`execution-approval-card`, `approval-deny`, `approval-allow-session`).
- Zero-dependency loopback HTTP auth target (`tests/kit/browser-fixture-server.ts`) bound to `127.0.0.1:0` serving `/login` and cookie-gated `/dashboard`.

## 3. Playwright Driving Steps

### Preconditions

- Built workspace + Electron dist (`pnpm check` / `pnpm build`), `pnpm test:e2e:doctor` reports `READY`, and either Chrome/Edge or Playwright's Chromium binary (propagated via `BOTS_BROWSER_EXECUTABLE_PATH` fallback in `tests/kit/desktop-launcher.ts`) is available.
- Server runs `ScriptedInferenceRunner` wired to `tests/kit/scripted-browser.ts` (`[e2e:browser-navigate]`, `[e2e:browser-snapshot]`, `[e2e:browser-screenshot]`, `[e2e:browser-act]`), dispatching through the real `computerTools` MCP layer, `ApprovalCoordinator`, `Machine Bridge`, and Desktop `BrowserController`.

### Steps & Observable Outcomes

1. **`S8-1` (`tests/specs/desktop/browser-profile.spec.ts`)**:
   - Start one loopback fixture server (`startBrowserFixtureServer()`) and keep its ephemeral port alive for the entire test.
   - Launch Electron with a fresh `userDataDir`, register an email account on Desktop (`registerSecret(password)`), sign into the same account on `webPage`, open `account-settings-drawer`, confirm `machine-card-*` shows `在线`, ensure `machine-remote-use-toggle-*` has `aria-checked="true"`, and close the drawer.
   - Assert `<userDataDir>/browser-profile` does not exist yet and capture the recursive baseline snapshot of `~/.bots/browser-profile`.
2. **`S8-2` Read-only navigate, snapshot & screenshot**:
   - Send `[e2e:browser-navigate] <fixtureUrl>/dashboard` from `webPage`; verify zero approval cards, redirect to `/login` (`Fixture Sign In`), and `<userDataDir>/browser-profile` now exists on disk.
   - Send `[e2e:browser-snapshot]`; verify `truncated=false` and parse `[ref=eN]` refs for `Username`, `Passcode`, and `Sign In` from `assistant-message-text`.
   - Send `[e2e:browser-screenshot]`; verify `image/jpeg`, `images=1`, and positive `width` and `height` with zero approval cards.
3. **`S8-3` Deny `browser_action`**:
   - Immediately send `[e2e:browser-act] fill | <usernameRef> | fixture-user` without re-snapshotting.
   - Verify `execution-approval-card` displays `浏览器操作` on both Web and Desktop, click `approval-deny` on Web, and verify both cards hide and the reply contains `Browser act failed (APPROVAL_DENIED)`.
4. **`S8-4` `allow_for_session` & exempt login flow**:
   - Retry `[e2e:browser-act] fill | <usernameRef> | fixture-user` in the same `Thread`, click `approval-allow-session` on Desktop, and confirm both cards hide and `fill` succeeds.
   - Send `[e2e:browser-act] fill | <passcodeRef> | fixture-passcode-117` and `[e2e:browser-act] click | <signInRef>` in the same `Thread`, verifying zero additional approval cards.
5. **`S8-5` Authenticated dashboard & isolation check**:
   - Send `[e2e:browser-snapshot]` and confirm `/dashboard` (`Fixture Dashboard`) renders `fixture-user` and the `localStorage` marker (`profile-persisted-117`).
   - Re-snapshot `~/.bots/browser-profile` and assert it is deeply identical to the pre-launch baseline.
6. **`S8-6` Restart persistence**:
   - Close Electron with `preserveUserDataDir: true` and relaunch Electron against the exact same `userDataDir`.
   - Wait for Desktop to reconnect and confirm `machine-card-*` shows `在线` in `webPage`.
   - Send `[e2e:browser-navigate] <fixtureUrl>/dashboard` and `[e2e:browser-snapshot]` against the same running fixture origin; verify authenticated `/dashboard` with both persisted cookie and `localStorage` marker without re-authenticating.

## 4. Gotchas

- **Single loopback origin across restart**: Keep the same `startBrowserFixtureServer()` instance and ephemeral port open across the Desktop Electron restart so both host-bound cookies and origin-bound `localStorage` persist cleanly.
- **Persistent cookie attribute**: Chromium discards session-only cookies when `BrowserController` closes cleanly on Electron shutdown; the loopback fixture must issue a persistent cookie (`Max-Age`) while avoiding `EvidenceGuardReporter` secret patterns (never `bots_session`, `Bearer`, or sensitive JSON keys).
- **Evidence boundary & CI scope (`ADR-0016`)**: `S8` covers `Desktop Host` `Browser Profile` automation under `ScriptedInferenceRunner` and runs locally and at `spec-final` (the default GitHub Actions `e2e-web` job runs `--project=web` only). `Cloud Sandbox` browser execution and live CDP streaming remain tracked under `G4` and `G5` in `GAP_LEDGER.md`.
- **Single-session exemption scope**: All `browser_act` turns must execute inside one Web `Thread` (single `sessionId`) so `allow_for_session` exempts the subsequent `fill` and `click` calls without leaking across threads or sessions.
