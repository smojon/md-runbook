import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  SIGNATURE_NAMESPACE,
  buildManifest,
  formatManifest,
  parseManifest,
  readSignature,
  signedStatus,
  signedTextHash,
  withSignature,
} from '@md-runbook/core/signing';
import { t } from '../i18n';
import { recordSigners, recordStatus } from '@md-runbook/core/record';
import { parseRunbookLink } from '@md-runbook/core/runbookLink';
import { cosignRequestMessage } from '../share/report';
import { allowedSignersLine, generateKey } from '@md-runbook/ssh';
import type { KeyPair } from '@microsoft/dev-tunnels-ssh';
import { addRunbook, getRunbook, resetRunbooks, updateRunbookText } from '../runbooks/store';
import { resetSettings, setSignerName, signerName } from '../settings/store';
import { RunbookView } from '../screens/RunbookView';
import {
  SignTrust,
  checkSignInput,
  cosignCheck,
  cosignRunbook,
  cosignTrusted,
  planSigning,
  publishedRef,
  samePlan,
  signPlan,
  signRunbook,
  trustBlock,
  withSignedBlock,
} from '../signing/sign';
import { addSigners, loadTrustedSigners, parseAllowedSigners, resetTrustedSigners } from '../signing/trust';
import { cosignRefusedText } from '../signing/SignCard';

jest.mock('expo-router', () => ({
  Link: ({ children }: { children: unknown }) => children,
  Stack: { Screen: () => null },
  router: { push: jest.fn(), back: jest.fn() },
}));
jest.mock('../ssh/transport', () => ({ openTransport: jest.fn(), transportReady: async () => undefined }));
let mockKey: KeyPair | undefined;
jest.mock('../ssh/appKey', () => ({ appKey: async () => mockKey }));

const fence = (info: string, body: string): string => '```' + info + '\n' + body + '\n```\n\n';
const RUNBOOK = '# Restart\n\n' + fence('bash', 'systemctl restart api') + fence('bash', 'kubectl -n ${param:NS} get pods');

beforeAll(async () => {
  mockKey = await generateKey();
});
beforeEach(async () => {
  resetRunbooks();
  resetSettings();
  await AsyncStorage.clear();
  resetTrustedSigners();
  await loadTrustedSigners();
});

/** This app's key as signing sees it (trustBlock's ownKey). */
const own = async (key: KeyPair): Promise<SignTrust> => ({ ownKey: new Uint8Array((await key.getPublicKeyBytes())!), keys: [] });
/** `key` trusted for `name` (an allowed_signers line added by you). */
const trusting = async (key: KeyPair, name: string): Promise<SignTrust> => ({
  keys: parseAllowedSigners(await allowedSignersLine(key, name), SIGNATURE_NAMESPACE).signers,
});

