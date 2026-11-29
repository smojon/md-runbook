/**
 * A remote session that reconnects: when the connection or the shell has ended (phone asleep,
 * network changed, `exit` in a cell), the next cell opens a new one, after the same host-key
 * check. Cells are never re-run on their own; the result says the shell is new, so the app can
 * warn that the folder and variables of earlier cells are gone.
 *
 * Signed runbooks: where the account runs md-runbook-gate, a signed cell goes as "run cell N" of
 * the runbook's manifest, which the session hands to the gate first (again after a reconnect),
 * with the parameters the cell needs. Elsewhere the same cell runs as plain source.
 */

import type { Stream } from '@microsoft/dev-tunnels-ssh';
import type { GateInfo } from './command';
import type { RemotePlatform } from './command';
import { GATE_NOTE_PROTOCOL, gateAlertNote } from './command';
import { ConnectOptions, RemoteRunOptions, RemoteRunResult, RemoteShell } from './remoteShell';

export interface SessionRunResult extends RemoteRunResult {
  /** This cell ran in a new shell although an earlier one had ended: earlier state is lost. */
  newShell?: boolean;
  /** Through md-runbook-gate: the signer the gate accepted for this run's runbook. */
  signedBy?: string;
}

/** A cell of a signed runbook, for `RemoteSession.run`. */
export interface SignedRun {
  /** The manifest text exactly as signed, and its SSHSIG blob (base64). */
  manifest: string;
  signature: string;
  /** Co-signers' signatures of the same manifest (`sign --cosign`). */
  cosignatures?: readonly string[];
  /** The cell's number in the manifest, and (for a line run) the command's index among its signed commands. */
  cell: number;
  step?: number;
  /** Values of the parameters the cell needs. */
  params?: Record<string, string>;
  /** A runbook call's copy: the caller's manifest sha256 and the call's number, for the gate's log. */
  calledBy?: { hash: string; call: number };
  /**
   * The alert this run answers (its alert link's ALERT, ALERT_FINGERPRINT, ALERT_STARTS_AT), for
   * the gate's log: sent with each load to gates of protocol 3 and later, never to older ones.
   */
  alert?: { name: string; fingerprint?: string; startsAt?: string };
}

/** The gate refused: exit 126 with its reason, as the gate reports refused cells itself. */
const REFUSED = 126;
const SESSION_CLOSED = 'the session was closed: run again';

export class RemoteSession {
  private shell: RemoteShell | undefined;
  private connecting: Promise<RemoteShell> | undefined;
  private hadShell = false;
  /** close() was called: for good, unlike a shell that ended (that one reconnects). */
  private closed = false;
  /** The manifest loaded into the current shell's gate, and the parameters set there. */
  private loaded:
    | { shell: RemoteShell; manifest: string; signature: string; principal: string; params: Map<string, string>; alert: string }
    | undefined;

  /** `open` makes a new transport for each connection (a TCP socket, a WebSocket to the relay). */
  constructor(
    private readonly open: () => Promise<Stream>,
    private readonly opts: ConnectOptions,
  ) {}

  get isConnected(): boolean {
    return this.shell?.isOpen ?? false;
  }

  /** sh/bash or Windows PowerShell, once connected (the server's kind stays the same across reconnects). */
  get platform(): RemotePlatform | undefined {
    return this.shell?.platform;
  }

  /** md-runbook-gate's banner while connected through it. */
  get gate(): GateInfo | undefined {
    return this.shell?.isOpen ? this.shell.gate : undefined;
  }

  /** Connect now (otherwise the first cell does). */
  async connect(): Promise<void> {
    await this.ensure();
  }

