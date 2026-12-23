# Scenario S4: `Artifact` Creation, Sandboxed Preview & Space Pinning

- **Fixed spec**: `tests/specs/web-artifact.spec.ts`
- **Playwright project**: `web`

## 1. Sub-features

- **`S4-1` HTML `Artifact` creation & split-screen preview**: Instruct the `Bot` to create an interactive HTML `Artifact`, observe the inline `Artifact` card (`HTML`, `v1`) in the `Thread`, and confirm the split-screen preview panel auto-opens.
- **`S4-2` Opaque-origin sandboxed iframe execution & source toggle**: Verify the HTML `Artifact` renders inside an iframe with `sandbox="allow-scripts"` and `referrerpolicy="no-referrer"`, confirm `window.origin === 'null'` while interactive DOM clicks work, and toggle cleanly between Source and Preview modes.
- **`S4-3` Sidebar `Space` pinning, full-screen view, reload persistence & unpinning**: Pin the `Artifact` to sidebar `Space`, open it in full-screen mode, reload the page and verify the pinned `Space` persists, then unpin it and verify re-opening from the inline `Thread` card returns to unpinned split mode.

## 2. User-POV Entrypoints

- Web `Thread` view after email account registration (`chat-input`, `chat-send-btn`).
- Inline `Artifact` card (`[data-artifact-card="true"]`) and split/full preview panel (`artifact-preview-panel`, `artifact-preview-title`, `artifact-preview-kind`, `artifact-html-iframe`, `artifact-mode-source-btn`, `artifact-mode-preview-btn`, `artifact-source-view`, `artifact-pin-btn`).
- Desktop sidebar Spaces section (`desktop-sidebar` → `sidebar-spaces-section` → `sidebar-space-item`).

## 3. Playwright Driving Steps

### Preconditions

- Built workspace (`pnpm build`), `doctor` preflight `READY`, and desktop viewport (`1280x800`, configured in `tests/playwright.config.ts`) so split-screen auto-open applies.
- `ScriptedInferenceRunner` translates `[e2e:artifact] <title> | <html>` into a real `request.artifactTools.invoke('artifact_create', ...)` call.

### Steps & Observable Outcomes

1. **`S4-1` (`tests/specs/web-artifact.spec.ts`)**:
   - Register a fresh Web account (`registerSecret(password)`) and submit `[e2e:artifact] <title> | <html>` containing an interactive counter button and `window.origin` probe.
   - Observe inline `[data-artifact-card="true"]` showing `<title>`, `HTML`, and `v1`.
   - Observe `artifact-preview-panel` visible with `data-mode="split"`, `artifact-preview-title` matching `<title>`, and `artifact-preview-kind` equal to `HTML`.
2. **`S4-2` Sandboxed iframe & Source toggle**:
   - Assert `artifact-html-iframe` has `sandbox="allow-scripts"` (without `allow-same-origin`) and `referrerpolicy="no-referrer"`.
   - Inside `frameLocator('[data-testid="artifact-html-iframe"]')`, assert `#origin-status` displays `origin:null`, click `#inc-btn`, and observe text change from `Count: 0` to `Count: 1`.
   - Click `artifact-mode-source-btn` and verify `artifact-source-view` contains `<title>`, then click `artifact-mode-preview-btn` and confirm the iframe returns.
3. **`S4-3` Sidebar `Space` pin/reload/unpin**:
   - Assert `artifact-pin-btn` has `aria-pressed="false"`, click it, and observe `aria-pressed="true"` plus `<title>` appearing under `sidebar-spaces-section` (`sidebar-space-item`).
   - Click `sidebar-space-item` and observe `artifact-preview-panel` switch to `data-mode="full"`.
   - Reload the page (`page.reload()`) and verify `sidebar-space-item` persists.
   - Re-open the pinned `Space`, click `artifact-pin-btn` to unpin, observe `sidebar-spaces-section` and `artifact-preview-panel` hide, then click the inline `Thread` card to confirm split mode with `aria-pressed="false"`.

## 4. Gotchas

- **Opaque-origin security invariant**: The iframe must keep `sandbox="allow-scripts"` without `allow-same-origin` so untrusted HTML `Artifact` content cannot read host cookies or origin storage (`origin:null` proves this in a real browser).
- **Viewport dependency**: Split-screen auto-open (`data-mode="split"`) depends on the desktop viewport (`1280x800`); narrow viewports use different layout modes.
