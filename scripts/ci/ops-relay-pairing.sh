#!/usr/bin/env bash
# The relay's pairing mode end to end (docs/design/relay-pairing.md): an ops host with no inbound
# port, reached through two relays, with OpenSSH and the app's SSH code as clients.
#   - the ops container publishes no SSH port: only the relays' ports, on 127.0.0.1;
#   - two relays (r1, r2) in the ops container's network namespace, in pairing mode;
#   - md-runbook-relay-connect in a container of its own there too (read-only, no capabilities),
#     with one control loop per relay;
#   - ssh with `md-runbook relay-connect` as its ProxyCommand logs in through a dead first relay
#     then r1, checks the host key (a wrong one: "REMOTE HOST IDENTIFICATION HAS CHANGED"), and
#     after r1 stops, through r2;
#   - each session comes to sshd from a 127.x address of its own (the connector's source spreading);
#   - tokens of the other kind get 401, and so does one relay's connector token at the other
#     (a token per relay); no log holds a token;
#   - test/ops.live.test.ts through the relays (connectRelay).
# Needs the images md-runbook-ops:ci and md-runbook-relay:ci, out/ (npm run compile), and a kind
# cluster named relay (for the ops host's kubeconfig). Runs on a CI runner: it uses sudo for the
# connector's token file (owned by the container's account, mode 0400).
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
P1=8022
P2=8023
DEAD=ws://127.0.0.1:9
R1=ws://127.0.0.1:$P1
R2=ws://127.0.0.1:$P2
fail() { echo "FAIL: $*" >&2; exit 1; }
dump() {
  for c in ops relay1 relay2 connector; do
    echo "--- docker logs $c (end)" >&2
    docker logs --tail 80 "$c" >&2 2>&1 || true
  done
}
on_exit() {
  local rc=$?
  [ "$rc" = 0 ] || dump
  exit "$rc"
}
trap on_exit EXIT
# logs NAME: a container's output in NAME.log (a file: grep -q on a pipe can end it early, under pipefail).
logs() { docker logs "$1" > "$work/$1.log" 2>&1; }
# within SECONDS NAME PATTERN: the container's log has PATTERN within SECONDS.
within() {
  for _ in $(seq 1 "$1"); do
    logs "$2"
    grep -q -- "$3" "$work/$2.log" && return 0
    sleep 1
  done
  return 1
}

# ---- keys, tokens, files ----
cd "$work"
mkdir -p keys gate kubeconfig relay connector
ssh-keygen -q -t ecdsa -b 256 -m PKCS8 -N '' -C ci-phone -f client
ssh-keygen -q -t ed25519 -N '' -C ci@example.net -f signer
ssh-keygen -q -t ecdsa -b 256 -N '' -C not-the-host -f wrong_host_key
cp client.pub keys/authorized_keys
echo "ci@example.net namespaces=\"md-runbook\" $(cut -d' ' -f1,2 signer.pub)" > gate/allowed_signers
printf '%s\n' 'unsigned = allow' 'allowed_signers = /etc/md-runbook/allowed_signers' \
  'log = /var/log/md-runbook/gate.log' 'sshd_force_command = yes' 'kill_leftovers = yes' > gate/gate.conf
kind get kubeconfig --name relay --internal > kubeconfig/config
client_token=$(openssl rand -hex 32)
# A connector token per relay, each only in its relay's connectors file: one relay's operator
# can't register ci-ops at the other.
connector_token1=mdrbc-$(openssl rand -hex 32)
connector_token2=mdrbc-$(openssl rand -hex 32)
# The connector registers ci-ops from the ops host's loopback only (a CIDR pin).
echo "ci-ops $connector_token1 127.0.0.0/8" > relay/connectors-1
echo "ci-ops $connector_token2 127.0.0.0/8" > relay/connectors-2
echo "$client_token ci-ops" > relay/clients
( umask 077; printf '%s\n' "$client_token" > client-token )
printf '%s\n' "$connector_token1" > connector/token-1
printf '%s\n' "$connector_token2" > connector/token-2
chmod -R a+rX keys gate kubeconfig relay connector
# As a Kubernetes Secret would be: the container's account only. The connector warns otherwise.
sudo chown 10001:10001 connector/token-1 connector/token-2
sudo chmod 0400 connector/token-1 connector/token-2

# ---- the ops host: sshd on 2222 inside, not published; the relays' ports on 127.0.0.1 ----
docker run -d --name ops --network kind -p "127.0.0.1:$P1:$P1" -p "127.0.0.1:$P2:$P2" \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:mode=1777 --tmpfs /run/md-runbook-ops:uid=10001,gid=10001,mode=0700 \
  --tmpfs /var/log/md-runbook:uid=10001,gid=10001,mode=0700 --tmpfs /home/ops:uid=10001,gid=10001,mode=0700 \
  --tmpfs /var/lib/md-runbook-ops:uid=10001,gid=10001,mode=0700 \
  -v "$work/keys:/etc/md-runbook-ops/keys:ro" -v "$work/gate:/etc/md-runbook:ro" \
  -v "$work/kubeconfig:/etc/md-runbook-ops/kubeconfig:ro" md-runbook-ops:ci > /dev/null
