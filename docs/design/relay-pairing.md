# Relay pairing: an ops host that only dials out (design)

Goal: an ops host with no inbound port.

- A connector next to sshd dials out to our own relay.
- Clients reach that sshd through the relay.
- SSH stays end to end.

This is "option B" of [outbound-only ops hosts](../features/ops-outbound.md): no vendor, our relay.

## Parts

- **Relay** (`apps/relay`): v1 mode (`RELAY_TARGETS`) and pairing mode (`RELAY_CONNECTORS_FILE`)
  in one process. Either or both.
- **Connector** (`md-runbook-relay-connect`, Go): keeps a control WebSocket open to each relay.
  Per session it dials sshd, then opens one data WebSocket.
- **Clients**: `md-runbook relay-connect` (an ssh `ProxyCommand`), the VS Code extension, and
  the app on phones and the web (0.38).

## Wire protocol

- `wss://` only. `ws://` only to `localhost` or `127.0.0.1`, for tests.
- Tokens travel as the subprotocol `token.<token>`, never in a URL.
  [Caddyfile.example](../../apps/relay/Caddyfile.example) already redacts that header.
- `GET /v1/server-info` keeps `"protocol":1`. Older apps treat a higher number as too new.
- A relay in pairing mode adds `pair.v1`: `"capabilities":["ssh","pair.v1"]`. Clients check it.

### Control socket: `/v1/connector?name=NAME`

- Subprotocols `mdrb-connector.v1` and `token.<connector token>`.
- Text frames of JSON only, 4 KiB at most. A larger frame closes with 1009.
- A binary frame, or text that isn't a JSON object with a string `t`, closes with 1008.
- Either side ignores a message with an unknown `t`. New messages need no new version.

Messages:

| From | Message | When |
|---|---|---|
| relay | `{"t":"hello","relay":"r1","ping":30}` | Once registered. `relay`: its `RELAY_ID`. `ping`: its ping interval in seconds. |
| relay | `{"t":"session","id":"…","client":"203.0.113.5"}` | Per client. `client`: the address the relay saw, a claim for logs. |
| connector | `{"t":"refuse","id":"…","why":"busy"}` | It won't take that session. `why`: `busy` or `sshd`. The client gets 503. |

- A session id is 128 random bits in base64url: 22 characters.
- A refusal counts only from the connector the session went to.

### Data socket: `/v1/connector/accept?id=ID`

- Per session the connector dials sshd (`127.0.0.1:2222`) first. Then it opens this socket.
- Subprotocols `mdrb-connector.v1` and the token of the control socket that got the session.
- The relay accepts an id once, within 10 s, and only with that token.
- One WebSocket per session: TCP's flow control per session, no multiplexing.
- Unknown id, or another token's: 404, and the id stays usable. A client that left or waited too
  long: 410.

### Client socket: `/v1/connect?name=NAME`

- Subprotocols `mdrb-relay.v1` and `token.<client token>`.
- Checks in this order: path, failure lockout, Origin, protocol, token kind and scope, name,
  caps.
- A name matches `^[a-z0-9][a-z0-9-]{0,62}$`.
- The relay holds the client's upgrade until the connector's data socket arrives. It then
  upgrades both and splices them. So each failure is plain HTTP, before any SSH byte.
- A held upgrade counts against the caps, as an open session does.

### Status codes

| Status | Where | Meaning |
|---|---|---|
| 400 | all | A URL, name, subprotocol header or handshake the relay can't use. A malformed id is just unknown: 404. |
| 401 | all | An unknown token, or one of another kind. Counts as a failed check. |
| 403 | all | The Origin; a name outside the token's scope; a connector outside its ranges. |
| 404 | all | A path that is off (pairing mode not set); an unknown session id. |
| 410 | accept | The client left, or waited 10 s. |
| 429 | all | The failure lockout, or a cap. A full name of connectors adds `Retry-After`. |
| 503 | connect | No connector, or it refused the session, or it went away. `x-md-runbook-reason`: `no-connector`, `busy`, `sshd`, `connector-gone` or `refused`. |
| 504 | connect | No data socket within 10 s. |

### Origin

The new endpoints accept a request with no Origin, with the relay's own, or with one in
`RELAY_ORIGINS`.

