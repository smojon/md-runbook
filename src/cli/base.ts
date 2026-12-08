/**
 * `md-runbook derive <base.md> <new.md>`: a new runbook derived from a base (core/derive.ts).
 * The base is a file, or the https address of a runbook in a team library (../baseSource.ts):
 * that one is read only when a signer of `--allowed-signers FILE` signed it. Exit code 2 also
 * when a base's address gave no text.
 * `md-runbook base <file.md>`: how a derived runbook stands against its base; `--update` pulls
 * the base's changes. Exit code 0 when up to date (or updated), 1 when the base has changes the
 * file has not pulled (or the update has conflicts to settle), 2 for a usage error.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { BaseChange, BaseStatus, baseOf, deriveFrom, formatBaseChanges, isBaseAddress, isBehindBase, updateFromBase } from '@md-runbook/core/derive';
import { runbookSignerCheck } from '@md-runbook/core/node';
import { BaseRead, TrustedSigner, baseAddress, baseAddressProblem, checkBaseText, readBaseAddress } from '../baseSource';
import { CANT_CHECK, ReadFetch } from '../libraryRead';
import { cliSignersFile } from './allowedSignersFile';

export const DERIVE_USAGE = `Usage: md-runbook derive <base.md|ADDRESS> <new.md> [--force] [--allowed-signers FILE]
       md-runbook base <file.md>... [--update] [--conflicts mine|base] [--base FILE]
                       [--allowed-signers FILE]

derive writes <new.md>: the base without its outputs and signature. Its front matter names the
base (base: PATH, relative to the new file), and a comment at its end records the base's parts.
Adapt the new file freely: it is a runbook of its own.
  --force              Write over <new.md> when it exists

base compares each file with the base its front matter names:
  yours   what the file changed (its adaptations)
  base    what the base changed since the file was derived or last updated
Exit code 1 when the base has changes the file has not pulled: a check for CI.
  --update             Pull the base's changes into the file. What the file changed is kept.
                       A part changed on both sides is a conflict: nothing is written
  --conflicts mine     With --update: in a conflict, keep the file's part
  --conflicts base     With --update: in a conflict, take the base's part
  --base FILE          Compare with FILE instead of the base the front matter names (one file)

A base in a team library is named by its https address, e.g.
https://runbooks.example.net/runbooks/ops/upgrade.md. It is read only when it is signed:
  --allowed-signers FILE
                       The signers you trust (OpenSSH allowed_signers). The base must be signed
                       as a whole by one of them, unchanged since, not expired, named as its
                       file, and not of a lower version than the one last pulled. Needed for an
                       address. With it, a base that is a file is checked the same way.
Exit code 2 when the address gave no text (the network, the server).
`;

type Out = (line: string) => void;
const stdout: Out = (l) => void process.stdout.write(l + '\n');

function usage(problem: string): number {
  process.stderr.write(`md-runbook: ${problem}\n\n${DERIVE_USAGE}`);
  return 2;
}

const MARK: Record<BaseChange['what'], string> = { changed: '~', added: '+', removed: '-' };

function listChanges(list: readonly BaseChange[], out: Out): void {
  // Text and front matter changes are counted on the line above; the steps are named.
  for (const c of list) if (c.kind === 'step') out(`    ${MARK[c.what]} ${c.label}`);
}

/** The lines `md-runbook base` prints for one file. */
export function printBaseStatus(file: string, base: string, s: BaseStatus, out: Out): void {
  out(`${file}: derived from ${base}`);
  const v = s.version;
  if (v?.recorded !== undefined || v?.now !== undefined) {
    out(`  signed base: ${v.recorded ?? 'not signed then'}${v.now === v.recorded ? '' : `, now ${v.now ?? 'not signed'}`}`);
  }
  if (s.unrecorded) out('  no record of the base yet: every difference counts as yours (--update writes the record)');
  out(`  yours: ${formatBaseChanges(s.mine)}`);
  listChanges(s.mine, out);
  out(`  base:  ${formatBaseChanges(s.base)}`);
  listChanges(s.base, out);
  if (s.conflicts.length > 0) {
    out(`  conflicts: ${s.conflicts.length} (changed here and in the base)`);
    for (const c of s.conflicts) out(`    ! ${c.mine.join(' | ') || '(removed here)'}  ⇄  ${c.base.join(' | ') || '(removed in the base)'}`);
  }
}

/** The signers of `--allowed-signers FILE`, as ssh-keygen reads its filtered copy. */
const trustedBy =
  (file: string): TrustedSigner =>
  async (text) => {
    const got = await runbookSignerCheck(text, cliSignersFile(file));
    return got.cantCheck ? CANT_CHECK : got.signer;
  };

const isFile = (p: string): boolean => fs.existsSync(p) && fs.statSync(p).isFile();

/** Say why a base was not read; the exit code (2: no text came, 1: refused). */
function refused(subject: string, base: string, r: Extract<BaseRead, { ok: false }>, out: Out): number {
  out(`${subject}: error: its base ${base} ${r.kind === 'unreachable' ? 'could not be read' : 'is refused'}: ${r.why}`);
  return r.kind === 'unreachable' ? 2 : 1;
}

