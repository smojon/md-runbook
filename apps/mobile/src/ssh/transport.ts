/**
 * iOS and Android: a TCP connection straight to the host's SSH port, or, for a host behind a
 * relay (`via: 'relay'`), a WebSocket to the relays' pairing mode (wsStream.ts). The web has
 * transport.web.ts.
 */
import type { Stream } from '@microsoft/dev-tunnels-ssh';
import type { Host } from '../hosts/store';
import { t } from '../i18n';
import { relayHostProblem } from './relayConnect';
import { getRelayEndpoints } from './relaySettings';
import { TcpSocketStream } from './tcpStream';
import { RELAY_CONNECT_TIMEOUT_MS, openRelayStream } from './wsStream';

/**
 * Never TCP for a host behind a relay: an ops host that only dials out has no port to reach, and
 * its hostname only names its host key's pin (another machine may answer there). Every native
 * path opens its connection here: runs (connections.ts) and Install My Key (installAppKey.ts).
 */
export async function openTransport(host: Host): Promise<Stream> {
  if (host.via === 'relay') {
    const relays = await getRelayEndpoints();
    if (relays.length === 0) throw new Error((await relayHostProblem()) ?? t.relayHostNoRelay);
    return openRelayStream({ relays, name: host.relayName ?? '', timeoutMs: RELAY_CONNECT_TIMEOUT_MS });
  }
  return TcpSocketStream.connect(host.hostname, host.port);
}

/**
 * Why runs on `host` can't work yet, or undefined: a direct connection always can; a host behind
 * a relay needs a relay with a token (relayConnect.ts).
 */
export async function transportReady(host?: Host): Promise<string | undefined> {
  return host?.via === 'relay' ? relayHostProblem() : undefined;
}
