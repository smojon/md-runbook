/**
 * Forget relays and keys, and the key changes: open shells close first (one through a relay keeps
 * running otherwise, and a cached connection keeps the old key in memory); on the web, a passkey
 * forgotten turns "Use a passkey" off, so the next use makes a working key.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { addHost, getHosts, resetHosts } from '../hosts/store';
import { outputSettings, resetSettings, setOutputSetting } from '../settings/store';
import { APP_KEY_SECRET, appKeyInfo, setKeyNeedsUser } from '../ssh/appKey';
import { disconnectAll } from '../ssh/connections';
import { forgetRelaysAndKeys } from '../ssh/forgetRelays';
import { forgetPasskey } from '../ssh/passkey';
import { getRelayList, setRelayList } from '../ssh/relaySettings';
import { getSecret } from '../storage/secure';

jest.mock('../../modules/hardware-key', () => ({ HardwareKey: null }));
jest.mock('../ssh/connections', () => {
  const disconnectAll = jest.fn(async () => undefined);
  // As connections.ts does it, through the mocked disconnectAll, so the test sees each close.
  const withAllDisconnected = async <T,>(change: () => Promise<T>): Promise<T> => {
    await disconnectAll();
    try {
      return await change();
    } finally {
      await disconnectAll();
    }
  };
  return { disconnectAll, withAllDisconnected };
});
let mockPasskeys = false;
jest.mock('../ssh/passkey', () => ({
  PASSKEY_SECRET: 'app-key.passkey',
  passkeysAvailable: () => mockPasskeys,
  loadPasskey: async () => undefined,
  createPasskey: jest.fn(),
  forgetPasskey: jest.fn(async () => undefined),
}));
jest.mock('../ssh/webKey', () => ({
  webKeysAvailable: () => true,
  webKeyBlocker: () => 'insecure',
  loadWebKey: async () => undefined,
  makeWebKey: async () => ({}),
  removeWebKey: jest.fn(async () => undefined),
}));

const TOKEN = 'b04d6752122db1e60570b22f6eb68c93f9fb013f4466962cc33ea0c125920c43';

beforeEach(async () => {
  await AsyncStorage.clear();
  resetHosts();
  resetSettings();
  mockPasskeys = false;
  jest.mocked(disconnectAll).mockReset();
});
afterEach(() => {
  jest.restoreAllMocks();
});

it('Forget closes every open shell before the relays and the key go, and again after', async () => {
  await setRelayList([{ url: 'wss://r1.example.net', token: TOKEN }]);
  addHost({ name: 'ops-prod', hostname: 'ops-prod', port: 2222, username: 'ops', via: 'relay', relayName: 'prod-eu' });
  await appKeyInfo();
  const atClose: { relays: number; key: boolean }[] = [];
  jest.mocked(disconnectAll).mockImplementation(async () => {
    atClose.push({ relays: (await getRelayList()).length, key: (await getSecret(APP_KEY_SECRET)) !== null });
  });
  await forgetRelaysAndKeys();
  // The second: for a connection set up meanwhile with the old key or relay token.
  expect(atClose).toEqual([
    { relays: 1, key: true },
    { relays: 0, key: false },
  ]);
  expect(getHosts()).toEqual([]);
});

it('turning "ask for Face ID" on or off closes the shells logged in with the old key, and again after the new one', async () => {
  await appKeyInfo();
  const keyAtClose: boolean[] = [];
  jest.mocked(disconnectAll).mockImplementation(async () => {
    keyAtClose.push((await getSecret(APP_KEY_SECRET)) !== null);
  });
  await setKeyNeedsUser(false);
  expect(keyAtClose).toEqual([true, false]);
});

it('web, passkey on: Forget turns the switch off, so the next use makes a browser key', async () => {
  jest.replaceProperty(Platform, 'OS', 'web');
  mockPasskeys = true;
  setOutputSetting('keyNeedsUser', true);
  await forgetRelaysAndKeys();
  expect(forgetPasskey).toHaveBeenCalled();
  expect(outputSettings().keyNeedsUser).toBe(false);
  expect((await appKeyInfo()).storage).toBe('browser-key');
});
