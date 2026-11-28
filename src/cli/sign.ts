/**
 * `md-runbook sign` and `md-runbook verify`: release a runbook for servers that run md-runbook-gate,
 * and check one (docs/features/signed-runbooks.md).
 */

import { isDynamicSrc, parseCall } from '@md-runbook/core/call';
import { checkSignedRun, insideRoot, repositoryRoot } from './signedRun';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { formatLocalIso, locateCodeCells, parse } from '@md-runbook/core';
import { recordDigest, recordSigners, recordStatement, recordStatus, withRecordCosigner, withRecordSignature } from '@md-runbook/core/record';
import { callTarget, checkSignedSteps, keyComment, keyPublicKey, manifestHash, nodeShellEnv, resolveShell, signedByPublicKey, sshSign, sshsigPublicKey } from '@md-runbook/core/node';
import { cliSshVerify } from './allowedSignersFile';
import {
  Manifest,
  ManifestMeta,
  SignatureBlock,
  allSignatures,
  buildManifest,
  cosignProblem,
  cosignRulesText,
  formatManifest,
  parseManifest,
  readSignature,
  signedStatus,
  signerLabel,
  signerNames,
  withSignature,
} from '@md-runbook/core/signing';

export const SIGN_USAGE = `Usage: md-runbook sign <file.md> --key KEY [options]
       md-runbook verify <file.md> [--allowed-signers FILE]

sign writes a signature block at the end of the runbook: its bash blocks as servers with
md-runbook-gate run them, signed with ssh-keygen. Signing again keeps the name, scopes and
patterns and counts the version up, from a signature that verifies (by --key, or by a signer in
--allowed-signers) and is this runbook's: for --name when given; with --out, the signed copy
there is the reference. Otherwise give them again.

  --key KEY            Private key, or a .pub whose key is in the SSH agent (ssh-keygen -Y sign)
  --signer NAME        Name shown as the signer (default: the key's comment)
  --name NAME          Runbook name, e.g. ops/restart-api (default: the old signature's, else
                       the file name)
  --version N          Version (default: one more than the old signature's, or than the --out
                       file's when it is the same runbook signed already, else 1)
  --expires DATE       Last day it may run, YYYY-MM-DD (UTC)
  --expires-in DAYS    The same, counted from today
  --scope NAME         Where it may run (repeatable; servers and keys accept scopes)
  --pattern NAME=RE    What \${param:NAME}, \${input:NAME} or \${out:NAME} may be: a POSIX
                       extended regex for the whole value
  --out FILE           Write the signed runbook to FILE instead; a signed copy there is the
                       reference for the name, version, scopes and patterns
  --allowed-signers F  Signing again: also trust an old signature by a signer in F (OpenSSH
                       allowed_signers), so its name, version, scopes and patterns are kept;
                       with --cosign, the signers whose signature may be co-signed
  --record             Sign the run record instead (outputs, notes and all: an incident, a
                       drill), so a report can tell it was not changed afterwards
  --cosign             Add your signature to the signed runbook as it is (a reviewer's, for
                       servers that need two signers); refused if it changed since signing

verify shows what a runbook's signature covers and which blocks changed since signing. Only
with --allowed-signers (a server's allowed_signers file) does it check the signature as the gate
would; without it, the signer's name is just what the file says. Exit code 0 when everything is
signed (and, with --allowed-signers, the signature verifies).
`;

class SignUsageError extends Error {}

const today = (offsetDays = 0): string => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

