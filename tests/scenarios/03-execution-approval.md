# Scenario S3: Cross-Client `Execution Approval` & `Human Handoff`

- **Fixed specs**:
  - `tests/specs/desktop/execution-approval.spec.ts` (`desktop` project)
  - `tests/specs/desktop/trash-safe-deletion.spec.ts` (`desktop` project)
  - `tests/specs/web-browser-live-handoff.spec.ts` (`web` project)

## 1. Sub-features

- **`S3-1` Remote-use authorization of online `Desktop Host`**: Sign into the same account on both Electron (`Desktop Host`) and Web browser, confirm the `Desktop Host` is online via `Machine Bridge`, and enable remote-use authorization.
- **`S3-2` Cross-client `Execution Approval` — Approve path**: Trigger a side-effecting shell tool call from the Web `Thread`, verify the approval card appears on both Web and Desktop with zero side effect before approval, click Allow Once on Desktop, and verify both cards dismiss and the real shell command writes the proof file and returns stdout to the `Thread`.
- **`S3-3` Cross-client `Execution Approval` — Deny path**: Trigger a second side-effecting shell tool call from Web, click Deny on Web, verify both cards dismiss, observe `Shell failed (APPROVAL_DENIED)` in the `Thread`, and verify the proof file was never created.
- **`S3-4` Cross-device `Human Handoff` (Resume & Deny) & `browser_live` ticket boundary**: Trigger `[e2e:handoff]` from Web Device A, verify the `人工接管` card syncs to Web Device B without `approval-allow-session`, open `browser-live-view-panel` gracefully on `InMemoryCloudSandboxDriver`, resume from Device B, trigger a second handoff and deny from Device B without aborting the Thread, and confirm `POST /api/auth/ws-ticket` rejects `purpose: 'browser_live'`.
- **`S3-5` Cross-client Trash-Safe Deletion & `Destructive Action Preview`**: Trigger `[e2e:delete_path]` from Web against nested fixture files in `tempDir` with isolated `BOTS_TEST_TRASH_DIR`, verify inline `ExecutionApprovalCard` and synced `AttentionApprovalCard` display counts, bytes, mode badge, and paths while hiding `approval-allow-session` and raw `<pre>`, confirm Deny leaves files intact, Trash Approve relocates into isolated `BOTS_TEST_TRASH_DIR`, and Permanent Approve (`permanent: true`) removes directly without touching `BOTS_TEST_TRASH_DIR`.

## 2. User-POV Entrypoints

- Two simultaneous real clients signed into the same account: Electron `Desktop Host` window (`desktop.window`) and Web Chromium page (`webPage` on `http://127.0.0.1:5183`).
- Web Account & Device Settings (`open-settings-drawer-btn` → `account-settings-drawer` → `machine-card-*` → `machine-remote-use-toggle-*`).
- Web `Thread` composer (`chat-input`, `chat-send-btn`) and synchronized in-band `Execution Approval` cards (`execution-approval-card`, `approval-allow-once`, `approval-deny`) rendered in both Web and Desktop conversation streams.

## 3. Playwright Driving Steps

### Preconditions

- Built workspace + Electron dist (`pnpm build`), `doctor` preflight `READY`, and disposable `tempDir` fixture for filesystem side-effect proofs.
- Server runs `ScriptedInferenceRunner`, which translates `[e2e:shell] <command>` into a real `request.computerTools.invoke('shell', { command })` call routed through `ApprovalCoordinator` and `Machine Bridge`.

### Steps & Observable Outcomes

1. **`S3-1` (`tests/specs/desktop/execution-approval.spec.ts`)**:
   - Register a fresh account in the Electron Desktop window (`registerSecret(password)`) so its `Machine Bridge` connects.
   - Sign into the exact same account in `webPage`, open `account-settings-drawer`, confirm `machine-card-*` shows `在线`, ensure `machine-remote-use-toggle-*` has `aria-checked="true"`, and close the drawer.
2. **`S3-2` Approve path**:
   - Verify `approveProofFile` does not exist in `tempDir`.
   - Submit `[e2e:shell] printf ... > <approveProofFile> && printf ...` from `webPage`.
   - Observe `execution-approval-card` (showing `Shell`) visible on **both** `webPage` and `desktopWin`, and re-assert `approveProofFile` still does not exist before approval (trust boundary gate-before-dispatch).
   - Click `approval-allow-once` on `desktopWin`.
   - Observe both approval cards hide, `webPage` renders `assistant-message-text` containing `Shell executed:` and stdout marker, and `approveProofFile` exists with the exact expected content.
3. **`S3-3` Deny path**:
   - Submit a second `[e2e:shell]` command targeting `denyProofFile` from `webPage`.
   - Observe `execution-approval-card` visible on both clients, then click `approval-deny` on `webPage`.
   - Observe both approval cards hide, `webPage` renders `Shell failed (APPROVAL_DENIED)`, and `denyProofFile` does not exist on disk.

## 4. Gotchas

- **Trust boundary assertion order**: Always assert `existsSync(approveProofFile) === false` *after* the approval card is visible and *before* clicking Allow Once, proving the side effect was gated prior to dispatch.
- **No `Bot` auto-routing assumptions**: Remote-use authorization (`aria-checked="true"`) must be confirmed before sending `[e2e:shell]` so the `Execution Target` routes to the online `Desktop Host` instead of falling back to `Cloud Sandbox`.
- **Concurrency model pairing**: Any change to `ApprovalCoordinator`, `Machine Bridge` `Connection Generation`, or `Tombstone` replay should also run `pnpm test:models` (`ExecutionApproval.tla`, `MachineBridge.tla`).
