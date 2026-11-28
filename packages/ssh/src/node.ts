/**
 * @md-runbook/ssh/node: transports for Node: TCP (VS Code's hosts, tests), and the relay's
 * pairing mode for ops hosts that only dial out (relay.ts).
 */

import * as net from 'node:net';
import { NodeStream } from '@microsoft/dev-tunnels-ssh';
import { RelayConnectOptions, openRelaySocket, relayDuplex } from './relay';

/**
 * Open a TCP connection for the SSH session. No Nagle delay: cells and markers are small writes,
 * which Nagle and delayed ACKs would hold back.
 */
export function connectTcp(host: string, port: number, timeoutMs = 20_000): Promise<NodeStream> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`connecting to ${host}:${port} timed out after ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(new NodeStream(socket));
    });
    socket.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/**
 * Connect to the ops host `name` through the first relay that takes it (the relay's pairing mode,
 * relay.ts), as a stream for RemoteSession/RemoteShell. Relays are tried in order on a network
 * error, a timeout or any refusal; never again once the WebSocket is open (SSH bytes may have
 * flowed). Rejects with a RelayConnectError naming every relay's reason.
 */
export async function connectRelay(options: RelayConnectOptions): Promise<NodeStream> {
  const { ws } = await openRelaySocket(options);
  return new NodeStream(relayDuplex(ws));
}

export {
  CONNECTOR_TOKEN_PREFIX,
  PAIR_CAPABILITY,
  RELAY_CHUNK,
  RELAY_HIGH_WATER,
  RELAY_MAX_FRAME,
  RELAY_NAME,
  RELAY_PROTOCOL,
  RELAY_SUBPROTOCOL,
  RELAY_TOKEN_MIN_LENGTH,
  RelayConnectError,
  RelayConnectOptions,
  RelayEndpoint,
  openRelaySocket,
  relayBases,
  relayDuplex,
  relayTokenProblem,
  relayUrlProblem,
} from './relay';

export {
  AgentClient,
  AgentIdentity,
  AgentKeyPair,
  ED25519,
  Ed25519Algorithm,
  Ed25519PublicKey,
  WINDOWS_AGENT_PIPE,
  agentAlgorithms,
  agentKeys,
  agentPath,
  blobType,
  parseIdentities,
  parseSignResponse,
  signRequest,
} from './agent';
