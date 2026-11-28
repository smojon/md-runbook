#!/usr/bin/env bash
# The ops pod's service-account token and relay-connector.yaml, in the kind cluster
# (docs/features/ops-outbound.md, "Through our own relay"):
#   - md-runbook-ops.yaml: no automounted token; the token, the CA and the namespace (the volume
#     api-token) in the container ops only, and the gate's kubeconfig works with them;
#   - relay-connector.yaml on a 0.36.x-style Deployment (Kubernetes' own token in every
#     container): the patch alone keeps the token out of relay-connect (review of pair-ops, H1);
#   - relay-connect starts and retries (no relay answers here), runs as uid 10002, holds no
#     token; the container ops can't write its sessions folder ("Read-only file system") nor see
#     its token;
#   - a session still starts: the gate's checks (its own pod, its namespace, the admission
#     policies) accept the second container, and the Job runs the container ops's image. A login
#     through kubectl port-forward (127.0.0.1, no sessions file) isn't logged as via the relay;
#   - a login from a 127.x address with a sessions file that relay-connect wrote: the gate logs
#     its client under the real read-only mount;
#   - relay-connect with a token (automount back on): the gate refuses the session, and says so;
#   - outbound only (the policy md-runbook-ops with ingress: []): another pod no longer reaches
#     sshd, kubectl port-forward still does (break-glass);
#   - the patch comes off again, as the docs say ($patch: delete).
# Needs KEYS (client, ssh_host_ecdsa_key.pub) and the image md-runbook-ops:ci. Restarts the ops
# Deployment several times; leaves it as it found it.
set -euo pipefail

