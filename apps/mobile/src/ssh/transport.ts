/** iOS and Android: a TCP connection straight to the host's SSH port. The web has transport.web.ts. */
import type { Stream } from '@microsoft/dev-tunnels-ssh';
import type { Host } from '../hosts/store';
import { t } from '../i18n';
import { relayHostProblem } from './relayConnect';
import { TcpSocketStream } from './tcpStream';

/**
 * Never TCP for a host behind a relay: an ops host that only dials out has no port to reach, and
 * its hostname only names its host key's pin (another machine may answer there). Refused until
 * the phones go through the relay's WebSocket (ssh/wsStream.ts). Every native path opens its
 * connection here: runs (connections.ts) and Install My Key (installAppKey.ts).
 */
export function openTransport(host: Host): Promise<Stream> {
  if (host.via === 'relay') return Promise.reject(new Error(t.relayHostNotOnPhones));
  return TcpSocketStream.connect(host.hostname, host.port);
}

/**
 * Why runs on `host` can't work yet, or undefined: a direct connection always can; a host behind
 * a relay needs a relay with a token, and isn't reached from a phone yet.
 */
export async function transportReady(host?: Host): Promise<string | undefined> {
  if (host?.via !== 'relay') return undefined;
  return (await relayHostProblem()) ?? t.relayHostNotOnPhones;
}
