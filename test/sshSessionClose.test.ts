/**
 * RemoteSession.close() is for good, against an SSH server in this process that plays a shell: a
 * connection still opening is closed once open (never used), later cells fail, and a shell that
 * ended by itself (`exit N`) still reconnects.
 */
import { strict as assert } from 'node:assert';
import * as net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { KeyPair, NodeStream, SshAlgorithms, SshAuthenticatingEventArgs, SshServerSession, SshSessionConfiguration } from '@microsoft/dev-tunnels-ssh';
import { RemoteSession, generateKey } from '@md-runbook/ssh';
import { connectTcp } from '@md-runbook/ssh/node';
import { playShell } from './fakeShell';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('ssh: RemoteSession.close()', () => {
  let server: net.Server;
  let port = 0;
  let hostKey: KeyPair;
  let key: KeyPair;
  let connections = 0;
  let open = 0;
  const opts = () => ({ username: 'deploy', key, verifyHostKey: () => true, keepAliveSeconds: 0 });

  before(async () => {
    hostKey = await SshAlgorithms.publicKey.ecdsaSha2Nistp256!.generateKeyPair();
    key = await generateKey();
    server = net.createServer((socket) => {
      connections++;
      open++;
      socket.on('close', () => open--);
      const session = new SshServerSession(new SshSessionConfiguration());
      session.credentials = { publicKeys: [hostKey] };
      session.onAuthenticating((e: SshAuthenticatingEventArgs) => (e.authenticationPromise = Promise.resolve({})));
      session.onChannelOpening((e) => {
        const ch = e.channel;
        ch.onRequest((r) => {
          if (r.requestType !== 'exec') return;
          r.isAuthorized = true;
          playShell(ch);
        });
      });
      socket.on('error', () => undefined);
      void session.connect(new NodeStream(socket)).catch(() => undefined);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as net.AddressInfo).port;
  });
  after(() => server.close());

  const allClosed = async (): Promise<void> => {
    for (let i = 0; i < 100 && open > 0; i++) await sleep(20);
    assert.equal(open, 0, 'no connection left open');
  };

  it('close() while the connection is opening: it is closed once open, and the cell fails', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let opened!: () => void;
    const opening = new Promise<void>((r) => (opened = r));
    const session = new RemoteSession(async () => {
      opened();
      await held;
      return connectTcp('127.0.0.1', port);
    }, opts());
    const running = session.run('echo late');
    await opening;
    await session.close();
    const before = connections;
    release();
    await assert.rejects(running, /^Error: the session was closed: run again$/);
    assert.equal(connections, before + 1, 'the late connection was made');
    assert.equal(session.isConnected, false);
    await allClosed();
  });

  it('a cell after close() fails, with no new connection', async () => {
    const session = new RemoteSession(() => connectTcp('127.0.0.1', port), opts());
    assert.equal((await session.run('echo ok')).exitCode, 0);
    await session.close();
    const before = connections;
    await assert.rejects(session.run('echo again'), /^Error: the session was closed: run again$/);
    await assert.rejects(session.connect(), /session was closed/);
    assert.equal(connections, before);
    await allClosed();
  });

  it('a shell that ended by itself still reconnects; only close() ends the session', async () => {
    const session = new RemoteSession(() => connectTcp('127.0.0.1', port), opts());
    try {
      assert.equal((await session.run('exit 1')).shellEnded, true);
      const next = await session.run('echo back');
      assert.deepEqual([next.exitCode, next.newShell], [0, true]);
    } finally {
      await session.close();
    }
    await assert.rejects(session.run('echo again'), /session was closed/);
    await allClosed();
  });
});
