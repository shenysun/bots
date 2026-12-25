# Scenario S7: `Skill` Mounting, Authoring, Materialization & Deletion

- **Fixed specs**: `tests/specs/web-skill-mounting.spec.ts`
- **Playwright project**: `web`

## 1. Sub-features

- **`S7-1` `Self-Configuration` authoring & `Profile Drawer` Markdown preview**: Create a reusable `Skill` via `create_skill` mounted on the default `Bot`, verify `Profile Drawer` (`profile-drawer-skills`, `profile-drawer-skills-count`, `profile-skill-item-*`), and open `SkillPreviewModal` to inspect `skill-preview-name`, `skill-preview-slug`, and rendered `skill-preview-content`.
- **`S7-2` `SKILL.md` disk materialization & lease recreation on update (`ADR-0016` boundary)**: Run `[e2e:skill-probe]` to confirm `mountedSkillSlugs` and materialized `<claudeConfigDir>/skills/<slug>/SKILL.md` body (YAML frontmatter stripped) with `cfg1`, update the `Skill` via `update_skill`, and re-probe to prove a fresh `SessionLease` directory (`cfg2 !== cfg1`) with updated v2 instructions.
- **`S7-3` Multi-`Bot` mounting & `AccountSettingsDrawer` badges**: Create a derived `Bot` (`Ops Bot`) via `create_bot`, mount the `Skill` onto `Ops Bot` via `set_bot_skills`, confirm dual `Bot` badges (`account-skill-bot-badge-*`) in `AccountSettingsDrawer`, and switch to `Ops Bot` to confirm both `Profile Drawer` and `[e2e:skill-probe]` reflect the mounted `Skill`.
- **`S7-4` Reload persistence & per-`Bot` unmount isolation**: Reload the Web page, verify `Profile Drawer`, `AccountSettingsDrawer` badges, and `[e2e:skill-probe]` persist across reload, then unmount the `Skill` from `Prime` (`set_bot_skills` with `[]`) and confirm `Prime` shows `profile-drawer-skills-empty` and a fresh `cfg` with `files=none` while `Ops Bot` remains mounted.
- **`S7-5` Account-wide two-step UI deletion (`skills.delete` WS RPC)**: Delete the `Skill` via two-step confirmation in `AccountSettingsDrawer` (`account-skill-delete-*` -> `account-skill-delete-confirm-*`), confirm `account-skills-empty`, and verify `Ops Bot`'s `Profile Drawer` and `[e2e:skill-probe]` both immediately reflect unmounted/deleted state.

## 2. User-POV Entrypoints

- Web application root (`/`) on the isolated E2E Web origin (`http://127.0.0.1:5183` by default), using a freshly registered email account (`registerEmailAccount`).
- Top bar & `Profile Drawer`: `open-profile-drawer-btn`, `profile-drawer`, `close-profile-drawer-btn`, `profile-drawer-skills`, `profile-drawer-skills-count`, `profile-drawer-skills-empty`, `profile-skill-item-*`.
- `SkillPreviewModal`: `skill-preview-modal`, `skill-preview-name`, `skill-preview-slug`, `skill-preview-content`, `skill-preview-close-btn`.
- Desktop sidebar (`desktop-sidebar`): `bot-item`, `open-settings-drawer-btn`.
- `AccountSettingsDrawer`: `account-settings-drawer`, `close-settings-drawer-btn`, `account-skills-section`, `account-skills-empty`, `account-skill-item-*`, `account-skill-bot-badge-*`, `account-skill-delete-*`, `account-skill-delete-confirm-bar-*`, `account-skill-delete-confirm-*`.
- `Thread` composer & transcript: `chat-input`, `chat-send-btn`, `streaming-turn`, `assistant-message`, `assistant-message-text`.

## 3. Playwright Driving Steps

### Preconditions

- `pnpm build` completed and E2E preflight (`pnpm test:e2e:doctor`) reports `READY` on isolated ports (`3100` server / `5183` web).
- Scripted E2E server runs with `ScriptedInferenceRunner` wired to `tests/kit/scripted-self-config.ts` (`[e2e:skill-create]`, `[e2e:skill-update]`, `[e2e:skill-mount]`, `[e2e:skill-probe]`, and `[e2e:create-bot]`).

### Steps & Observable Outcomes

