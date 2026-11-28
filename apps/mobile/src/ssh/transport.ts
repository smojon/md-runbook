/** iOS and Android: a TCP connection straight to the host's SSH port. The web has transport.web.ts. */
import type { Stream } from '@microsoft/dev-tunnels-ssh';
import type { Host } from '../hosts/store';
import { relayHostProblem } from './relayConnect';
import { TcpSocketStream } from './tcpStream';

export function openTransport(host: Host): Promise<Stream> {
  return TcpSocketStream.connect(host.hostname, host.port);
}

/**
 * Why runs on `host` can't work yet, or undefined: a direct connection always can; a host behind
 * a relay needs a relay with a token (relayConnect.ts).
 */
export async function transportReady(host?: Host): Promise<string | undefined> {
  return host?.via === 'relay' ? relayHostProblem() : undefined;
}
