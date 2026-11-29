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

  it('only MD_RUNBOOK_E2E=1 makes an e2e build (app.config.js)', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const appConfig = require('../../app.config.js') as (c: { config: Record<string, unknown> }) => { extra?: { e2e?: unknown } };
    const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
    const saved = env.MD_RUNBOOK_E2E;
    try {
      delete env.MD_RUNBOOK_E2E;
      expect(appConfig({ config: { name: 'x' } }).extra?.e2e).toBeUndefined();
      env.MD_RUNBOOK_E2E = 'true';
      expect(appConfig({ config: { name: 'x' } }).extra?.e2e).toBeUndefined();
      env.MD_RUNBOOK_E2E = '1';
      expect(appConfig({ config: { name: 'x' } }).extra?.e2e).toBe(true);
      // Never with a release's settings.
      env.MD_RUNBOOK_IOS_BUILD_NUMBER = '42';
      expect(() => appConfig({ config: { name: 'x' } })).toThrow(
        /MD_RUNBOOK_E2E=1 is for CI device builds only, not with MD_RUNBOOK_IOS_BUILD_NUMBER/,
      );
      delete env.MD_RUNBOOK_IOS_BUILD_NUMBER;
      env.ABIS = 'arm64-v8a';
      expect(() => appConfig({ config: { name: 'x' } })).toThrow(/ABIS=arm64-v8a/);
    } finally {
      delete env.MD_RUNBOOK_IOS_BUILD_NUMBER;
      delete env.ABIS;
      if (saved === undefined) delete env.MD_RUNBOOK_E2E;
      else env.MD_RUNBOOK_E2E = saved;
    }
  });
});
