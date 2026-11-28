/**
 * Web: browsers can't open TCP connections, so the page opens a WebSocket to the user's relay
 * (apps/relay). SSH runs in the browser; the relay sees only ciphertext (and which host is
 * reached, when). The relays' addresses and tokens are settings (relaySettings.ts).
 *
 * - A host with a port: the first relay copies bytes to hostname:port (`/v1/ssh?target=`).
 * - A host behind a relay (`via: 'relay'`, an ops host that only dials out): the relays in order,
 *   by the host's name there (`/v1/connect?name=`, relayConnect.ts).
 *
 * Before connecting, the app asks the relay which protocol it speaks (v1 here).
 */
import { Stream, WebSocketStream } from '@microsoft/dev-tunnels-ssh';
import type { Host } from '../hosts/store';
import { t } from '../i18n';
import {
  RELAY_PROTOCOL,
  RELAY_SUBPROTOCOL,
  RelaySocketOpener,
  connectThroughRelays,
  relayBases,
  relayHostProblem,
  relayInfoProblem,
  relayProtocols,
} from './relayConnect';
import { getRelayEndpoints, getRelaySettings, relayTokenProblem } from './relaySettings';

export { RELAY_PROTOCOL, relayBases };

/** Undefined when the relay speaks our protocol, else why not (unreachable, too old, too new). */
export async function checkRelay(url: string, fetchFn: typeof fetch = fetch): Promise<string | undefined> {
  const problem = await relayInfoProblem(url, { fetchFn });
  if (problem === 'old') return t.relayTooOld(url);
  if (problem === 'new') return t.relayTooNew(url);
  return problem ? t.relayUnreachable(url) : undefined;
}

/**
 * The browser's WebSocket to a host behind the relay, once open. A browser tells nothing about a
 * refused upgrade (no status, no header: an error, then close 1006), so a refusal is said as its
 * likely causes; the server-info check before it has told the rest.
 */
export function browserRelayOpener(name: string): RelaySocketOpener<WebSocket> {
  return (url, protocols, timeoutMs) =>
    new Promise<WebSocket>((resolve, reject) => {
      let socket: WebSocket;
      try {
        socket = new WebSocket(url, protocols);
      } catch {
        // Only a token a browser can't send throws here, and the settings refuse those.
        return reject(new Error(t.relayRefusedWeb(name)));
      }
      socket.binaryType = 'arraybuffer';
      let settled = false;
      const done = (): void => {
        settled = true;
        clearTimeout(timer);
        socket.onopen = null;
        socket.onerror = null;
        socket.onclose = null;
      };
      const fail = (message: string): void => {
        if (settled) return;
        done();
        try {
          socket.close();
        } catch {
          // already closed
        }
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail(t.relayTimedOut(Math.round(timeoutMs / 1000))), timeoutMs);
      socket.onopen = () => {
        if (settled) return;
        // Never the value: a relay that picked the offered `token.<t>` would show the token.
        if (socket.protocol !== RELAY_SUBPROTOCOL) return fail(t.relayWrongProtocol);
        done();
        resolve(socket);
      };
      socket.onerror = () => fail(t.relayRefusedWeb(name));
      socket.onclose = () => fail(t.relayRefusedWeb(name));
    });
}

export async function openTransport(host: Host): Promise<Stream> {
  if (host.via === 'relay') {
    const relays = await getRelayEndpoints();
    if (relays.length === 0) throw new Error((await relayHostProblem()) ?? t.relayHostNoRelay);
    const name = host.relayName ?? '';
    const { socket } = await connectThroughRelays({ relays, name }, browserRelayOpener(name));
    return new WebSocketStream(socket);
  }
  const relay = await getRelaySettings();
  if (!relay) throw new Error(t.relayNotConfigured);
  const problem = await checkRelay(relay.url);
  if (problem) throw new Error(problem);
  // A token a browser can't send (base64's / and =) would make `new WebSocket` throw a bare SyntaxError.
  const issue = relayTokenProblem(relay.token);
  if (issue !== undefined) throw new Error(t.relayTokenIssue[issue]);
  const url = `${relayBases(relay.url).ws}/v1/ssh?target=${encodeURIComponent(`${host.hostname}:${host.port}`)}`;
  const ws = await new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(url, relayProtocols(relay.token));
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => resolve(socket);
    socket.onerror = () => reject(new Error(t.relayRefused(relay.url)));
  });
  return new WebSocketStream(ws);
}

/** A message when runs on `host` can't work yet (no relay, or no token, set up), else undefined. */
export async function transportReady(host?: Host): Promise<string | undefined> {
  if (host?.via === 'relay') return relayHostProblem();
  return (await getRelaySettings()) ? undefined : t.relayNotConfigured;
}
