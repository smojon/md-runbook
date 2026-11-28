/**
 * md-runbook: Sign Runbook: what `md-runbook sign` does, from the editor. The runbook is saved,
 * signed with ssh-keygen and written back with its signature block; servers that run
 * md-runbook-gate then run its bash blocks for restricted keys (docs/features/signed-runbooks.md).
 * Blocks changed since signing show up as lint warnings (core lint).
 */

import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { formatLocalIso, isCodeMeta, parse, shellKindForLanguage } from '@md-runbook/core';
import { parseCellOptions } from '@md-runbook/core/cellOptions';
import { kubeContextRefText } from '@md-runbook/core/kubeContext';
import { recordDigest, recordSigners, recordStatement, recordStatus, withRecordCosigner, withRecordSignature } from '@md-runbook/core/record';
import { formatRunbookLink } from '@md-runbook/core/runbookLink';
import { pushedRunbook } from './openInApp';
import { findRefs } from '@md-runbook/core/secrets';
import { checkSignedSteps, keyComment, manifestHash, nodeShellEnv, resolveShell, signedByKey, sshSign } from '@md-runbook/core/node';
import { checkSigner } from './signerCheck';
import { executionConfig } from './config';
import {
  ManifestMeta,
  RUNBOOK_NAME_RE,
  SCOPE_RE,
  allSignatures,
  buildManifest,
  cosignProblem,
  cosignRulesText,
  formatManifest,
  parseManifest,
  readSignature,
  signerLabel,
  signerNames,
  withSignature,
} from '@md-runbook/core/signing';
import { NOTEBOOK_TYPE } from './serializer';

const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const encoder = new TextEncoder();

export function targetUri(uri: unknown): vscode.Uri | undefined {
  if (uri instanceof vscode.Uri) return uri;
  return vscode.window.activeNotebookEditor?.notebook.uri ?? vscode.window.activeTextEditor?.document.uri;
}

/** Save the runbook if it is open with changes: what gets signed is the file. */
export async function saveIfOpen(uri: vscode.Uri): Promise<void> {
  const nb = vscode.workspace.notebookDocuments.find((d) => d.notebookType === NOTEBOOK_TYPE && d.uri.toString() === uri.toString());
  if (nb?.isDirty) await nb.save();
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (doc?.isDirty) await doc.save();
}

/** mdRunbook.signing.allowedSigners, with ~ expanded ('' when not set). */
const allowedSigners = (): string => vscode.workspace.getConfiguration('mdRunbook').get<string>('signing.allowedSigners', '').trim().replace(/^~(?=$|[\\/])/, os.homedir());

async function pickKey(): Promise<string | undefined> {
  const configured = vscode.workspace.getConfiguration('mdRunbook').get<string>('signing.key', '').trim();
  if (configured) return configured.replace(/^~(?=$|[\\/])/, os.homedir());
  const picked = await vscode.window.showOpenDialog({
    title: 'md-runbook: the SSH key to sign with (a key file, or a .pub whose key is in the SSH agent)',
    defaultUri: vscode.Uri.file(path.join(os.homedir(), '.ssh')),
    canSelectMany: false,
    openLabel: 'Sign with this key',
  });
  return picked?.[0]?.fsPath;
}