- The relay's own origin: `https://` and the request's Host. `http://` too for a local Host.
- A browser always sends Origin. So a page elsewhere can't use a token it holds, even with
  `RELAY_ORIGINS` empty.
- `/v1/ssh` keeps its rule: any origin while `RELAY_ORIGINS` is empty.

### Splice

- Binary frames pass unchanged, each at most 257 KiB, both ways. That is one SSH packet.
- The connector reads sshd in 32 KiB chunks.
- Backpressure: one side's queue at 1 MiB pauses reading the other side. It resumes as the queue
  drains.
- A text frame on a data or client socket ends the session.
- One side closes: the other gets close 1000 after what is still queued. An error gives 1011.
- A close is normal with 1000, 1001 or none (1005). Any other code, 1006 too, counts as an error.
- `RELAY_MAX_SESSION_SECONDS` applies. Both sides then get 1000, cut 1 s later.

### Keepalive and close codes

- The relay pings every socket each `RELAY_PING_SECONDS`: client, control and data. A missed
  pong cuts that socket.
- Unless data went to it since its last answered ping: the ping may wait behind that data.
  Then a pong or progress (its queue drains) must come within two intervals, at least 30 s.
- A reader that takes nothing for two ping intervals (at least 30 s), with 1 MiB waiting, ends the session:
  `slow reader`. Pongs don't save it: a peer may send them unasked (RFC 6455 section 5.5.3).
- A socket paused for backpressure isn't judged on pongs: they wait unread. After the pause it gets
  a full interval.
- The connector pings every 30 s. It reconnects after silence of 2 × `ping` + 10 s.
- Close codes, RFC 6455 section 7.4.1: 1000 normal, 1001 going away, 1008 policy, 1009 too big,
  1011 error.
- Codes 4000 to 4999 are private (section 7.4.2). None is used yet.

### Reconnecting

- Backoff from 1 s, doubling to 60 s, with full jitter. It resets after 60 s connected.
- 401, 403 or 404: wait 5 minutes and log loudly. Ten failures in 10 minutes lock an address out.
  Behind a cluster's NAT, that would lock out its clients too.
- 429: `Retry-After`, else 60 s. A close with 1001: 1 to 5 s, with jitter.

### More than one

- Up to `RELAY_MAX_CONNECTORS_PER_NAME` connectors per name, 2 by default, for rollouts.
- New sessions go to the oldest live connector. A second one logs `connector-duplicate`.
- A connector silent on a session for 3 s gets a ping. No pong within 3 s more drops it.
- A connector that answers keeps its sessions until the 10 s timeout, slow or not.
- A dropped or closed connector's waiting sessions go to the next live one: `handover`.
- Two ops pods behind one name don't work: a stop request must reach the pod that runs the cell.
  Two pods need two names.
- Two relays: the connector gets `MDRB_RELAY_URLS=wss://r1,wss://r2`. It runs one control loop
  per relay.
- Clients try the relays in order. The next one comes on a network error, a timeout or any HTTP
  refusal.
- When all fail, a client reports each relay's error. It never retries once SSH bytes flowed.

### Phones (React Native)

The app on iOS and Android opens `/v1/connect` with React Native's WebSocket
(`apps/mobile/src/ssh/wsStream.ts`), not the SSH library's `WebSocketStream`. Measured with React
Native 0.88.1, against this relay on a CI runner:

- Android: the emulator, API 34, OkHttp 4.9.2.
- iOS: the iPhone simulator, iOS 26.5, SocketRocket 0.7.1.
- App runs 46198494274, 46202272960, 46203449389 and 46205849403: the device flow
  `apps/mobile/e2e/maestro/relay.yaml`.

| Question | Android | iOS |
|---|---|---|
| Subprotocols sent | `mdrb-relay.v1, token.<token>` | the same |
| Chosen protocol seen on open | `mdrb-relay.v1` | `mdrb-relay.v1` |
| Origin sent | `http(s)://host[:port]` of the URL opened | the same |
| Relay takes that Origin on `/v1/connect` | yes (its own origin) | yes |
| Close codes 1000, 1001, 1011, 4000 | arrive as sent | arrive as sent |
| `wasClean` on the close event | present, always `false` | present, always `false` |
| A refused upgrade (401, 503) | a bare error event, then close 1006, reason `Expected HTTP 101 response but was '401 Refused'` | the same events, reason `Received bad response code from server: 401.` |
| Headers of a refusal (`x-md-runbook-reason`, `Retry-After`) | not readable | not readable |
| `ws://` in a release build | refused: `CLEARTEXT communication to localhost not permitted by network security policy` | allowed |
| 4 MiB down, every byte checked | 463 ms (8.6 MiB/s) | 1103 ms (3.6 MiB/s) |
| 2 MiB up, every byte checked | 192 ms (10.4 MiB/s) | 355 ms (5.6 MiB/s) |
| A cell through the relay (SSH end to end) | runs | runs |
| Hermes' `new URL` of `wss://Relay.Example.NET:8443/base/` | host `relay.example.net:8443`, port `8443`, path `/base/` | the same |

