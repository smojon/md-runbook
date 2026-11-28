#!/usr/bin/env bash
# The ops pod's service-account token and relay-connector.yaml, in the kind cluster
# (docs/features/ops-outbound.md, "Through our own relay"):
#   - md-runbook-ops.yaml: no automounted token; the token, the CA and the namespace (the volume
#     api-token) in the container ops only, and the gate's kubeconfig works with them;
#   - relay-connector.yaml, applied as its comment says: relay-connect starts and retries (no
#     relay answers here), holds no service account token, and its sessions folder works; the
#     container ops can't write that folder, nor see the connector's token;
#   - a session still starts: the gate's checks (its own pod, its namespace, the admission
#     policies) accept the second container, and the Job runs the container ops's image. A login
#     through kubectl port-forward (127.0.0.1, no sessions file) isn't logged as via the relay;
#   - outbound only (the policy md-runbook-ops with ingress: []): kubectl port-forward still
#     reaches sshd (break-glass);
#   - the patch comes off again, as the docs say ($patch: delete).
# Needs KEYS (client, ssh_host_ecdsa_key.pub) and the image md-runbook-ops:ci. Restarts the ops
# Deployment twice; leaves it as it found it.
set -euo pipefail

ns=md-runbook-ops
root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
sa=/var/run/secrets/kubernetes.io/serviceaccount
k() { kubectl -n "$ns" "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
pf=
pod=
trap '[ -z "$pf" ] || kill "$pf" 2>/dev/null || true' EXIT

# The ops pod that runs (not one still terminating), at most 90 s.
running_pod() {
  local names
  for _ in $(seq 1 90); do
    names=$(k get pods -l app.kubernetes.io/name=md-runbook-ops -o json |
      jq -r '.items[] | select(.metadata.deletionTimestamp == null and .status.phase == "Running") | .metadata.name')
    [ "$(printf '%s' "$names" | grep -c .)" = 1 ] && { echo "$names"; return 0; }
    sleep 1
  done
  fail "no single running ops pod: $names"
}
# forward PORT: the ops pod's sshd on 127.0.0.1:PORT (one port-forward at a time).
forward() {
  [ -z "$pf" ] || kill "$pf" 2>/dev/null || true
  k port-forward "pod/$pod" "$1:2222" > "$work/pf-$1.log" 2>&1 &
  pf=$!
  for _ in $(seq 1 30); do
    nc -z 127.0.0.1 "$1" && return 0
    sleep 1
  done
  cat "$work/pf-$1.log" >&2
  fail "nothing listens on 127.0.0.1:$1"
}
for p in 2230 2231 2232; do
  echo "[127.0.0.1]:$p $(cut -d' ' -f1,2 "$KEYS/ssh_host_ecdsa_key.pub")"
done > "$work/known_hosts"
# login NAME PORT: a session's hello, retried for up to a minute; 0 when the gate answered it.
login() {
  for try in 1 2 3 4; do
    printf ': mdrb-gate-hello 0000c100; x\n' |
      ssh -T -p "$2" -i "$KEYS/client" -o BatchMode=yes -o IdentitiesOnly=yes \
        -o UserKnownHostsFile="$work/known_hosts" -o StrictHostKeyChecking=yes -o LogLevel=ERROR \
        ops@127.0.0.1 > "$work/$1.out" 2> "$work/$1.err" || true
    grep -aq '__MDRB_0000c100__' "$work/$1.out" && return 0
    echo "--- $1 (try $try): ssh's output and errors" >&2
    cat "$work/$1.out" "$work/$1.err" >&2 || true
    k logs "$pod" -c ops --tail=20 >&2 || true
    [ "$try" = 4 ] || sleep 15
  done
  return 1
}
# ops_log_has PATTERN: in the container ops's log, within 20 s.
ops_log_has() {
  for _ in $(seq 1 20); do
    k logs "$pod" -c ops > "$work/ops.log"
    grep -q -- "$1" "$work/ops.log" && return 0
    sleep 1
  done
  return 1
}

# ---- the stock pod: the token in the container ops only ----
pod=$(running_pod)
[ "$(k get pod "$pod" -o jsonpath='{.spec.automountServiceAccountToken}')" = false ] ||
  fail "the ops pod automounts its service account token"
k get pod "$pod" -o json | jq -e '[.spec.volumes[].name | select(startswith("kube-api-access"))] | length == 0' > /dev/null ||
  fail "Kubernetes added its own token volume to the ops pod"
k exec "$pod" -c ops -- test -s "$sa/token" || fail "the container ops has no token"
k exec "$pod" -c ops -- test -s "$sa/ca.crt" || fail "the container ops has no cluster CA"
[ "$(k exec "$pod" -c ops -- cat "$sa/namespace")" = "$ns" ] || fail "the container ops has the wrong namespace"
k exec "$pod" -c ops -- kubectl get pods -n "$ns" -o name > /dev/null || fail "the gate's kubeconfig doesn't work"
echo "ok: the token, the CA and the namespace are in the container ops, from the volume api-token"

# ---- relay-connector.yaml ----
k create secret generic md-runbook-ops-relay --from-literal=token="mdrbc-$(openssl rand -hex 32)"
# The image kind loaded; relays that don't resolve (.invalid, RFC 6761): the connector retries.
sed -e 's|image: ghcr.io/smojon/md-runbook-ops:latest|image: md-runbook-ops:ci|' \
  -e 's|wss://relay1.example.net,wss://relay2.example.net|wss://relay1.invalid,wss://relay2.invalid|' \
  -e 's|value: prod-eu|value: ci-ops|' \
  "$root/apps/ops/kubernetes/relay-connector.yaml" > "$work/relay-connector.yaml"
[ "$(diff "$root/apps/ops/kubernetes/relay-connector.yaml" "$work/relay-connector.yaml" | grep -c '^>')" = 3 ] ||
  fail "relay-connector.yaml: the placeholders moved"
k patch deployment md-runbook-ops --patch-file "$work/relay-connector.yaml"
k rollout status deployment/md-runbook-ops --timeout=180s
pod=$(running_pod)
[ "$(k get pod "$pod" -o jsonpath='{.spec.containers[*].name}' | tr ' ' '\n' | sort | paste -sd' ')" = "ops relay-connect" ] ||
  fail "the ops pod's containers: $(k get pod "$pod" -o jsonpath='{.spec.containers[*].name}')"
if k exec "$pod" -c relay-connect -- test -e "$sa"; then
  fail "relay-connect has the service account's token folder"
fi
k exec "$pod" -c relay-connect -- test -r /etc/md-runbook-relay/token || fail "relay-connect can't read its token"
if k exec "$pod" -c ops -- test -e /etc/md-runbook-relay/token; then
  fail "the container ops sees the connector's token"
fi
if k exec "$pod" -c ops -- touch /run/md-runbook-relay/forged 2> /dev/null; then
  fail "the container ops can write the sessions folder"
fi
k exec "$pod" -c ops -- test -s "$sa/token" || fail "the container ops lost its token"
for _ in $(seq 1 30); do
  k logs "$pod" -c relay-connect > "$work/connect.log"
  grep -q '"event":"relay-down"' "$work/connect.log" && break
  sleep 1
done
cat "$work/connect.log"
grep -q '"event":"start".*"name":"ci-ops".*"sessions_dir":"/run/md-runbook-relay"' "$work/connect.log" ||
  fail "relay-connect didn't start with its sessions folder"
grep -q '"event":"relay-down"' "$work/connect.log" || fail "relay-connect doesn't retry"
if grep -q '"event":"warning"' "$work/connect.log"; then
  fail "relay-connect warns"
fi
[ "$(k get pod "$pod" -o jsonpath='{.status.containerStatuses[?(@.name=="relay-connect")].restartCount}')" = 0 ] ||
  fail "relay-connect restarted"
echo "ok: relay-connect runs and retries, without a service account token; ops can't write its folder or read its token"

# A session: the gate's checks accept the second container; the Job takes ops's image.
forward 2230
login connector 2230 || fail "with relay-connect: no session"
ops_log_has '"event":"job","status":"created".*"image":"md-runbook-ops:ci"' || fail "with relay-connect: no Job with the ops image"
if grep -q '"status":"refused"' "$work/ops.log"; then
  grep '"status":"refused"' "$work/ops.log" >&2
  fail "with relay-connect: a check refused"
fi
if grep -q '"via":"relay"' "$work/ops.log"; then
  fail "a login through kubectl port-forward is logged as via the relay"
fi
echo "ok: with relay-connect a session starts: the gate's checks accept it, its Job runs the ops image"

# ---- outbound only: no ingress; kubectl port-forward still reaches sshd ----
k get networkpolicy md-runbook-ops -o json |
  jq 'del(.metadata.resourceVersion, .metadata.uid, .metadata.creationTimestamp, .metadata.generation, .metadata.managedFields)' > "$work/np.json"
k patch networkpolicy md-runbook-ops --type=merge -p '{"spec":{"ingress":[]}}'
k get networkpolicy md-runbook-ops -o json | jq -e '(.spec.ingress // []) | length == 0' > /dev/null ||
  fail "the policy md-runbook-ops still has ingress rules"
sleep 5
forward 2231
login outbound 2231 || fail "outbound only: no session through kubectl port-forward"
k replace -f "$work/np.json"
echo "ok: outbound only (ingress: []): kubectl port-forward still reaches sshd"

# ---- the patch comes off ----
kill "$pf" 2> /dev/null || true
pf=
k patch deployment md-runbook-ops -p '{"spec":{"template":{"spec":{"containers":[{"name":"relay-connect","$patch":"delete"},{"name":"ops","volumeMounts":[{"mountPath":"/run/md-runbook-relay","$patch":"delete"}]}],"volumes":[{"name":"relay-token","$patch":"delete"},{"name":"relay-sessions","$patch":"delete"}]}}}}'
k rollout status deployment/md-runbook-ops --timeout=180s
k delete secret md-runbook-ops-relay
k get deployment md-runbook-ops -o json | jq -e '.spec.template.spec as $s |
  ([$s.containers[].name] == ["ops"]) and ([$s.volumes[].name | select(startswith("relay-"))] | length == 0) and
  ([$s.containers[0].volumeMounts[].mountPath | select(. == "/run/md-runbook-relay")] | length == 0)' > /dev/null ||
  fail "the patch didn't come off: $(k get deployment md-runbook-ops -o jsonpath='{.spec.template.spec}')"
pod=$(running_pod)
forward 2232
login removed 2232 || fail "after the patch came off: no session"
echo "ok: the patch comes off with \$patch: delete, and sessions work as before"