async function signRunbook(uri?: unknown): Promise<void> {
  const target = targetUri(uri);
  if (!target || target.scheme !== 'file') return void vscode.window.showErrorMessage('md-runbook: open a runbook (a .md file) to sign.');
  await saveIfOpen(target);
  const text = decoder.decode(await vscode.workspace.fs.readFile(target));
  const prevBlock = readSignature(text);
  let found: ReturnType<typeof parseManifest> | undefined;
  try {
    found = prevBlock ? parseManifest(prevBlock.manifest) : undefined;
  } catch {
    found = undefined;
  }
  // The old signature's name, scopes and patterns count only when it verifies: by a trusted signer
  // (mdRunbook.signing.allowedSigners) or by the key signing now. Anyone can edit the manifest in
  // the file: a pull request could loosen a pattern there (review, 2026-11-28).
  let key: string | undefined;
  let prev: typeof found;
  // A block whose manifest can't be read counts as one that doesn't verify.
  const damaged = !found && /<!-- md-runbook:signature\b/.test(text);
  let trusted = false;
  if (prevBlock && found) {
    trusted = allowedSigners() !== '' && (await checkSigner(text, allowedSigners())).signer !== undefined;
    if (!trusted) {
      key = await pickKey();
      if (!key) return;
      trusted = await signedByKey(prevBlock.manifest, allSignatures(prevBlock), key);
    }
  }
  if (trusted && found) {
    // A signature proves who signed that manifest, not that it is this runbook's: a pasted block
    // (another runbook's, or this one's before a pattern was tightened) verifies too. So what is
    // kept is shown before signing (review of the signing fixes, 2026-11-28).
    const go = await vscode.window.showInformationMessage(
      `md-runbook: sign ${found.name} again, as version ${found.version + 1}?`,
      {
        modal: true,
        detail: [
          `- Scopes: ${found.scopes.length ? found.scopes.join(' ') : 'none'}`,
          ...Object.entries(found.patterns).map(([p, re]) => `- ${p}: ${re}`),
          '- Kept from the old signature. Check they are this runbook’s.',
        ].join('\n'),
      },
      'Sign',
      'Sign as New',
    );
    if (go === undefined) return;
    if (go === 'Sign') prev = found;
  } else if (prevBlock || damaged) {
    const go = await vscode.window.showWarningMessage(
      "md-runbook: the old signature can't be verified",
      {
        modal: true,
        detail: [
          damaged ? '- Its manifest can’t be read.' : '- Not by your key, nor by a signer in mdRunbook.signing.allowedSigners.',
          '- Its name, version, scopes and patterns are not used: you give them again.',
          '- The version starts at 1: servers that saw a higher one refuse it.',
        ].join('\n'),
      },
      'Sign as New',
    );
    if (go !== 'Sign as New') return;
  }

  // First signing: the name and where it may run. Later ones keep them and count the version up.
  let name = prev?.name;
  let scopes = prev?.scopes;
  if (!prev) {
    name = await vscode.window.showInputBox({
      title: 'md-runbook: runbook name',
      prompt: 'Shown in server logs and to support teams, e.g. ops/restart-api',
      value: path.basename(target.fsPath).replace(/(\.runbook)?\.md$/i, ''),
      validateInput: (v) => (RUNBOOK_NAME_RE.test(v) ? undefined : 'Letters, digits and . _ / - (at most 100)'),
    });
    if (name === undefined) return;
    const s = await vscode.window.showInputBox({
      title: 'md-runbook: scopes (optional)',
      prompt: 'Where it may run, space-separated (servers and keys accept scopes). Empty: only servers that accept any scope.',
      validateInput: (v) => (v.trim() === '' || v.trim().split(/\s+/).every((x) => SCOPE_RE.test(x)) ? undefined : 'Letters, digits and . _ - per scope'),
    });
    if (s === undefined) return;
    scopes = s.trim() === '' ? [] : s.trim().split(/\s+/);
  }
  const days = await vscode.window.showInputBox({
    title: 'md-runbook: valid for how many days? (optional)',
    prompt: 'Servers refuse it after that. Empty: no expiry (withdraw it through the servers’ revoked list).',
    validateInput: (v) => (v.trim() === '' || /^\d+$/.test(v.trim()) ? undefined : 'A number of days'),
  });
  if (days === undefined) return;

  // A pattern for each ${param:NAME}, ${input:NAME} and ${out:NAME} that has none yet (secrets
  // can't be signed; buildManifest says so).
  const patterns = { ...(prev?.patterns ?? {}) };
  const names = new Map<string, string>();
  for (const cell of parse(text).cells) {
    if (cell.kind !== 'code' || shellKindForLanguage(cell.languageId) !== 'bash') continue;
    try {
      // And the cell's kube-context=${param:NAME}: signed in its info string, so its value needs a pattern too.
      const context = kubeContextRefText(parseCellOptions(isCodeMeta(cell.meta) ? cell.meta.info : '').kubeContext);
      for (const r of findRefs(context ? cell.value + '\n' + context : cell.value)) if (r.kind !== 'secret' && !r.secret && !names.has(r.name)) names.set(r.name, r.kind);
    } catch {
      // reported by buildManifest
    }
  }
  for (const [p, kind] of names) {
    if (patterns[p] !== undefined) continue;
    const re = await vscode.window.showInputBox({
      title: `md-runbook: what may \${${kind}:${p}} be?`,
      prompt: 'A POSIX extended regular expression the whole value must match, e.g. [a-z0-9-]{1,32}',
      validateInput: (v) => (v.trim() === '' ? 'A pattern is needed: servers check the value against it' : undefined),
    });
    if (re === undefined) return;
    patterns[p] = re.trim();
  }

  const meta: ManifestMeta = {
    name: name!,
    version: prev ? prev.version + 1 : 1,
    ...(days.trim() !== '' ? { expires: new Date(Date.now() + Number(days) * 86_400_000).toISOString().slice(0, 10) } : {}),
    scopes: scopes ?? [],
    patterns,
  };
  const built = buildManifest(text, meta);
  if ('errors' in built) {
    return void vscode.window.showErrorMessage(`md-runbook: can't sign this runbook: ${built.errors.slice(0, 3).join('; ')}${built.errors.length > 3 ? ' …' : ''}`, { modal: true });
  }
  const bash = resolveShell('bash', executionConfig().shell, nodeShellEnv());
  const stepProblems = bash.ok ? await checkSignedSteps(built.manifest, bash.shell.command) : undefined;
  if (stepProblems?.length) {
    return void vscode.window.showErrorMessage(
      `md-runbook: can't sign this runbook: servers run a cell's commands one by one, and bash doesn't read these on their own: ${stepProblems.slice(0, 3).join('; ')}`,
      { modal: true },
    );
  }
  key ??= await pickKey();
  if (!key) return;
  const manifest = formatManifest(built.manifest);
  let signature: string;
  try {
    signature = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'md-runbook: signing (touch your security key if it blinks)' },
      () => sshSign(manifest, key, { interactive: false }),
    );
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return void vscode.window.showErrorMessage(
      `md-runbook: ${why}. A key with a passphrase signs through the SSH agent: add it (ssh-add) and choose its .pub file.`,
    );
  }
  const signer = keyComment(key) ?? (prev ? prevBlock?.signer : undefined) ?? os.userInfo().username;
  const signed = withSignature(text, { signer, signed: new Date().toISOString().slice(0, 10), manifest, signature });
  await vscode.workspace.fs.writeFile(target, encoder.encode(signed));
  const hash = manifestHash(manifest);
  const m = built.manifest;
  // What servers will allow, always: a scope or pattern carried over shows here.
  const allowedText = [
    `scopes: ${m.scopes.length ? m.scopes.join(' ') : 'none'}`,
    ...Object.entries(m.patterns).map(([p, re]) => `${p}: ${re}`),
  ].join('; ');
  const choice = await vscode.window.showInformationMessage(
    `md-runbook: ${m.name} version ${m.version} signed by ${signer} (${m.cells.length} block${m.cells.length === 1 ? '' : 's'}${m.expires ? `, until ${m.expires}` : ''}). ${allowedText}.`,
    'Copy Manifest Hash',
  );
  if (choice) await vscode.env.clipboard.writeText(hash);
}