What follows for the app:

- `wasClean` is false on a normal close too, and the library's `WebSocketStream` takes that for
  an error. So the phones have their own stream: a close with 1000, 1001 or 1005 ends it, any
  other code is an error.
- A refusal's status is read from the close reason (`handshakeStatus`). Its reason word isn't,
  so a 503 on a phone names the three likely causes.
- Phones take no `ws://` relay, even to the phone itself. CI builds (`MD_RUNBOOK_E2E=1`, never a
  release) are the exception, for 127.0.0.1 only.
- Redirects:
  - On Android, OkHttp under React Native's WebSocket follows a 3xx. It sends the headers again,
    the token's subprotocol among them.
  - The app turns that off (`apps/mobile/modules/relay-socket`), and opens no relay socket
    without it.
  - iOS's SocketRocket never follows one.
  - The device flow checks both: a 302 from a test relay is refused, and its target gets no
    request.
- React Native doesn't keep `bufferedAmount`. The SSH channel window bounds the bytes in flight:
  a channel waits for the peer's window adjust before it sends more.
- The numbers are from emulators on CI runners, over loopback, with base64 across React Native's
  bridge. They are not phone figures, but well above what cells need.
- Not tested: a proxy that rewrites Host without the port, in front of a relay on a port other
  than 443. The phone's Origin then doesn't match, and the relay answers 403.

## Auth

Three kinds of token:

| Kind | Where | Opens |
|---|---|---|
| connector | `RELAY_CONNECTORS_FILE`: lines `name token [cidr,…]` | `/v1/connector*`, for its name only, from its ranges if given. |
| client | `RELAY_CLIENTS_FILE`: lines `token name,name` or `token *` | `/v1/connect`, for those names. |
| v1 | `RELAY_TOKEN`, `RELAY_TOKENS`, `RELAY_TOKEN_FILE` | `/v1/ssh`, and `/v1/connect` for the names of `RELAY_V1_NAMES` only (none by default). |

- A token of another kind gets 401 and counts as a failed check.
- A connector token starts with `mdrbc-`; no other token may. The relay checks both at start.
- No token in the two files starts with `#`: there, `#` starts a comment.
- A token in two places stops the relay at start. Only the v1 variables may repeat one, as before.
- D5 changed (threat-model review of option B, L3): v1 tokens no longer reach every name. Pairing
  mode needs `RELAY_CLIENTS_FILE` or `RELAY_V1_NAMES`.
- Every token: at least 24 RFC 7230 token characters. The relay compares SHA-256 digests, with
  every entry, in constant time.

Why connectors need their own tokens: a connector receives other people's sessions. With a client
token, one could register as the ops host. That allows:

- denial of service and traffic analysis;
- the first host key a TOFU client sees;
- a full MITM of clients that ignore host keys, secret values sent to cells included.

A pinned host key protects credentials and stops replay. It doesn't stop the rest.

Storage:

- Kubernetes: Secret `md-runbook-ops-relay`, a key per relay (`MDRB_RELAY_TOKEN_FILES`). Mounted
  read-only, mode 0440, in the connector's container only, under `/etc/md-runbook-relay/`.
- A connector line without source ranges works from anywhere: give every line the cluster's
  egress ranges.
- Never an inline environment variable: the cells' ClusterRole reads pod specs.
- Relay: the files as Docker secrets.

### Limits and logs

- One failure map for all endpoints, keyed as in v1. An IPv6 /64 counts as one client.
- A valid connector token from its ranges passes the lockout. The cluster's egress address is
  shared: a neighbour's failures mustn't lock the ops host out. Its own failures still count.
