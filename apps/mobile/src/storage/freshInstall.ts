/**
 * A fresh install starts without secrets (threat model L5, 0.38.0). On iOS, Keychain items outlive
 * an uninstall, while kv (AsyncStorage) and the documents folder don't: a reinstalled app would
 * find its relay tokens, stored secrets and SSH key again, and nothing else.
 *
 * At start, before any secret is read (storage/secure waits for this), on iOS only:
 * - the install marker is in kv: nothing to do (the secure store's mark is written if missing);
 * - wiped only with all four: no kv marker, nothing in kv, no runbook copy, and positive proof
 *   in the secure store that a version with this check ran here before: its mark, written only
 *   once the kv marker is in place (never the key index: a write after a failed check makes one,
 *   and 0.38 and earlier wrote neither). Every key the index lists, the fixed keys and the
 *   hardware key go. The kv marker is written first: a wipe that fails part way leaves leftovers
 *   behind, never a key made after it;
 * - anything else (kv holds a key, a runbook copy is kept, or no proof): an existing install.
 *   Nothing is deleted. Its secrets' keys are worked out from kv (relays, secret names, servers)
 *   and added to the index, and both marks are written, so a later reinstall can find them.
 * Any failure deletes nothing: a store that can't be read counts as unsure, and unsure keeps the
 * secrets (as before).
 *
 * Accepted cost: a reinstall straight from 0.38 or earlier (no proof) keeps the Keychain's
 * leftovers, as 0.38 did. Without proof, a 0.38 install with an empty kv (the key made under Hosts
 * & settings, no host saved yet) looks the same, and its key is on servers already. Those leftovers
 * that are named by kv values stay unused anyway: a secret is read only for a name kv lists
 * (secrets/store.ts), and each relay token needs its address.
 *
 * Accepted too: restoring an encrypted backup to the same iPhone brings back the Keychain (the
 * mark) and the documents, but not kv (kept out of backups). With no runbook copy that counts as a
 * reinstall and wipes; the hosts and relays are gone with kv anyway.
 *
 * Not on Android: an uninstall clears the Keystore and expo-secure-store's data is kept out of
 * backups, so a wipe there could only delete something real. Not on the web: nothing outlives
 * clearing a site's data, and kv and secrets share localStorage.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { HardwareKey } from '../../modules/hardware-key';
import { API_KEY_SECRET } from '../assistant/claude';
import { storedTokenKeys } from '../notifications/alertPush';
import { libraryServer, tokenKey } from '../runbooks/libraryPublish';
import { storedSecretKeys } from '../secrets/store';
import { loadSettings } from '../settings/store';
import { APP_CERT_SECRET } from '../ssh/appCert';
import { APP_KEY_SECRET, HARDWARE_KEY_ALIAS } from '../ssh/appKey';
import { PASSKEY_SECRET } from '../ssh/passkey';
import { savedRelayTokenKeys } from '../ssh/relaySettings';
import { anyDocs } from './docs';
import { setJson } from './kv';
import { holdSecretsUntil, installSeen, markInstallSeen, seedSecretIndex, wipeSecrets } from './secure';

export const INSTALL_MARKER = 'install.v1';

/**
 * The keys the app's secrets may sit under: the fixed ones, and those made from what kv holds
 * (only the fixed ones when kv is empty).
 */
async function knownKeys(): Promise<string[]> {
  await loadSettings();
  const server = libraryServer();
  return [
    APP_KEY_SECRET,
    APP_CERT_SECRET,
    PASSKEY_SECRET,
    API_KEY_SECRET,
    ...(await savedRelayTokenKeys()),
    ...(await storedSecretKeys()),
    ...(await storedTokenKeys()),
    ...(server ? [tokenKey(server)] : []),
  ];
}

export type InstallCheck = 'marked' | 'existing' | 'fresh' | 'skipped' | 'failed';

/** The check itself (tests call it directly; the app uses startInstallCheck). */
export async function checkInstall(): Promise<InstallCheck> {
  if (Platform.OS !== 'ios') return 'skipped';
  try {
    const keys = await AsyncStorage.getAllKeys();
    if (keys.includes(INSTALL_MARKER)) {
      await markInstallSeen();
      return 'marked';
    }
    const fresh = keys.length === 0 && !(await anyDocs()) && (await installSeen());
    const known = await knownKeys();
    if (fresh) {
      // The marker first: a wipe that stops part way is not tried again on a later start.
      await setJson(INSTALL_MARKER, { since: Date.now() });
      await wipeSecrets(known);
      await HardwareKey?.remove(HARDWARE_KEY_ALIAS);
    } else {
      await seedSecretIndex(known);
      await setJson(INSTALL_MARKER, { since: Date.now() });
    }
    await markInstallSeen();
    return fresh ? 'fresh' : 'existing';
  } catch {
    return 'failed';
  }
}

let started: Promise<InstallCheck> | undefined;

/** Once, as the app loads: secret reads and writes wait for it. */
export function startInstallCheck(): Promise<InstallCheck> {
  if (!started) {
    started = checkInstall();
    holdSecretsUntil(started);
  }
  return started;
}
