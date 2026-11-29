/**
 * Forget relays and keys, and the key changes: open shells close first (one through a relay keeps
 * running otherwise, and a cached connection keeps the old key in memory); on the web, a passkey
 * forgotten turns "Use a passkey" off, so the next use makes a working key.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { addHost, getHosts, resetHosts } from '../hosts/store';
import { outputSettings, resetSettings, setOutputSetting } from '../settings/store';
import { appKeyInfo, setKeyNeedsUser } from '../ssh/appKey';
import { disconnectAll } from '../ssh/connections';
import { forgetRelaysAndKeys } from '../ssh/forgetRelays';
import { forgetPasskey } from '../ssh/passkey';
import { getRelayList, setRelayList } from '../ssh/relaySettings';

jest.mock('../../modules/hardware-key', () => ({ HardwareKey: null }));
jest.mock('../ssh/connections', () => ({ disconnectAll: jest.fn(async () => undefined) }));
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
  jest.mocked(disconnectAll).mockClear();
});
afterEach(() => {
  jest.restoreAllMocks();
});

it('Forget closes every open shell before the relays and the key go', async () => {
  await setRelayList([{ url: 'wss://r1.example.net', token: TOKEN }]);
  addHost({ name: 'ops-prod', hostname: 'ops-prod', port: 2222, username: 'ops', via: 'relay', relayName: 'prod-eu' });
  let relaysAtClose: unknown;
  jest.mocked(disconnectAll).mockImplementationOnce(async () => {
    relaysAtClose = (await getRelayList()).length;
  });
  await forgetRelaysAndKeys();
  expect(disconnectAll).toHaveBeenCalledTimes(1);
  expect(relaysAtClose).toBe(1);
  expect(getHosts()).toEqual([]);
});

it('turning "ask for Face ID" on or off closes the shells logged in with the old key', async () => {
  await setKeyNeedsUser(false);
  expect(disconnectAll).toHaveBeenCalledTimes(1);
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
