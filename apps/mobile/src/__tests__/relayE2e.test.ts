/**
 * The one exception to "no ws:// relay on a phone": a CI device build (MD_RUNBOOK_E2E=1, which
 * app.config.js turns into `extra.e2e`) takes the runner's test relay at 127.0.0.1, and only it.
 * A release build never has `extra.e2e`.
 */
import { relayUrlProblem } from '../ssh/relaySettings';

const mockExtra: { e2e?: boolean } = {};
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: {
    get expoConfig() {
      return { extra: mockExtra };
    },
  },
}));

afterEach(() => {
  delete mockExtra.e2e;
});

describe('relay addresses in a CI device build', () => {
  it('a release build: no ws:// or http:// relay on a phone, not even 127.0.0.1', () => {
    expect(relayUrlProblem('ws://127.0.0.1:8022')).toBe('phone-cleartext');
    expect(relayUrlProblem('http://127.0.0.1:8022')).toBe('phone-cleartext');
    expect(relayUrlProblem('wss://relay.example.net')).toBeUndefined();
  });

  it('an e2e build: ws:// and http:// to 127.0.0.1 only', () => {
    mockExtra.e2e = true;
    expect(relayUrlProblem('ws://127.0.0.1:8022')).toBeUndefined();
    expect(relayUrlProblem('http://127.0.0.1:9')).toBeUndefined();
    expect(relayUrlProblem('ws://localhost:8022')).toBe('phone-cleartext');
    expect(relayUrlProblem('ws://[::1]:8022')).toBe('phone-cleartext');
    expect(relayUrlProblem('ws://relay.example.net')).toBe('insecure');
  });

  it('an e2e build only when asked for, on CI, not on EAS, never with a release setting (app.config.js)', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const appConfig = require('../../app.config.js') as (c: { config: Record<string, unknown> }) => { extra?: { e2e?: unknown } };
    const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
    const keys = ['MD_RUNBOOK_E2E', 'EXPO_PUBLIC_MD_RUNBOOK_E2E', 'CI', 'EAS_BUILD', 'MD_RUNBOOK_IOS_BUILD_NUMBER', 'ABIS'];
    const saved = Object.fromEntries(keys.map((k) => [k, env[k]]));
    const build = () => appConfig({ config: { name: 'x' } }).extra?.e2e;
    try {
      for (const k of keys) delete env[k];
      env.CI = 'true';
      expect(build()).toBeUndefined();
      env.MD_RUNBOOK_E2E = 'true';
      expect(build()).toBeUndefined();
      // Both flags, on CI.
      env.MD_RUNBOOK_E2E = '1';
      expect(build).toThrow('A CI device build needs EXPO_PUBLIC_MD_RUNBOOK_E2E=1');
      env.EXPO_PUBLIC_MD_RUNBOOK_E2E = '1';
      expect(build()).toBe(true);
      delete env.MD_RUNBOOK_E2E;
      expect(build).toThrow('A CI device build needs MD_RUNBOOK_E2E=1');
      env.MD_RUNBOOK_E2E = '1';
      // Not off CI, not on EAS.
      delete env.CI;
      expect(build).toThrow('A CI device build needs CI=true');
      env.CI = 'true';
      env.EAS_BUILD = 'true';
      expect(build).toThrow('A CI device build needs not EAS_BUILD');
      delete env.EAS_BUILD;
      // Never with a release's settings.
      env.MD_RUNBOOK_IOS_BUILD_NUMBER = '42';
      expect(build).toThrow(/MD_RUNBOOK_E2E=1 is for CI device builds only, not with MD_RUNBOOK_IOS_BUILD_NUMBER/);
      delete env.MD_RUNBOOK_IOS_BUILD_NUMBER;
      env.ABIS = 'arm64-v8a';
      expect(build).toThrow(/ABIS=arm64-v8a/);
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete env[k];
        else env[k] = saved[k];
      }
    }
  });
});
