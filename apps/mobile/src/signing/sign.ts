/**
 * Sign Runbook and Co-sign Runbook, as in the extension (src/signing.ts there): the manifest is
 * built by the core, signed with this app's key (SSHSIG, which md-runbook-gate checks with
 * ssh-keygen against its allowed_signers), and the signature block goes into the runbook's text.
 * The phone's key signs inside its secure hardware.
 *
 * An old signature block counts only when it is trusted (trustBlock, as `md-runbook sign` and
 * VS Code since 0.37.0): a pull request, a shared file or a link can edit the manifest in the
 * text (a looser pattern, a scope) or paste another runbook's block. So signing again keeps its
 * name, scopes and patterns, and co-signing adds a signature to it, only when one of its
 * signatures checks out (signing/verify.ts) by this app's key or by a key the user trusts for the
 * runbook (signing/trust.ts), and, for a library copy, it is this runbook's: signed under a name
 * that fits the library path, not older than a version seen from the library.
 */
import type { KeyPair } from '@microsoft/dev-tunnels-ssh';
import { isCodeMeta, parse, shellKindForLanguage } from '@md-runbook/core';
import { parseCellOptions } from '@md-runbook/core/cellOptions';
import { kubeContextRefText } from '@md-runbook/core/kubeContext';
import { nameFitsPath } from '@md-runbook/core/library';
import { findRefs } from '@md-runbook/core/secrets';
import {
  Manifest,
  ManifestMeta,
  RUNBOOK_NAME_RE,
  SCOPE_RE,
  SIGNATURE_NAMESPACE,
  SignatureBlock,
  allSignatures,
  buildManifest,
  cosignProblem,
  cosignable,
  formatManifest,
  parseManifest,
  readSignature,
  signerLabel,
  withSignature,
} from '@md-runbook/core/signing';
import { signSshsig } from '@md-runbook/ssh';
import { AllowedSigner, verifiedSignatures } from './trust';
import { CannotCheck, parseSshsig, verifySshsig } from './verify';

/** What an old signature block is checked with before signing again or co-signing builds on it. */
export interface SignTrust {
  /** This app's public key blob (what its signatures name), when it has a key. */
  ownKey?: Uint8Array;
  /** The keys the runbook is checked against (runbooks/library.ts runbookKeys: its library's, and those added by you). */
  keys: readonly AllowedSigner[];
  /** A library copy: its path in the library, and the highest version of a signed name seen from it. */
  library?: { path: string; seen(name: string): number | undefined };
  /** Web Crypto (tests: undefined for none). */
  subtle?: SubtleCrypto | undefined;
  now?: number;
}

/**
 * Why an old block isn't built on: its manifest can't be read; no signature of it checks out by
 * this app's key or a trusted one; this device can't check it; (a library copy) it is signed
 * under a name that doesn't fit the library path, or older than a version seen from the library.
 */
export type Untrusted =
  | { ok: false; why: 'damaged' | 'unverified' | 'cantCheck' }
  | { ok: false; why: 'otherName'; name: string; path: string }
  | { ok: false; why: 'older'; version: number; seen: number };

/**
 * A block that is built on: `by` is the trusted signer whose signature checked out (undefined:
 * this app's key); `tied`: known to be this runbook's (a library copy). Elsewhere nothing ties a
 * block to the file, so the card shows what is kept and offers to sign as new (as VS Code asks).
 */
export type Trusted = { ok: true; block: SignatureBlock; manifest: Manifest; by: string | undefined; tied: boolean };

export type BlockTrust = Trusted | Untrusted;

/** A signature comment, also one readSignature can't read (damaged). */
const SIGNATURE_MARK = /<!-- md-runbook:signature\b/;

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Whether the runbook's text has a signature block (readable or not). */
export const hasSignatureBlock = (text: string): boolean => readSignature(text) !== undefined || SIGNATURE_MARK.test(text);

