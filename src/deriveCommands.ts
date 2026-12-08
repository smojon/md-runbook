/**
 * Derived runbooks in VS Code (core/derive.ts): New Runbook from This Base…, Compare with Base,
 * Update from Base. The base is a file next to the runbook (its front matter's `base:`), or the
 * address of a runbook in a team library (baseSource.ts): that one is read only when a signer you
 * trust signed it (`mdRunbook.signing.allowedSigners`, then the keys trusted from its library).
 * Nothing updates by itself.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { BaseStatus, baseOf, deriveFrom, formatBaseChanges, isBaseAddress, isBehindBase, updateFromBase } from '@md-runbook/core/derive';
import { libraryFileUrl } from '@md-runbook/core/library';
import { BaseRead, TrustedSigner, baseAddress, baseAddressProblem, readBaseAddress } from './baseSource';
import { CANT_CHECK, entryNamed } from './libraryRead';
import { librarySignerFiles, signerFiles, signerOf } from './libraryTrust';
import type { LibraryTree } from './libraryView';
import { NOTEBOOK_TYPE } from './serializer';
import { signerCheckOf } from './signerCheck';
import { saveIfOpen, targetUri } from './signing';

export const DERIVE_RUNBOOK = 'mdRunbook.deriveRunbook';
export const COMPARE_WITH_BASE = 'mdRunbook.compareWithBase';
export const UPDATE_FROM_BASE = 'mdRunbook.updateFromBase';

const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const encoder = new TextEncoder();

const read = async (uri: vscode.Uri): Promise<string> => decoder.decode(await vscode.workspace.fs.readFile(uri));

/** The lines a message shows for a comparison: what each side changed. */
export function statusLines(s: BaseStatus): string[] {
  const lines = [`Yours: ${formatBaseChanges(s.mine)}.`, `Base: ${formatBaseChanges(s.base)}.`];
  if (s.conflicts.length > 0) lines.push(`Conflicts: ${s.conflicts.length} (changed here and in the base).`);
  return lines;
}

const TRUSTED_SIGNERS = 'Trusted Signers…';
const SIGNED_ONLY = '• A base in a library counts only when a signer you trust signed it.';
let storage = '';
/** For tests: where the next New Runbook from This Base… saves, instead of asking. */
let nextTarget: vscode.Uri | undefined;

async function saveTarget(options: vscode.SaveDialogOptions): Promise<vscode.Uri | undefined> {
  const preset = nextTarget;
  nextTarget = undefined;
  return preset ?? vscode.window.showSaveDialog(options);
}

/**
 * The signers that count for a base at `url`: yours, then the keys trusted from the library the
 * address is in (the longest library address it starts with).
 */
function trustedFor(url: string): TrustedSigner {
  const own = vscode.workspace.getConfiguration('mdRunbook').get<string>('signing.allowedSigners', '').trim().replace(/^~(?=$|[\\/])/, os.homedir());
  const library = librarySignerFiles(storage)
    .map((l) => l.address)
    .filter((a) => url.startsWith(a))
    .sort((a, b) => b.length - a.length)[0];
  const files = signerFiles(own, storage, library);
  return async (text) => {
    const got = await signerOf(text, files, (t, f) => signerCheckOf(t, f));
    return got.cantCheck ? CANT_CHECK : got.signer;
  };
}

/** Say why a library base was not read. */
async function sayRefused(url: string, r: Extract<BaseRead, { ok: false }>): Promise<void> {
  const untrusted = r.verdict?.kind === 'untrusted';
  const title = r.kind === 'unreachable' ? 'md-runbook: the base could not be read.' : 'md-runbook: the base is refused.';
  const detail = [`• ${url}`, `• ${r.why}`, ...(r.kind === 'refused' ? [SIGNED_ONLY] : [])].join('\n');
  const choice = await vscode.window.showWarningMessage(title, { modal: true, detail }, ...(untrusted ? [TRUSTED_SIGNERS] : []));
  if (choice === TRUSTED_SIGNERS) await vscode.commands.executeCommand('mdRunbook.trustedSigners');
}

