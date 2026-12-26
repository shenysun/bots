# Reproducible E2B custom template with headless Chromium, playwright-core,
# and the persistent local browser daemon for Cloud Sandbox Bots.
#
# Build with E2B CLI (from repo root):
#   e2b template build -n bots-browser -d infra/e2b-browser/e2b.Dockerfile

FROM e2bdev/base:latest

USER root

# Install Node.js 22 if not already present, plus Chromium runtime dependencies.
RUN set -eux; \
  if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 20 ]; then \
    apt-get update && apt-get install -y --no-install-recommends curl ca-certificates gnupg; \
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -; \
    apt-get install -y --no-install-recommends nodejs; \
    rm -rf /var/lib/apt/lists/*; \
  fi

WORKDIR /opt/bots-browser

# Install playwright-core and Chromium browser binaries + OS deps.
RUN npm init -y >/dev/null 2>&1 \
  && npm install --omit=dev playwright-core@1.66.1 \
  && npx playwright-core install chromium --with-deps \
  && rm -rf /var/lib/apt/lists/*

COPY infra/e2b-browser/browser-helpers.mjs /opt/bots-browser/browser-helpers.mjs
COPY infra/e2b-browser/egress-guard.mjs /opt/bots-browser/egress-guard.mjs
COPY infra/e2b-browser/browser-core.mjs /opt/bots-browser/browser-core.mjs
COPY infra/e2b-browser/browser-daemon.mjs /opt/bots-browser/browser-daemon.mjs
COPY infra/e2b-browser/browser-client.mjs /opt/bots-browser/browser-client.mjs
COPY infra/e2b-browser/browser-live-bridge.mjs /opt/bots-browser/browser-live-bridge.mjs

RUN chmod +x /opt/bots-browser/browser-daemon.mjs /opt/bots-browser/browser-client.mjs /opt/bots-browser/browser-live-bridge.mjs \
  && mkdir -p /home/user/.bots-browser \
  && chown -R user:user /home/user/.bots-browser /opt/bots-browser

ENV BOTS_BROWSER_DAEMON_PATH=/opt/bots-browser/browser-daemon.mjs \
    BOTS_BROWSER_CLIENT_PATH=/opt/bots-browser/browser-client.mjs \
    BOTS_BROWSER_LIVE_BRIDGE_PATH=/opt/bots-browser/browser-live-bridge.mjs \
    BOTS_BROWSER_PROFILE_DIR=/home/user/.bots-browser \
    BOTS_BROWSER_SOCKET=/tmp/bots-browser-daemon.sock \
    BOTS_BROWSER_IDLE_TIMEOUT_MS=900000

USER user
WORKDIR /home/user