- Failures at a locked address count on. Past ten times `RELAY_MAX_FAILURES`, no token passes:
  a brute force gets nowhere. A connector token holds 32 characters or more after `mdrbc-`.
- `RELAY_MAX_PER_CLIENT` and `RELAY_MAX_CONNECTIONS` count client sessions, held ones too.
- `RELAY_MAX_PER_NAME` caps client sessions per name, 32 by default.
- `RELAY_MAX_PER_TOKEN` (0.40) caps client sessions per token, from every address. By default
  it equals `RELAY_MAX_CONNECTIONS`.
- The token files reload on `SIGHUP` (0.40). What a token no longer allows closes; the rest stays.
- Control sockets count per name, not per address: a cluster's connectors may share one.
- New events: `connector-up` and `connector-down` (name, token name, source, why), and
  `connector-duplicate`. A client that goes while held logs `left`; a session moved logs `handover`.
- `connector-refused-limit`: a connector refused for a full name, with every address. Alert on it
  and on `connector-duplicate`: a stolen token may register first and hold both places.
- At start, a `warning` for each connector line without ranges.
- `open` and `close` gain `mode: "pair"`, the name, the session and the connector's address.
- The session is its id's first 8 characters. Never a token, a whole id or data.

## The connector

- A Go binary in the gate's module, with a minimal WebSocket client of its own. No dependency;
  its frame reader is fuzzed.
- Kubernetes: a second container `relay-connect` in the ops pod, same image. A patch adds it:
  `apps/ops/kubernetes/relay-connector.yaml`.
- Not inside the `ops` container: the session cleanup spares only sshd's process tree.
- The pod stops automounting the service-account token. Only the `ops` container mounts it.
- The connector listens on nothing. Under Compose: planned, as a service with
  `network_mode: service:ops` (not in `compose.example.yml` yet).
- A token per relay (`MDRB_RELAY_TOKEN_FILES`): one relay's operator can't register the name on
  the other.
- Per session it binds a source address `127.h1.h2.h3` on Linux: 24 bits of a hash of the
  client's key.
- sshd's `PerSourcePenalties` and `PerSourceMaxStartups` then count per client, not per relay.
- A sessions file passes the client's address to the gate. The gate logs it as `relay_client`: a
  claim, never used for decisions.
- Outbound only: the ops Service may go. An egress rule allows the relays' fixed IPs, TCP 443.

## Threat model

New risks, and what limits them:

| Risk | Mitigation |
|---|---|
| The relay is compromised. | It sees ciphertext and metadata only. It can deny service, or offer a new host key: clients pin keys. Two relays; break-glass with `kubectl port-forward`. The operator hands out the host key with the client token: a `known_hosts` line for ssh, the fingerprint for VS Code's Trust. The app takes it with pairing (0.38). |
| A connector token is stolen. | It serves one name, on one relay (a token per relay). Sessions go to the oldest connector. Alert on `connector-duplicate` and `connector-refused-limit` in the relay logs. A CIDR pin on every connector line; revoke its line in the relay's file, then `SIGHUP` it (0.40). |
| A client token is stolen. | It reaches sshd's pre-auth surface, nothing more. Scoped names, caps, lockout, 127.x penalties. An SSH key is still required. |
| Denial of service on the relay. | Two relays; port-forward; a manual, IP-restricted Service. |
| Someone takes a name. | The operator binds each name to its tokens. |
| Replay. | TLS only. Ids are random, 128 bits, single-use, valid 10 s, bound to name and token. |
| One source address locks all out. | The 127.x source spreading. |
| Anyone on the cluster's egress address locks its connector out on purpose: about ten times `RELAY_MAX_FAILURES` bad guesses a window. | Break-glass: `kubectl port-forward`. Alert on `connector-ceiling`. |
| Trust on first use. | Today: the operator hands out the host key with the token, and users compare it before `yes` or Trust. The app: host keys in its pairing (0.38). Never `StrictHostKeyChecking no`. |
| The egress rule to IP:443. | Fixed addresses, documented. It is a small exfiltration path for the ops container too. |
| A forged client address. | Parsed as an IP address, logged only. |
| Malformed frames. | Size caps; fuzzing on the Go side. |

Unchanged: SSH end to end, every gate check, `authorized_keys` and certificates, the host key pin.
Only the logged client address changes meaning. In relay mode sshd sees 127.x, and so does
`from=` in `authorized_keys`.
