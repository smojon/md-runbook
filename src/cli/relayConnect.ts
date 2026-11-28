/**
 * `md-runbook relay-connect --relay URL --name NAME --token-file FILE`: an ssh ProxyCommand for an
 * ops host that only dials out to our relay (pairing mode). It opens the WebSocket to the host's
 * name through the first relay that takes it, then copies stdin to the relay and the relay to
 * stdout. ssh runs end to end over it, with its own host key check.
 *
 * The token comes from a file or MDRB_RELAY_TOKEN, never from the command line: other users of
 * the machine can read a process's arguments. stdin is read only once the relay is open, so
 * nothing ssh sent is lost or sent to a relay that refused. Exit code: 0 when the relay closed
 * the connection normally (1000, 1001 or no code: ssh sees the end), 255 when no relay could
 * connect (one line per relay) or the connection failed or was cut (any other close code), 2 for
 * a usage error.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { RELAY_CHUNK, RELAY_HIGH_WATER, RELAY_NAME, RelayConnectError, RelayEndpoint, openRelaySocket, relayTokenProblem, relayUrlProblem } from '@md-runbook/ssh/relay';

export const RELAY_TOKEN_ENV = 'MDRB_RELAY_TOKEN';

export const RELAY_CONNECT_USAGE = `Usage: md-runbook relay-connect --relay URL [--relay URL…] --name NAME
                                [--token-file FILE [--token-file FILE…]]

An ssh ProxyCommand: reaches an ops host that only dials out, through md-runbook's relay
(pairing mode). Tries the relays in order; once one is connected, copies stdin and stdout.

Options:
  --relay URL        A relay, e.g. wss://relay.example.net (repeatable: tried in order).
                     ws:// only to localhost or 127.0.0.1
  --name NAME        The host's name at the relay (a-z, 0-9 and -)
  --token-file FILE  The relay token: once for all relays, or once per --relay in the same
                     order (~/ is your home folder). Without it: the environment
                     variable ${RELAY_TOKEN_ENV}

There is no --token: other users of the machine can read a command line.

~/.ssh/config:
  Host ops-prod
    User ops
    HostKeyAlias ops-prod
    ProxyCommand md-runbook relay-connect --relay wss://relay.example.net --name prod-eu --token-file ~/.config/md-runbook/relay-token

On Windows, ssh starts no shell: ProxyCommand cmd /d /c md-runbook relay-connect …

Exit code: 0 the relay closed the connection normally (1000), 255 no relay could connect (one
line per relay) or the connection failed or was cut, 2 a usage error.
`;

export interface RelayConnectIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** Per relay (default 20 s). */
  timeoutMs?: number;
}

interface Parsed {
  relays: string[];
  name: string;
  tokenFiles: string[];
}

class UsageError extends Error {}

function parse(argv: readonly string[]): Parsed | 'help' {
  const relays: string[] = [];
  const tokenFiles: string[] = [];
  let name: string | undefined;
  const args = [...argv];
  const value = (flag: string): string => {
    const v = args.shift();
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    return v;
  };
  while (args.length > 0) {
    const a = args.shift()!;
    if (a === '-h' || a === '--help') return 'help';
    if (a === '--relay') relays.push(value(a));
    else if (a === '--name') name = value(a);
    else if (a === '--token-file') tokenFiles.push(value(a));
    else if (a === '--token' || a.startsWith('--token=')) throw new UsageError(`there is no --token (other users can read a command line): use --token-file FILE or ${RELAY_TOKEN_ENV}`);
    else if (a.startsWith('-')) throw new UsageError(`unknown option ${a}`);
    else throw new UsageError(`unexpected argument "${a}"`);
  }
  if (relays.length === 0) throw new UsageError('missing --relay URL');
  if (name === undefined) throw new UsageError('missing --name NAME');
  if (!RELAY_NAME.test(name)) throw new UsageError(`--name "${name}" is not a host name at a relay (a-z, 0-9 and -, up to 63, not starting with -)`);
  for (const r of relays) {
    const problem = relayUrlProblem(r);
    if (problem) throw new UsageError(`--relay ${r}: ${problem}`);
  }
  if (tokenFiles.length > 1 && tokenFiles.length !== relays.length) {
    throw new UsageError(`${tokenFiles.length} --token-file for ${relays.length} --relay: give one for all, or one per --relay`);
  }
  return { relays, name, tokenFiles };
}

/** The token in a file (surrounding white space dropped), with a warning when others may read it. */
function readToken(given: string, io: RelayConnectIo): string {
  // Win32-OpenSSH starts a ProxyCommand without a shell: nothing expands ~ there.
  const file = /^~[/\\]/.test(given) ? path.join(os.homedir(), given.slice(2)) : given;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
    if (io.platform !== 'win32' && (fs.statSync(file).mode & 0o044) !== 0) {
      io.stderr.write(`md-runbook relay-connect: warning: ${file} can be read by other users (chmod 600 ${file})\n`);
    }
  } catch (e) {
    throw new UsageError(`can't read --token-file ${file} (${(e as NodeJS.ErrnoException).code ?? String(e)})`);
  }
  const token = text.trim();
  const problem = relayTokenProblem(token);
  if (problem) throw new UsageError(`--token-file ${file}: ${problem}`);
  return token;
}