describe('signing in the app (the logic)', () => {
  it('a first signing asks for a name and the missing patterns; the signature goes into the file', async () => {
    const plan = signPlan(RUNBOOK, 'restart-api.runbook.md');
    expect(plan).toEqual({ name: 'restart-api', version: 1, needs: [{ name: 'NS', kind: 'param' }] });
    const input = { name: 'ops/restart-api', scopes: 'prod', days: '', patterns: {} as Record<string, string> };
    expect(checkSignInput(plan, input)).toEqual(['pattern:NS']);
    expect(checkSignInput(plan, { ...input, name: 'bad name!', scopes: 'a/b', days: 'soon' })).toEqual([
      'name',
      'scopes',
      'days',
      'pattern:NS',
    ]);
    const r = await signRunbook(
      RUNBOOK,
      plan,
      { ...input, days: '30', patterns: { NS: '[a-z-]+' } },
      'me@example.net',
      mockKey!,
      new Date('2026-10-24T00:00:00Z'),
    );
    if (!r.ok) throw new Error(r.errors.join('; '));
    const block = readSignature(r.text)!;
    expect([block.signer, block.signed]).toEqual(['me@example.net', '2026-10-24']);
    const m = parseManifest(block.manifest);
    expect([m.name, m.version, m.scopes, m.patterns, m.expires, m.cells.length]).toEqual([
      'ops/restart-api',
      1,
      ['prod'],
      { NS: '[a-z-]+' },
      '2026-11-23',
      2,
    ]);
    expect(signedStatus(r.text)?.changed).toEqual([]);

    // Signing again keeps the name, scopes and patterns and counts the version up: the signature is this app's key's.
    const again = await planSigning(r.text, 'whatever.md', await own(mockKey!));
    expect([again.name, again.version, again.needs, again.kept]).toEqual(['ops/restart-api', 2, [], { by: undefined, tied: false }]);
    // Without checking it, the old block counts as one that doesn't check out.
    expect(signPlan(r.text, 'whatever.md')).toMatchObject({ name: 'whatever', version: 1, dropped: { why: 'unverified' } });
    const r2 = await signRunbook(r.text, again, { name: '', scopes: '', days: '', patterns: {} }, 'me@example.net', mockKey!);
    expect(r2.ok && parseManifest(readSignature(r2.text)!.manifest).version).toBe(2);
  });

  it('what the core refuses comes back as errors (a secret in a signed cell)', async () => {
    const text = '# S\n\n' + fence('bash', 'curl -H "${secret:TOKEN}" https://x');
    const r = await signRunbook(text, signPlan(text, 's.md'), { name: 's', scopes: '', days: '', patterns: {} }, 'me', mockKey!);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors.join('\n')).toMatch(/\$\{secret:TOKEN\} can't be signed/);
  });

  it('co-signing adds a signature to the manifest as it is; refused before signing and after a change', async () => {
    expect(cosignCheck(RUNBOOK)).toEqual({ why: 'unsigned' });
    const plan = signPlan(RUNBOOK, 'r.md');
    const signed = await signRunbook(RUNBOOK, plan, { name: 'r', scopes: '', days: '', patterns: { NS: '[a-z]+' } }, 'author', mockKey!);
    if (!signed.ok) throw new Error(signed.errors.join('; '));
    const reviewer = await generateKey();
    const trust = await trusting(mockKey!, 'author');
    const co = await cosignRunbook(signed.text, 'reviewer@example.net', reviewer, trust);
    if (!co.ok) throw new Error(co.errors.join('; '));
    const block = readSignature(co.text)!;
    expect(block.manifest).toBe(readSignature(signed.text)!.manifest);
    expect(block.cosigners?.map((c) => c.signer)).toEqual(['reviewer@example.net']);
    // Co-signing again replaces the reviewer's earlier signature.
    const twice = await cosignRunbook(co.text, 'reviewer@example.net', reviewer, trust);
    expect(twice.ok && readSignature(twice.text)!.cosigners?.length).toBe(1);
    expect(cosignCheck(signed.text.replace('restart api', 'stop api'))).toEqual({ why: 'changed' });
    // The reviewer saw another manifest (signed again since the card opened): refused, not signed unseen.
    expect(await cosignRunbook(co.text, 'reviewer@example.net', reviewer, trust, 'another manifest')).toEqual({
      ok: false,
      errors: ['other'],
    });
  });

  it("co-signing a runbook signed under earlier rules says why it can't (review, 2026-11-16)", async () => {
    // Signed before signing refused a front matter kube-context: with no kube-context= on the block.
    const body = '# Pods\n\n' + fence('bash', 'kubectl get pods');
    const text = '---\nkube-context: prod-eu\n---\n\n' + body;
    const built = buildManifest(body, { name: 'pods', version: 1, scopes: [], patterns: {} });
    if ('errors' in built) throw new Error(built.errors.join('; '));
    const old = withSignature(text, {
      signer: 'author',
      signed: '2026-10-22',
      manifest: formatManifest({ ...built.manifest, text: signedTextHash(text) }),
      signature: 'AAAA',
    });
    const check = cosignCheck(old);
    expect('why' in check && check.why).toBe('rules');
    expect('errors' in check && check.errors.join('\n')).toMatch(/front matter's kube-context: prod-eu is not checked by servers/);
    expect(await cosignRunbook(old, 'reviewer@example.net', await generateKey(), { keys: [] })).toEqual({ ok: false, errors: ['rules'] });
    expect(t.cosignRules('x')).toMatch(/^It can't be signed as it is now: x\. .*sign it again \(a new version\), then co-sign that\.$/);
  });

  it('the signature goes into the latest text (a run wrote its output meanwhile), never over changed blocks', async () => {
    const r = await signRunbook(
      RUNBOOK,
      signPlan(RUNBOOK, 'r.md'),
      { name: 'r', scopes: '', days: '', patterns: { NS: '[a-z]+' } },
      'me',
      mockKey!,
    );
    if (!r.ok) throw new Error(r.errors.join('; '));
    const output = '<!-- md-runbook:output start exit=0 -->\n```text\nok\n```\n<!-- md-runbook:output end -->\n';
    const withOutput = RUNBOOK.replace('systemctl restart api\n```\n', 'systemctl restart api\n```\n' + output);
    const merged = withSignedBlock(withOutput, r.block);
    expect(merged).toContain('<!-- md-runbook:output start exit=0 -->');
    expect(readSignature(merged!)?.manifest).toBe(r.block.manifest);
    expect(withSignedBlock(RUNBOOK.replace('restart api', 'stop api'), r.block)).toBeUndefined();
  });

  it('the form: days between 1 and 36500, a valid default name; plans compare by version and values', () => {
    const plan = signPlan(RUNBOOK, '--Über ops!.runbook.md');
    expect(plan.name).toBe('ber-ops-');
    expect(signPlan(RUNBOOK, undefined).name).toBe('runbook');
    const base = { name: 'r', scopes: '', patterns: { NS: 'x' } };
    for (const [days, ok] of [
      ['1', true],
      ['36500', true],
      ['0', false],
      ['36501', false],
      ['99999999999', false],
      ['1e3', false],
    ] as const)
      expect(checkSignInput(plan, { ...base, days }).includes('days')).toBe(!ok);
    expect(samePlan(plan, signPlan(RUNBOOK, '--Über ops!.runbook.md'))).toBe(true);
    expect(samePlan(plan, signPlan(RUNBOOK + fence('bash', 'echo ${input:WHO}'), '--Über ops!.runbook.md'))).toBe(false);
  });
});

describe('signing in the app (the screen)', () => {
  it('⋯ More → Sign Runbook: the card asks, the app key signs, the banner shows the signer', async () => {
    const r = addRunbook('restart-api.md', RUNBOOK);
    await render(<RunbookView id={r.id} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('more-actions'));
    });
    // Co-sign needs a signed runbook first.
    expect(screen.getByTestId('action-cosignRunbook').props.accessibilityState).toEqual({ disabled: true });
    await act(async () => {
      fireEvent.press(screen.getByTestId('action-signRunbook'));
    });
    await waitFor(() => expect(screen.getByTestId('sign-card')).toBeTruthy());
    expect(screen.getByTestId('sign-name').props.value).toBe('restart-api');
    // Nothing is signed until the pattern and the signer's name are given.
    await act(async () => {
      fireEvent.press(screen.getByTestId('sign-go'));
    });
    expect(readSignature(getRunbook(r.id)!.text)).toBeUndefined();
    await act(async () => {
      fireEvent.changeText(screen.getByTestId('sign-pattern:NS'), '[a-z-]+');
      fireEvent.changeText(screen.getByTestId('sign-signer'), 'me@example.net');
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('sign-go'));
    });
    await waitFor(() => expect(readSignature(getRunbook(r.id)!.text)?.signer).toBe('me@example.net'));
    expect(screen.queryByTestId('sign-card')).toBeNull();
    expect(signerName()).toBe('me@example.net');
    expect(screen.getByText(/restart-api version 1 is signed by me@example\.net \(2 blocks\)/)).toBeTruthy();

    // Co-sign: the card shows what is being signed; the signer's saved name is filled in.
    await act(async () => {
      setSignerName('reviewer@example.net');
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('more-actions'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('action-cosignRunbook'));
    });
    await waitFor(() => expect(screen.getByTestId('cosign-summary').props.children).toMatch(/reviewed these 2 blocks/));
    // The author signed in this app: the signature checks out by its own key.
    expect(screen.getByTestId('cosign-checked').props.children).toBe('Signature checked: me@example.net (this app’s key).');
    await act(async () => {
      fireEvent.press(screen.getByTestId('sign-go'));
    });
    await waitFor(() => expect(readSignature(getRunbook(r.id)!.text)?.cosigners?.[0]?.signer).toBe('reviewer@example.net'));
  });

  it('a name allowed_signers would read differently is refused; a runbook that changed meanwhile shows the card again', async () => {
    const r = addRunbook('r.md', RUNBOOK);
    await render(<RunbookView id={r.id} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('more-actions'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('action-signRunbook'));
    });
    await waitFor(() => expect(screen.getByTestId('sign-card')).toBeTruthy());
    await act(async () => {
      fireEvent.changeText(screen.getByTestId('sign-pattern:NS'), '[a-z]+');
      fireEvent.changeText(screen.getByTestId('sign-signer'), 'Stephane Mojon');
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('sign-go'));
    });
    expect(screen.getByText(/Letters, digits and @ \. _ \+ - only/)).toBeTruthy();
    expect(readSignature(getRunbook(r.id)!.text)).toBeUndefined();
    // A new value to pattern arrives while the card is open: the card asks for it instead of signing.
    await act(async () => {
      fireEvent.changeText(screen.getByTestId('sign-signer'), 'me@example.net');
      updateRunbookText(r.id, RUNBOOK + fence('bash', 'echo ${input:WHO}'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('sign-go'));
    });
    await waitFor(() => expect(screen.getByTestId('sign-error').props.children).toMatch(/changed since this card opened/));
    expect(screen.getByTestId('sign-pattern:WHO')).toBeTruthy();
    expect(readSignature(getRunbook(r.id)!.text)).toBeUndefined();
  });
});

