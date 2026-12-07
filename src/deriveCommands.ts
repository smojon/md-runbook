/**
 * Derived runbooks in VS Code (core/derive.ts): New Runbook from This Base…, Compare with Base,
 * Update from Base. The base is a file next to the runbook (its front matter's `base:`); nothing
 * updates by itself.
 */

import * as path from 'node:path';
import * as vscode from 'vscode';
import { BaseStatus, baseOf, deriveFrom, formatBaseChanges, isBaseAddress, isBehindBase, updateFromBase } from '@md-runbook/core/derive';
import { NOTEBOOK_TYPE } from './serializer';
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
    void vscode.window.showWarningMessage(`md-runbook: the base is a web address (${named}). Download it, then run md-runbook base FILE --base DOWNLOADED.md.`);
    return undefined;
  }
  const base = vscode.Uri.joinPath(uri, '..', ...named.split(/[\\/]+/).filter((p) => p !== '' && p !== '.'));
  try {
    return { uri, text, base, baseText: await read(base) };
  } catch {
    void vscode.window.showWarningMessage(`md-runbook: the base ${named} is not there.`);
    return undefined;
  }
}

async function deriveRunbook(arg?: unknown): Promise<void> {
  const base = targetUri(arg);
  if (!base) return;
  await saveIfOpen(base);
  const target = await vscode.window.showSaveDialog({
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

export function registerDerive(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(DERIVE_RUNBOOK, deriveRunbook),
    vscode.commands.registerCommand(COMPARE_WITH_BASE, compareWithBase),
    vscode.commands.registerCommand(UPDATE_FROM_BASE, updateFromBaseCommand),
  );
}