function endpoints(p: Parsed, io: RelayConnectIo): RelayEndpoint[] {
  if (p.tokenFiles.length === 0) {
    const token = (io.env[RELAY_TOKEN_ENV] ?? '').trim();
    if (token === '') throw new UsageError(`no token: give --token-file FILE or set ${RELAY_TOKEN_ENV}`);
    const problem = relayTokenProblem(token);
    if (problem) throw new UsageError(`${RELAY_TOKEN_ENV}: ${problem}`);
    return p.relays.map((url) => ({ url, token }));
  }
  const tokens = p.tokenFiles.map((f) => readToken(f, io));
  return p.relays.map((url, i) => ({ url, token: tokens.length === 1 ? tokens[0]! : tokens[i]! }));
}

export async function relayConnectCommand(argv: readonly string[], io: RelayConnectIo = processIo()): Promise<number> {
  const say = (line: string): void => void io.stderr.write(`md-runbook relay-connect: ${line}\n`);
  let relays: RelayEndpoint[];
  let name: string;
  try {
    const parsed = parse(argv);
    if (parsed === 'help') return void io.stdout.write(RELAY_CONNECT_USAGE), 0;
    relays = endpoints(parsed, io);
    name = parsed.name;
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.stderr.write(`md-runbook relay-connect: ${e.message}\n\n${RELAY_CONNECT_USAGE}`);
    return 2;
  }

  let opened: Awaited<ReturnType<typeof openRelaySocket>>;
  try {
    opened = await openRelaySocket({ relays, name, ...(io.timeoutMs !== undefined ? { timeoutMs: io.timeoutMs } : {}) });
  } catch (e) {
    if (e instanceof RelayConnectError) for (const f of e.failures) say(`${f.url}: ${f.message}`);
    else say(e instanceof Error ? e.message : String(e));
    return 255;
  }
  const { ws } = opened;
  const { stdin, stdout } = io;

  return new Promise<number>((resolve) => {
    let failed: string | undefined;
    let finished = false;
    /** Waiting for stdout to drain, the relay paused. */
    let waiting = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      stdin.pause();
      stdin.removeListener('data', onData);
      // ssh may keep its end of the pipe open: let go of it so the process can end.
      stdin.destroy();
      if (failed) say(failed);
      // What is still queued for stdout goes out first.
      if (stdout.writable) stdout.write('', () => resolve(failed ? 255 : 0));
      else resolve(failed ? 255 : 0);
    };
    // ssh went away (EPIPE): nobody reads any more.
    stdout.on('error', (e: NodeJS.ErrnoException) => {
      failed ??= `writing stdout failed (${e.code ?? e.message})`;
      ws.terminate();
    });

    // The relay → stdout, holding the relay while stdout is full.
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      // After a failure nothing more goes to ssh.
      if (failed) return;
      if (!isBinary) {
        failed = 'the relay sent a text frame';
        ws.close(1003);
        return;
      }
      // Frames already read from the socket still come after pause(): one drain listener.
      if (!stdout.write(data) && !waiting) {
        waiting = true;
        ws.pause();
        stdout.once('drain', () => {
          waiting = false;
          ws.resume();
        });
      }
    });
    ws.on('error', (e: NodeJS.ErrnoException) => (failed ??= `connection failed (${e.code ?? e.message})`));
    // 1000 and 1001 are a normal end (1005: no code given); any other (1006 cut, 1011 error…) fails.
    ws.on('close', (code: number) => {
      if (code !== 1000 && code !== 1001 && code !== 1005) failed ??= `the relay closed the connection (${code})`;
      finish();
    });

    // stdin → the relay, in frames of at most RELAY_CHUNK, holding stdin while much is queued.
    const onData = (chunk: Buffer): void => {
      if (ws.readyState !== ws.OPEN) return;
      for (let at = 0; at < chunk.length; at += RELAY_CHUNK) {
        ws.send(chunk.subarray(at, at + RELAY_CHUNK), { binary: true }, () => {
          if (ws.bufferedAmount <= RELAY_HIGH_WATER && stdin.isPaused() && !finished) stdin.resume();
        });
      }
      if (ws.bufferedAmount > RELAY_HIGH_WATER) stdin.pause();
    };
    stdin.on('data', onData);
    // ssh closed its side: the session is over, close normally (the relay passes the end on).
    stdin.once('end', () => {
      if (ws.readyState === ws.OPEN) ws.close(1000);
    });
    stdin.once('error', (e: NodeJS.ErrnoException) => {
      failed ??= `reading stdin failed (${e.code ?? e.message})`;
      ws.terminate();
    });
    // openRelaySocket hands the socket over paused, so the host's first bytes wait for us.
    ws.resume();
  });
}

function processIo(): RelayConnectIo {
  return { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env, platform: process.platform };
}