/** The old signature block's worth for signing again and co-signing (undefined: there is none). */
export async function trustBlock(text: string, trust: SignTrust): Promise<BlockTrust | undefined> {
  const block = readSignature(text);
  if (!block) return SIGNATURE_MARK.test(text) ? { ok: false, why: 'damaged' } : undefined;
  let manifest: Manifest;
  try {
    manifest = parseManifest(block.manifest);
  } catch {
    return { ok: false, why: 'damaged' };
  }
  const subtle = 'subtle' in trust ? trust.subtle : globalThis.crypto?.subtle;
  if (!subtle) return { ok: false, why: 'cantCheck' };
  let mine = false;
  let cantCheck = false;
  if (trust.ownKey) {
    for (const sig of allSignatures(block)) {
      const s = parseSshsig(sig);
      if (!s || !sameBytes(s.publicKey, trust.ownKey)) continue;
      try {
        if (await verifySshsig(sig, block.manifest, SIGNATURE_NAMESPACE, subtle)) {
          mine = true;
          break;
        }
      } catch (e) {
        if (e instanceof CannotCheck) cantCheck = true;
      }
    }
  }
  let by: string | undefined;
  if (!mine) {
    const verified = await verifiedSignatures(block, trust.keys, subtle, trust.now ?? Date.now());
    if (verified.length === 0) return { ok: false, why: cantCheck ? 'cantCheck' : 'unverified' };
    by = verified[0]!.name;
  }
  const lib = trust.library;
  if (lib && !nameFitsPath(manifest.name, lib.path)) return { ok: false, why: 'otherName', name: manifest.name, path: lib.path };
  const seen = lib?.seen(manifest.name);
  if (seen !== undefined && manifest.version < seen) return { ok: false, why: 'older', version: manifest.version, seen };
  return { ok: true, block, manifest, by, tied: lib !== undefined };
}

/** A `${param:}`, `${input:}` or `${out:}` a signed cell uses: servers check its value against a pattern. */
export interface PatternNeed {
  name: string;
  kind: 'param' | 'input' | 'out';
}

/** What signing this runbook asks for: on a first signing a name and scopes, then the patterns still missing. */
export interface SignPlan {
  /** The trusted signed manifest this one follows (its version is counted up; name, scopes and patterns are kept). */
  previous?: Manifest;
  /** Whose signature `previous` is (undefined: this app's key), and whether it is known to be this runbook's. */
  kept?: { by: string | undefined; tied: boolean };
  /** The old block that is not built on, and why: this signing asks as a first one. */
  dropped?: Untrusted;
  /** "Sign as new": a trusted old block left aside by the user. */
  asNew?: true;
  /** The default name: the file's name without `.md`. */
  name: string;
  version: number;
  needs: PatternNeed[];
}

/**
 * The plan for signing `text`, with `trust` the old block's worth (trustBlock). An old block
 * without it counts as one that doesn't check out. `asNew`: the user chose to sign as new.
 */
export function signPlan(text: string, fileName: string | undefined, trust?: BlockTrust, asNew = false): SignPlan {
  const previous = !asNew && trust?.ok ? trust.manifest : undefined;
  const dropped: Untrusted | undefined =
    asNew || trust?.ok ? undefined : (trust ?? (hasSignatureBlock(text) ? { ok: false, why: 'unverified' } : undefined));
  const seen = new Map<string, PatternNeed['kind']>();
  for (const cell of parse(text).cells) {
    if (cell.kind !== 'code' || shellKindForLanguage(cell.languageId) !== 'bash') continue;
    try {
      // And the cell's kube-context=${param:NAME}: signed in its info string, so its value needs a pattern too.
      const context = kubeContextRefText(parseCellOptions(isCodeMeta(cell.meta) ? cell.meta.info : '').kubeContext);
      for (const r of findRefs(context ? cell.value + '\n' + context : cell.value))
        if (r.kind !== 'secret' && !r.secret && !seen.has(r.name)) seen.set(r.name, r.kind);
    } catch {
      // buildManifest reports it
    }
  }
  const needs = [...seen].filter(([n]) => previous?.patterns[n] === undefined).map(([name, kind]) => ({ name, kind }));
  // A valid name (RUNBOOK_NAME_RE): starts with a letter or digit, at most 100 characters.
  const base =
    (fileName ?? '')
      .replace(/(\.runbook)?\.md$/i, '')
      .replace(/[^A-Za-z0-9._/-]+/g, '-')
      .replace(/^[^A-Za-z0-9]+/, '')
      .slice(0, 100) || 'runbook';
  return {
    ...(previous && trust?.ok ? { previous, kept: { by: trust.by, tied: trust.tied } } : {}),
    ...(dropped ? { dropped } : {}),
    ...(asNew && trust?.ok ? { asNew: true as const } : {}),
    name: previous?.name ?? base,
    version: previous ? previous.version + 1 : 1,
    needs,
  };
}