up=
for _ in $(seq 1 30); do
  # The image's own health check: sshd's banner on 127.0.0.1:2222, inside the container.
  if docker exec ops bash -c 'exec 3<>/dev/tcp/127.0.0.1/2222 && head -c 4 <&3 | grep -q SSH-' 2> /dev/null; then up=1; break; fi
  sleep 1
done
[ -n "$up" ] || fail "sshd doesn't answer inside the ops container"
docker exec ops cat /var/lib/md-runbook-ops/ssh_host_ecdsa_key.pub > host_key.pub
echo "ci-ops $(cut -d' ' -f1,2 host_key.pub)" > known_hosts
echo "ci-ops $(cut -d' ' -f1,2 wrong_host_key.pub)" > wrong_known_hosts

# ---- nothing listens for sshd on the runner ----
docker port ops > ports.txt
cat ports.txt
grep -q '^2222/' ports.txt && fail "the ops container publishes 2222"
read -ra addresses <<< "$(hostname -I)"
for a in 127.0.0.1 "${addresses[@]}"; do
  if nc -z -w 2 "$a" 2222; then fail "something listens on $a:2222 on the runner"; fi
done
echo "ok: no SSH port on the runner"

# ---- two relays in the ops container's network namespace ----
relay() { # NAME PORT ID CONNECTORS_FILE
  docker run -d --name "$1" --network container:ops --read-only --cap-drop ALL \
    --security-opt no-new-privileges:true --tmpfs /tmp:mode=1777 \
    -e RELAY_PORT="$2" -e RELAY_ID="$3" \
    -e RELAY_CONNECTORS_FILE="/run/relay/$4" -e RELAY_CLIENTS_FILE=/run/relay/clients \
    -v "$work/relay:/run/relay:ro" md-runbook-relay:ci > /dev/null
}
relay relay1 "$P1" r1 connectors-1
relay relay2 "$P2" r2 connectors-2
for p in "$P1" "$P2"; do
  ok=
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 2 "http://127.0.0.1:$p/v1/server-info" > "info-$p.json" 2> /dev/null; then ok=1; break; fi
    sleep 1
  done
  [ -n "$ok" ] || fail "no relay answers on 127.0.0.1:$p"
  cat "info-$p.json"; echo
  node -e 'const i=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(i.protocol!==1||!i.capabilities.includes("pair.v1")) process.exit(1)' "info-$p.json" ||
    fail "the relay on $p doesn't say protocol 1 with pair.v1"
done

# ---- the connector: its own container, same namespace, read-only, no capabilities ----
docker run -d --name connector --network container:ops --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --tmpfs /run/md-runbook-relay:uid=10001,gid=10001,mode=0755 \
  -v "$work/connector:/etc/md-runbook-relay:ro" \
  -e MDRB_RELAY_URLS="$R1,$R2" -e MDRB_RELAY_NAME=ci-ops \
  -e MDRB_RELAY_TOKEN_FILES=/etc/md-runbook-relay/token-1,/etc/md-runbook-relay/token-2 \
  --entrypoint /usr/local/bin/md-runbook-relay-connect md-runbook-ops:ci > /dev/null
within 30 relay1 '"event":"connector-up"' || fail "the connector didn't register at r1"
within 30 relay2 '"event":"connector-up"' || fail "the connector didn't register at r2"
within 10 connector '"event":"relay-up".*"relay_name":"r2"' || fail "the connector doesn't log relay-up for r2"
grep -q '"event":"relay-up".*"relay_name":"r1"' connector.log || fail "the connector doesn't log relay-up for r1"
grep -q '"event":"warning"' connector.log && { cat connector.log >&2; fail "the connector warns"; }
echo "ok: the connector is up at both relays"

# ---- ssh, with md-runbook relay-connect as its ProxyCommand ----
# login NAME KNOWN_HOSTS RELAY...: a session's hello; 0 when the gate answered it.
login() {
  local name=$1 kh=$2 proxy="node $root/out/dist/cli.js relay-connect"
  shift 2
  for r in "$@"; do proxy+=" --relay $r"; done
  proxy+=" --name ci-ops --token-file $work/client-token"
  printf ': mdrb-gate-hello 0000c000; x\n' |
    ssh -F none -T -o ProxyCommand="$proxy" -o BatchMode=yes -o IdentitiesOnly=yes \
      -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$kh" -o HostKeyAlias=ci-ops \
      -o ConnectTimeout=30 -i "$work/client" ops@ci-ops > "$work/$name.out" 2> "$work/$name.err" || true
  grep -aq '__MDRB_0000c000__' "$work/$name.out"
}
why() { echo "--- $1: ssh's output" >&2; cat "$work/$1.out" >&2 || true; echo "--- $1: ssh's errors" >&2; cat "$work/$1.err" >&2 || true; }