function defaultName(file: string): string {
  const base = path.basename(file).replace(/(\.runbook)?\.md$/i, '');
  return base.replace(/[^A-Za-z0-9._/-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'runbook';
}

interface SignArgs {
  file: string;
  key: string;
  signer?: string;
  name?: string;
  version?: number;
  expires?: string;
  scopes?: string[];
  patterns: Record<string, string>;
  out?: string;
  /** Sign the run record (outputs and all, core/record.ts) instead of the runbook. */
  record?: boolean;
  /** Add a signature to the manifest as it is (a reviewer's), instead of signing a new version. */
  cosign?: boolean;
  /** Signing again: an old signature by one of these signers counts too (else only one by --key). */
  allowedSigners?: string;
}

export function parseSignArgs(argv: readonly string[]): SignArgs {
  const args = [...argv];
  const a: Partial<SignArgs> & { patterns: Record<string, string> } = { patterns: {} };
  const value = (flag: string): string => {
    const v = args.shift();
    if (v === undefined || v.startsWith('--')) throw new SignUsageError(`${flag} needs a value`);
    return v;
  };
  while (args.length > 0) {
    const f = args.shift()!;
    switch (f) {
      case '--key': a.key = value(f); break;
      case '--signer': a.signer = value(f); break;
      case '--name': a.name = value(f); break;
      case '--out': a.out = value(f); break;
      case '--cosign': a.cosign = true; break;
      case '--record': a.record = true; break;
      case '--allowed-signers': a.allowedSigners = value(f); break;
      case '--version': {
        const n = Number(value(f));
        if (!Number.isInteger(n) || n < 1) throw new SignUsageError('--version expects a positive whole number');
        a.version = n;
        break;
      }
      case '--expires': a.expires = value(f); break;
      case '--expires-in': {
        const d = Number(value(f));
        if (!Number.isInteger(d) || d < 0) throw new SignUsageError('--expires-in expects days');
        a.expires = today(d);
        break;
      }
      case '--scope': (a.scopes ??= []).push(value(f)); break;
      case '--pattern': {
        const v = value(f);
        const eq = v.indexOf('=');
        if (eq <= 0) throw new SignUsageError(`--pattern expects NAME=REGEX, got "${v}"`);
        a.patterns[v.slice(0, eq)] = v.slice(eq + 1);
        break;
      }
      default:
        if (f.startsWith('-')) throw new SignUsageError(`unknown option ${f}`);
        if (a.file) throw new SignUsageError(`one runbook at a time (got "${a.file}" and "${f}")`);
        a.file = f;
    }
  }
  if (!a.file) throw new SignUsageError('missing the runbook file');
  if (!a.key) throw new SignUsageError('missing --key');
  return a as SignArgs;
}

/** A runbook's signature block and its manifest, if it has a readable one. */
function previousSignature(text: string): { block: SignatureBlock; manifest: ReturnType<typeof parseManifest> } | undefined {
  const b = readSignature(text);
  try {
    return b ? { block: b, manifest: parseManifest(b.manifest) } : undefined;
  } catch {
    return undefined;
  }
}

type Out = (line: string) => void;
const stdout: Out = (l) => void process.stdout.write(l + '\n');

/** `md-runbook sign`: 0 when signed, 1 when the runbook can't be signed, 2 for a usage error. */
export async function signCommand(argv: readonly string[], out: Out = stdout, sshKeygen?: string): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) return void process.stdout.write(SIGN_USAGE), 0;
  let a: SignArgs;
  try {
    a = parseSignArgs(argv);
  } catch (e) {
    if (!(e instanceof SignUsageError)) throw e;
    process.stderr.write(`md-runbook: ${e.message}\n\n${SIGN_USAGE}`);
    return 2;
  }
  if (!fs.existsSync(a.file)) {
    process.stderr.write(`md-runbook: no such file: ${a.file}\n`);
    return 2;
  }
  const text = fs.readFileSync(a.file, 'utf8');
  if (a.record) return signRecordCommand(a, text, out, sshKeygen);
  // The key's public half, to tell its old signatures (undefined: a passphrase and no .pub file;
  // then the new signature says it, and the plan is checked again below).
  const pub = await keyPublicKey(a.key, sshKeygen);
  if (a.cosign) return cosignCommand(a, text, readSignature(text), pub, out, sshKeygen);
  let plan = await signPlan(a, text, trustOf(a, pub, sshKeygen));
  for (let attempt = 0; ; attempt++) {
    for (const n of plan.notes) out(n);
    if (plan.refuse) {
      out(plan.refuse);
      return 1;
    }
    const built = buildManifest(text, plan.meta);
    if ('errors' in built) {
      for (const e of built.errors) out(`${a.file}: error: ${e}`);
      out(`✗ not signed`);
      return 1;
    }
    const bash = resolveShell('bash', {}, nodeShellEnv());
    const stepProblems = bash.ok ? await checkSignedSteps(built.manifest, bash.shell.command) : undefined;
    if (stepProblems?.length) {
      for (const p of stepProblems) out(`${a.file}: error: ${p}`);
      out('✗ not signed: a server runs these commands one by one; make each a whole command (or end the cell differently)');
      return 1;
    }
    if (!stepProblems) out('  note: bash not found, so the commands were not checked one by one (bash -n)');
    const manifest = formatManifest(built.manifest);
    let signature: string;
    try {
      signature = await sshSign(manifest, a.key, { sshKeygen });
    } catch (e) {
      out(`✗ ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
    // A key whose public half couldn't be read: an old signature was taken as its own. The new
    // signature names the key: plan again with it, and sign again only when that changes the plan.
    const recheck = pub === undefined && plan.unsure && attempt === 0;
    const madeBy = recheck ? sshsigPublicKey(signature) : undefined;
    if (recheck && madeBy === undefined) {
      // Defensive: a signature that doesn't name its key. Nothing is written on a guess.
      out("✗ not signed: can't tell which key made the old signature (the key's public half can't be read): put its .pub file next to it");
      return 1;
    }
    if (madeBy !== undefined) {
      const again = await signPlan(a, text, trustOf(a, madeBy, sshKeygen));
      if (JSON.stringify(again.meta) !== JSON.stringify(plan.meta) || again.refuse) {
        out('  note: the old signature is not by this key after all: planned again');
        plan = again;
        continue;
      }
    }
    const signer = a.signer ?? keyComment(a.key) ?? plan.source?.block.signer ?? 'unknown';
    const target = a.out ?? a.file;
    fs.writeFileSync(target, withSignature(text, { signer, signed: today(), manifest, signature }), 'utf8');
    const m = built.manifest;
    out(
      `✓ ${m.name} version ${m.version}${a.version === undefined ? plan.from : ''} signed by ${signer}: ${m.cells.length} block${m.cells.length === 1 ? '' : 's'}` +
        `${m.scopes.length ? `, scopes ${m.scopes.join(' ')}` : ''}${m.expires ? `, until ${m.expires}` : ''} · written to ${target}`,
    );
    // What servers will allow, always: a scope or pattern carried over shows here.
    out(`  scopes: ${m.scopes.length ? m.scopes.join(' ') : 'none (only servers that accept any scope)'}`);
    for (const [p, re] of Object.entries(m.patterns)) out(`  pattern ${p}: ${re}`);
    out(`  manifest sha256 ${manifestHash(manifest)} (list it in a server's revoked file to withdraw this version)`);
    return 0;
  }
}

/** A signature block in a file: readable, or there but damaged (its manifest can't be read). */
type Found = { block: SignatureBlock; manifest: Manifest } | 'damaged' | undefined;

function foundIn(text: string): Found {
  const prev = previousSignature(text);
  return prev ?? (/<!-- md-runbook:signature\b/.test(text) ? 'damaged' : undefined);
}

/**
 * Whether a block verifies: by a signer of --allowed-signers, or by the key `pub` (`type
 * base64`). undefined when that key isn't known (a passphrase and no .pub) and no allowed signer
 * made it: the caller decides after signing.
 */
type Trust = (block: SignatureBlock) => Promise<boolean | undefined>;

function trustOf(a: SignArgs, pub: string | undefined, sshKeygen?: string): Trust {
  return async (block) => {
    const sigs = allSignatures(block);
    if (a.allowedSigners) {
      for (const sig of sigs) {
        try {
          await cliSshVerify(block.manifest, sig, a.allowedSigners, sshKeygen);
          return true;
        } catch {
          // the next one (a co-signer's)
        }
      }
    }
    return pub === undefined ? undefined : signedByPublicKey(block.manifest, sigs, pub, sshKeygen);
  };
}

interface SignPlan {
  meta: ManifestMeta;
  /** Notes to print before signing. */
  notes: string[];
  /** Why it isn't signed, when it isn't. */
  refuse?: string;
  /** Where the name, scopes and patterns came from. */
  source?: { block: SignatureBlock; manifest: Manifest };
  /** " (previous: N)" or " (previous: N in FILE)", for the result line. */
  from: string;
  /** A block was taken as this key's without knowing its public key. */
  unsure: boolean;
}

/**
 * What signing again keeps, and from where (review of 0.36's signing fixes, 2026-11-28). A pull
 * request can edit the file's signature block, and paste one: another runbook's, or this one's
 * from before a pattern was tightened. A signature only proves who signed that manifest, not that
 * it belongs here. So the old metadata counts only when:
 * - a signature of it verifies (trustOf);
 * - it is the runbook being signed: the name given (--name), else the --out copy's name;
 * - it is not older than the --out copy, which is the published version.
 * The --out copy (when it verifies) is the reference: its metadata wins over the file's, and with
 * --out but no copy there (and no --name) the file's block isn't used. Without --name and --out,
 * the block can't be tied to the file: it is used, with a note.
 */
async function signPlan(a: SignArgs, text: string, trust: Trust): Promise<SignPlan> {
  const notes: string[] = [];
  let unsure = false;
  const trusted = async (block: SignatureBlock): Promise<boolean> => {
    const t = await trust(block);
    if (t === undefined) unsure = true;
    return t !== false;
  };
  const by = `this key${a.allowedSigners ? ` or a signer in ${a.allowedSigners}` : ''}`;
  // The --out copy: the published version, out of a pull request's reach (when it verifies).
  const outFound = a.out && path.resolve(a.out) !== path.resolve(a.file) && fs.existsSync(a.out) ? foundIn(fs.readFileSync(a.out, 'utf8')) : undefined;
  let outRef: { block: SignatureBlock; manifest: Manifest } | undefined;
  if (outFound === 'damaged') notes.push(`  note: the signature block in ${a.out} is damaged: its version is not counted on from`);
  else if (outFound && !(await trusted(outFound.block))) notes.push(`  note: the signature in ${a.out} is not by ${by}: its version is not counted on from`);
  else if (outFound && (a.name === undefined || outFound.manifest.name === a.name)) outRef = outFound;
  const expected = a.name ?? outRef?.manifest.name;
  // The file's own block.
  const found = foundIn(text);
  let fileRef: { block: SignatureBlock; manifest: Manifest } | undefined;
  let why: string | undefined;
  if (found === 'damaged') why = 'is damaged (its manifest can not be read)';
  else if (found && !(await trusted(found.block))) why = `is not by ${by}`;
  else if (found && expected !== undefined && found.manifest.name !== expected) why = `is for ${found.manifest.name}, not ${expected}`;
  // With --out, the copy there is the reference: without one (a new runbook, a moved file), the
  // file's block can't be tied to anything, and a workflow must not sign it under its name.
  else if (found && expected === undefined && a.out && path.resolve(a.out) !== path.resolve(a.file))
    why = `can't be tied to this runbook: ${a.out} has no signed copy of it`;
  else if (found && outRef && found.manifest.version < outRef.manifest.version) why = `is version ${found.manifest.version}, older than ${outRef.manifest.version} in ${a.out}`;
  else if (found) fileRef = found;
  const source = outRef ?? fileRef;
  if (why) {
    notes.push(`  note: the old signature in ${a.file} ${why}: its name, version, scopes and patterns are not used`);
    if (!source) notes.push('    give them again (--name, --version, --scope, --pattern), or add --allowed-signers FILE to trust your team');
  } else if (fileRef && !outRef && a.name === undefined) {
    notes.push(`  note: name, scopes and patterns from the old signature (${fileRef.manifest.name} version ${fileRef.manifest.version}); nothing ties that block to ${a.file}: a signing workflow should give --name, or --out with the published copy`);
  }
  const name = a.name ?? source?.manifest.name ?? defaultName(a.file);
  const outVersion = outRef && outRef.manifest.name === name ? outRef.manifest.version : undefined;
  const previous = Math.max(source?.manifest.version ?? 0, outVersion ?? 0);
  if (a.version !== undefined && outVersion !== undefined && a.version <= outVersion)
    notes.push(`  note: ${a.out} already has ${name} version ${outVersion}: servers and team libraries that saw it refuse version ${a.version}`);
  const meta: ManifestMeta = {
    name,
    version: a.version ?? previous + 1,
    ...(a.expires ? { expires: a.expires } : {}),
    scopes: a.scopes ?? source?.manifest.scopes ?? [],
    patterns: { ...(source?.manifest.patterns ?? {}), ...a.patterns },
  };
  const fromOut = outVersion !== undefined && source === outRef;
  const from = previous === 0 ? '' : fromOut ? ` (previous: ${previous} in ${a.out})` : ` (previous: ${previous})`;
  // Not silently as a new runbook (another name, version 1, no scopes): a workflow that signs on
  // merge stops here instead. With --out and no signed copy of it there, a file without a block
  // too: else runbooks/deploy.md and runbooks/deploy.runbook.md would both sign as a new
  // `deploy` version 1 under their own copy (review of the signing fixes, 2026-11-28).
  const newCopy = !outRef && a.out !== undefined && path.resolve(a.out) !== path.resolve(a.file);
  const refuse =
    a.name !== undefined || source
      ? undefined
      : found
        ? '✗ not signed: give --name to sign it as new'
        : newCopy
          ? `✗ not signed: ${a.out} has no signed copy of this runbook yet: give --name (and --scope, --pattern) to sign it as new`
          : undefined;
  return { meta, notes, ...(refuse ? { refuse } : {}), ...(source ? { source } : {}), from, unsure };
}

/** `sign --cosign`: one more signature of the signed manifest, unchanged (author and reviewer). */
async function cosignCommand(a: SignArgs, text: string, block: SignatureBlock | undefined, pub: string | undefined, out: Out, sshKeygen?: string): Promise<number> {
  if (!block) {
    out(`✗ ${a.file} is not signed yet: sign it first, then a second signer adds --cosign`);
    return 1;
  }
  if (a.name || a.version || a.expires || a.scopes || Object.keys(a.patterns).length) {
    out('✗ --cosign signs the manifest as it is: --name, --version, --expires, --scope and --pattern belong to signing');
    return 1;
  }
  const problem = cosignProblem(text, block);
  if (problem) {
    out(problem.why === 'rules' ? `✗ ${a.file}: ${cosignRulesText(problem.errors)}` : `✗ ${a.file} changed since ${block.signer} signed it: sign it again (a new version), then co-sign that`);
    return 1;
  }
  // A co-signature vouches for what a trusted signer signed: only when that signature verifies.
  // Before, a pull request could edit the manifest (a looser pattern, a scope), breaking the
  // author's signature, and a reviewer co-signed the edited one (review, 2026-11-28).
  if ((await trustOf(a, pub, sshKeygen)(block)) !== true) {
    out(`✗ ${a.file}: its signature is not by ${a.allowedSigners ? `a signer in ${a.allowedSigners}` : 'this key'}, so there is nothing to co-sign${a.allowedSigners ? '' : ': add --allowed-signers FILE (your team\'s signers)'}`);
    return 1;
  }
  const m = parseManifest(block.manifest);
  out(`  co-signing ${m.name} version ${m.version}, scopes: ${m.scopes.length ? m.scopes.join(' ') : 'none (only servers that accept any scope)'}`);
  for (const [p, re] of Object.entries(m.patterns)) out(`  pattern ${p}: ${re}`);
  let signature: string;
  try {
    signature = await sshSign(block.manifest, a.key, { sshKeygen });
  } catch (e) {
    out(`✗ ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const signer = a.signer ?? keyComment(a.key) ?? 'unknown';
  const cosigners = [...(block.cosigners ?? []).filter((c) => c.signer !== signerLabel(signer)), { signer, signed: today(), signature }];
  const target = a.out ?? a.file;
  const next = { ...block, cosigners };
  fs.writeFileSync(target, withSignature(text, next), 'utf8');
  out(`✓ ${m.name} version ${m.version} co-signed by ${signer}: signed by ${signerNames(next).join(', ')} · written to ${target}`);
  return 0;
}

/** `md-runbook verify`: 0 when every block is signed (and, with --allowed-signers, the signature verifies). */
/**
 * `sign --record`: sign the run record (core/record.ts), or with --cosign add a signature to a
 * signed record that hasn't changed since.
 */
async function signRecordCommand(a: SignArgs, text: string, out: Out, sshKeygen?: string): Promise<number> {
  const status = recordStatus(text);
  if (a.cosign && !status) {
    process.stderr.write(`md-runbook: ${a.file}: the run record is not signed yet (sign it first, then a second person co-signs)\n`);
    return 1;
  }
  if (a.cosign && status && !status.unchanged) {
    process.stderr.write(`md-runbook: ${a.file}: the run record changed since ${recordSigners(status.block).join(', ')} signed it: sign it again first\n`);
    return 1;
  }
  const sha256 = recordDigest(text);
  let signature: string;
  try {
    signature = await sshSign(recordStatement(sha256), a.key, { sshKeygen });
  } catch (e) {
    process.stderr.write(`md-runbook: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
  const signer = a.signer ?? keyComment(a.key) ?? 'unknown';
  const signed = formatLocalIso(new Date());
  const block = a.cosign && status ? withRecordCosigner(status.block, { signer, signed, signature }) : { signer, signed, sha256, signature };
  const target = a.out ?? a.file;
  fs.writeFileSync(target, withRecordSignature(text, block), 'utf8');
  out(`✓ ${target}: run record signed by ${recordSigners(block).join(', ')} (sha256 ${sha256})`);
  return 0;
}

/**
 * What `verify` says about a run record's signature: the signers, whether the record changed
 * since, and with --allowed-signers each signature. undefined when the file has none; else ok.
 */
async function verifyRecord(text: string, file: string, allowed: string | undefined, out: Out, sshKeygen?: string): Promise<boolean | undefined> {
  const status = recordStatus(text);
  if (!status) return undefined;
  const b = status.block;
  const cos = (b.cosigners ?? []).map((c) => `, co-signed by ${c.signer} at ${c.signed}`).join('');
  out(`${file}: run record signed by ${b.signer} at ${b.signed}${cos} (as the file says)`);
  out(`  record sha256 ${b.sha256}: ${status.unchanged ? 'unchanged since signing' : `CHANGED since signing (now ${recordDigest(text)})`}`);
  let ok = status.unchanged;
  if (allowed) {
    const sigs = [b.signature, ...(b.cosigners ?? []).map((c) => c.signature)];
    const names = recordSigners(b);
    for (let i = 0; i < sigs.length; i++) {
      try {
        out(`  record signature ${i + 1} (${names[i]}): good, by ${await cliSshVerify(recordStatement(b.sha256), sigs[i]!, allowed, sshKeygen)} (${allowed})`);
      } catch (e) {
        out(`  record signature ${i + 1} (${names[i]}): ${e instanceof Error ? e.message : String(e)}`);
        ok = false;
      }
    }
  } else out('  record signature: NOT checked: add --allowed-signers FILE');
  return ok;
}

export async function verifyCommand(argv: readonly string[], out: Out = stdout, sshKeygen?: string): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) return void process.stdout.write(SIGN_USAGE), 0;
  const args = [...argv];
  let file: string | undefined;
  let allowed: string | undefined;
  while (args.length > 0) {
    const f = args.shift()!;
    if (f === '--allowed-signers') allowed = args.shift();
    else if (f.startsWith('-') || file) {
      process.stderr.write(`md-runbook: ${f.startsWith('-') ? `unknown option ${f}` : 'one runbook at a time'}\n\n${SIGN_USAGE}`);
      return 2;
    } else file = f;
  }
  if (!file || (argv.includes('--allowed-signers') && !allowed)) {
    process.stderr.write(`md-runbook: ${file ? '--allowed-signers needs a file' : 'missing the runbook file'}\n\n${SIGN_USAGE}`);
    return 2;
  }
  if (!fs.existsSync(file)) {
    process.stderr.write(`md-runbook: no such file: ${file}\n`);
    return 2;
  }
  const text = fs.readFileSync(file, 'utf8');
  const status = signedStatus(text);
  // A run record's signature (Sign Run Record) is checked whether or not the runbook is signed.
  const record = await verifyRecord(text, file, allowed, out, sshKeygen);
  if (!status) {
    if (record !== undefined) {
      out(`${record ? '✓' : '✗'} run record${allowed ? '' : ', signature not checked'} (the runbook itself is not signed)`);
      return record ? 0 : 1;
    }
    out(`✗ ${file}: ${/<!-- md-runbook:signature/.test(text) ? 'the signature block is damaged' : 'not signed'}`);
    return 1;
  }
  if (record === false) out('  (the run record above does not verify)');
  const m = status.manifest;
  // The signer's name and date are what the file says; only the key check below proves who signed.
  const cos = (status.block.cosigners ?? []).map((c) => `, co-signed by ${c.signer} on ${c.signed}`).join('');
  out(`${file}: ${m.name} version ${m.version}, signed by ${status.block.signer} on ${status.block.signed}${cos} (as the file says)`);
  out(`  scopes: ${m.scopes.length ? m.scopes.join(' ') : 'none (only servers that accept any scope)'}`);
  if (m.expires) out(`  expires: ${m.expires}${m.expires < today() ? ' (expired)' : ''}`);
  for (const [name, re] of Object.entries(m.patterns)) out(`  parameter ${name}: ${re}`);
  out(`  manifest sha256 ${manifestHash(status.block.manifest)}`);
  let ok = true;
  const lines = new Map(locateCodeCells(parse(text)).map((l) => [l.cellIndex, l.line]));
  for (const i of status.changed) {
    out(`${file}:${(lines.get(i) ?? 0) + 1}: changed since signing: servers that only run signed runbooks refuse this block`);
    ok = false;
  }
  for (const i of status.moved) {
    out(`${file}:${(lines.get(i) ?? 0) + 1}: moved since signing: signed as block ${status.cells.get(i)!.n}, after blocks that now come later`);
    ok = false;
  }
  if (status.missing.length > 0) {
    out(`  signed block${status.missing.length === 1 ? '' : 's'} ${status.missing.join(', ')} of ${m.cells.length} not in the file as signed (deleted or changed)`);
    ok = false;
  }
  if (m.expires && m.expires < today()) ok = false;
  if (allowed) {
    // Each signature (the author's, then co-signers'), as the gate checks them; a server with
    // `signers = 2` needs two distinct signers among them.
    const sigs = allSignatures(status.block);
    const names = signerNames(status.block);
    const verified = new Set<string>();
    for (let i = 0; i < sigs.length; i++) {
      const label = sigs.length > 1 ? `signature ${i + 1} (${names[i]})` : 'signature';
      try {
        const by = await cliSshVerify(status.block.manifest, sigs[i]!, allowed, sshKeygen);
        verified.add(by);
        out(`  ${label}: good, by ${by} (${allowed})`);
      } catch (e) {
        out(`  ${label}: ${e instanceof Error ? e.message : String(e)}`);
        ok = false;
      }
    }
    if (sigs.length > 1) out(`  signers: ${verified.size} distinct (${[...verified].join(', ') || 'none'})`);
  } else {
    out('  signature: NOT checked (anyone can write a signer name): add --allowed-signers FILE to check it as the gate does');
  }
  if (status.missingCalls.length > 0) {
    out(`  signed runbook call${status.missingCalls.length === 1 ? '' : 's'} ${status.missingCalls.join(', ')} of ${m.calls.length} not in the file as signed (deleted or changed)`);
    ok = false;
  }
  // Runbook calls: the runbooks they name are signed on their own; checked here when src= is fixed.
  const root = repositoryRoot(file);
  for (const call of status.calls.values()) {
    const src = parseCall(call.info, call.body).src ?? '';
    if (isDynamicSrc(src)) {
      out(`  runbook call: ${src}: has placeholders, checked when it runs (md-runbook run --allowed-signers)`);
      continue;
    }
    const target = callTarget(file, src);
    if (!insideRoot(root, target)) {
      out(`  runbook call: ${src}: outside the repository (${root})`);
      ok = false;
      continue;
    }
    if (!allowed) {
      out(`  runbook call: ${src}: ${signedStatus(fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '') ? 'signed (not checked)' : 'NOT signed'}`);
      continue;
    }
    const child = fs.existsSync(target) ? await checkSignedRun(target, {}, allowed, root, { shown: src, ...(sshKeygen ? { sshKeygen } : {}) }) : { problems: [`${src}: no such runbook`] };
    out(`  runbook call: ${src}: ${child.problems.length === 0 ? 'signed, good' : child.problems.join('; ')}`);
    if (child.problems.length > 0) ok = false;
  }
  out(
    `${ok ? '✓' : '✗'} ${status.cells.size} signed block${status.cells.size === 1 ? '' : 's'}${status.calls.size ? `, ${status.calls.size} signed runbook call${status.calls.size === 1 ? '' : 's'}` : ''}, ${status.changed.length} changed` +
      (allowed ? '' : ', signature not checked'),
  );
  return ok && record !== false ? 0 : 1;
}
