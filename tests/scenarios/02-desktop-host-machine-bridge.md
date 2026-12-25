# Scenario S2: `Desktop Host` Startup & `Machine Bridge` Online

- **Fixed specs**: `tests/specs/desktop/smoke.spec.ts` (`@smoke`), `tests/specs/desktop/remote-only-mode.spec.ts`
- **Playwright project**: `desktop`

## 1. Sub-features

- **`S2-1` Isolated Electron `Desktop Host` launch**: Boot the built `apps/desktop` Electron binary with a disposable `BOTS_USER_DATA_DIR` applied before `requestSingleInstanceLock()`, verifying the renderer loads cleanly against the E2E server.
- **`S2-2` Live `Machine Bridge` registration & status**: Register a fresh user account inside the Electron app and observe the local `Desktop Host` automatically connect over `/ws/machine` and appear online (`在线`) with its remote-use authorization toggle in Account & Device Settings.
- **`S2-3` `Remote-Only Mode` opt-in, live switching & restart persistence**: Opt into `Remote-Only Mode` on sign-in so cloud chat completes with zero registered `Desktop Host`, switch live to `desktop_host` (online) and back to `remote_only` (offline + tray status `Bots Desktop — Remote-Only` without `Allow Remote Use`), and confirm relaunching against the preserved `BOTS_USER_DATA_DIR` restores the authenticated session without connecting `/ws/machine`.

## 2. User-POV Entrypoints

- Electron Desktop main window launched by `tests/kit/desktop-launcher.ts` pointing `BOTS_SERVER_URL` at `http://127.0.0.1:3100`.
- Auth view inside the Electron renderer (`mode-register-btn`, `display-name-input`, `email-input`, `password-input`, `auth-submit-btn`).
- Sidebar settings trigger (`open-settings-drawer-btn`) opening `account-settings-drawer`, displaying `machine-card-*` and `machine-remote-use-toggle-*`.

## 3. Playwright Driving Steps

### Preconditions

- Workspace packages and Electron bundles built (`pnpm build`, producing `apps/desktop/dist/main/index.mjs`, `dist/preload/index.cjs`, and `dist/renderer/index.html`).
- E2E preflight (`doctor`) reports `READY`; headless Linux environments run under `xvfb-run -a`.

### Steps & Observable Outcomes

1. **`S2-1` & `S2-2` (`tests/specs/desktop/smoke.spec.ts`)**:
   - Fixture `desktop` spawns Electron with a fresh temporary `BOTS_USER_DATA_DIR` and asserts `app.getPath('userData')` resolves to that isolated directory.
   - Wait for `mode-register-btn` in the Electron window, register a unique account (calling `registerSecret(password)`), and wait for `chat-input` to confirm authenticated workspace startup.
   - Click `open-settings-drawer-btn` inside `desktop-sidebar` and observe `account-settings-drawer`.
   - Observe the first `machine-card-*` visible with online text (`在线`) and a visible `machine-remote-use-toggle-*` control.
   - Teardown gracefully closes Electron (falling back to `SIGTERM`/`SIGKILL` if hung) and deletes only the disposable `userData` directory.

2. **`S2-3` (`tests/specs/desktop/remote-only-mode.spec.ts`)**:
   - Launch Electron with a dedicated `BOTS_USER_DATA_DIR`, enable `auth-remote-only-toggle` before registration, and verify `profile-drawer-machines-empty` plus a completed cloud chat turn on the default `Bot`.
   - Toggle `settings-host-mode-toggle` off (`desktop_host`) and confirm `machine-card-*` connects (`在线`) and `__botsTrayMenu` exposes `remote-use`.
   - Toggle `settings-host-mode-toggle` back on (`remote_only`) and confirm the user remains authenticated, `machine-card-*` updates to `离线`, and `__botsTrayMenu` reports `Bots Desktop — Remote-Only` without `remote-use`.
   - Close Electron with `preserveUserDataDir: true`, relaunch against the same `BOTS_USER_DATA_DIR`, and verify authenticated `remote_only` recovery with the machine still `离线`.

## 4. Gotchas

- **Single-instance lock & personal profile safety**: `BOTS_USER_DATA_DIR` MUST be applied in `apps/desktop/src/main/` before `app.requestSingleInstanceLock()`, or running a personal Bots Desktop instance will hijack the E2E launch or corrupt local `Desktop Host` state.
- **Sanitized launch environment**: `desktop-launcher.ts` strips `ELECTRON_RUN_AS_NODE` and `BOTS_RENDERER_DEV_URL` so Electron always boots the built `dist/renderer/index.html` instead of failing or hitting a stale Vite dev server.
- **Built dist required**: Editing `apps/desktop` without running `pnpm build` (or `pnpm --filter @bots/desktop build`) leaves `desktop-launcher.ts` testing stale Electron bundles or failing pre-launch checks.
