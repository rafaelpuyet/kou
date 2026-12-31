#!/bin/sh
# Launch Chromium in the background with CDP enabled, then start kou.
# Chromium runs as the same unprivileged user (node) so cookies/storage
# persist across sessions in the user data dir.

CHROME_DATA_DIR="${DATA_DIR:-/app/data}/chrome-profile"
mkdir -p "$CHROME_DATA_DIR"
# A container restart leaves Chromium's singleton links behind; they point at the
# previous container and make the next launch refuse to start.
rm -f "$CHROME_DATA_DIR"/SingletonCookie "$CHROME_DATA_DIR"/SingletonLock "$CHROME_DATA_DIR"/SingletonSocket

# Find the Patchright-installed Chromium binary.
CHROME_BIN=$(find /ms-playwright -type f \( -name chromium -o -name chrome \) -path "*/chrome-linux*" 2>/dev/null | head -1)
if [ -z "$CHROME_BIN" ]; then
  echo "WARN: Chromium binary not found in /ms-playwright, browser CDP unavailable" >&2
else
  # Realistic user-agent: --headless=new hides the "Headless" prefix from
  # JavaScript but the CDP /json/version and the raw HTTP header still say
  # "HeadlessChrome". Override with a real Chrome UA so WAFs (Imperva,
  # Cloudflare) do not flag it.
  CHROME_UA="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36"

  # CDP is restricted to the loopback interface: the gateway and kou share the
  # container network, and the debugging port must never be reachable from outside.
  "$CHROME_BIN" \
    --headless=new \
    --mute-audio \
    --no-sandbox \
    --disable-dev-shm-usage \
    --disable-gpu \
    --no-proxy-server \
    --disable-blink-features=AutomationControlled \
    --disable-features=AutomationControlled \
    --disable-back-forward-cache \
    --user-agent="$CHROME_UA" \
    --remote-debugging-port=9222 \
    --remote-debugging-address=127.0.0.1 \
    --user-data-dir="$CHROME_DATA_DIR" \
    &
  CHROME_PID=$!

  # Wait for CDP to be ready (up to 15s).
  for i in $(seq 1 30); do
    if node -e 'fetch("http://127.0.0.1:9222/json/version").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))'; then
      echo "Chromium CDP ready on :9222 (pid $CHROME_PID)"
      break
    fi
    sleep 0.5
  done
fi

# Single-folder mode: when the whole product is mounted, dependencies live there
# and are reinstalled when the platform changes.
if [ -n "${APP_DIR:-}" ] && [ -d "$APP_DIR" ]; then
  cd "$APP_DIR"
  node scripts/prepare.mjs
  # The product folder carries its own code: self-update applies inside it.
  KOU_CODE_DIR=""
  export KOU_CODE_DIR
fi

# Start kou through the supervisor so an in-place update restarts the new code immediately.
# `node scripts/serve.mjs` runs the daemon in a child of this process; the supervisor forwards
# SIGTERM/SIGINT and restarts right away when the server exits with the update code.
if [ -f scripts/serve.mjs ]; then
  exec node scripts/serve.mjs
fi
exec node --import tsx src/index.ts