export async function deriveCommand(argv: readonly string[], out: Out = stdout, fetchFn?: ReadFetch): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    out(DERIVE_USAGE);
    return 0;
  }
  const files: string[] = [];
  let force = false;
  let signers: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--force') force = true;
    else if (a === '--allowed-signers') {
      signers = argv[++i];
      if (signers === undefined) return usage('--allowed-signers needs a file');
    } else if (a.startsWith('-')) return usage(`unknown option ${a}`);
    else files.push(a);
  }
  if (files.length !== 2) return usage('derive needs the base and the new file');
  const [base, target] = files as [string, string];
  if (signers !== undefined && !isFile(signers)) return usage(`--allowed-signers ${signers}: no such file`);
  const address = isBaseAddress(base);
  if (address) {
    const bad = baseAddressProblem(base);
    if (bad) return usage(`${base}: ${bad}`);
    if (signers === undefined) return usage('a base at an address is read only when signed: add --allowed-signers FILE');
  } else if (!isFile(base)) {
    out(`${base}: error: no such file`);
    return 1;
  }
  if (fs.existsSync(target) && !force) {
    out(`${target}: error: the file exists (--force writes over it)`);
    return 1;
  }
  const rel = address ? baseAddress(base) : path.relative(path.dirname(path.resolve(target)), path.resolve(base)).split(path.sep).join('/');
  if (rel === '') return usage('the new file is the base');
  let text: string;
  let signedBy = '';
  if (signers !== undefined) {
    const r = address ? await readBaseAddress(rel, undefined, trustedBy(signers), fetchFn) : await checkBaseText(undefined, fs.readFileSync(base, 'utf8'), undefined, trustedBy(signers));
    if (!r.ok) return refused(target, rel, r, out);
    text = r.text;
    signedBy = ` (${r.name} version ${r.version}, signed by ${r.signer})`;
  } else text = fs.readFileSync(base, 'utf8');
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(target, deriveFrom(text, rel));
  out(`✓ ${target}: derived from ${rel}${signedBy}`);
  return 0;
}

export async function baseCommand(argv: readonly string[], out: Out = stdout, fetchFn?: ReadFetch): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    out(DERIVE_USAGE);
    return 0;
  }
  const files: string[] = [];
  let update = false;
  let conflicts: 'mine' | 'base' | undefined;
  let baseFile: string | undefined;
  let signers: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--update') update = true;
    else if (a === '--conflicts') {
      const v = argv[++i];
      if (v !== 'mine' && v !== 'base') return usage('--conflicts needs mine or base');
      conflicts = v;
    } else if (a === '--base') {
      baseFile = argv[++i];
      if (baseFile === undefined) return usage('--base needs a value');
    } else if (a === '--allowed-signers') {
      signers = argv[++i];
      if (signers === undefined) return usage('--allowed-signers needs a file');
    } else if (a.startsWith('-')) return usage(`unknown option ${a}`);
    else files.push(a);
  }
  if (files.length === 0) return usage('missing the runbook file(s)');
  if (baseFile !== undefined && files.length > 1) return usage('--base goes with one file');
  if (conflicts !== undefined && !update) return usage('--conflicts goes with --update');
  if (signers !== undefined && !isFile(signers)) return usage(`--allowed-signers ${signers}: no such file`);

  let failed = false;
  let unreachable = false;
  for (const file of files) {
    if (!fs.existsSync(file)) {
      out(`${file}: error: no such file`);
      failed = true;
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    const named = baseOf(text);
    if (baseFile === undefined && named === undefined) {
      out(`${file}: error: no base: in its front matter (md-runbook derive makes a derived runbook)`);
      failed = true;
      continue;
    }
    const address = baseFile === undefined && isBaseAddress(named!);
    if (address) {
      const bad = baseAddressProblem(named!);
      if (bad !== undefined || signers === undefined) {
        out(`${file}: error: its base ${named} ${bad !== undefined ? `is not usable: ${bad}` : 'is at an address, read only when signed: add --allowed-signers FILE'}`);
        failed = true;
        continue;
      }
    }
    const basePath = address ? undefined : (baseFile ?? path.resolve(path.dirname(path.resolve(file)), named!));
    if (basePath !== undefined && !isFile(basePath)) {
      out(`${file}: error: its base ${named ?? baseFile} is not there`);
      failed = true;
      continue;
    }
    let baseText: string;
    let signedBy: string | undefined;
    if (signers !== undefined) {
      const trusted = trustedBy(signers);
      const got = basePath === undefined ? await readBaseAddress(baseAddress(named!), text, trusted, fetchFn) : await checkBaseText(undefined, fs.readFileSync(basePath, 'utf8'), text, trusted);
      if (!got.ok) {
        if (refused(file, named ?? baseFile!, got, out) === 2) unreachable = true;
        failed = true;
        continue;
      }
      baseText = got.text;
      signedBy = got.signer;
    } else baseText = fs.readFileSync(basePath!, 'utf8');
    const r = updateFromBase(text, baseText, update ? conflicts : undefined);
    printBaseStatus(file, named ?? baseFile!, r.status, out);
    if (signedBy !== undefined) out(`  base signed by ${signedBy}: verified`);
    if (!update) {
      if (isBehindBase(r.status)) {
        out(`✗ behind its base: md-runbook base ${file} --update`);
        failed = true;
      } else out('✓ up to date with its base');
      continue;
    }
    if (r.text === undefined) {
      out('✗ not updated: settle the conflicts with --conflicts mine or --conflicts base');
      failed = true;
    } else if (r.text === text) out('✓ up to date with its base: nothing to write');
    else {
      fs.writeFileSync(file, r.text);
      out(`✓ updated${r.signatureRemoved ? ' (its signature was removed: sign it again)' : ''}`);
    }
  }
  return unreachable ? 2 : failed ? 1 : 0;
}
