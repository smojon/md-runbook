import type { Host } from '../hosts/store';
import { appKey, resetAppKey } from '../ssh/appKey';
import { connectionFor, disconnect, disconnectAll, isConnected } from '../ssh/connections';
import { forgetRelaysAndKeys } from '../ssh/forgetRelays';

jest.mock('../ssh/appKey', () => ({ appKey: jest.fn(async () => ({})), resetAppKey: jest.fn(async () => undefined) }));
jest.mock('../ssh/transport', () => ({ openTransport: jest.fn() }));
jest.mock('@md-runbook/ssh', () => ({
  hostKeyId: (line: string) => line,
  RemoteSession: class {
    isConnected = true;
    close = jest.fn(async () => {
      this.isConnected = false;
    });
  },
}));

const host: Host = { id: 'h1', name: 'web-1', hostname: 'web1', port: 22, username: 'deploy' } as Host;

describe('connections', () => {
  it("each runbook has its own shell on a host: one can't read another's secrets", async () => {
    const a = await connectionFor(host, 'runbook-a');
    const b = await connectionFor(host, 'runbook-b');
    expect(a).not.toBe(b);
    expect(a.session).not.toBe(b.session);
    expect(await connectionFor(host, 'runbook-a')).toBe(a);
    a.secrets!.add('s3cr3t-value');
    expect([...b.secrets!]).toEqual([]);
  });

  it("restarting one runbook's session leaves the others; editing the host closes all", async () => {
    const a = await connectionFor(host, 'r1');
    const b = await connectionFor(host, 'r2');
    await disconnect(host.id, 'r1');
    expect([isConnected(host.id, 'r1'), isConnected(host.id, 'r2')]).toEqual([false, true]);
    expect(a.session.close).toHaveBeenCalled();
    await disconnect(host.id);
    expect(b.session.close).toHaveBeenCalled();
    expect(isConnected(host.id)).toBe(false);
  });

  it('a close that never finishes (a dead relay) holds nothing up: Forget relays and keys still ends', async () => {
    jest.useFakeTimers();
    try {
      const a = await connectionFor(host, 'r-hang');
      a.session.close = jest.fn(() => new Promise<void>(() => undefined));
      const done = forgetRelaysAndKeys();
      expect(isConnected(host.id)).toBe(false);
      await jest.advanceTimersByTimeAsync(3000);
      await expect(done).resolves.toEqual({ hosts: [] });
      expect(a.session.close).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a connection being set up while all are closed is not kept (old key or route)', async () => {
    let giveKey!: (k: Awaited<ReturnType<typeof appKey>>) => void;
    jest.mocked(appKey).mockImplementationOnce(() => new Promise((r) => (giveKey = r)) as ReturnType<typeof appKey>);
    const setting = connectionFor(host, 'r-late');
    await new Promise((r) => setTimeout(r, 0));
    await disconnectAll();
    giveKey({} as Awaited<ReturnType<typeof appKey>>);
    await expect(setting).rejects.toThrow(/closed while this one was set up/);
    expect(isConnected(host.id, 'r-late')).toBe(false);
    // The next try sets up a new one.
    expect((await connectionFor(host, 'r-late')).session.isConnected).toBe(true);
  });

  it('Forget: a connection set up after the first close but before the key went is not kept', async () => {
    let made: Awaited<ReturnType<typeof connectionFor>> | undefined;
    let giveKey!: (k: Awaited<ReturnType<typeof appKey>>) => void;
    let setting: Promise<unknown> | undefined;
    jest.mocked(resetAppKey).mockImplementationOnce(async () => {
      // One set up in full with the old key, one still waiting for it.
      made = await connectionFor(host, 'r-mid');
      jest.mocked(appKey).mockImplementationOnce(() => new Promise((r) => (giveKey = r)) as ReturnType<typeof appKey>);
      setting = connectionFor(host, 'r-mid2');
      await new Promise((r) => setTimeout(r, 0));
    });
    await forgetRelaysAndKeys();
    expect(made!.session.close).toHaveBeenCalled();
    expect(isConnected(host.id, 'r-mid')).toBe(false);
    giveKey({} as Awaited<ReturnType<typeof appKey>>);
    await expect(setting).rejects.toThrow(/closed while this one was set up/);
    expect(isConnected(host.id, 'r-mid2')).toBe(false);
    // Afterwards (the new key): kept.
    const next = await connectionFor(host, 'r-mid');
    expect(next).not.toBe(made);
    expect(await connectionFor(host, 'r-mid')).toBe(next);
  });

  it('a replaced connection goes from the cache even when the new one fails: the next run is not stuck on a closed one', async () => {
    const a = await connectionFor(host, 'r-sig');
    jest.mocked(appKey).mockRejectedValueOnce(new Error('keystore busy'));
    await expect(connectionFor({ ...host, port: 2222 }, 'r-sig')).rejects.toThrow('keystore busy');
    expect(a.session.close).toHaveBeenCalled();
    const next = await connectionFor(host, 'r-sig');
    expect(next).not.toBe(a);
    expect(next.session.isConnected).toBe(true);
  });

  it('Forget closes again at the end even when it fails part way', async () => {
    let made: Awaited<ReturnType<typeof connectionFor>> | undefined;
    jest.mocked(resetAppKey).mockImplementationOnce(async () => {
      made = await connectionFor(host, 'r-fail');
      throw new Error('keystore busy');
    });
    await expect(forgetRelaysAndKeys()).rejects.toThrow('keystore busy');
    expect(made!.session.close).toHaveBeenCalled();
    expect(isConnected(host.id, 'r-fail')).toBe(false);
  });
});