/**
 * A team's signatures as `md-runbook sign` makes them: ssh-keygen (OpenSSH 9.7) with throwaway keys
 * (only their public halves are here), `ssh-keygen -Y sign -n md-runbook -f KEY manifest` (sha512):
 * alice@example.net's ssh-ed25519 key and bob@example.net's ecdsa-sha2-nistp256 key, each signing
 * TEAM_MANIFEST (ops/restart-api version 3, scope prod, NS=[a-z-]+) of TEAM_RB.
 */
const TEAM_RB = '# Restart API\n\n' + fence('bash', 'kubectl -n ${param:NS} rollout restart deploy/api');
const ALICE = 'alice@example.net namespaces="md-runbook" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKxCKXMrZw2g+AdWGjGw25bzMMQzHgOE6FV9VSsL37Hq';
const BOB =
  'bob@example.net namespaces="md-runbook" ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBFLHw8eIAvnDJo3SORME4CnCwMRIaYDtL8cvKx1j4u719gBaCXe0vYu7Q8Oy/YC1gWx0xrCvGsN5IWAfKdF8zjk=';
const ALICE_SIG =
  'U1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAgrEIpcytnDaD4B1YaMbDblvMwxDMeA4ToVX1VKwvfseoAAAAKbWQtcnVuYm9vawAAAAAAAAAGc2hhNTEyAAAAUwAAAAtzc2gtZWQyNTUxOQAAAEAlVum4JJ/op26+vdV5QZGTGo2KTazmba9a33Fn4AWxoiNdfHmL81PhuTaAMjAkr3Co+3DsxVx169Lh0L/Zqm8C';
const BOB_SIG =
  'U1NIU0lHAAAAAQAAAGgAAAATZWNkc2Etc2hhMi1uaXN0cDI1NgAAAAhuaXN0cDI1NgAAAEEEUsfDx4gC+cMmjdI5EwTgKcLAxEhpgO0vxy8rHWPi7vX2AFoJd7S9i7tDw7L9gLWBbHTGsK8aw3khYB8p0XzOOQAAAAptZC1ydW5ib29rAAAAAAAAAAZzaGE1MTIAAABjAAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAABIAAAAICw5UaaMVcVQ+sQIlO6xqM1E4IMwlP4Sf8gH0UHrvbGSAAAAIGKl9P6W9V6ZkWxXlKjSNrmctM3Yg+sjfhPKKqv6bllc';