/** Your copy of a library base as verified now, to show in a diff. */
function baseCopy(url: string, text: string): vscode.Uri {
  const dir = path.join(storage, 'bases', createHash('sha256').update(url).digest('hex').slice(0, 16));
  const file = path.join(dir, path.posix.basename(new URL(url).pathname).replace(/[^A-Za-z0-9._-]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return vscode.Uri.file(file);
}

/** The runbook, its text as saved, and its base: or a message saying why not. */
async function derived(arg: unknown): Promise<{ uri: vscode.Uri; text: string; base: vscode.Uri; baseText: string } | undefined> {
  const uri = targetUri(arg);
  if (!uri) return undefined;
  await saveIfOpen(uri);
  const text = await read(uri);
  const named = baseOf(text);
  if (named === undefined) {
    void vscode.window.showInformationMessage('md-runbook: this runbook names no base. Add base: PATH to its front matter, or use New Runbook from This Base… on the base.');
    return undefined;
  }
  if (isBaseAddress(named)) {
    const bad = baseAddressProblem(named);
    if (bad) {
      void vscode.window.showWarningMessage(`md-runbook: the base ${named} is not usable: ${bad}.`);
      return undefined;
    }
    const url = baseAddress(named);
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'md-runbook: reading the base…' }, () => readBaseAddress(url, text, trustedFor(url)));
    if (!r.ok) {
      await sayRefused(url, r);
      return undefined;
    }
    return { uri, text, base: baseCopy(url, r.text), baseText: r.text };
  }
  const base = vscode.Uri.joinPath(uri, '..', ...named.split(/[\\/]+/).filter((p) => p !== '' && p !== '.'));
  try {
    return { uri, text, base, baseText: await read(base) };
  } catch {
    void vscode.window.showWarningMessage(`md-runbook: the base ${named} is not there.`);
    return undefined;
  }
}

interface LibraryBase {
  address: string;
  text: string;
  fileName: string;
}

/** A Library row's runbook as a base: its address and text, only when the library read verified it. */
async function libraryBase(tree: LibraryTree | undefined, arg: unknown): Promise<LibraryBase | 'refused' | undefined> {
  if (typeof arg !== 'object' || arg === null || (arg as { kind?: unknown }).kind !== 'entry') return undefined;
  const snap = tree?.snapshot();
  const entry = entryNamed(snap?.library, (arg as { entry?: unknown }).entry);
  if (!snap || !entry || entry.text === undefined) {
    void vscode.window.showWarningMessage('md-runbook: that runbook is not in the team library as read. Refresh the Library view.');
    return 'refused';
  }
  if (snap.verdicts.get(entry.path)?.kind !== 'verified') {
    const detail = [SIGNED_ONLY, '• Trusted Signers… adds the signers you trust.'].join('\n');
    const choice = await vscode.window.showWarningMessage('md-runbook: not verified, so not used as a base.', { modal: true, detail }, TRUSTED_SIGNERS);
    if (choice === TRUSTED_SIGNERS) await vscode.commands.executeCommand('mdRunbook.trustedSigners');
    return 'refused';
  }
  return { address: libraryFileUrl(snap.library.base, entry.path), text: entry.text, fileName: entry.fileName };
}

async function deriveFromLibrary(from: LibraryBase): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  const target = await saveTarget({
    title: 'New Runbook from This Base',
    ...(folder ? { defaultUri: vscode.Uri.joinPath(folder, from.fileName) } : {}),
    filters: { Markdown: ['md'] },
    saveLabel: 'Derive',
  });
  if (!target) return;
  await vscode.workspace.fs.writeFile(target, encoder.encode(deriveFrom(from.text, from.address)));
  await vscode.commands.executeCommand('vscode.openWith', target, NOTEBOOK_TYPE);
}

