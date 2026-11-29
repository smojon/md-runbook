/**
 * A fresh install starts without secrets (threat model L5, 0.38.0). On iOS, Keychain items outlive
 * an uninstall, while kv (AsyncStorage) and the documents folder don't: a reinstalled app would
 * find its relay tokens, stored secrets and SSH key again, and nothing else.
 *
 * At start, before any secret is read (storage/secure waits for this):
 * - the install marker is in kv: nothing to do;
 * - no marker, but kv holds any key, or a runbook copy is kept: an existing install, from a
 *   version before the marker (0.38 and earlier). Nothing is deleted. Its secrets' keys are worked
 *   out from kv (relays, secret names, servers) and added to the index (storage/secure), so a
 *   later reinstall can still name them;
 * - no marker and nothing kept: a fresh install. Every key the index lists, the fixed keys and the
 *   hardware key are deleted.
 * Then the marker is written. Any failure leaves it out: the next start checks again, and a kv
 * with anything in it never counts as fresh. An unsure case keeps the secrets (as before).
 *
 * Limit: after a reinstall straight from 0.38 or earlier (no index), keys made from kv values
 * (a relay's address, a secret's name) can't be named. Those values stay unused: a secret is read
 * only for a name kv lists (secrets/store.ts), and each relay token needs its address.
 *
 * Web: skipped. Nothing outlives clearing a site's data, and kv and secrets share localStorage.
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
import { holdSecretsUntil, seedSecretIndex, wipeSecrets } from './secure';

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
  if (Platform.OS === 'web') return 'skipped';
  try {
    const keys = await AsyncStorage.getAllKeys();
    if (keys.includes(INSTALL_MARKER)) return 'marked';
    const existing = keys.length > 0 || (await anyDocs());
    if (existing) await seedSecretIndex(await knownKeys());
    else {
      await wipeSecrets(await knownKeys());
      await HardwareKey?.remove(HARDWARE_KEY_ALIAS);
    }
    await setJson(INSTALL_MARKER, { since: Date.now() });
    return existing ? 'existing' : 'fresh';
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
