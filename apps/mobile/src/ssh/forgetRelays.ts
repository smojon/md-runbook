/**
 * Forget relays and keys (Hosts & settings → Relays): what pairing set up, and the app's own key.
 *
 * - The relays and every relay token: those of the saved relays, and any other the secure-key
 *   index lists (storage/secure: a token whose relay is no longer saved, an old place's).
 * - The hosts reached through a relay, with the host keys pairing trusted for them. They go, not
 *   just their pins: pairing again adds them back with their keys (it leaves hosts it has alone).
 * - The app's SSH key, with its certificate (and the web's passkey record): the app has no other
 *   way to throw its key away. The next use makes a new one. On the web, "Use a passkey" goes off
 *   with the passkey: a key the browser won't export is made instead (the switch makes a new
 *   passkey again).
 * - A pairing still waiting to be confirmed.
 * - Every open shell, first: one through a relay keeps running otherwise, and a cached connection
 *   keeps the thrown-away key in memory. Again at the end, for one set up meanwhile.
 *
 * The stored secrets (${secret:NAME}), library tokens and alert pushes have their own Forget.
 */
import { useSyncExternalStore } from 'react';
import { removeRelayHosts } from '../hosts/store';
import { clearPendingPairing } from '../pairing/pending';
import { deleteSecret, secretKeys } from '../storage/secure';
import { loadSettings, outputSettings, setOutputSetting } from '../settings/store';
import { resetAppKey } from './appKey';
import { withAllDisconnected } from './connections';
import { passkeysAvailable } from './passkey';
import { isRelayTokenKey, savedRelayTokenKeys, setRelayList } from './relaySettings';

export interface Forgotten {
  /** The names of the hosts removed (those reached through a relay). */
  hosts: string[];
}

let forgets = 0;
const listeners = new Set<() => void>();

export async function forgetRelaysAndKeys(): Promise<Forgotten> {
  try {
    clearPendingPairing();
    return await withAllDisconnected(async () => {
      await setRelayList([]);
      // The index (tokens written since 0.39), and the fixed places (written before it).
      const tokens = new Set([...(await secretKeys()).filter(isRelayTokenKey), ...(await savedRelayTokenKeys())]);
      for (const k of tokens) await deleteSecret(k);
      const hosts = await removeRelayHosts();
      await loadSettings();
      if (passkeysAvailable() && outputSettings().keyNeedsUser) setOutputSetting('keyNeedsUser', false);
      await resetAppKey();
      return { hosts };
    });
  } finally {
    // Screens showing the key or the relays read them again, even after a failure part way.
    forgets++;
    listeners.forEach((l) => l());
  }
}

/** Changes after each Forget relays and keys: a screen showing the key reads it again. */
export function useForgetCount(): number {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => forgets,
  );
}