/** alice's signature with its last byte changed: no key made it. */
const DAMAGED_SIG = ((b: Buffer) => {
  b[b.length - 1] = b[b.length - 1]! ^ 1;
  return b.toString('base64');
})(Buffer.from(ALICE_SIG, 'base64'));
/** bob's key as ssh-keygen -l showed it. */
const BOB_FINGERPRINT = 'SHA256:8N6pAF1xz8Y20RcnlJlBchTvUj2sq/5kjI76IYx/YmA';
const teamManifest = (meta: { scopes?: string[]; patterns?: Record<string, string> } = {}): string => {
  const built = buildManifest(TEAM_RB, { name: 'ops/restart-api', version: 3, scopes: ['prod'], patterns: { NS: '[a-z-]+' }, ...meta });
  if ('errors' in built) throw new Error(built.errors.join('; '));
  return formatManifest(built.manifest);
};
const teamSigned = (signature = ALICE_SIG, signer = 'alice@example.net', manifest = teamManifest()): string =>
  withSignature(TEAM_RB, { signer, signed: '2026-11-28', manifest, signature });
/** These allowed_signers lines trusted (added by you). */
const team = (...lines: string[]): SignTrust => ({ keys: parseAllowedSigners(lines.join('\n'), SIGNATURE_NAMESPACE).signers });