  /**
   * Run `source` (a cell, or one command of it). With `signed`, a server that runs md-runbook-gate
   * is asked for that signed cell or command instead, so it runs only what was signed.
   */
  async run(source: string, opts: RemoteRunOptions = {}, signed?: SignedRun): Promise<SessionRunResult> {
    const failed = this.podFailed();
    if (failed) return failed;
    const lost = this.hadShell && !this.isConnected;
    const shell = await this.ensure();
    let r: SessionRunResult;
    if (signed && shell.gate) {
      const refused = await this.prepare(shell, signed);
      if (refused !== undefined) {
        opts.onStderr?.(`md-runbook-gate: ${refused}\n`);
        r = { exitCode: REFUSED, signal: null, timedOut: false, cancelled: false, durationMs: 0 };
      } else r = { ...(await shell.runSigned(signed.cell, signed.step, opts)), signedBy: this.loaded!.principal };
    } else r = await shell.run(source, opts);
    return lost ? { ...r, newShell: true } : r;
  }

  /** `kubectl config current-context` in this session's shell (through the gate where there is one). */
  async kubeContext(opts: RemoteRunOptions = {}): Promise<SessionRunResult> {
    const failed = this.podFailed();
    if (failed) return failed;
    const lost = this.hadShell && !this.isConnected;
    const r = await (await this.ensure()).kubeContext(opts);
    return lost ? { ...r, newShell: true } : r;
  }

  /**
   * Close the shell, for good: later cells fail (make a new session), and a connection still being
   * opened is closed as soon as it is open, never used.
   */
  async close(): Promise<void> {
    this.closed = true;
    const s = this.shell;
    this.shell = undefined;
    this.hadShell = false;
    this.loaded = undefined;
    await s?.close();
  }

  /**
   * The last shell ended because the gate's Kubernetes Job couldn't start its pod, with no request
   * waiting: the next request gets the gate's reason instead of a new connection. The one after
   * connects again (review of 0.30.0, L1).
   */
  private podFailed(): SessionRunResult | undefined {
    const s = this.shell;
    const why = s && !s.isOpen ? s.unseenPodFailure : undefined;
    if (why === undefined) return undefined;
    this.shell = undefined;
    this.loaded = undefined;
    return { exitCode: null, signal: null, timedOut: false, cancelled: false, durationMs: 0, shellEnded: true, error: why };
  }

  /** Load the manifest into this shell's gate and set the cell's parameters; the gate's reason if it refused. */
  private async prepare(shell: RemoteShell, s: SignedRun): Promise<string | undefined> {
    try {
      const signatures = [s.signature, ...(s.cosignatures ?? [])];
      const signature = signatures.join(' ');
      // Another alert (the link's values changed on the Parameters card) loads the runbook again, so the log says it.
      const note = (shell.gate?.protocol ?? 0) >= GATE_NOTE_PROTOCOL ? gateAlertNote(s.alert) : undefined;
      const alert = note ? JSON.stringify(note) : '';
      if (this.loaded?.shell !== shell || this.loaded.manifest !== s.manifest || this.loaded.signature !== signature || this.loaded.alert !== alert) {
        this.loaded = undefined;
        if (s.calledBy) await shell.noteCalled(s.calledBy.hash, s.calledBy.call);
        // Only for the log: a gate that refuses the note (it shouldn't, gateAlertNote checks as it
        // does) logs the refusal, and the run goes on.
        if (note) await shell.noteAlert(note).catch(() => false);
        const { principal } = await shell.loadSigned(s.manifest, signatures);
        this.loaded = { shell, manifest: s.manifest, signature, principal, params: new Map(), alert };
      }
      for (const [name, value] of Object.entries(s.params ?? {})) {
        if (this.loaded.params.get(name) === value) continue;
        await shell.setParam(name, value);
        this.loaded.params.set(name, value);
      }
      return undefined;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  private async ensure(): Promise<RemoteShell> {
    if (this.closed) throw new Error(SESSION_CLOSED);
    if (this.shell?.isOpen) return this.shell;
    this.connecting ??= (async () => RemoteShell.connect(this.open, this.opts))().finally(() => (this.connecting = undefined));
    const shell = await this.connecting;
    if (this.closed) {
      // close() came while it connected: nothing holds this shell, so it closes now, unwaited (on
      // a dead relay a close may never finish). Each waiter calls this; a second close does nothing.
      void shell.close().catch(() => undefined);
      throw new Error(SESSION_CLOSED);
    }
    this.shell = shell;
    this.hadShell = true;
    return shell;
  }
}