/**
 * Co-sign Runbook: a second signer (a reviewer) signs the manifest as it is, for servers that
 * need two signers (`signers = 2` in gate.conf). Refused when the runbook changed since signing.
 */
async function cosignRunbook(uri?: unknown): Promise<void> {
  const target = targetUri(uri);
  if (!target || target.scheme !== 'file') return void vscode.window.showErrorMessage('md-runbook: open a signed runbook (a .md file) to co-sign.');
  await saveIfOpen(target);
  const text = decoder.decode(await vscode.workspace.fs.readFile(target));
  const block = readSignature(text);
  if (!block) return void vscode.window.showErrorMessage('md-runbook: this runbook is not signed yet. Sign it first (Sign Runbook); a second signer then co-signs it.');
  const problem = cosignProblem(text, block);
  if (problem) {
    return void vscode.window.showErrorMessage(
      problem.why === 'rules'
        ? `md-runbook: this runbook can't be co-signed: ${cosignRulesText(problem.errors)}.`
        : `md-runbook: the runbook changed since ${block.signer} signed it, so its signature no longer covers it. Sign it again (a new version), then co-sign that.`,
      { modal: true },
    );
  }
  // Only a signature by a trusted signer is co-signed: a pull request could edit the manifest (a
  // looser pattern), breaking the author's signature (review of the signing fixes, 2026-11-28).
  const allowed = allowedSigners();
  if (allowed === '') return void vscode.window.showErrorMessage('md-runbook: to co-sign, set mdRunbook.signing.allowedSigners (your team’s signers): only a signature by one of them is co-signed.', { modal: true });
  const by = await checkSigner(text, allowed);
  if (by.signer === undefined) {
    return void vscode.window.showErrorMessage(
      by.cantCheck ? `md-runbook: ${by.cantCheck}.` : 'md-runbook: this runbook’s signature is not by a signer in mdRunbook.signing.allowedSigners, so there is nothing to co-sign.',
      { modal: true },
    );
  }
  const m = parseManifest(block.manifest);
  const go = await vscode.window.showInformationMessage(
    `md-runbook: co-sign ${m.name} version ${m.version}, signed by ${by.signer}?`,
    {
      modal: true,
      detail: [
        `- Your signature says you reviewed these ${m.cells.length} block${m.cells.length === 1 ? '' : 's'}.`,
        `- Scopes: ${m.scopes.length ? m.scopes.join(' ') : 'none'}`,
        ...Object.entries(m.patterns).map(([p, re]) => `- ${p}: ${re}`),
      ].join('\n'),
    },
    'Co-sign',
  );
  if (go !== 'Co-sign') return;
  const key = await pickKey();
  if (!key) return;
  let signature: string;
  try {
    signature = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'md-runbook: co-signing (touch your security key if it blinks)' },
      () => sshSign(block.manifest, key, { interactive: false }),
    );
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return void vscode.window.showErrorMessage(`md-runbook: ${why}. A key with a passphrase signs through the SSH agent: add it (ssh-add) and choose its .pub file.`);
  }
  const signer = keyComment(key) ?? os.userInfo().username;
  const cosigners = [...(block.cosigners ?? []).filter((c) => c.signer !== signerLabel(signer)), { signer, signed: new Date().toISOString().slice(0, 10), signature }];
  const next = { ...block, cosigners };
  await vscode.workspace.fs.writeFile(target, encoder.encode(withSignature(text, next)));
  void vscode.window.showInformationMessage(`md-runbook: ${m.name} version ${m.version} is signed by ${signerNames(next).join(', ')}.`);
}