1. **`S7-1` (`tests/specs/web-skill-mounting.spec.ts`)**:
   - Register a fresh email account via `registerEmailAccount` (registering the synthetic password via `registerSecret`).
   - Send `[e2e:skill-create] Release Checklist | Verify preflight checks before tagging a release | # Release Checklist v1\n...`.
   - Open `Profile Drawer`, verify `profile-drawer-skills-count` is `1` and `profile-skill-item-*` is visible, click it to open `SkillPreviewModal`, verify `skill-preview-name`, `skill-preview-slug`, and `skill-preview-content`, then close both modal and drawer.
2. **`S7-2` (`tests/specs/web-skill-mounting.spec.ts`)**:
   - Send `[e2e:skill-probe]`, capture `cfg1` basename and verify v1 `SKILL.md` body.
   - Send `[e2e:skill-update] release-checklist | # Release Checklist v2\n...`.
   - Send `[e2e:skill-probe]`, capture `cfg2` basename, assert `cfg2 !== cfg1` and v2 `SKILL.md` body replaces v1.
3. **`S7-3` (`tests/specs/web-skill-mounting.spec.ts`)**:
   - Send `[e2e:create-bot] Ops Bot | Handles production operations` and `[e2e:skill-mount] Ops Bot | release-checklist`.
   - Open `AccountSettingsDrawer` via `[data-testid="desktop-sidebar"] [data-testid="open-settings-drawer-btn"]`, verify `account-skills-section`, `account-skill-item-*`, and 2 `account-skill-bot-badge-*` pills (`Prime`, `Ops Bot`).
   - Switch to `Ops Bot` in `desktop-sidebar` and confirm both `Profile Drawer` and `[e2e:skill-probe]` show the mounted v2 `Skill`.
4. **`S7-4` (`tests/specs/web-skill-mounting.spec.ts`)**:
   - Run `page.reload()`, wait for `Prime`'s restored transcript, and verify `Profile Drawer`, `AccountSettingsDrawer` dual badges, and `[e2e:skill-probe]` (`cfgBeforeUnmount`) persist.
   - Send `[e2e:skill-mount] self | none`; confirm `Prime`'s `Profile Drawer` shows `profile-drawer-skills-empty` and `[e2e:skill-probe]` reports `Mounted skills: none (cfg=<cfgAfterUnmount>, files=none)` with `cfgAfterUnmount !== cfgBeforeUnmount`.
   - Switch to `Ops Bot` and confirm `profile-skill-item-*` remains mounted.
5. **`S7-5` (`tests/specs/web-skill-mounting.spec.ts`)**:
   - Open `AccountSettingsDrawer`, click `account-skill-delete-*` then `account-skill-delete-confirm-*`, and confirm `account-skills-empty`.
   - Close `AccountSettingsDrawer`, inspect `Ops Bot`'s `Profile Drawer` (`profile-drawer-skills-empty`), and send `[e2e:skill-probe]` to confirm `Mounted skills: none (cfg=..., files=none)`.

## 4. Gotchas

- **`ADR-0016` deterministic materialization boundary**: Fixed Web E2E runs under `ScriptedInferenceRunner`, proving end-to-end DB persistence, `SessionLease` config directory recreation (distinct `claudeConfigDir` basenames), on-disk `<claudeConfigDir>/skills/<slug>/SKILL.md` materialization, `mountedSkillSlugs` propagation, WS broadcasts (`skills.updated` / `bots.updated`), and UI state without external LLM calls. Real Claude Agent SDK `skills` option wiring is verified separately in `apps/server/tests/skills-native-loading.test.ts` (`pnpm check`), and live SDK `Skill` tool invocation remains opt-in under `E2E_LIVE=1` (`SKIPPED` by default).
- **Exact `skillId` selector extraction for delete actions**: Because `account-skill-delete-confirm-<id>` and `account-skill-delete-confirm-bar-<id>` share the `account-skill-delete-` prefix, read the exact `skillId` from `profile-skill-item-<id>` and target `account-skill-delete-<id>` / `account-skill-delete-confirm-<id>` explicitly.
- **Desktop sidebar scoping**: Scope `open-settings-drawer-btn` and `bot-item` locators under `[data-testid="desktop-sidebar"]` because desktop and mobile sidebars both mount in the DOM.
- **Reload session restoration**: Reloading `/` restores the default `Bot` (`Prime`) `Thread`; wait for the restored `assistant-message` count before sending follow-up messages so message-count assertions stay race-free.
