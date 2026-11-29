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
run_flows() { # <junit xml> <test output dir> <flow file or dir>
  maestro test --format junit --output "$1" --test-output-dir "$2" \
    -e SSH_HOST=10.0.2.2 -e SSH_PORT=2222 -e SSH_USER="$(id -un)" -e KEY_URL=http://127.0.0.1:8077/authorize \
    "$3"
}
run_flows "$out/maestro.xml" "$out" "$here/maestro"
status=$?

# A flow that failed gets one more try, alone, as on iOS (e2e/ios-run.sh): on a slow emulator the
# system sometimes kills the app Maestro has just relaunched. Each flow starts with clearState, so
# it doesn't depend on the others. The job still fails when a flow fails twice, and when the first
# run failed in a way the report doesn't explain (no report, a flow missing from it, a failed flow
# with no file): failed_flows then exits non-zero and nothing is retried.
failed_flows() {
  python3 -c '
import os, re, sys, xml.etree.ElementTree as ET
report, flow_dir = sys.argv[1], sys.argv[2]
# Maestro names a flow by its config name:, else by its file name (config.yaml is the order).
files = {}
for f in sorted(os.listdir(flow_dir)):
    if not f.endswith(".yaml") or f == "config.yaml":
        continue
    head = open(os.path.join(flow_dir, f), encoding="utf-8").read().split("\n---", 1)[0]
    m = re.search(r"^name:\s*[\"\x27]?([^\"\x27\n]+?)[\"\x27]?\s*$", head, re.M)
    files[m.group(1) if m else f[:-5]] = os.path.join(flow_dir, f)
cases = list(ET.parse(report).iter("testcase"))
names = {c.get("id") or c.get("name") for c in cases}
ok = True
for name in sorted(set(files) - names):
    print("::error::" + name + " is not in the report", file=sys.stderr); ok = False
failed = [c.get("id") or c.get("name") for c in cases if c.get("status") != "SUCCESS"]
for name in failed:
    if name not in files:
        print("::error::no flow file for the failed flow " + str(name), file=sys.stderr); ok = False
if not ok or not failed:
    sys.exit(1)
for name in failed:
    print(name + "\t" + files[name])
' "$out/maestro.xml" "$here/maestro"
}
if [ "$status" != 0 ] && [ -f "$out/maestro.xml" ] && flows="$(failed_flows)"; then
  echo "::warning::Flows failed: $(cut -f1 <<<"$flows" | paste -sd ' ' -); trying each once more, alone"
  status=0
  while IFS=$'\t' read -r flow file; do
    # Start clean: no app left running, no system dialog over it. adb shell reads stdin, which is
    # the list of flows here: </dev/null, or the first adb call eats the rest of the list.
    adb shell am force-stop dev.mdrunbook.app </dev/null >/dev/null 2>&1 || true
    adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS </dev/null >/dev/null 2>&1 || true
    adb shell log -t e2e "dev.mdrunbook e2e: retrying $flow" </dev/null >/dev/null 2>&1 || true
    run_flows "$out/maestro-retry-$flow.xml" "$out/retry-$flow" "$file" </dev/null 2>&1 | tee "$out/maestro-retry-$flow.log"
    if [ "${PIPESTATUS[0]}" = 0 ]; then
      echo "::warning::$flow passed on its second try"
    else
      echo "::error::$flow failed twice"
      status=1
    fi
  done <<<"$flows"
fi

kill "$logcat_pid" >/dev/null 2>&1
grep -E 'ReactNativeJS|AndroidRuntime|FATAL|dev\.mdrunbook' "$out/logcat.txt" >"$out/logcat-app.txt" || true
gzip -f "$out/logcat.txt"
exit "$status"