/**
 * Request Co-signature: a link for a reviewer (mail, chat) that opens the signed runbook in the
 * md-runbook app on Co-sign Runbook, pinned to the pushed file (core/runbookLink.ts). The reviewer
 * sees exactly the blocks they sign; their co-signature comes back as a commit or a shared file.
 */
async function requestCosign(uri?: unknown): Promise<void> {
  const target = targetUri(uri);
  if (!target || target.scheme !== 'file') return void vscode.window.showErrorMessage('md-runbook: open a signed runbook (a .md file) first.');
  await saveIfOpen(target);
  const text = decoder.decode(await vscode.workspace.fs.readFile(target));
  const block = readSignature(text);
  if (!block) return void vscode.window.showErrorMessage('md-runbook: this runbook is not signed yet. Sign it first (Sign Runbook), then ask for a co-signature.');
  const problem = cosignProblem(text, block);
  if (problem) {
    return void vscode.window.showErrorMessage(
      problem.why === 'rules'
        ? `md-runbook: this runbook can't be co-signed: ${cosignRulesText(problem.errors)}.`
        : `md-runbook: the runbook changed since ${block.signer} signed it. Sign it again, then ask for a co-signature.`,
    );
  }
  const pushed = await pushedRunbook(target, 'Copy the Request Anyway');
  if (!pushed) return;
  const m = parseManifest(block.manifest);
  const link = formatRunbookLink({ url: pushed.web, ...(pushed.sha256 ? { sha256: pushed.sha256 } : {}), params: {}, action: 'cosign' });
  const request = `Please co-sign ${m.name} version ${m.version} (signed by ${signerNames(block).join(', ')}): open this link in the md-runbook app, review the ${m.cells.length} signed block${m.cells.length === 1 ? '' : 's'}, then Co-sign.\n${link}\n`;
  await vscode.env.clipboard.writeText(request);
  void vscode.window.showInformationMessage(
    'md-runbook: co-signature request copied (a message with the link). Send it to the reviewer; their app opens the runbook on Co-sign Runbook.',
  );
}