describe('signing again and co-signing build only on a trusted signature (as the command line since 0.37.0)', () => {
  it('ssh-keygen signatures (ssh-ed25519, ECDSA P-256, sha512) check out by the keys trusted for their names', async () => {
    expect(await trustBlock(teamSigned(), team(ALICE))).toMatchObject({ ok: true, by: 'alice@example.net', tied: false });
    expect(await trustBlock(teamSigned(BOB_SIG, 'bob@example.net'), team(BOB))).toMatchObject({ ok: true, by: 'bob@example.net' });
    // A co-signer's signature counts too.
    const both = withSignature(TEAM_RB, {
      ...readSignature(teamSigned())!,
      cosigners: [{ signer: 'bob@example.net', signed: '2026-11-28', signature: BOB_SIG }],
    });
    expect(await trustBlock(both, team(BOB))).toMatchObject({ ok: true, by: 'bob@example.net' });
    // No key trusted, the key trusted for another name only, another key under alice's name: not built on.
    expect(await trustBlock(teamSigned(), { keys: [] })).toEqual({ ok: false, why: 'unverified' });
    expect(await trustBlock(teamSigned(), team(ALICE.replace('alice@', 'carol@')))).toEqual({ ok: false, why: 'unverified' });
    expect(await trustBlock(teamSigned(BOB_SIG), team(ALICE, BOB))).toEqual({ ok: false, why: 'unverified' });
    // This device can't check signatures (no Web Crypto): not built on either.
    expect(await trustBlock(teamSigned(), { ...team(ALICE), subtle: undefined })).toEqual({ ok: false, why: 'cantCheck' });
    // No block; a block whose manifest can't be read.
    expect(await trustBlock(TEAM_RB, team(ALICE))).toBeUndefined();
    const damaged = teamSigned(ALICE_SIG, 'alice@example.net', 'not a manifest\n');
    expect(await trustBlock(damaged, team(ALICE))).toEqual({ ok: false, why: 'damaged' });
  });

  it("this app's own earlier signature is built on without trusting anyone", async () => {
    const plan = signPlan(TEAM_RB, 'r.md');
    const r = await signRunbook(TEAM_RB, plan, { name: 'ops/r', scopes: 'lab', days: '', patterns: { NS: 'x' } }, 'me', mockKey!);
    if (!r.ok) throw new Error(r.errors.join('; '));
    expect(await trustBlock(r.text, await own(mockKey!))).toMatchObject({ ok: true, by: undefined });
    // Another app's key: no.
    expect(await trustBlock(r.text, await own(await generateKey()))).toEqual({ ok: false, why: 'unverified' });
  });

  it('a manifest edited in the file (a looser pattern, another scope) no longer checks out: signed as new, co-signing refused', async () => {
    const text = teamSigned(ALICE_SIG, 'alice@example.net', teamManifest({ scopes: ['prod', 'eu'], patterns: { NS: '.*' } }));
    const trust = await trustBlock(text, team(ALICE));
    expect(trust).toEqual({ ok: false, why: 'unverified' });
    const plan = signPlan(text, 'restart-api.md', trust);
    expect(plan).toEqual({
      dropped: { ok: false, why: 'unverified' },
      name: 'restart-api',
      version: 1,
      needs: [{ name: 'NS', kind: 'param' }],
    });
    // A first signing: the name, scopes and pattern as given, none of the edited ones.
    const r = await signRunbook(
      text,
      plan,
      { name: 'ops/restart-api', scopes: 'prod', days: '', patterns: { NS: '[a-z-]+' } },
      'me',
      mockKey!,
    );
    if (!r.ok) throw new Error(r.errors.join('; '));
    expect([r.manifest.version, r.manifest.scopes, r.manifest.patterns]).toEqual([1, ['prod'], { NS: '[a-z-]+' }]);
    expect(await cosignRunbook(text, 'reviewer@example.net', mockKey!, team(ALICE))).toEqual({
      ok: false,
      errors: ['untrusted'],
      refused: { ok: false, why: 'unverified' },
    });
  });

  it("a block pasted from another runbook: a library copy refuses it (another name, an older version); elsewhere it's shown as kept, with Sign as new", async () => {
    const lib = (path: string, seen?: number): SignTrust => ({ ...team(ALICE), library: { path, seen: () => seen } });
    expect(await trustBlock(teamSigned(), lib('ops/restart-api.md'))).toMatchObject({ ok: true, tied: true });
    const pasted = withSignature('# Restore\n\n' + fence('bash', 'pg_restore -d ${param:NS}'), readSignature(teamSigned())!);
    expect(await trustBlock(pasted, lib('db/restore.md'))).toEqual({
      ok: false,
      why: 'otherName',
      name: 'ops/restart-api',
      path: 'db/restore.md',
    });
    // This runbook's own block from before the library's version 5 (a pattern tightened since).
    expect(await trustBlock(teamSigned(), lib('ops/restart-api.md', 5))).toEqual({ ok: false, why: 'older', version: 3, seen: 5 });
    // Not a library copy: nothing ties the block to the file.
    const plan = signPlan(pasted, 'restore.md', await trustBlock(pasted, team(ALICE)));
    expect(plan).toMatchObject({ name: 'ops/restart-api', version: 4, kept: { by: 'alice@example.net', tied: false } });
    const asNew = signPlan(pasted, 'restore.md', await trustBlock(pasted, team(ALICE)), true);
    expect(asNew).toEqual({ asNew: true, name: 'restore', version: 1, needs: [{ name: 'NS', kind: 'param' }] });
    expect(samePlan(plan, asNew)).toBe(false);
    // Sign as new on a block not built on keeps why (the plan stays the same when checked again).
    const untrusted = await trustBlock(pasted, { keys: [] });
    expect(signPlan(pasted, 'restore.md', untrusted, true)).toMatchObject({ asNew: true, dropped: { why: 'unverified' } });
    expect(samePlan(signPlan(pasted, 'restore.md', untrusted, true), signPlan(pasted, 'restore.md', untrusted, true))).toBe(true);
  });

  it('a library copy: a name that is only the end of its path is tied only by the library’s copy, its own name or a name seen there (review, 2026-11-28)', async () => {
    const at = (path: string, more: { seen?: number; published?: { name: string; version: number } } = {}): SignTrust => ({
      ...team(ALICE),
      library: { path, seen: () => more.seen, ...(more.published ? { published: more.published } : {}) },
    });
    // ops/restart-api's genuine block pasted into staging/ops/restart-api.md: it fits the path, but nothing ties it.
    expect(await trustBlock(teamSigned(), at('staging/ops/restart-api.md'))).toMatchObject({ ok: true, tied: false });
    expect(signPlan(TEAM_RB, 'restart-api.md', await trustBlock(teamSigned(), at('staging/ops/restart-api.md')))).toMatchObject({
      kept: { tied: false },
    });
    // The library's copy there (checked out) is the reference: its name, and not older than it.
    expect(
      await trustBlock(teamSigned(), at('staging/ops/restart-api.md', { published: { name: 'staging/ops/restart-api', version: 1 } })),
    ).toEqual({
      ok: false,
      why: 'otherName',
      name: 'ops/restart-api',
      path: 'staging/ops/restart-api.md',
    });
    // An older block of this runbook, though this app never saw the newer one: the library's copy says so.
    expect(
      await trustBlock(teamSigned(), at('staging/ops/restart-api.md', { published: { name: 'ops/restart-api', version: 4 } })),
    ).toEqual({
      ok: false,
      why: 'older',
      version: 3,
      seen: 4,
    });
    // The library's copy only refuses: the same name and version there don't tie the block by themselves.
    expect(
      await trustBlock(teamSigned(), at('staging/ops/restart-api.md', { published: { name: 'ops/restart-api', version: 3 } })),
    ).toMatchObject({
      ok: true,
      tied: false,
    });
    // Without the library's copy: a name seen at this path ties it; the path's own name ties it.
    expect(await trustBlock(teamSigned(), at('staging/ops/restart-api.md', { seen: 2 }))).toMatchObject({ ok: true, tied: true });
    expect(await trustBlock(teamSigned(), at('ops/restart-api.md'))).toMatchObject({ ok: true, tied: true });
    // The reference itself: the library copy's name and version when its signature checks out.
    expect(await publishedRef(teamSigned(), team(ALICE))).toEqual({ name: 'ops/restart-api', version: 3 });
    expect(await publishedRef(teamSigned(), { keys: [] })).toBeUndefined();
    // A library writer without a key: ops/restart-api's genuine block pasted into
    // staging/ops/restart-api.md, its cells changed. No reference, and the copy is untied.
    const edited = withSignature(
      '# Restart API\n\n' + fence('bash', 'kubectl -n ${param:NS} delete deploy/api'),
      readSignature(teamSigned())!,
    );
    expect(await publishedRef(edited, team(ALICE))).toBeUndefined();
    const ref = await publishedRef(edited, team(ALICE));
    expect(await trustBlock(edited, at('staging/ops/restart-api.md', ref ? { published: ref } : {}))).toMatchObject({
      ok: true,
      tied: false,
    });
  });

  it('a trusted signer this device can\'t check is "can\'t check", not "not trusted"', async () => {
    const real = globalThis.crypto.subtle;
    const failing = (error: Error): SubtleCrypto =>
      ({
        digest: (a: AlgorithmIdentifier, d: BufferSource) => real.digest(a, d),
        importKey: async () => {
          throw error;
        },
        verify: real.verify.bind(real),
      }) as unknown as SubtleCrypto;
    const named = (name: string): Error => Object.assign(new Error(name), { name });
    // A key type it lacks (NotSupportedError): can't check.
    expect(await trustBlock(teamSigned(), { ...team(ALICE), subtle: failing(named('NotSupportedError')) })).toEqual({
      ok: false,
      why: 'cantCheck',
    });
    // Its Web Crypto failing on a key type it has (a plain native error, OperationError: a point off
    // the curve, r or s out of range) with alice's trusted key: invalid, not "can't check".
    for (const e of [new Error('native failure'), named('OperationError')])
      expect(await trustBlock(teamSigned(), { ...team(ALICE), subtle: failing(e) })).toEqual({ ok: false, why: 'unverified' });
    // Key data it refuses (DataError) is the signature's: not trusted.
    expect(await trustBlock(teamSigned(), { ...team(ALICE), subtle: failing(named('DataError')) })).toEqual({
      ok: false,
      why: 'unverified',
    });
    expect(cosignRefusedText({ ok: false, why: 'cantCheck' })).toBe('Can’t co-sign: this device can’t check its signature.');
  });

  it('co-signing keeps a sound co-signature by a key not trusted here, and leaves out a bad one', async () => {
    // carol: bob's genuine signature (its own key checks it), bob not trusted here; carol2: alice's, damaged.
    const text = withSignature(TEAM_RB, {
      ...readSignature(teamSigned())!,
      cosigners: [
        { signer: 'carol@example.net', signed: '2026-11-28', signature: BOB_SIG },
        { signer: 'carol2@example.net', signed: '2026-11-28', signature: DAMAGED_SIG },
      ],
    });
    const c = await cosignTrusted(text, team(ALICE));
    expect('signatures' in c && c.signatures.map((x) => [x.signer, x.verified, x.sound])).toEqual([
      ['alice@example.net', true, true],
      ['carol@example.net', false, true],
      ['carol2@example.net', false, false],
    ]);
    expect('signatures' in c && c.signatures[1]!.fingerprint).toBe(BOB_FINGERPRINT);
    const co = await cosignRunbook(text, 'bob@example.net', mockKey!, team(ALICE));
    if (!co.ok) throw new Error(co.errors.join('; '));
    const block = readSignature(co.text)!;
    expect([block.signer, ...(block.cosigners ?? []).map((x) => x.signer)]).toEqual([
      'alice@example.net',
      'carol@example.net',
      'bob@example.net',
    ]);
    expect(block.cosigners?.[0]?.signature).toBe(BOB_SIG);
    // A co-signature this device can't check is kept too.
    const failing = {
      digest: (a: AlgorithmIdentifier, d: BufferSource) => globalThis.crypto.subtle.digest(a, d),
      importKey: async (...args: unknown[]) => {
        if ((args[2] as { name: string }).name === 'ECDSA') throw Object.assign(new Error('no'), { name: 'NotSupportedError' });
        return (globalThis.crypto.subtle.importKey as (...a: unknown[]) => Promise<CryptoKey>)(...args);
      },
      verify: globalThis.crypto.subtle.verify.bind(globalThis.crypto.subtle),
    } as unknown as SubtleCrypto;
    const d = await cosignTrusted(text, { ...team(ALICE), subtle: failing });
    expect('signatures' in d && d.signatures.map((x) => [x.signer, x.sound])).toEqual([
      ['alice@example.net', true],
      ['carol@example.net', true],
      ['carol2@example.net', false],
    ]);
    // Under a name a key is trusted for, only that key counts: bob's genuine signature as "alice" is
    // bad (dropped), and so is one that key's type fails on (no "sound" from can't check).
    const asAlice = withSignature(TEAM_RB, {
      ...readSignature(teamSigned())!,
      cosigners: [{ signer: 'alice@example.net', signed: '2026-11-28', signature: BOB_SIG }],
    });
    const e = await cosignTrusted(asAlice, team(ALICE));
    expect('signatures' in e && e.signatures.map((x) => [x.signer, x.verified, x.sound])).toEqual([
      ['alice@example.net', true, true],
      ['alice@example.net', false, false],
    ]);
    // A name trusted only through a pattern (*@example.net: alice's key): a teammate's own genuine
    // signature under it is kept, not checked; a damaged one is still bad.
    const viaPattern = withSignature(TEAM_RB, {
      ...readSignature(teamSigned())!,
      cosigners: [
        { signer: 'carol@example.net', signed: '2026-11-28', signature: BOB_SIG },
        { signer: 'carol2@example.net', signed: '2026-11-28', signature: DAMAGED_SIG },
      ],
    });
    const pattern = team(ALICE.replace('alice@example.net', '*@example.net'));
    const h = await cosignTrusted(viaPattern, pattern);
    expect('signatures' in h && h.signatures.map((x) => [x.signer, x.verified, x.sound])).toEqual([
      ['alice@example.net', true, true],
      ['carol@example.net', false, true],
      ['carol2@example.net', false, false],
    ]);
    const kept = await cosignRunbook(viaPattern, 'bob@example.net', mockKey!, pattern);
    expect(kept.ok && readSignature(kept.text)!.cosigners?.map((x) => x.signer)).toEqual(['carol@example.net', 'bob@example.net']);
    const bobTrusted = withSignature(TEAM_RB, {
      ...readSignature(teamSigned())!,
      cosigners: [{ signer: 'bob@example.net', signed: '2026-11-28', signature: BOB_SIG }],
    });
    const f = await cosignTrusted(bobTrusted, { ...team(ALICE, BOB), subtle: failing });
    expect('signatures' in f && f.signatures.map((x) => [x.signer, x.cantCheck, x.sound])).toEqual([
      ['alice@example.net', false, true],
      ['bob@example.net', true, false],
    ]);
    const brokenEc = {
      ...failing,
      importKey: async (...args: unknown[]) => {
        if ((args[2] as { name: string }).name === 'ECDSA') throw new Error('point not on curve');
        return (globalThis.crypto.subtle.importKey as (...a: unknown[]) => Promise<CryptoKey>)(...args);
      },
    } as unknown as SubtleCrypto;
    const g = await cosignTrusted(bobTrusted, { ...team(ALICE, BOB), subtle: brokenEc });
    expect('signatures' in g && g.signatures.map((x) => [x.signer, x.cantCheck, x.sound])).toEqual([
      ['alice@example.net', false, true],
      ['bob@example.net', false, false],
    ]);
  });

  it('co-signing: refused unless a signature checks out; added to a trusted signer’s', async () => {
    expect(await cosignTrusted(teamSigned(), { keys: [] })).toEqual({ why: 'untrusted', refused: { ok: false, why: 'unverified' } });
    expect(await cosignTrusted(teamSigned(), team(ALICE))).toMatchObject({ by: 'alice@example.net' });
    const co = await cosignRunbook(teamSigned(), 'reviewer@example.net', mockKey!, team(ALICE));
    if (!co.ok) throw new Error(co.errors.join('; '));
    const block = readSignature(co.text)!;
    expect([block.signature, block.manifest, block.cosigners?.map((c) => c.signer)]).toEqual([
      ALICE_SIG,
      teamManifest(),
      ['reviewer@example.net'],
    ]);
    // The co-signature checks out too (here by the reviewer's key alone).
    expect(await trustBlock(co.text, team(await allowedSignersLine(mockKey!, 'reviewer@example.net')))).toMatchObject({
      ok: true,
      by: 'reviewer@example.net',
    });
  });
});

