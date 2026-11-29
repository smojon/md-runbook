/**
 * A fresh install starts without secrets (threat model L5, 0.38.0): iOS keeps Keychain items
 * through an uninstall, kv goes. Wiped only with proof that a version with the check ran here
 * before (its mark in the secure store) and nothing in kv or the documents. Everything else keeps
 * everything; the secure-key index lets a later reinstall name keys made from kv values.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { HardwareKey } from '../../modules/hardware-key';
import { addHost, resetHosts } from '../hosts/store';
import { resetAlertPush } from '../notifications/alertPush';
import { readSecret, resetSecretNames, storeSecret } from '../secrets/store';
import { resetSettings } from '../settings/store';
import { setRelayList, tokenKeyFor } from '../ssh/relaySettings';
import { writeDoc, deleteDoc } from '../storage/docs';
import { INSTALL_MARKER, checkInstall } from '../storage/freshInstall';
import { getSecret, holdSecretsUntil, secretKeys, setSecret } from '../storage/secure';

jest.mock('../../modules/hardware-key', () => ({ HardwareKey: { remove: jest.fn(async () => undefined) } }));
const removeHardwareKey = HardwareKey!.remove as jest.Mock;

const TOKEN = 'b04d6752122db1e60570b22f6eb68c93f9fb013f4466962cc33ea0c125920c43';
const RELAY = 'wss://r1.example.net';
/** What 0.38 wrote: no index. */
const OLD_KEYS = ['app-key.pkcs8', 'app-key.cert', 'relay.token', tokenKeyFor(RELAY), 'secret.DB_PASSWORD', 'ai.anthropicKey'];
const INDEX = 'secure-keys.v1';
const SEEN = 'install-seen.v1';

const stored = async (keys: readonly string[]): Promise<(string | null)[]> => Promise.all(keys.map((k) => SecureStore.getItemAsync(k)));

/** The app's memory of kv, as a new launch starts. */
function relaunch(): void {
  resetHosts();
  resetSecretNames();
  resetSettings();
  resetAlertPush();
}

/** An uninstall on iOS: kv and the documents go, the Keychain stays. */
async function uninstall(): Promise<void> {
  await AsyncStorage.clear();
  await deleteDoc('rb1');
  relaunch();
}

/** A version with the check ran here before (its mark in the Keychain). */
const seenBefore = (): Promise<void> => SecureStore.setItemAsync(SEEN, '1');