/** What signing `text` asks now, its old block checked first (the card opens on this). */
export async function planSigning(text: string, fileName: string | undefined, trust: SignTrust, asNew = false): Promise<SignPlan> {
  return signPlan(text, fileName, await trustBlock(text, trust), asNew);
}

export interface SignInput {
  name: string;
  /** Space-separated. */
  scopes: string;
  /** Days it stays valid; empty: no expiry. */
  days: string;
  patterns: Record<string, string>;
}

/** What is wrong with the form, field by field (the core's checks come after). */
export function checkSignInput(plan: SignPlan, input: SignInput): string[] {
  const errors: string[] = [];
  if (!plan.previous && !RUNBOOK_NAME_RE.test(input.name.trim())) errors.push('name');
  if (
    !plan.previous &&
    input.scopes.trim() !== '' &&
    !input.scopes
      .trim()
      .split(/\s+/)
      .every((s) => SCOPE_RE.test(s))
  )
    errors.push('scopes');
  // 1 to 36500 days (a hundred years): a larger number is no date.
  const days = input.days.trim();
  if (days !== '' && (!/^\d{1,5}$/.test(days) || Number(days) < 1 || Number(days) > 36_500)) errors.push('days');
  for (const n of plan.needs) if ((input.patterns[n.name] ?? '').trim() === '') errors.push(`pattern:${n.name}`);
  return errors;
}

export type SignResult =
  | { ok: true; text: string; manifest: Manifest; block: SignatureBlock }
  /** `refused`: co-signing found no trusted signature to add to (errors: ['untrusted']). */
  | { ok: false; errors: string[]; refused?: Untrusted };

/**
 * The same signing as `b` would do: the version, what is kept and from whom, why an old block is
 * not used, and the values that need a pattern (else the card asks again).
 */
export const samePlan = (a: SignPlan, b: SignPlan): boolean => {
  const key = (p: SignPlan): string =>
    JSON.stringify([
      p.version,
      p.name,
      p.needs.map((n) => n.name),
      p.previous ? [p.previous.scopes, Object.entries(p.previous.patterns)] : null,
      p.kept ?? null,
      p.dropped ?? null,
      p.asNew ?? false,
    ]);
  return key(a) === key(b);
};

/**
 * `block` (just signed) into the runbook as it is now: the text may have changed while the key
 * signed (a run wrote its output). Undefined when its blocks no longer make the signed manifest.
 */
export function withSignedBlock(latest: string, block: SignatureBlock): string | undefined {
  return cosignable(latest, block) ? withSignature(latest, block) : undefined;
}

const today = (now: Date): string => now.toISOString().slice(0, 10);