describe('signing again and co-signing in the app (the screen)', () => {
  const open = async (action: string) => {
    await act(async () => {
      fireEvent.press(screen.getByTestId('more-actions'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId(action));
    });
  };

  it('Sign Runbook shows the scopes and patterns kept from a trusted signature, and Sign as new asks again', async () => {
    addSigners(ALICE);
    const r = addRunbook('restart-api.md', teamSigned());
    await render(<RunbookView id={r.id} />);
    await open('action-signRunbook');
    await waitFor(() => expect(screen.getByTestId('sign-kept')).toBeTruthy());
    expect(screen.getByText('Kept from the signature by alice@example.net:')).toBeTruthy();
    expect(screen.getByTestId('sign-kept-scopes').props.children).toBe('Scopes: prod');
    expect(screen.getByTestId('sign-kept-pattern-NS').props.children).toBe('NS: [a-z-]+');
    expect(screen.getByTestId('sign-kept-untied')).toBeTruthy();
    expect(screen.queryByTestId('sign-name')).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByTestId('sign-as-new'));
    });
    await waitFor(() => expect(screen.getByTestId('sign-name').props.value).toBe('restart-api'));
    expect(screen.queryByTestId('sign-kept')).toBeNull();
    expect(screen.getByTestId('sign-as-new-hint').props.children).toMatch(/The version starts at 1/);
    expect(screen.getByTestId('sign-pattern:NS')).toBeTruthy();
    await act(async () => {
      fireEvent.changeText(screen.getByTestId('sign-pattern:NS'), '[a-z]+');
      fireEvent.changeText(screen.getByTestId('sign-signer'), 'me@example.net');
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('sign-go'));
    });
    await waitFor(() => expect(readSignature(getRunbook(r.id)!.text)?.signer).toBe('me@example.net'));
    const m = parseManifest(readSignature(getRunbook(r.id)!.text)!.manifest);
    expect([m.name, m.version, m.scopes, m.patterns]).toEqual(['restart-api', 1, [], { NS: '[a-z]+' }]);
  });

  it("an old signature nobody trusted: Sign Runbook says why and asks as a first signing; Co-sign says why it can't", async () => {
    const r = addRunbook('restart-api.md', teamSigned());
    await render(<RunbookView id={r.id} />);
    await open('action-signRunbook');
    await waitFor(() => expect(screen.getByTestId('sign-dropped')).toBeTruthy());
    expect(screen.getByText('The old signature isn’t used: it isn’t by this app’s key or a signer you trust.')).toBeTruthy();
    expect(screen.getByText(/^Signed on another device, or by a teammate\? Add that key/)).toBeTruthy();
    expect(screen.getByTestId('sign-name').props.value).toBe('restart-api');
    expect(screen.getByTestId('sign-pattern:NS')).toBeTruthy();
    expect(screen.queryByTestId('sign-kept')).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByTestId('sign-cancel'));
    });
    await open('action-cosignRunbook');
    await waitFor(() =>
      expect(screen.getByTestId('run-notice').props.children).toBe(
        'Can’t co-sign: it isn’t by this app’s key or a signer you trust. Signed on another device, or by a teammate? Add that key under Hosts & settings → Trusted signers.',
      ),
    );
    expect(screen.queryByTestId('sign-card')).toBeNull();
  });

  it('Co-sign shows whose signature checked out and the scopes and patterns co-signed', async () => {
    addSigners(ALICE);
    setSignerName('reviewer@example.net');
    const r = addRunbook('restart-api.md', teamSigned());
    await render(<RunbookView id={r.id} />);
    await open('action-cosignRunbook');
    await waitFor(() => expect(screen.getByTestId('cosign-checked').props.children).toBe('Signature checked: alice@example.net.'));
    expect(screen.getByTestId('cosign-scopes').props.children).toBe('Scopes: prod');
    expect(screen.getByTestId('cosign-pattern-NS').props.children).toBe('NS: [a-z-]+');
    await act(async () => {
      fireEvent.press(screen.getByTestId('sign-go'));
    });
    await waitFor(() => expect(readSignature(getRunbook(r.id)!.text)?.cosigners?.[0]?.signer).toBe('reviewer@example.net'));
  });
});