beforeEach(async () => {
  await AsyncStorage.clear();
  for (const k of [...OLD_KEYS, INDEX, SEEN, 'relay.token.this-server', 'secret.API_TOKEN']) await SecureStore.deleteItemAsync(k);
  await deleteDoc('rb1');
  removeHardwareKey.mockClear();
  relaunch();
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('the start-up check', () => {
  it('a reinstall after 0.39 (its mark, nothing in kv) deletes what the Keychain kept, the hardware key too', async () => {
    // The first start of 0.39: no proof yet, so nothing is deleted; both marks are written.
    expect(await checkInstall()).toBe('existing');
    expect(await SecureStore.getItemAsync(SEEN)).not.toBeNull();
    await setRelayList([{ url: RELAY, token: TOKEN }]);
    await storeSecret('DB_PASSWORD', 's3cret');
    await setSecret('app-key.pkcs8', 'PEM');
    expect(await secretKeys()).toEqual(expect.arrayContaining([tokenKeyFor(RELAY), 'secret.DB_PASSWORD', 'app-key.pkcs8']));
    await uninstall();

    expect(await checkInstall()).toBe('fresh');
    expect(await stored([tokenKeyFor(RELAY), 'secret.DB_PASSWORD', 'app-key.pkcs8', 'relay.token', INDEX])).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(removeHardwareKey).toHaveBeenCalledWith('ssh-app-key');
    expect(await AsyncStorage.getItem(INSTALL_MARKER)).not.toBeNull();
    expect(await SecureStore.getItemAsync(SEEN)).not.toBeNull();
    // Once marked, the next start leaves everything alone.
    await setSecret('app-key.pkcs8', 'PEM2');
    expect(await checkInstall()).toBe('marked');
    expect(await getSecret('app-key.pkcs8')).toBe('PEM2');
  });

  it('a 0.38 install with an empty kv (only its key made) keeps everything: no proof', async () => {
    await SecureStore.setItemAsync('app-key.pkcs8', 'PEM');
    expect(await checkInstall()).toBe('existing');
    expect(await getSecret('app-key.pkcs8')).toBe('PEM');
    expect(removeHardwareKey).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem(INSTALL_MARKER)).not.toBeNull();
    expect(await SecureStore.getItemAsync(SEEN)).not.toBeNull();
    expect(await secretKeys()).toEqual(['app-key.pkcs8']);
  });

  it('an upgrade from 0.38 (no marker, data in kv) deletes nothing, and lists its keys for later', async () => {
    for (const k of OLD_KEYS) await SecureStore.setItemAsync(k, `v-${k}`);
    await AsyncStorage.setItem('relays.v1', JSON.stringify([{ url: RELAY }]));
    await AsyncStorage.setItem('secrets.v1', JSON.stringify(['DB_PASSWORD']));

    expect(await checkInstall()).toBe('existing');
    expect(await stored(OLD_KEYS)).toEqual(OLD_KEYS.map((k) => `v-${k}`));
    expect(removeHardwareKey).not.toHaveBeenCalled();
    expect(await secretKeys()).toEqual([...OLD_KEYS].sort());
    expect(await AsyncStorage.getItem(INSTALL_MARKER)).not.toBeNull();

    // Uninstalled later: the keys made from kv values (the relay's address, the secret's name) still go.
    await uninstall();
    expect(await checkInstall()).toBe('fresh');
    expect(await stored(OLD_KEYS)).toEqual(OLD_KEYS.map(() => null));
  });

  it('proof, but data in kv, hosts only, or runbook copies only: nothing deleted', async () => {
    await seenBefore();
    await SecureStore.setItemAsync('app-key.pkcs8', 'PEM');
    await AsyncStorage.setItem('settings.v1', JSON.stringify({ historySize: 1 }));
    expect(await checkInstall()).toBe('existing');
    expect(await getSecret('app-key.pkcs8')).toBe('PEM');

    await AsyncStorage.clear();
    relaunch();
    addHost({ name: 'web-1', hostname: 'web1.example.net', port: 22, username: 'deploy' });
    await new Promise((r) => setTimeout(r, 0));
    expect(await checkInstall()).toBe('existing');
    expect(await getSecret('app-key.pkcs8')).toBe('PEM');

    await AsyncStorage.clear();
    await writeDoc('rb1', '# Runbook');
    expect(await checkInstall()).toBe('existing');
    expect(await getSecret('app-key.pkcs8')).toBe('PEM');
    expect(removeHardwareKey).not.toHaveBeenCalled();
  });

  it('a 0.38 upgrade whose marker write fails: the index it seeded is no proof, the next start keeps everything', async () => {
    await SecureStore.setItemAsync('app-key.pkcs8', 'PEM');
    jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));
    expect(await checkInstall()).toBe('failed');
    expect(await SecureStore.getItemAsync(INDEX)).not.toBeNull();
    expect(await SecureStore.getItemAsync(SEEN)).toBeNull();
    relaunch();
    expect(await checkInstall()).toBe('existing');
    expect(await getSecret('app-key.pkcs8')).toBe('PEM');
    expect(removeHardwareKey).not.toHaveBeenCalled();
  });

  it('a failed check, then a secret written (the index made): the next start keeps everything', async () => {
    jest.mocked(AsyncStorage.getAllKeys).mockRejectedValueOnce(new Error('disk'));
    expect(await checkInstall()).toBe('failed');
    await setSecret('ai.anthropicKey', 'sk-test');
    expect(await SecureStore.getItemAsync(INDEX)).not.toBeNull();
    expect(await checkInstall()).toBe('existing');
    expect(await getSecret('ai.anthropicKey')).toBe('sk-test');
    expect(removeHardwareKey).not.toHaveBeenCalled();
  });

  it('Android (and the web) never wipe: an uninstall clears the Keystore there', async () => {
    await seenBefore();
    await SecureStore.setItemAsync('app-key.pkcs8', 'PEM');
    for (const os of ['android', 'web'] as const) {
      jest.replaceProperty(Platform, 'OS', os);
      expect(await checkInstall()).toBe('skipped');
    }
    expect(await getSecret('app-key.pkcs8')).toBe('PEM');
    expect(removeHardwareKey).not.toHaveBeenCalled();
  });

  it('a wipe that fails part way writes its marker first: a key made afterwards stays', async () => {
    await seenBefore();
    await SecureStore.setItemAsync('app-key.pkcs8', 'PEM');
    removeHardwareKey.mockRejectedValueOnce(new Error('Keychain error -25300'));
    expect(await checkInstall()).toBe('failed');
    expect(await AsyncStorage.getItem(INSTALL_MARKER)).not.toBeNull();
    await setSecret('app-key.pkcs8', 'NEW');
    expect(await checkInstall()).toBe('marked');
    expect(await getSecret('app-key.pkcs8')).toBe('NEW');
  });

  it('the marker present: nothing deleted, the mark written', async () => {
    await AsyncStorage.setItem(INSTALL_MARKER, JSON.stringify({ since: 1 }));
    await SecureStore.setItemAsync('app-key.pkcs8', 'PEM');
    expect(await checkInstall()).toBe('marked');
    expect(await getSecret('app-key.pkcs8')).toBe('PEM');
    expect(removeHardwareKey).not.toHaveBeenCalled();
    expect(await SecureStore.getItemAsync(SEEN)).not.toBeNull();
  });

  it('kv that can’t be read: nothing deleted, no marker (asked again next start)', async () => {
    await seenBefore();
    await SecureStore.setItemAsync('app-key.pkcs8', 'PEM');
    jest.mocked(AsyncStorage.getAllKeys).mockRejectedValueOnce(new Error('disk'));
    expect(await checkInstall()).toBe('failed');
    expect(await getSecret('app-key.pkcs8')).toBe('PEM');
    expect(await AsyncStorage.getItem(INSTALL_MARKER)).toBeNull();
  });

  it('secret reads wait for the check', async () => {
    await SecureStore.setItemAsync('app-key.pkcs8', 'PEM');
    let finish!: () => void;
    holdSecretsUntil(new Promise<void>((r) => (finish = r)));
    let read: string | null | undefined;
    const reading = getSecret('app-key.pkcs8').then((v) => (read = v));
    await new Promise((r) => setTimeout(r, 0));
    expect(read).toBeUndefined();
    finish();
    await reading;
    expect(read).toBe('PEM');
  });
});

describe('a value whose name kv doesn’t list', () => {
  it('is never used as a stored secret (it outlived an uninstall from 0.38)', async () => {
    await SecureStore.setItemAsync('secret.DB_PASSWORD', 'old');
    expect(await readSecret('DB_PASSWORD')).toBeUndefined();
    await storeSecret('DB_PASSWORD', 'new');
    expect(await readSecret('DB_PASSWORD')).toBe('new');
  });
});

describe('stored secret names that can’t be read', () => {
  it('are read again next time, not kept as none for the session', async () => {
    await storeSecret('API_TOKEN', 'v1');
    relaunch();
    jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('disk'));
    expect(await readSecret('API_TOKEN')).toBeUndefined();
    expect(await readSecret('API_TOKEN')).toBe('v1');
  });
});
