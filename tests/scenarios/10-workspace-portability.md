# Scenario S10: Declarative `Workspace Bundle` Export, Edit & Re-Import

- **Fixed spec**: `tests/specs/web-portability.spec.ts`
- **Playwright project**: `web`

## 1. Sub-features

- **`S10-1` Single-`Bot` & full-workspace deterministic YAML export**: Export a single configured `Bot` (`Model Tier`, `Run Budget`, mounted `Skill`, `Routine`, and sanitized `MCP Connector` declaration) from `ProfileDrawer` (`ProfileExportAction` → `ExportBundleDialog`) and export the full workspace from `AccountSettingsDrawer` (`PortabilitySection` → `ExportBundleDialog`), capturing real browser downloads (`page.waitForEvent('download')`).
- **`S10-2` Structural validity & secret/privacy redaction**: Assert canonical top-level YAML key order, sorted entity arrays, expected counts, sanitized connector URLs (stripped query/fragment), and strict absence of private `User Memory` / `Bot Memory`, encrypted connector header values/keys, webhook tokens, `sdkSessionId`, and credentials.
- **`S10-3` Workspace `merge` edit round-trip & reload persistence**: Edit the downloaded workspace YAML (update `Bot` `systemPrompt` and `Skill` content, add a new `Skill` and mount it), upload via `ImportBundleDialog` in default `merge` mode, inspect dry-run diff and post-import checklist, reload the browser, and confirm persisted updates and preserved existing connector mounts.
- **`S10-4` Single-`Bot` `clone` import isolation & zero silent privilege escalation**: Upload the single-`Bot` YAML via `ImportBundleDialog`, verify default `clone` mode selection, apply, reload, and confirm a collision-safe derived `Bot` (`Architect (Copy)`), deduplicated `Skill` slug (`deploy-runbook-2`), disabled-by-default cloned Webhook `Routine`, zero auto-mounted `MCP Connector`s, and zero mutation to the original `Bot`.

## 2. User-POV Entrypoints

- `ProfileDrawer` (`open-profile-drawer-btn` → `profile-export-btn`) → `ExportBundleDialog` (`export-bundle-dialog`, `export-bundle-counts`, `export-bundle-size`, `export-bundle-download-btn`).
- `AccountSettingsDrawer` (`open-settings-drawer-btn` → `portability-section` → `workspace-export-btn` / `workspace-import-btn`).
- `ImportBundleDialog` (`import-bundle-dialog`, `import-file-input`, `import-mode-clone-btn`, `import-mode-merge-btn`, `import-diff-summary`, `import-apply-btn`, `import-result-panel`, `import-post-checklist`, `import-done-btn`).
- `ConnectorModal` (`open-connectors-modal-btn`), `Group` creation modal (`create-group-btn`), `SkillPreviewModal` (`skill-preview-modal`), and `RoutinesDrawer` (`open-routines-drawer-btn`).

## 3. Playwright Driving Steps

### Preconditions

- Built workspace (`pnpm build`) and `doctor` preflight `READY`.
- `ScriptedInferenceRunner` supports `[e2e:create-bot]`, `[e2e:budget-config-bot]` (including optional `modelTier`), `[e2e:memory-save-user]`, `[e2e:memory-save]`, `[e2e:skill-create]`, and `[e2e:routine-webhook]`.

### Steps & Observable Outcomes

1. **`S10-1` Seed & Export (`tests/specs/web-portability.spec.ts`)**:
   - Register an isolated Web account (`registerEmailAccount`).
   - Create derived `Bot` `Architect` with `Model Tier` (`deep`), `Run Budget` (`6` steps, `$1.50`), private user & bot memories, mounted `Skill` (`deploy-runbook`), `Group` (`Release Squad`), Webhook `Routine` (`Nightly Audit`), and an `MCP Connector` (`Docs MCP`, URL with query/fragment and encrypted header) mounted on `Architect`.
   - Export `Architect` via `ProfileDrawer` → `profile-export-btn` → `ExportBundleDialog` and capture `bot-architect.yaml`.
   - Export workspace via `AccountSettingsDrawer` → `workspace-export-btn` → `ExportBundleDialog` and capture `bots-workspace.yaml`.
2. **`S10-2` YAML Structure & Privacy**:
   - Parse both YAML files with `parsePortableBundleText`, verify canonical top-level key order, entity counts, `Model Tier` / `Run Budget`, sanitized connector URL, and absence of private memories, secret header values, password, and runtime/token fields.
3. **`S10-3` Workspace `merge` Round-Trip**:
   - Modify `bots-workspace.yaml` (update `Architect` `systemPrompt` and `deploy-runbook` content, add `rollback-guide` `Skill`), upload via `import-file-input`, verify default `merge` mode and diff preview, apply, verify `import-post-checklist` (`import-checklist-connectors`), reload, and inspect updated `systemPrompt`, both `Skill` previews, and preserved connector mount in `ProfileDrawer`.
4. **`S10-4` Single-`Bot` `clone` Import**:
   - Upload `bot-architect.yaml` via `import-file-input`, verify default `clone` mode, collision-safe `Architect → Architect (Copy)`, deduplicated `deploy-runbook → deploy-runbook-2`, and disabled Webhook `Routine` warning, apply, verify `import-post-checklist`, reload, and confirm `Architect (Copy)` has v1 prompt, `deploy-runbook-2`, `0 / 1` connectors, disabled cloned Webhook `Routine`, and original `Architect` remains intact with v2 prompt and 2 skills.

## 4. Gotchas

- **Mutual overlay exclusion**: Clicking `profile-export-btn`, `workspace-export-btn`, or `workspace-import-btn` calls `closeAllOverlays()` before opening `ExportBundleDialog` / `ImportBundleDialog`, so the parent drawer closes automatically.
- **RFC 2606 `.invalid` connector URL**: Using `https://mcp.invalid/v1/tools?debug=1#frag` keeps the connector URL public (not blanked by `sanitizeConnectorUrl`) while ensuring background `connectors.test` probes fail DNS instantaneously with zero external traffic.
- **Sidebar locator precision**: After `clone` creates `Architect (Copy)`, locate the original `Bot` with exact regex `/^Architect$/` so `hasText: 'Architect'` does not match both `Architect` and `Architect (Copy)`.
