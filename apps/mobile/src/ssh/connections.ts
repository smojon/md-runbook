/**
 * One SSH session per host and runbook, kept between cells (the folder and variables carry over,
 * as in the extension's session mode) and reopened by the session itself after the phone slept or
 * the network changed. Each runbook has its own shell: a runbook from a link or a colleague can't
 * read another runbook's secrets or redefine the commands its cells run with. The host key is
 * checked before any credential is sent: unknown or changed keys end the connection and are
 * reported here, so the screen can ask the user.
 */
import type { RunbookShells } from '@md-runbook/core';
import { RemoteSession, hostKeyId } from '@md-runbook/ssh';
import { Platform } from 'react-native';
import type { Host } from '../hosts/store';
import { appKey } from './appKey';
import { appCert, loadAppCert, loginKeys } from './appCert';
import { getRelayEndpoints, relayKeyOf } from './relaySettings';
import { openTransport } from './transport';

export interface Connection {
  session: RemoteSession;
  /** Set during a connection attempt when the server's key is not the trusted one (or none is trusted yet). */
  unknownHostKey?: string;
  /** True when a key was trusted and the server showed another: not a first contact. */
  changed?: boolean;
  /**
   * Secret values this shell was given: an exported secret stays readable by later cells of the
   * runbook, so their output is redacted with all of these (as the extension does per session).
   */
  secrets?: Set<string>;
}

interface Entry extends Connection {
  hostId: string;
  runbookId: string;
  signature: string;
}

const signatureOf = (h: Host, shells: RunbookShells | undefined): string =>
  `${h.hostname}:${h.port}:${h.username}:${h.hostKey ?? ''}:${shells?.unix ?? ''}:${shells?.powershell ?? ''}`;
const keyOf = (hostId: string, runbookId: string): string => `${hostId}\n${runbookId}`;
const entries = new Map<string, Entry>();
/** Goes up with each disconnectAll: a connection set up across one is not kept (it has the old key or route). */
let generation = 0;
/** How long a close is waited for: on a dead relay it may never finish (the channel waits for its send lock). */
const CLOSE_WAIT_MS = 3000;

/** Close a session, waiting at most CLOSE_WAIT_MS: the caller goes on; the close may finish later. */
function closeSoon(session: RemoteSession): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, CLOSE_WAIT_MS);
    void session
      .close()
      .catch(() => undefined)
      .then(() => {
        clearTimeout(timer);
        resolve();
      });
  });
}

/** FNV-1a of a token: the signature never holds a token, though it stays in memory. */
function digestOf(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16);
}

/**
 * The route, as VS Code signs it: a host behind a relay (its name there), and the relays it goes
 * through with their tokens (the web reaches every host through the first). A change of relay or
 * token ends the session, so no shell keeps going through a relay the user took out.
 */
async function routeSignature(h: Host): Promise<string> {
  if (h.via !== 'relay' && Platform.OS !== 'web') return '';
  const relays = await getRelayEndpoints();
  return `${h.via ?? ''}:${h.relayName ?? ''}:${relays.map((r) => `${relayKeyOf(r.url)}#${digestOf(r.token)}`).join(',')}`;
}

/**
 * The connection of a runbook to a host, made on first use; replaced when the host's address, user
 * or trusted key changed, the runbook's `shell:` (the shells the server starts for it), the
 * key's certificate (attached, replaced or removed), or the route (a relay, its token).
 */
export async function connectionFor(host: Host, runbookId: string, shells?: RunbookShells): Promise<Connection> {
  const started = generation;
  await loadAppCert();
  const cert = appCert();
  const signature = `${signatureOf(host, shells)}:${cert ? `${cert.caFingerprint}/${cert.serial}/${cert.validBefore}` : ''}:${await routeSignature(host)}`;
  const id = keyOf(host.id, runbookId);
  const existing = entries.get(id);
  if (existing?.signature === signature) return existing;
  if (existing) {
    // Out of the cache too: if the key fails below, the next run sets up a new one.
    entries.delete(id);
    void existing.session.close().catch(() => undefined);
  }
  // The key's certificate first, when there is one (hosts that trust a CA).
  const [key, ...moreKeys] = await loginKeys(await appKey());
  // All shells were closed meanwhile (Forget relays and keys, a new key): this one would have the old key or route.
  if (generation !== started) throw new Error('connections were closed while this one was set up: run again');
  const entry: Entry = {
    hostId: host.id,
    runbookId,
    signature,
    secrets: new Set(),
    session: new RemoteSession(() => openTransport(host), {
      username: host.username,
      key: key!,
      moreKeys,
      shells,
      verifyHostKey: (line) => {
        if (host.hostKey !== undefined && hostKeyId(line) === host.hostKey) return true;
        entry.unknownHostKey = line;
        entry.changed = host.hostKey !== undefined;
        return false;
      },
    }),
  };
  entries.set(id, entry);
  return entry;
}

const matching = (hostId: string, runbookId?: string): Entry[] =>
  [...entries.values()].filter((e) => e.hostId === hostId && (runbookId === undefined || e.runbookId === runbookId));

/** Whether the host has an open shell (for this runbook, or for any). */
export function isConnected(hostId: string, runbookId?: string): boolean {
  return matching(hostId, runbookId).some((e) => e.session.isConnected);
}

/** Close the host's shell for this runbook, or all its shells (the host was edited or removed). */
export async function disconnect(hostId: string, runbookId?: string): Promise<void> {
  const gone = matching(hostId, runbookId);
  for (const e of gone) entries.delete(keyOf(e.hostId, e.runbookId));
  await Promise.all(gone.map((e) => closeSoon(e.session)));
}

/**
 * Close every shell. The shells are forgotten at once (and any being set up is not kept); the
 * closes are waited for a few seconds at most, so a dead relay never stalls the caller.
 */
export async function disconnectAll(): Promise<void> {
  const all = [...entries.values()];
  entries.clear();
  generation++;
  await Promise.all(all.map((e) => closeSoon(e.session)));
}

/**
 * Change the key or the relays (`change`) with every shell closed before and after: a connection
 * set up while it runs may have the old key or relay token, so it is dropped (or refused) at the
 * end, also when `change` fails part way.
 */
export async function withAllDisconnected<T>(change: () => Promise<T>): Promise<T> {
  await disconnectAll();
  try {
    return await change();
  } finally {
    await disconnectAll();
  }
}
