# The ops host without an open port

Nothing in the cluster listens on the internet. A connector in the cluster dials out to a
vendor's network, or to [our own relay](#through-our-own-relay). Your devices dial in there too.

What it gives:
- **No open port 22.** Scanners and password guessing can't reach sshd.
- **Fewer sshd bugs in reach.** Some need only a connection, before any login: CVE-2024-6387,
  for one ([OpenSSH 9.8 release notes](https://www.openssh.org/txt/release-9.8)).
- **The ops host works behind NAT,** and where firewalls forbid inbound load balancers.
- **The vendor's login comes first:** your identity provider, with its MFA.
- **SSH stays end to end.** Our sshd and the gate hold the keys. The vendor carries ciphertext
  only.

What it doesn't change:
- What a logged-in user can do. The gate's policy still decides.
- A stolen SSH key still logs in, from any device the vendor lets in.

This page covers two vendors, Tailscale and Cloudflare, and our own relay. The vendors' docs
change. Check the linked pages before you set it up.

## Keep the vendor out of SSH

Both vendors also offer SSH of their own. Don't use it here: it replaces our keys or sees the
session.
- **Tailscale SSH:** `tailscaled` takes port 22 on the tailnet address and logs users in itself
  ([Tailscale SSH](https://tailscale.com/kb/1193/tailscale-ssh)). Don't run `tailscale set --ssh`.
- **Cloudflare's Access for Infrastructure:** the server trusts Cloudflare's SSH CA. Its proxy
  logs the commands users run
  ([SSH with Access for Infrastructure](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/ssh/ssh-infrastructure-access/)).

Use the vendor as a network only, as below.

## Run the connector in a namespace of its own

Put the connector in its own namespace, such as `tailscale` or `cloudflared`. Not in
`md-runbook-ops`, and not as a sidecar of the ops pod.

**In `md-runbook-ops`, the gate refuses it.** At each session, the gate checks its namespace:
- a pod that runs as another service account than `md-runbook-ops` or `md-runbook-cells`
  refuses the session;
- so does a service account other than those two and `default`.

See "A namespace of its own" in [In a cluster](../../apps/ops/README.md#in-a-cluster).

**A sidecar in the ops pod passes that check, but opens the pod's egress.**
- The sidecar shares the ops pod's network, with sshd and the gate.
- Tailscale needs outbound TCP 443 to any address: its relays have no fixed addresses
  ([firewall ports](https://tailscale.com/kb/1082/firewall-ports)).
- A NetworkPolicy can't name hosts. So `ops-egress.yaml` would have to allow port 443 to the
  whole internet.
- `ops-egress.yaml` keeps a compromised gate from sending the host key away. Keep it.
- The sidecar's state needs a Secret the ops pod can write, or a new device at each restart
  ([Docker parameters](https://tailscale.com/docs/features/containers/docker/docker-params)).

**In its own namespace, the connector passes our checks:**
- **The gate's namespace check** sees only the ops pod and its Jobs.
- **The admission policies** match only the gate's and the cells' accounts. The connector's
  pods don't run as either.
- **Pod Security** `restricted` holds `md-runbook-ops` only. The connector's namespace has its
  own level (below).
- **The NetworkPolicy** `md-runbook-ops` lets other namespaces reach sshd. Narrowed it to your
  clients? Then add the connector's namespace.
- **`ops-egress.yaml`** stays as it is: it lets the replies of allowed connections through.
- **`cells-egress.yaml`** stays too. It already keeps the Job pods from other namespaces.

**Never bind the connector's namespace for runbooks.** A runbook could then stop your access.
The gate refuses it anyway when the namespace doesn't enforce Pod Security `baseline`.

**Keep its credentials in Secrets.** The cells read every pod spec in the cluster. An auth key
or tunnel token written inline in `env` is readable by every runbook.

## Tailscale

The [Tailscale Kubernetes operator](https://tailscale.com/docs/kubernetes-operator) puts the ops
Service on your tailnet. Its proxies run in the namespace `tailscale`.

1. Install the operator with Helm, as
   [Install the operator](https://tailscale.com/docs/kubernetes-operator/install-operator) says.
   It needs an OAuth client and the tags `tag:k8s-operator` and `tag:k8s`.
2. Expose the ops Service. In your copy of `md-runbook-ops.yaml`, add to the Service:

   ```yaml
   metadata:
     annotations:
       tailscale.com/expose: "true"
       tailscale.com/hostname: md-runbook-ops
   ```

   - [Ingress](https://tailscale.com/docs/kubernetes-operator/ingress) shows this annotation, and
     `loadBalancerClass: tailscale` as the other way.
   - [Custom machine names](https://tailscale.com/docs/kubernetes-operator/manage-and-configure/custom-machine-names)
     covers `tailscale.com/hostname`.
3. Limit who reaches it. A new tailnet's policy lets every device reach every other
   ([access control](https://tailscale.com/docs/features/access-control)).
   - Write a [grant](https://tailscale.com/kb/1324/grants) from your operators to `tag:k8s`,
     with `"ip": ["tcp:22"]`.
   - Remove the allow-all rule.

**Pod Security of `tailscale`.** The operator's proxies run privileged by default: they create
a TUN device.
- So the namespace `tailscale` can't enforce `baseline` or `restricted`.
- A ProxyClass can lower that, with a device plugin
  ([RBAC and permissions](https://tailscale.com/docs/kubernetes-operator/reference/rbac)).
- Our namespace keeps `restricted`: the proxies don't run there.

**Clients:**
- **VS Code and the command line:** Tailscale on the computer. The host is the device's
  MagicDNS name, such as `md-runbook-ops.example-tailnet.ts.net`
  ([MagicDNS](https://tailscale.com/kb/1081/magicdns)). The port is 22.
- **Phones:** the Tailscale app, connected. The md-runbook app's SSH then goes through it: use
  the same host name.
- The host key stays the same: sshd keeps its own. The app's pinned key still matches.

## Cloudflare

Run `cloudflared` as a Deployment in a namespace of its own, such as `cloudflared`.
- Cloudflare's [Kubernetes guide](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/deployment-guides/kubernetes/)
  has the manifest. It uses the image `cloudflare/cloudflared:latest`: pin it by digest.
- The tunnel token goes in a Secret, read as `TUNNEL_TOKEN`, as in that guide.
- `cloudflared` needs outbound port 7844, TCP and UDP, to Cloudflare's listed addresses
  ([tunnel with firewall](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/)).
  Those addresses are fixed: a NetworkPolicy in its namespace can allow just them.
- `cloudflared` reaches sshd through the ops Service:
  `md-runbook-ops.md-runbook-ops.svc:22`.

Then pick one of two ways.

**A published application (computers only).**
- Route a public hostname, such as `ssh.example.com`, to the SSH service
  `md-runbook-ops.md-runbook-ops.svc:22`.
- Add an Access application with your login policy.
- Each computer needs `cloudflared`. In `~/.ssh/config`:

  ```
  Host ssh.example.com
    ProxyCommand cloudflared access ssh --hostname %h
  ```

- `cloudflared` opens a browser for the login.
- VS Code and the command line use OpenSSH, so they take this config.
- The md-runbook app on a phone has no ProxyCommand. Use the private network instead.
- Cloudflare's guide: [SSH with cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/ssh/ssh-cloudflared-authentication/).

**A private network (computers and phones).**
- Route only the ops Service through the tunnel: a CIDR route of its ClusterIP alone, a `/32`.
  - Not the cluster's ranges: else every enrolled device reaches every pod and Service.
  - `kubectl -n md-runbook-ops get service md-runbook-ops` shows the ClusterIP.
  - A private hostname route works too, from `cloudflared` 2025.7.0
    ([private hostname](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/private-net/cloudflared/connect-private-hostname/)).
- Add a Gateway network policy: port 22 for your operators only. Without one, every enrolled
  device can connect.
- Devices run the Cloudflare One Client, enrolled in your organization. On phones, the app is
  Cloudflare One Agent
  ([download](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/download/)).
- The client's Traffic and DNS mode carries all ports and protocols
  ([client modes](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/modes/)).
  So the md-runbook app's SSH should go through it too.
- Cloudflare's guides: [SSH through the client](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/ssh/ssh-device-client/),
  [private networks](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/private-net/cloudflared/).
- Try it from each phone system before you close the inbound path.

## Client addresses

Through a connector, sshd may see one address for every client.
- The gate's log then shows it, not the client's own.
- `from=` in `authorized_keys` can't tell clients apart.
- One client with a wrong key can lock the others out for a while (`PerSourcePenalties`).

See "Client addresses" in [In a cluster](../../apps/ops/README.md#in-a-cluster).

## Close the inbound path

Once everyone connects through the vendor:
1. Remove the LoadBalancer, or the VPN route. For a LoadBalancer, run
   `kubectl -n md-runbook-ops edit service md-runbook-ops`:
   - set `type: ClusterIP`;
   - remove each `nodePort:` line, `loadBalancerSourceRanges` and `externalTrafficPolicy`.
2. Check: `kubectl -n md-runbook-ops get service md-runbook-ops` shows `ClusterIP`, and no
   external IP.
3. Check your cloud's console: its load balancer is gone.
4. Keep the ClusterIP Service: the connector reaches sshd through it.

**If the vendor is down:**
- A cluster admin forwards a local port to sshd, with no public port:

  ```sh
  kubectl -n md-runbook-ops port-forward service/md-runbook-ops 2222:22
  ```

- Point VS Code or the command line at `localhost`, port 2222, user `ops`.
- The admission policy `md-runbook-ops-exec` holds only the gate's account. Your own
  port-forward passes.
- OpenSSH asks about the host key of `[localhost]:2222`. Compare it with the fingerprint in the
  log: `kubectl -n md-runbook-ops logs deployment/md-runbook-ops | grep 'host key'`.
- The port-forward works from computers only, not from the phone app.
- Don't keep a public port open as a fallback: it brings back what you closed.

## Through our own relay

No vendor: the ops pod dials out to one or two md-runbook relays that you run. Clients dial in
to the same relays, and the relay pairs the two.
- **SSH stays end to end.** The relay sees encrypted SSH traffic only.
- **Tokens instead of a vendor's login.** A client token reaches sshd's login, nothing more.
  The SSH key is still needed.
- The design and the wire protocol: [relay pairing](../design/relay-pairing.md).

### The relays

1. Run each relay in pairing mode: [Pairing mode](../../apps/relay/README.md#pairing-mode).
2. Make the connector's token: `printf 'mdrbc-%s\n' "$(openssl rand -hex 32)" > token`.
3. Add its line to each relay's `RELAY_CONNECTORS_FILE`: `prod-eu mdrbc-…`, with the cluster's
   egress ranges as the third field.
4. Give each person a client token in `RELAY_CLIENTS_FILE`, for the names they need.

- **Two relays,** on different machines: one can fail.
- **A fixed IP address for each:** the egress rule below names addresses, not hosts.

### The connector in the ops pod

```sh
ns="-n md-runbook-ops"
kubectl $ns create secret generic md-runbook-ops-relay --from-file=token
# In your copy: the relays (MDRB_RELAY_URLS), the name (MDRB_RELAY_NAME), the image.
kubectl $ns patch deployment md-runbook-ops --patch-file relay-connector.yaml
kubectl $ns logs deployment/md-runbook-ops -c relay-connect
```

The log shows `relay-up` for each relay. The patch is
[relay-connector.yaml](../../apps/ops/kubernetes/relay-connector.yaml).
- **A second container, `relay-connect`,** with the ops image. It dials sshd inside the pod, on
  127.0.0.1. It listens on nothing.
- **The gate's checks pass:** same pod, same service account. The admission policies match
  only Jobs and execs. The Jobs take the image of the container `ops`.
- **No service account token in `relay-connect`.** The patch mounts the token in the container
  `ops` only, as the stock `md-runbook-ops.yaml` does. So it is safe on an older copy too
  ([the upgrade note](../../apps/ops/README.md#in-a-cluster)).
- **The gate checks it:** it refuses sessions while another container of its pod can use its
  token. A service mesh's sidecar, with a token for its own audience, passes.
- **An account of its own:** `relay-connect` runs as uid 10002, not as `ops`.
- **The connector's token is a Secret,** mounted in `relay-connect` only. Never put it in `env`: the cells
  read every pod spec.
- **The sessions folder is read-only in `ops`.** Blocks run as `ops`: they can't forge a client
  address there.
- **On an upgrade, set both images:**
  `kubectl $ns set image deployment/md-runbook-ops ops=IMAGE relay-connect=IMAGE`.
- **Applying `md-runbook-ops.yaml` again keeps the patch.** `kubectl apply` leaves what it didn't
  set.

To remove it:

```sh
kubectl $ns patch deployment md-runbook-ops -p '{"spec":{"template":{"spec":{"containers":[{"name":"relay-connect","$patch":"delete"},{"name":"ops","volumeMounts":[{"mountPath":"/run/md-runbook-relay","$patch":"delete"}]}],"volumes":[{"name":"relay-token","$patch":"delete"},{"name":"relay-sessions","$patch":"delete"}]}}}}'
kubectl $ns delete secret md-runbook-ops-relay
```

The token's volume `api-token` and `automountServiceAccountToken: false` stay: the stock file
has them too.

### Egress

[ops-egress.yaml](../../apps/ops/kubernetes/ops-egress.yaml) has a commented rule for the
relays. Uncomment it, with their addresses, TCP 443.
- A NetworkPolicy can't name a host
  ([what you can't do](https://kubernetes.io/docs/concepts/services-networking/network-policies/#what-you-can-t-do-with-network-policies-at-least-not-yet)).
  So each relay needs a fixed address.
- The rule holds for the whole pod. The container `ops` reaches those addresses too: a small
  way out for a compromised gate, to machines you run.

### Clients

The command line, through OpenSSH: `md-runbook relay-connect` is the `ProxyCommand`
([SSH through the relay](cli.md#ssh-through-the-relay)).

```sshconfig
Host ops-prod
  User ops
  HostKeyAlias ops-prod
  ProxyCommand md-runbook relay-connect --relay wss://relay1.example.net --relay wss://relay2.example.net --name prod-eu --token-file ~/.config/md-runbook/relay-token
```

- **It tries the relays in order.** Once SSH bytes flow, it retries nothing.
- **Pin the host key.** Compare it the first time with the pod's log:
  `kubectl -n md-runbook-ops logs deployment/md-runbook-ops -c ops | grep 'host key'`.
- **Never set `StrictHostKeyChecking no`.** A relay in the wrong hands could pose as your host.
- The VS Code extension's host blocks and the app don't go through the relay yet.

### Client addresses through the relay

sshd sees the connector, on 127.x:
- **One address per client.** On Linux, the connector binds `127.h1.h2.h3` from a hash of the
  client's address. So sshd's `PerSourcePenalties` count per client.
- **`from=` in `authorized_keys` sees only 127.x.** It can't name clients here: use
  certificates, or a key per person.
- **The gate logs `relay_client`,** the address the relay names, next to `"via":"relay"`. It's
  the relay's word, in the log only ([the gate](../../apps/gate/README.md#through-the-relay)).

### Outbound only

Once every client goes through the relays:
1. Remove the LoadBalancer, as in [Close the inbound path](#close-the-inbound-path). The Service
   may stay `ClusterIP`, or go.
2. Take sshd's ingress away:

   ```sh
   kubectl -n md-runbook-ops patch networkpolicy md-runbook-ops --type=merge -p '{"spec":{"ingress":[]}}'
   ```

- **The connector still reaches sshd.** It connects inside the pod, and a pod can't block its
  own localhost ([NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/#what-you-can-t-do-with-network-policies-at-least-not-yet)).
- **Keep it in your copy of `md-runbook-ops.yaml`:** `ingress: []`. Applying the stock file
  opens it again. `ops-egress.yaml` shows the policy.

### If both relays are down

Nothing falls back by itself: a fallback would be an open port. A cluster admin opens one way in:
- **`kubectl port-forward`**, as in [Close the inbound path](#close-the-inbound-path). It works
  with `ingress: []`: the kubelet connects inside the pod.
- **Or a LoadBalancer for your addresses only,** then the same range in the ingress policy:

  ```sh
  kubectl -n md-runbook-ops patch service md-runbook-ops -p '{"spec":{"type":"LoadBalancer","loadBalancerSourceRanges":["203.0.113.0/24"],"externalTrafficPolicy":"Local"}}'
  kubectl -n md-runbook-ops patch networkpolicy md-runbook-ops --type=merge -p '{"spec":{"ingress":[{"ports":[{"port":2222}],"from":[{"ipBlock":{"cidr":"203.0.113.0/24"}}]}]}}'
  ```

  - `externalTrafficPolicy: Local` keeps the client's address, which the ingress rule checks
    ([source IP](https://kubernetes.io/docs/tasks/access-application-cluster/create-external-load-balancer/#preserving-the-client-source-ip)).
  - Afterwards, remove both: [Close the inbound path](#close-the-inbound-path), then
    `ingress: []` again.

### What the relay changes

From the [threat model](../design/relay-pairing.md#threat-model):
- **A compromised relay** sees ciphertext and metadata. It can deny service, or offer a new host
  key: a pinned key stops that.
- **A stolen connector token** serves its name only. A second connector logs
  `connector-duplicate`. Pin its source ranges; revoke its line.
- **A stolen client token** reaches sshd's login, nothing more. Scope it to names.
- **Unchanged:** SSH end to end, every gate check, `authorized_keys`, certificates and the host
  key pin. Only the client address sshd sees changes.