/** The manifest's metadata for this signing: `plan.previous`'s (trusted, see signPlan) or the form's. */
function signMeta(plan: SignPlan, input: SignInput, now = new Date()): ManifestMeta {
  const prev = plan.previous;
  return {
    name: prev?.name ?? input.name.trim(),
    version: plan.version,
    ...(input.days.trim() !== '' ? { expires: today(new Date(now.getTime() + Number(input.days.trim()) * 86_400_000)) } : {}),
    scopes: prev?.scopes ?? (input.scopes.trim() === '' ? [] : input.scopes.trim().split(/\s+/)),
    patterns: { ...(prev?.patterns ?? {}), ...Object.fromEntries(plan.needs.map((n) => [n.name, (input.patterns[n.name] ?? '').trim()])) },
  };
}

export async function signRunbook(
  text: string,
  plan: SignPlan,
  input: SignInput,
  signer: string,
  key: KeyPair,
  now = new Date(),
): Promise<SignResult> {
  const built = buildManifest(text, signMeta(plan, input, now));
  if ('errors' in built) return { ok: false, errors: built.errors };
  const manifest = formatManifest(built.manifest);
  const signature = await signSshsig(key, manifest);
  const block: SignatureBlock = { signer, signed: today(now), manifest, signature };
  return { ok: true, text: withSignature(text, block), manifest: built.manifest, block };
}

/**
 * Why the runbook can't be co-signed now (`rules`: it can't be signed as it is, `errors` say why;
 * `untrusted`: no signature to add to, `refused` says why), or its block. cosignCheck looks at the
 * text only (the menu's state); cosignTrusted also checks the signature.
 */
export type CosignCheck =
  | { why: 'unsigned' | 'changed' }
  | { why: 'rules'; errors: string[] }
  | { why: 'untrusted'; refused: Untrusted }
  | { block: SignatureBlock; manifest: Manifest };

/** A block that may be co-signed: checked by this app's key (`by` undefined) or a trusted signer's. */
export type CosignReady = { block: SignatureBlock; manifest: Manifest; by: string | undefined };

export function cosignCheck(text: string): CosignCheck {
  const block = readSignature(text);
  if (!block) return { why: 'unsigned' };
  const problem = cosignProblem(text, block);
  if (problem) return problem;
  return { block, manifest: parseManifest(block.manifest) };
}

/**
 * cosignCheck, then the signature: a co-signature vouches for what a trusted signer signed, so
 * only a block whose signature checks out (trustBlock) is co-signed. Else a pull request could
 * edit the manifest (a looser pattern), and the reviewer would co-sign the edit.
 */
export async function cosignTrusted(
  text: string,
  trust: SignTrust,
): Promise<Exclude<CosignCheck, { block: SignatureBlock }> | CosignReady> {
  const c = cosignCheck(text);
  if ('why' in c) return c;
  const t = await trustBlock(text, trust);
  if (!t) return { why: 'unsigned' };
  if (!t.ok) return { why: 'untrusted', refused: t };
  return { block: c.block, manifest: c.manifest, by: t.by };
}

/**
 * The runbook with this signer's signature added to the manifest as it is (an earlier one of
 * theirs replaced), when its signature checks out (cosignTrusted). `reviewed`: the manifest the
 * reviewer was shown; another one is refused (re-signed meanwhile) rather than signed unseen.
 */
export async function cosignRunbook(
  text: string,
  signer: string,
  key: KeyPair,
  trust: SignTrust,
  reviewed?: string,
  now = new Date(),
): Promise<SignResult> {
  const c = await cosignTrusted(text, trust);
  if ('why' in c) return { ok: false, errors: [c.why], ...(c.why === 'untrusted' ? { refused: c.refused } : {}) };
  if (reviewed !== undefined && c.block.manifest !== reviewed) return { ok: false, errors: ['other'] };
  const signature = await signSshsig(key, c.block.manifest);
  const cosigners = [
    ...(c.block.cosigners ?? []).filter((x) => x.signer !== signerLabel(signer)),
    { signer, signed: today(now), signature },
  ];
  const block = { ...c.block, cosigners };
  return { ok: true, text: withSignature(text, block), manifest: c.manifest, block };
}