describe('the co-sign card names only the signatures that checked out', () => {
  it('shows each block being co-signed in full: a line below the first ones can’t be hidden (threat model, 0.38.0)', async () => {
    const code = Array.from({ length: 10 }, (_, i) => `echo step ${i + 1}`).join('\n');
    const text = '# Ten\n\n' + fence('bash', code);
    const signed = await signRunbook(text, signPlan(text, 'ten.md'), { name: 'ten', scopes: '', days: '', patterns: {} }, 'me', mockKey!);
    if (!signed.ok) throw new Error(signed.errors.join('; '));
    setSignerName('reviewer@example.net');
    const r = addRunbook('ten.md', signed.text);
    await render(<RunbookView id={r.id} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('more-actions'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('action-cosignRunbook'));
    });
    await waitFor(() => expect(screen.getByTestId('cosign-block-1')).toBeTruthy());
    const block = screen.getByTestId('cosign-block-1');
    expect(block.props.children).toBe(code);
    expect(block.props.numberOfLines).toBeUndefined();
  });

  it('a key trusted for a pattern of names shows its fingerprint; one not checked here is kept and named with its key; a bad one is left out', async () => {
    // alice's key for a pattern of names (alice*@example.net); carol (no key trusted for her) carries bob's genuine signature, carol2 a damaged one.
    addSigners(ALICE.replace('alice@example.net', 'alice*@example.net'));
    setSignerName('reviewer@example.net');
    const text = withSignature(TEAM_RB, {
      ...readSignature(teamSigned())!,
      cosigners: [
        { signer: 'carol@example.net', signed: '2026-11-28', signature: BOB_SIG },
        { signer: 'carol2@example.net', signed: '2026-11-28', signature: DAMAGED_SIG },
      ],
    });
    const r = addRunbook('restart-api.md', text);
    await render(<RunbookView id={r.id} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('more-actions'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('action-cosignRunbook'));
    });
    // The fingerprint as ssh-keygen showed it for alice's key.
    await waitFor(() =>
      expect(screen.getByTestId('cosign-checked').props.children).toBe(
        'Signature checked: alice@example.net (key SHA256:0VGdJLzqkJ6Zymq/DoYzPV+2DJzhAPRk7DWY0ili8FM).',
      ),
    );
    expect(screen.getByTestId('cosign-wildcard')).toBeTruthy();
    expect(screen.getByTestId('cosign-unchecked').props.children).toBe(`Not checked here: carol@example.net (key ${BOB_FINGERPRINT}).`);
    expect(screen.getByTestId('cosign-bad').props.children).toBe('Not valid: carol2@example.net. Left out when you co-sign.');
    await act(async () => {
      fireEvent.press(screen.getByTestId('sign-go'));
    });
    await waitFor(() =>
      expect(readSignature(getRunbook(r.id)!.text)?.cosigners?.map((c) => c.signer)).toEqual(['carol@example.net', 'reviewer@example.net']),
    );
  });
});

