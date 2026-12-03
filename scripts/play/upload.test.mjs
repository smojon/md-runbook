import assert from 'node:assert/strict';
import { test } from 'node:test';
import { upload, versionCodeOf } from './upload.mjs';

/** A pretend Google Play: records each call, answers the upload with `code`, fails where `failAt` matches. */
function play({ code = 41000, failAt } = {}) {
  const calls = [];
  const fetchImpl = async (url, { method, body }) => {
    const path = url.replace('https://androidpublisher.googleapis.com/', '').replace('androidpublisher/v3/applications/dev.mdrunbook.app/', '');
    calls.push(`${method} ${path}`);
    const failed = failAt?.test(calls.at(-1));
    const answer = path.includes('bundles') ? { versionCode: code } : { id: 'E1' };
    if (method === 'PUT') calls.push(JSON.parse(body).releases[0]);
    return { ok: !failed, status: failed ? 403 : 200, text: async () => (failed ? 'no' : JSON.stringify(answer)) };
  };
  return { calls, fetchImpl };
}
const args = { token: 't', bytes: Buffer.from('x'), version: '0.41.0', log: () => undefined };

test('uploads, puts it on the track and commits, without cancelling a review', async () => {
  const p = play();
  await upload({ ...args, fetchImpl: p.fetchImpl });
  assert.deepEqual(p.calls, [
    'POST edits',
    'POST upload/edits/E1/bundles?uploadType=media',
    'PUT edits/E1/tracks/internal',
    { name: '0.41.0', versionCodes: ['41000'], status: 'draft' },
    'POST edits/E1:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW',
  ]);
});

test('undoes everything when a step fails or the .aab is another version', async () => {
  for (const p of [play({ failAt: /bundles/ }), play({ failAt: /PUT/ }), play({ failAt: /commit/ }), play({ code: 1 })]) {
    await assert.rejects(upload({ ...args, fetchImpl: p.fetchImpl }));
    assert.equal(p.calls.at(-1), 'DELETE edits/E1');
  }
  const wrong = play({ code: 1 });
  await assert.rejects(upload({ ...args, fetchImpl: wrong.fetchImpl }), /version code 1/);
  assert.ok(!wrong.calls.some((c) => String(c).includes('commit')));
});

test('refuses production, an unknown status, no token and a bad version before any call', async () => {
  for (const bad of [{ track: 'production' }, { status: 'inProgress' }, { token: '' }, { version: 'v0.41.0' }]) {
    const p = play();
    await assert.rejects(upload({ ...args, ...bad, fetchImpl: p.fetchImpl }));
    assert.deepEqual(p.calls, []);
  }
});

test('the version code goes up with each version', () => {
  const codes = ['0.41.0', '0.41.1', '0.42.0', '1.0.0', '1.0.1', '999.999.999'].map(versionCodeOf);
  assert.deepEqual(codes, [...codes].sort((a, b) => a - b));
  assert.ok(codes.at(-1) <= 2_100_000_000);
  for (const bad of ['0.41', '0.0.0', '01.2.3', '0.1000.0', '0x41x0', '', undefined]) assert.throws(() => versionCodeOf(bad));
});