ns=md-runbook-ops
root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
sa=/var/run/secrets/kubernetes.io/serviceaccount
k() { kubectl -n "$ns" "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
pf=
pod=
probe=ci-np-probe
trap '[ -z "$pf" ] || kill "$pf" 2>/dev/null || true; kubectl -n default delete pod "$probe" --ignore-not-found --wait=false >/dev/null 2>&1 || true' EXIT
kind version || true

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
rollout() {
  k rollout status deployment/md-runbook-ops --timeout=180s
  pod=$(running_pod)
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
for p in 2230 2231 2232 2233; do
  echo "[127.0.0.1]:$p $(cut -d' ' -f1,2 "$KEYS/ssh_host_ecdsa_key.pub")"
done > "$work/known_hosts"
# try_login NAME PORT: one session's hello; 0 when the gate answered it.
try_login() {
  printf ': mdrb-gate-hello 0000c100; x\n' |
    ssh -T -p "$2" -i "$KEYS/client" -o BatchMode=yes -o IdentitiesOnly=yes \
      -o UserKnownHostsFile="$work/known_hosts" -o StrictHostKeyChecking=yes -o LogLevel=ERROR \
      ops@127.0.0.1 > "$work/$1.out" 2> "$work/$1.err" || true
  grep -aq '__MDRB_0000c100__' "$work/$1.out"
}
# login NAME PORT: the same, retried for up to a minute.
login() {
  for try in 1 2 3 4; do
    try_login "$@" && return 0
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
# token_in CONTAINER: the container has a service account token mounted.
token_in() { k exec "$pod" -c "$1" -- test -e "$sa/token"; }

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

# ---- a 0.36.x-style Deployment: no automount line, no api-token (Kubernetes mounts its own) ----
k patch deployment md-runbook-ops -p '{"spec":{"template":{"spec":{"automountServiceAccountToken":null,"containers":[{"name":"ops","volumeMounts":[{"mountPath":"/var/run/secrets/kubernetes.io/serviceaccount","$patch":"delete"}]}],"volumes":[{"name":"api-token","$patch":"delete"}]}}}}'
rollout
k get pod "$pod" -o json | jq -e '[.spec.volumes[].name | select(startswith("kube-api-access"))] | length == 1' > /dev/null ||
  fail "the 0.36.x-style pod has no kube-api-access volume: $(k get pod "$pod" -o jsonpath='{.spec.volumes[*].name}')"
echo "ok: as in 0.36.x, Kubernetes mounts its own token (kube-api-access-*)"

# ---- relay-connector.yaml, on that Deployment ----
# A token per relay, as the file's comments say (token-1, token-2).
k create secret generic md-runbook-ops-relay --from-literal=token-1="mdrbc-$(openssl rand -hex 32)" \
  --from-literal=token-2="mdrbc-$(openssl rand -hex 32)"
# The image kind loaded; relays that don't resolve (.invalid, RFC 6761): the connector retries.
sed -e 's|image: ghcr.io/smojon/md-runbook-ops:latest|image: md-runbook-ops:ci|' \
  -e 's|wss://relay1.example.net,wss://relay2.example.net|wss://relay1.invalid,wss://relay2.invalid|' \
  -e 's|value: prod-eu|value: ci-ops|' \
  "$root/apps/ops/kubernetes/relay-connector.yaml" > "$work/relay-connector.yaml"
[ "$(diff "$root/apps/ops/kubernetes/relay-connector.yaml" "$work/relay-connector.yaml" | grep -c '^>')" = 3 ] ||
  fail "relay-connector.yaml: the placeholders moved"
k patch deployment md-runbook-ops --patch-file "$work/relay-connector.yaml"
rollout
[ "$(k get pod "$pod" -o jsonpath='{.spec.containers[*].name}' | tr ' ' '\n' | sort | paste -sd' ')" = "ops relay-connect" ] ||
  fail "the ops pod's containers: $(k get pod "$pod" -o jsonpath='{.spec.containers[*].name}')"
[ "$(k get pod "$pod" -o jsonpath='{.spec.automountServiceAccountToken}')" = false ] ||
  fail "with the patch, the ops pod still automounts its token"
k get pod "$pod" -o json | jq -e '[.spec.volumes[].name | select(startswith("kube-api-access"))] | length == 0' > /dev/null ||
  fail "with the patch, Kubernetes still adds its own token volume"
if token_in relay-connect; then
  fail "relay-connect has a service account token"
fi
k exec "$pod" -c ops -- test -s "$sa/token" || fail "the container ops lost its token"
echo "ok: on a 0.36.x-style Deployment the patch alone keeps the token out of relay-connect"

[ "$(k exec "$pod" -c relay-connect -- id -u)" = 10002 ] || fail "relay-connect doesn't run as 10002"
for n in 1 2; do
  k exec "$pod" -c relay-connect -- test -r "/etc/md-runbook-relay/token-$n" || fail "relay-connect can't read its token-$n"
  if k exec "$pod" -c ops -- test -e "/etc/md-runbook-relay/token-$n"; then
    fail "the container ops sees the connector's token-$n"
  fi
done
if k exec "$pod" -c ops -- touch /run/md-runbook-relay/forged 2> "$work/touch.err"; then
  fail "the container ops can write the sessions folder"
fi
grep -q 'Read-only file system' "$work/touch.err" || fail "the sessions folder refused ops for another reason: $(cat "$work/touch.err")"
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
echo "ok: relay-connect runs as 10002 and retries; ops can't write its folder (read-only) or read its token"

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

# ---- a relay's claim, under the real read-only mount ----
# From inside the pod, ssh to sshd from 127.9.9.9:40001, as the connector would (nc binds the
# source). Its bytes wait 8 s, so relay-connect writes the sessions file after sshd took the
# connection and before the login: as the connector does.
k exec -i "$pod" -c ops -- sh -c 'umask 077; cat > /tmp/ci-relay-key' < "$KEYS/client"
echo "[127.0.0.1]:2222 $(cut -d' ' -f1,2 "$KEYS/ssh_host_ecdsa_key.pub")" | k exec -i "$pod" -c ops -- sh -c 'cat > /tmp/ci-relay-known'
cat > "$work/relay-login.sh" <<'SH'
printf ': mdrb-gate-hello 0000c300; x\n' |
  ssh -T -p 2222 -i /tmp/ci-relay-key -o BatchMode=yes -o IdentitiesOnly=yes \
    -o UserKnownHostsFile=/tmp/ci-relay-known -o StrictHostKeyChecking=yes -o LogLevel=ERROR \
    -o 'ProxyCommand=sh -c "{ sleep 8; cat; } | nc -s 127.9.9.9 -p 40001 127.0.0.1 2222"' ops@127.0.0.1
SH
k exec -i "$pod" -c ops -- sh -c 'cat > /tmp/ci-relay-login.sh' < "$work/relay-login.sh"
k exec "$pod" -c ops -- sh /tmp/ci-relay-login.sh > "$work/claim.out" 2> "$work/claim.err" &
login_pid=$!
sleep 3
printf '%s\n' '{"time":"2026-11-28T12:00:00Z","relay":"wss://relay1.invalid","client":"198.51.100.7","session":"CiCheck1"}' |
  k exec -i "$pod" -c relay-connect -- sh -c 'cat > /run/md-runbook-relay/.ci && mv /run/md-runbook-relay/.ci /run/md-runbook-relay/127.9.9.9_40001'
wait "$login_pid" || true
k exec "$pod" -c relay-connect -- rm -f /run/md-runbook-relay/127.9.9.9_40001
grep -aq '__MDRB_0000c300__' "$work/claim.out" || { cat "$work/claim.out" "$work/claim.err" >&2; fail "from 127.9.9.9: no session"; }
ops_log_has '"client":"127.9.9.9","via":"relay","relay_client":"198.51.100.7","relay":"wss://relay1.invalid","relay_session":"CiCheck1"' ||
  { grep '127.9.9.9' "$work/ops.log" >&2 || true; fail "the gate didn't log the relay's claim"; }
echo "ok: the gate logs the client of a sessions file relay-connect wrote, under the read-only mount"

# ---- relay-connect with a token: the gate refuses ----
k patch deployment md-runbook-ops -p '{"spec":{"template":{"spec":{"automountServiceAccountToken":true}}}}'
rollout
token_in relay-connect || fail "automount on: relay-connect has no token after all"
# A new port-forward each try: one whose connection failed (sshd not yet up) has ended.
refused=
for try in 1 2 3 4; do
  forward 2231
  try_login refused 2231 && fail "relay-connect has a token, and a session started"
  if grep -q 'the container relay-connect (kube-api-access-[a-z0-9]*) mounts the service account' "$work/refused.err"; then
    refused=1
    break
  fi
  echo "--- refused (try $try): ssh's output and errors, the port-forward's" >&2
  cat "$work/refused.out" "$work/refused.err" "$work/pf-2231.log" >&2 || true
  sleep 10
done
[ -n "$refused" ] || fail "relay-connect has a token: refused, but not for that"
ops_log_has '"event":"self-check","status":"refused".*relay-connect (kube-api-access-' || fail "no self-check event for the token"
k patch deployment md-runbook-ops -p '{"spec":{"template":{"spec":{"automountServiceAccountToken":false}}}}'
rollout
if token_in relay-connect; then
  fail "automount off again: relay-connect still has a token"
fi
echo "ok: while relay-connect mounts a token, the gate refuses sessions and names it"

# ---- outbound only: no ingress; another pod is refused, kubectl port-forward still works ----
ip=$(k get pod "$pod" -o jsonpath='{.status.podIP}')
kubectl -n default run "$probe" --image=md-runbook-ops:ci --restart=Never --command -- sleep 600
kubectl -n default wait --for=condition=Ready "pod/$probe" --timeout=120s
reach() { kubectl -n default exec "$probe" -- nc -z -w 3 "$ip" 2222; }
reach || fail "before ingress: [], a pod of another namespace doesn't reach sshd"
k get networkpolicy md-runbook-ops -o json |
  jq 'del(.metadata.resourceVersion, .metadata.uid, .metadata.creationTimestamp, .metadata.generation, .metadata.managedFields)' > "$work/np.json"
k patch networkpolicy md-runbook-ops --type=merge -p '{"spec":{"ingress":[]}}'
k get networkpolicy md-runbook-ops -o json | jq -e '(.spec.ingress // []) | length == 0' > /dev/null ||
  fail "the policy md-runbook-ops still has ingress rules"
for try in $(seq 1 10); do
  reach || break
  [ "$try" = 10 ] && fail "under ingress: [], a pod of another namespace still reaches sshd"
  sleep 2
done
forward 2232
login outbound 2232 || fail "outbound only: no session through kubectl port-forward"
k replace -f "$work/np.json"
kubectl -n default delete pod "$probe" --wait=false
echo "ok: outbound only (ingress: []): another pod is refused, kubectl port-forward still reaches sshd"

# ---- the patch comes off ----
kill "$pf" 2> /dev/null || true
pf=
k patch deployment md-runbook-ops -p '{"spec":{"template":{"spec":{"containers":[{"name":"relay-connect","$patch":"delete"},{"name":"ops","volumeMounts":[{"mountPath":"/run/md-runbook-relay","$patch":"delete"}]}],"volumes":[{"name":"relay-token","$patch":"delete"},{"name":"relay-sessions","$patch":"delete"}]}}}}'
rollout
k delete secret md-runbook-ops-relay
k get deployment md-runbook-ops -o json | jq -e '.spec.template.spec as $s |
  ([$s.containers[].name] == ["ops"]) and ([$s.volumes[].name | select(startswith("relay-"))] | length == 0) and
  ([$s.containers[0].volumeMounts[].mountPath | select(. == "/run/md-runbook-relay")] | length == 0) and
  ($s.automountServiceAccountToken == false) and ([$s.volumes[].name | select(. == "api-token")] | length == 1)' > /dev/null ||
  fail "the patch didn't come off as the docs say: $(k get deployment md-runbook-ops -o jsonpath='{.spec.template.spec}')"
forward 2233
login removed 2233 || fail "after the patch came off: no session"
echo "ok: the patch comes off with \$patch: delete (the token stays in ops only), and sessions work as before"
