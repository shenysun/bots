# User-POV E2E Scenario Map

Canonical user-journey inventory for **Bots** fixed E2E regressions. Every scenario follows the four-section contract (Sub-features, User-POV Entrypoints, Playwright Driving Steps, Gotchas) and uses domain terms from [`GLOSSARY.md`](../../GLOSSARY.md).

| ID | Scenario | Canonical Domain Concepts | Fixed Spec(s) | Project / Tags |
| --- | --- | --- | --- | --- |
| **S1** | [Auth & 1v1 `Thread` Streaming / Reload](./01-auth-and-thread.md) | `Bot`, `Thread` | `tests/specs/web-auth-and-thread.spec.ts`, `tests/specs/web-live.spec.ts` | `web` (`@smoke`, `@live`) |
| **S2** | [`Desktop Host` Startup & `Machine Bridge` Online](./02-desktop-host-machine-bridge.md) | `Desktop Host`, `Machine Bridge`, `Remote-Only Mode` | `tests/specs/desktop/smoke.spec.ts`, `tests/specs/desktop/remote-only-mode.spec.ts` | `desktop` (`@smoke`) |
| **S3** | [Cross-Client `Execution Approval` (Approve & Deny)](./03-execution-approval.md) | `Desktop Host`, `Machine Bridge`, `Execution Approval`, `Destructive Action Preview`, `Thread` | `tests/specs/desktop/execution-approval.spec.ts`, `tests/specs/desktop/trash-safe-deletion.spec.ts` | `desktop` |
| **S4** | [`Artifact` Creation, Sandboxed Preview & Space Pinning](./04-artifact-preview-space.md) | `Bot`, `Thread`, `Artifact`, sidebar `Space` | `tests/specs/web-artifact.spec.ts` | `web` |
| **S5** | [`Routine` Webhook `Trigger` Run in Bound `Thread`](./05-routine-webhook-trigger.md) | `Bot`, `Thread`, `Routine`, `Trigger` (Webhook) | `tests/specs/web-routine-webhook.spec.ts` | `web` |
| **S6** | [`Group` Multi-Bot Creation, Routing & Reload Persistence](./06-group-multi-bot-routing.md) | `Bot`, `Group`, `Self-Configuration` | `tests/specs/web-group-routing.spec.ts` | `web` |
| **S7** | [`Skill` Mounting, Authoring, Materialization & Deletion](./07-skill-mounting-and-authoring.md) | `Bot`, `Thread`, `Skill`, `Self-Configuration`, `Profile Drawer` | `tests/specs/web-skill-mounting.spec.ts` | `web` |
| **S8** | [Desktop `Browser Profile` Live Web Automation](./08-browser-profile-automation.md) | `Desktop Host`, `Machine Bridge`, `Browser Profile`, `Execution Approval`, `Thread` | `tests/specs/desktop/browser-profile.spec.ts` | `desktop` |
| **S9** | [Per-Run `Run Budget` Caps & `Loop Circuit Breaker`](./09-run-budget-caps.md) | `Bot`, `Thread`, `Routine`, `Self-Configuration`, `Execution Approval`, `Run Budget`, `Loop Circuit Breaker` | `tests/specs/web-run-budget.spec.ts` | `web` |
| **S10** | [Declarative `Workspace Bundle` Export, Edit & Re-Import](./10-workspace-portability.md) | `Workspace Bundle`, `Bot`, `Skill`, `Group`, `Routine`, `MCP Connector`, `Model Tier`, `Run Budget` | `tests/specs/web-portability.spec.ts` | `web` |

## Known Coverage Gaps

Uncovered product journeys (external E2B `Cloud Sandbox` provisioning and live Chromium JPEG streaming) are tracked explicitly in [`GAP_LEDGER.md`](./GAP_LEDGER.md) and are never implied to be covered by fixed regressions.
