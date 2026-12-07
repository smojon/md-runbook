/**
 * `md-runbook derive <base.md> <new.md>`: a new runbook derived from a base (core/derive.ts).
 * `md-runbook base <file.md>`: how a derived runbook stands against its base; `--update` pulls
 * the base's changes. Exit code 0 when up to date (or updated), 1 when the base has changes the
 * file has not pulled (or the update has conflicts to settle), 2 for a usage error.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { BaseChange, BaseStatus, baseOf, deriveFrom, formatBaseChanges, isBaseAddress, isBehindBase, updateFromBase } from '@md-runbook/core/derive';

export const DERIVE_USAGE = `Usage: md-runbook derive <base.md> <new.md> [--force]
       md-runbook base <file.md>... [--update] [--conflicts mine|base] [--base FILE]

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

export function deriveCommand(argv: readonly string[], out: Out = stdout): number {
  if (argv.includes('-h') || argv.includes('--help')) {
    out(DERIVE_USAGE);
    return 0;
  }
  const files = argv.filter((a) => !a.startsWith('-'));
  const unknown = argv.find((a) => a.startsWith('-') && a !== '--force');
  if (unknown) return usage(`unknown option ${unknown}`);
  if (files.length !== 2) return usage('derive needs the base and the new file');
  const [base, target] = files as [string, string];
  if (!fs.existsSync(base) || !fs.statSync(base).isFile()) {
    out(`${base}: error: no such file`);
    return 1;
  }
  if (fs.existsSync(target) && !argv.includes('--force')) {
    out(`${target}: error: the file exists (--force writes over it)`);
    return 1;
  }
  const rel = path.relative(path.dirname(path.resolve(target)), path.resolve(base)).split(path.sep).join('/');
  if (rel === '') return usage('the new file is the base');
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(target, deriveFrom(fs.readFileSync(base, 'utf8'), rel));
  out(`✓ ${target}: derived from ${rel}`);
  return 0;
}

export function baseCommand(argv: readonly string[], out: Out = stdout): number {
  if (argv.includes('-h') || argv.includes('--help')) {
    out(DERIVE_USAGE);
    return 0;
  }
  const files: string[] = [];
  let update = false;
  let conflicts: 'mine' | 'base' | undefined;
  let baseFile: string | undefined;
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
    } else if (a.startsWith('-')) return usage(`unknown option ${a}`);
    else files.push(a);
  }
  if (files.length === 0) return usage('missing the runbook file(s)');
  if (baseFile !== undefined && files.length > 1) return usage('--base goes with one file');
  if (conflicts !== undefined && !update) return usage('--conflicts goes with --update');

  let failed = false;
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
    if (baseFile === undefined && isBaseAddress(named!)) {
      out(`${file}: error: its base is a web address (${named}): download it and pass --base FILE`);
      failed = true;
      continue;
    }
    const basePath = baseFile ?? path.resolve(path.dirname(path.resolve(file)), named!);
    if (!fs.existsSync(basePath) || !fs.statSync(basePath).isFile()) {
      out(`${file}: error: its base ${named ?? baseFile} is not there`);
      failed = true;
      continue;
    }
    const r = updateFromBase(text, fs.readFileSync(basePath, 'utf8'), update ? conflicts : undefined);
    printBaseStatus(file, named ?? baseFile!, r.status, out);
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
  return failed ? 1 : 0;
}
