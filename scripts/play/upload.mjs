// Uploads the app's .aab to a Google Play track (release.yml). Node built-ins only.
//
//   PLAY_ACCESS_TOKEN=... node scripts/play/upload.mjs app.aab --version 0.41.0 [--track internal] [--status draft]
//
// The token is a short-lived one from GitHub's keyless login to Google. Everything happens in one
// Play "edit": on any error it is deleted, so nothing reaches Google Play.
// --status: draft (someone releases it in Play Console; the only one Google takes until the app
// has been published once) or completed (the track's testers get it at once).
// Production is refused here: a person publishes it, in Play Console.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const PACKAGE = 'dev.mdrunbook.app';
const HOST = 'https://androidpublisher.googleapis.com';

/** As app.config.js (androidVersionCode): the .aab must hold this one. */
export function versionCodeOf(version) {
  const m = /^(0|[1-9][0-9]{0,2})[.](0|[1-9][0-9]{0,2})[.](0|[1-9][0-9]{0,2})$/.exec(version ?? '');
  const code = m ? Number(m[1]) * 1_000_000 + Number(m[2]) * 1000 + Number(m[3]) : 0;
  if (code < 1) throw new Error(`--version must be like 0.41.0, got ${JSON.stringify(version)}`);
  return code;
}

export async function upload({ token, bytes, version, track = 'internal', status = 'draft', fetchImpl = fetch, log = console.log }) {
  const code = versionCodeOf(version);
  if (!['internal', 'alpha', 'beta'].includes(track)) throw new Error(`--track must be internal, alpha or beta, got ${track}`);
  if (!['draft', 'completed'].includes(status)) throw new Error(`--status must be draft or completed, got ${status}`);
  if (!token) throw new Error('PLAY_ACCESS_TOKEN is not set');
  const call = async (method, url, what, body, type = 'application/json') => {
    const res = await fetchImpl(url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': type }, body });
    const text = await res.text();
    if (!res.ok) throw new Error(`Google Play, ${what}: ${res.status} ${text}`);
    return text ? JSON.parse(text) : {};
  };
  const app = `androidpublisher/v3/applications/${PACKAGE}/edits`;
  const edit = await call('POST', `${HOST}/${app}`, 'start', '{}');
  const base = `${HOST}/${app}/${edit.id}`;
  try {
    const bundle = await call(
      'POST',
      `${HOST}/upload/${app}/${edit.id}/bundles?uploadType=media`,
      'upload',
      bytes,
      'application/octet-stream',
    );
    if (bundle.versionCode !== code) throw new Error(`the .aab has version code ${bundle.versionCode}, ${version} needs ${code}`);
    await call(
      'PUT',
      `${base}/tracks/${track}`,
      `track ${track}`,
      JSON.stringify({ track, releases: [{ name: version, versionCodes: [String(code)], status }] }),
    );
    // Never cancel a review that is running (Google's own default would).
    await call('POST', `${base}:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW`, 'commit');
  } catch (e) {
    await call('DELETE', base, 'undo').catch(() => undefined);
    throw e;
  }
  log(`Google Play: ${version} (${code}) is on the ${track} track, ${status}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { version: { type: 'string' }, track: { type: 'string' }, status: { type: 'string' } },
  });
  try {
    await upload({ ...values, token: process.env.PLAY_ACCESS_TOKEN, bytes: fs.readFileSync(positionals[0]) });
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exitCode = 1;
  }
}