async function deriveRunbook(tree: LibraryTree | undefined, arg?: unknown): Promise<void> {
  const fromLibrary = await libraryBase(tree, arg);
  if (fromLibrary === 'refused') return;
  if (fromLibrary) return deriveFromLibrary(fromLibrary);
  const base = targetUri(arg);
  if (!base) return;
  await saveIfOpen(base);
  const target = await saveTarget({
    title: 'New Runbook from This Base',
    defaultUri: vscode.Uri.joinPath(base, '..', path.posix.basename(base.path)),
    filters: { Markdown: ['md'] },
    saveLabel: 'Derive',
  });
  if (!target) return;
  if (target.toString() === base.toString()) {
    void vscode.window.showWarningMessage('md-runbook: pick another file: this one is the base.');
    return;
  }
  // On Windows, fsPath gives both the same drive letter case.
  const rel =
    target.scheme === 'file' && base.scheme === 'file'
      ? path.relative(path.dirname(target.fsPath), base.fsPath).split(path.sep).join('/')
      : path.posix.relative(path.posix.dirname(target.path), base.path);
  await vscode.workspace.fs.writeFile(target, encoder.encode(deriveFrom(await read(base), rel)));
  await vscode.commands.executeCommand('vscode.openWith', target, NOTEBOOK_TYPE);
}

async function compareWithBase(arg?: unknown): Promise<void> {
  const d = await derived(arg);
  if (!d) return;
  const s = updateFromBase(d.text, d.baseText).status;
  await vscode.commands.executeCommand('vscode.diff', d.base, d.uri, `Base ↔ ${path.posix.basename(d.uri.path)}`);
  const behind = isBehindBase(s);
  const choice = await vscode.window.showInformationMessage(
    // A notification shows one line (a detail needs a modal dialog).
    `${behind ? 'The base changed since the last update' : 'Up to date with the base'}. ${statusLines(s).join(' ')}`,
    ...(behind ? ['Update from Base'] : []),
  );
  if (choice) await vscode.commands.executeCommand(UPDATE_FROM_BASE, d.uri);
}

async function updateFromBaseCommand(arg?: unknown): Promise<void> {
  const d = await derived(arg);
  if (!d) return;
  let r = updateFromBase(d.text, d.baseText);
  if (r.text === undefined) {
    const mine = 'Keep Mine';
    const theirs = "Take the Base's";
    const choice = await vscode.window.showWarningMessage(
      `${r.status.conflicts.length} part${r.status.conflicts.length === 1 ? '' : 's'} changed here and in the base`,
      { modal: true, detail: r.status.conflicts.map((c) => `• ${c.mine.join(', ') || '(removed here)'}`).join('\n') },
      mine,
      theirs,
    );
    if (!choice) return;
    r = updateFromBase(d.text, d.baseText, choice === mine ? 'mine' : 'base');
  }
  if (r.text === undefined || r.text === d.text) {
    void vscode.window.showInformationMessage('md-runbook: up to date with the base.');
    return;
  }
  await vscode.workspace.fs.writeFile(d.uri, encoder.encode(r.text));
  const pulled = r.status.base.length > 0 ? formatBaseChanges(r.status.base) : 'the record of the base';
  void vscode.window.showInformationMessage(`md-runbook: updated from the base (${pulled}).${r.signatureRemoved ? ' Its signature was removed: sign it again.' : ''}`);
}

export function registerDerive(context: vscode.ExtensionContext, library?: LibraryTree, testMode = false): void {
  storage = context.globalStorageUri.fsPath;
  if (testMode) context.subscriptions.push(vscode.commands.registerCommand('mdRunbook._test.deriveTo', (file: string) => void (nextTarget = vscode.Uri.file(file))));
  context.subscriptions.push(
    vscode.commands.registerCommand(DERIVE_RUNBOOK, (arg?: unknown) => deriveRunbook(library, arg)),
    vscode.commands.registerCommand(COMPARE_WITH_BASE, compareWithBase),
    vscode.commands.registerCommand(UPDATE_FROM_BASE, updateFromBaseCommand),
  );
}
