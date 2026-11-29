#!/usr/bin/env bash
# Run by reactivecircus/android-emulator-runner once the emulator is up: install the APK, record
# logcat, run the Maestro flows.
#
#   bash e2e/android-run.sh <app-release.apk> <out-dir>
set -uo pipefail
apk="$1"
out="$(mkdir -p "$2" && cd "$2" && pwd)"
here="$(cd "$(dirname "$0")" && pwd)"

adb wait-for-device
adb shell getprop ro.build.version.release
# A slow emulator's system apps time out ("Pixel Launcher isn't responding") and the dialog covers
# the app under test: no crash or ANR dialogs, and close any already shown.
adb shell settings put global hide_error_dialogs 1 || true
adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1 || true
adb install -r "$apk" || exit 1
# The relay flow (relay.yaml): the test relay (8022) and the e2e screen's server (8078) on the
# runner, as 127.0.0.1 on the emulator too (e2e/start-relay-test.sh). ws:// and http:// to
# 127.0.0.1 are allowed in this build only (app.config.js, MD_RUNBOOK_E2E).
adb reverse tcp:8022 tcp:8022 || exit 1
adb reverse tcp:8078 tcp:8078 || exit 1
# The redirect's target (threat model L2): a client that followed the test relay's 302 would come here.
adb reverse tcp:8079 tcp:8079 || exit 1
adb logcat -c || true
adb logcat -v threadtime >"$out/logcat.txt" 2>&1 &
logcat_pid=$!

# The SSH server for run-cell.yaml is the runner's own (e2e/start-ssh-test-server.sh); the
# emulator reaches the runner's loopback as 10.0.2.2.
maestro test --format junit --output "$out/maestro.xml" --test-output-dir "$out" \
  -e SSH_HOST=10.0.2.2 -e SSH_PORT=2222 -e SSH_USER="$(id -un)" -e KEY_URL=http://127.0.0.1:8077/authorize \
  "$here/maestro"
status=$?

kill "$logcat_pid" >/dev/null 2>&1
grep -E 'ReactNativeJS|AndroidRuntime|FATAL|dev\.mdrunbook' "$out/logcat.txt" >"$out/logcat-app.txt" || true
gzip -f "$out/logcat.txt"
exit "$status"
