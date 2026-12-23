# E2B Cloud Sandbox Browser Template (`bots-browser`)

This directory defines the reproducible E2B custom template that enables built-in persistent headless browser tools (`browser_navigate`, `browser_snapshot`, `browser_screenshot`, `browser_act`) inside `Cloud Sandbox`.

## What It Installs

- **Node.js 22** + **`playwright-core`** + **Chromium** (with OS deps) under `/opt/bots-browser`
- **Local Browser Daemon** (`/opt/bots-browser/browser-daemon.mjs`) listening on Unix socket `/tmp/bots-browser-daemon.sock`
- **RPC Client** (`/opt/bots-browser/browser-client.mjs`) invoked on demand by `@bots/server`'s `SandboxTargetAdapter` (auto-starts the daemon if not already running)
- **Persistent `Browser Profile`** directory at `/home/user/.bots-browser`

## Runtime Behavior

- Headless persistent `BrowserContext` stored at `/home/user/.bots-browser` (shared across all Bots for that user within the same sandbox lifecycle; survives sandbox pause/resume, resets if the sandbox expires and is recreated).
- Per-`Thread` default tab isolation, serialized action queue, maximum **10 open tabs** per sandbox.
- `http:` / `https:` URL scheme guard (blocks `file://`, `chrome://`, `javascript:`, `data:`).
- Playwright native `ariaSnapshot()` with stable `[ref=eN]` resolution for `browser_act`.
- JPEG screenshots at quality `75`, resized to `<= 1280px` on the longest edge.
- Automatic **15-minute idle browser close** (`BOTS_BROWSER_IDLE_TIMEOUT_MS=900000`), transparently relaunching from `/home/user/.bots-browser` on the next tool call.

## Build & Publish the Template

1. Install and authenticate the E2B CLI:

```bash
npm install -g @e2b/cli
e2b auth login
```

2. Build the template from the **repository root**:

```bash
e2b template build -n bots-browser -d infra/e2b-browser/e2b.Dockerfile
```

3. Note the template ID or alias (e.g. `bots-browser`) printed by E2B.

## Configure `@bots/server`

Set `sandbox.e2b.template` in `config/bots.local.yaml`:

```yaml
sandbox:
  e2b:
    apiKey: "your-e2b-api-key"
    template: "bots-browser"
```

Or via environment variable:

```bash
export E2B_TEMPLATE=bots-browser
```

> If `sandbox.e2b.template` is omitted or points to a standard E2B template without `/opt/bots-browser`, file and shell tools continue to work normally and browser tool calls return a clear `BROWSER_UNAVAILABLE` error.