/**
 * Sign Run Record (core/record.ts): vouch for a run record (an incident, a drill) as it is now, so
 * a report or an audit can tell it wasn't changed afterwards. When the record is signed and
 * unchanged, this co-signs it (an incident or drill lead); when it changed, signing again replaces
 * the earlier signatures.
 */
async function signRecord(uri?: unknown): Promise<void> {
  const target = targetUri(uri);
  if (!target || target.scheme !== 'file') return void vscode.window.showErrorMessage('md-runbook: open a run record (a .md file) to sign.');
  await saveIfOpen(target);
  const text = decoder.decode(await vscode.workspace.fs.readFile(target));
  const status = recordStatus(text);
  const cosign = status?.unchanged === true;
  const question = !status
    ? 'md-runbook: sign this run record? Your signature says it is the record as it happened (outputs, notes and earlier attempts); any later change shows in its report.'
    : cosign
      ? `md-runbook: co-sign this run record, signed by ${recordSigners(status.block).join(', ')}? Your signature says you reviewed it as it is.`
      : `md-runbook: this record changed since ${recordSigners(status.block).join(', ')} signed it. Sign it again? That replaces the earlier signatures.`;
  const go = await vscode.window.showInformationMessage(question, { modal: true }, cosign ? 'Co-sign' : 'Sign');
  if (!go) return;
  const key = await pickKey();
  if (!key) return;
  const sha256 = recordDigest(text);
  let signature: string;
  try {
    signature = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'md-runbook: signing the run record (touch your security key if it blinks)' },
      () => sshSign(recordStatement(sha256), key, { interactive: false }),
    );
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return void vscode.window.showErrorMessage(`md-runbook: ${why}. A key with a passphrase signs through the SSH agent: add it (ssh-add) and choose its .pub file.`);
  }
  const signer = keyComment(key) ?? os.userInfo().username;
  const signed = formatLocalIso(new Date());
  const block = cosign && status ? withRecordCosigner(status.block, { signer, signed, signature }) : { signer, signed, sha256, signature };
  await vscode.workspace.fs.writeFile(target, encoder.encode(withRecordSignature(text, block)));
  void vscode.window.showInformationMessage(`md-runbook: the run record is signed by ${recordSigners(block).join(', ')}. Export Report shows it; md-runbook verify checks the signatures.`);
}

export function registerSigning(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('mdRunbook.signRunbook', signRunbook),
    vscode.commands.registerCommand('mdRunbook.cosignRunbook', cosignRunbook),
    vscode.commands.registerCommand('mdRunbook.signRecord', signRecord),
    vscode.commands.registerCommand('mdRunbook.requestCosign', requestCosign),
  );
}
