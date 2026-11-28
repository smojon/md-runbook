#!/usr/bin/env bash
# The relay for the device flow relay.yaml: apps/relay in pairing mode on 127.0.0.1:8022 (no v1
# targets), with e2e/relay-test-server.mjs as the connector for ci-phone (the runner's sshd) and
# ci-probe, and the e2e screen's server on 127.0.0.1:8078. Run after e2e/start-ssh-test-server.sh.
# Logs and the app's report go to <out-dir>. Android reaches both ports through adb reverse
# (e2e/android-run.sh); the iOS simulator shares the Mac's network.
#
#   bash e2e/start-relay-test.sh <out-dir>
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$(mkdir -p "$1" && cd "$1" && pwd)"
relay="$here/../../relay"
(cd "$relay" && npm ci --no-audit --no-fund && npm run build) >"$out/relay-build.log" 2>&1 || { cat "$out/relay-build.log"; exit 1; }

d="$(mktemp -d)"
client="$(openssl rand -hex 32)"
phone="mdrbc-$(openssl rand -hex 32)"
probe="mdrbc-$(openssl rand -hex 32)"
printf '%s\n' "ci-phone $phone 127.0.0.0/8" "ci-probe $probe 127.0.0.0/8" >"$d/connectors"
printf '%s\n' "$client *" >"$d/clients"

RELAY_CONNECTORS_FILE="$d/connectors" RELAY_CLIENTS_FILE="$d/clients" RELAY_PORT=8022 RELAY_ID=ci \
  nohup node "$relay/dist/src/main.js" >"$out/relay.log" 2>&1 &
for _ in $(seq 1 30); do
  curl -fsS http://127.0.0.1:8022/v1/server-info >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:8022/v1/server-info; echo

RELAY_URL=ws://127.0.0.1:8022 CONNECTOR_TOKEN_PHONE="$phone" CONNECTOR_TOKEN_PROBE="$probe" CLIENT_TOKEN="$client" \
  SSH_USER="$(id -un)" OUT_DIR="$out" nohup node "$here/relay-test-server.mjs" >"$out/relay-test-server.log" 2>&1 &
for _ in $(seq 1 30); do
  [ "$(grep -c 'registered at' "$out/relay-test-server.log" 2>/dev/null)" -ge 2 ] && break
  sleep 1
done
cat "$out/relay-test-server.log"
grep -c 'registered at' "$out/relay-test-server.log" | grep -qx 2 || { echo "::error::the test connector did not register both names"; cat "$out/relay.log"; exit 1; }