describe('Sign Run Record in the app', () => {
  const sign = async (id: string) => {
    await act(async () => {
      fireEvent.press(screen.getByTestId('more-actions'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('action-signRecord'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('record-sign'));
    });
    await waitFor(() => expect(recordStatus(getRunbook(id)!.text)).toBeDefined());
  };

  it('signs the record with the app key, co-signs it as it is, and a change shows', async () => {
    const r = addRunbook('incident.md', '---\nincident: INC-1\n---\n\n# Failover\n');
    setSignerName('ana@example.net');
    await render(<RunbookView id={r.id} />);
    expect(screen.queryByTestId('record-card')).toBeNull();
    await sign(r.id);
    const first = recordStatus(getRunbook(r.id)!.text)!;
    expect(first.unchanged).toBe(true);
    expect(recordSigners(first.block)).toEqual(['ana@example.net']);
    expect(first.block.signature).toMatch(/^U1NIU0lH/);

    setSignerName('lead@example.net');
    await act(async () => {
      fireEvent.press(screen.getByTestId('more-actions'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('action-signRecord'));
    });
    expect(screen.getByTestId('record-status').props.children).toMatch(/^Signed by ana@example.net/);
    await act(async () => {
      fireEvent.press(screen.getByTestId('record-sign'));
    });
    await waitFor(() =>
      expect(recordSigners(recordStatus(getRunbook(r.id)!.text)!.block)).toEqual(['ana@example.net', 'lead@example.net']),
    );

    await act(async () => {
      updateRunbookText(r.id, getRunbook(r.id)!.text.replace('# Failover', '# Failover (edited)'));
    });
    expect(recordStatus(getRunbook(r.id)!.text)!.unchanged).toBe(false);
  });

  it('asks for a name for signatures first', async () => {
    const r = addRunbook('incident.md', '# Failover\n');
    await render(<RunbookView id={r.id} />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('more-actions'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('action-signRecord'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('record-sign'));
    });
    expect(screen.getByTestId('run-notice').props.children).toMatch(/Set your name for signatures/);
    expect(recordStatus(getRunbook(r.id)!.text)).toBeUndefined();
  });
});

describe('Request Co-signature', () => {
  it('a message whose link opens the signed runbook (without outputs) on Co-sign Runbook', async () => {
    const plan = signPlan(RUNBOOK, 'restart.md');
    const r = await signRunbook(
      RUNBOOK,
      plan,
      { name: 'ops/restart', scopes: '', days: '', patterns: { NS: '[a-z-]+' } },
      'ana@example.net',
      mockKey!,
    );
    if (!r.ok) throw new Error(r.errors.join('; '));
    const message = cosignRequestMessage(addRunbook('restart.md', r.text));
    expect(message).toMatch(/^Please co-sign ops\/restart version 1 \(signed by ana@example.net\): /);
    const link = parseRunbookLink(message.trim().split('\n').pop()!);
    expect(link.ok).toBe(true);
    if (!link.ok) return;
    expect(link.link.action).toBe('cosign');
    expect(readSignature(link.link.text!)!.signer).toBe('ana@example.net');
  });
});