login first known_hosts "$DEAD" "$R1" || { why first; fail "no session through a dead relay, then r1"; }
within 10 relay1 '"event":"open","mode":"pair"' || fail "r1 logs no pairing session"
within 10 connector '"event":"relay-session","relay":"'"$R1"'"' || fail "the connector logs no relay-session from r1"
echo "ok: ssh logs in through a dead relay, then r1"

# The connector's source spreading: sshd sees the session from 127.x, not 127.0.0.1.
local_ip=$(grep '"event":"relay-session"' connector.log | head -n 1 | sed -n 's/.*"local":"\([0-9.]*\):[0-9]*".*/\1/p')
case $local_ip in
  127.0.0.1 | '') fail "the connector's session came from ${local_ip:-no address}, not a 127.x of its own" ;;
  127.*) ;;
  *) fail "the connector's session came from $local_ip" ;;
esac
within 10 ops '"client":"'"$local_ip"'"' || fail "the gate's log has no event from $local_ip"
echo "ok: sshd saw the session from $local_ip"

if login wrong wrong_known_hosts "$R1"; then fail "a session with a wrong host key in known_hosts"; fi
grep -q 'REMOTE HOST IDENTIFICATION HAS CHANGED' wrong.err || { why wrong; fail "a wrong host key: not refused by ssh's host key check"; }
echo "ok: a wrong host key is refused"

# ---- tokens of the other kind: 401 ----
upgrade() { # PORT PATH SUBPROTOCOLS: the HTTP status of a WebSocket upgrade
  curl -s -o /dev/null -w '%{http_code}' --max-time 5 --http1.1 \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H "Sec-WebSocket-Protocol: $3" \
    "http://127.0.0.1:$1$2" || true
}
s=$(upgrade "$P1" '/v1/connector?name=ci-ops' "mdrb-connector.v1, token.$client_token")
[ "$s" = 401 ] || fail "a client token on /v1/connector: HTTP $s, not 401"
s=$(upgrade "$P1" '/v1/connect?name=ci-ops' "mdrb-relay.v1, token.$connector_token1")
[ "$s" = 401 ] || fail "a connector token on /v1/connect: HTTP $s, not 401"
echo "ok: a token of the other kind gets 401"
# A relay's connector token is unknown at the other relay: its operator can't take ci-ops there.
s=$(upgrade "$P2" '/v1/connector?name=ci-ops' "mdrb-connector.v1, token.$connector_token1")
[ "$s" = 401 ] || fail "r1's connector token at r2: HTTP $s, not 401"
s=$(upgrade "$P1" '/v1/connector?name=ci-ops' "mdrb-connector.v1, token.$connector_token2")
[ "$s" = 401 ] || fail "r2's connector token at r1: HTTP $s, not 401"
echo "ok: each relay's connector token works at that relay only"

# ---- the app's SSH code through the relays (connectRelay) ----
( cd "$root" &&
  MD_RUNBOOK_OPS_TEST=ci-ops:0:ops MD_RUNBOOK_OPS_RELAY="$DEAD,$R1" MD_RUNBOOK_OPS_RELAY_TOKEN_FILE="$work/client-token" \
  MD_RUNBOOK_OPS_KEY="$work/client" MD_RUNBOOK_OPS_HOST_PUB="$work/host_key.pub" MD_RUNBOOK_OPS_SIGNER="$work/signer" \
  MD_RUNBOOK_OPS_CONTEXT=kind-relay \
    node --test --test-reporter=spec out/test/ops.live.test.js )
echo "ok: test/ops.live.test.ts through the relays"

# ---- r1 stops: r2 still takes sessions ----
docker stop relay1 > /dev/null
within 30 connector '"event":"relay-down","relay":"'"$R1"'"' || fail "the connector doesn't log r1 as down"
ok=
for try in 1 2 3 4 5; do
  if login second known_hosts "$R1" "$R2"; then ok=1; break; fi
  why second
  echo "note: no session through r2 (try $try), again in 3 s" >&2
  sleep 3
done
[ -n "$ok" ] || fail "no session through r2 after r1 stopped"
within 10 relay2 '"event":"open","mode":"pair"' || fail "r2 logs no pairing session"
within 10 connector '"event":"relay-session","relay":"'"$R2"'"' || fail "the connector logs no relay-session from r2"
echo "ok: with r1 stopped, ssh logs in through r2"
if login none known_hosts "$R1"; then fail "a session through the stopped r1"; fi
grep -q "md-runbook relay-connect: $R1: " none.err || { why none; fail "relay-connect doesn't say why r1 failed"; }
echo "ok: with r1 alone and stopped, relay-connect says why"

# ---- no log holds a token ----
for c in ops relay1 relay2 connector; do logs "$c"; done
for f in ops.log relay1.log relay2.log connector.log first.err wrong.err second.err none.err; do
  for t in "$client_token" "${connector_token1#mdrbc-}" "${connector_token2#mdrbc-}"; do
    if grep -qF -- "${t:0:16}" "$f"; then fail "$f holds a token"; fi
  done
done
echo "ok: no log holds a token"
echo "relay pairing: all checks passed"
