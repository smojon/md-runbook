/**
 * A derived runbook's base in a team library (core/derive.ts): `base:` is the https address of
 * the library's runbook. Its text counts only when its signature is good: the whole runbook
 * signed, unchanged since, not expired, named as its file, by a signer you trust, and not of a
 * lower version than the one the derived runbook was last updated from. Otherwise it is refused
 * with the reason: there is no way around it. For the command line (`md-runbook base`, `derive`)
 * and VS Code. No vscode import: unit-tested with a fake fetch.
 */

import { recordedBaseVersion } from '@md-runbook/core/derive';
import { isMarkdownPath, libraryUrlProblemKind } from '@md-runbook/core/library';
import { CANT_CHECK, ReadFetch, Verdict, getText, libraryVerdict, verdictLabel } from './libraryRead';

/** The trusted signer whose key made one of the text's signatures; CANT_CHECK without ssh-keygen. */
export type TrustedSigner = (text: string) => Promise<string | typeof CANT_CHECK | undefined>;

export type BaseRead =
  | { ok: true; text: string; name: string; version: number; signer: string }
  /** `unreachable`: no text came (the network, the server); `refused`: a text came and does not count. */
  | { ok: false; kind: 'unreachable' | 'refused'; why: string; verdict?: Verdict };

/** Why `url` can't be a base's address, or undefined: a library's rules, and a Markdown file. */
export function baseAddressProblem(url: string): string | undefined {
  const kind = libraryUrlProblemKind(url);
  if (kind === 'userinfo') return 'no user name or password before the host';
  if (kind === 'https') return 'only https addresses (http only for localhost)';
  if (kind === 'invalid') return 'not an address of a runbook (https, no ? or #)';
  return isMarkdownPath(new URL(url.trim()).pathname) ? undefined : 'expected the address of a Markdown runbook (*.md)';
}

/** The address as it is written to `base:` and fetched: the parsed URL's own form. */
export const baseAddress = (url: string): string => new URL(url.trim()).href;

/** The path a signed name must fit (`https://host/runbooks/ops/upgrade.md` → `runbooks/ops/upgrade.md`). */
export function addressPath(url: string): string {
  return new URL(url)
    .pathname.split('/')
    .filter((p) => p !== '')
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    })
    .join('/');
}

/** The version `derivedText` records for a base signed as `name` (`base-version: NAME version N`). */
export function recordedFloor(derivedText: string | undefined, name: string): number | undefined {
  const m = derivedText === undefined ? null : /^(.+) version (\d+)$/.exec(recordedBaseVersion(derivedText) ?? '');
  return m && m[1] === name ? Number(m[2]) : undefined;
}

/** Why a verdict keeps a base from being read. */
export function refusalOf(v: Verdict): string {
  if (v.kind === 'older') return `its version ${v.version} is older than version ${v.seen}, which this runbook was last updated from`;
  if (v.kind === 'untrusted') return `signed by ${v.signers.join(', ')}: not a signer you trust`;
  return verdictLabel(v).replace(/ · /g, ': ');
}

/**
 * Whether a base's text counts. `path`: the path its signed name must fit (addressPath), or
 * undefined for a file of your own. `derivedText`: the runbook derived from it, when there is
 * one (its recorded version is the floor).
 */
export async function checkBaseText(path: string | undefined, text: string, derivedText: string | undefined, trusted: TrustedSigner): Promise<BaseRead> {
  const signer = /md-runbook:signature v1/.test(text) ? await trusted(text) : undefined;
  const first = libraryVerdict(path, text, signer, undefined);
  const v = 'name' in first ? libraryVerdict(path, text, signer, recordedFloor(derivedText, first.name)) : first;
  return v.kind === 'verified' ? { ok: true, text, name: v.name, version: v.version, signer: v.signer } : { ok: false, kind: 'refused', why: refusalOf(v), verdict: v };
}

/** Read the base at `url` (checked with baseAddressProblem) and check it. */
export async function readBaseAddress(url: string, derivedText: string | undefined, trusted: TrustedSigner, fetchFn: ReadFetch = (u, i) => fetch(u, i)): Promise<BaseRead> {
  const got = await getText(fetchFn, url);
  if (got.text === undefined) {
    const why = got.error ?? (got.status === 413 ? 'larger than 5 MB' : got.status === 404 ? 'not there (HTTP 404)' : `HTTP ${got.status}`);
    return { ok: false, kind: 'unreachable', why };
  }
  if (/^\s*<(!doctype\s+html|html[\s>])/i.test(got.text)) return { ok: false, kind: 'unreachable', why: 'a web page, not a runbook' };
  return checkBaseText(addressPath(url), got.text, derivedText, trusted);
}
