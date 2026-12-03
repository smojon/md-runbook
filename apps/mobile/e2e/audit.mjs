// npm audit of the runtime dependencies as a CI gate: fails on any high or critical advisory
// except the reviewed ones below (no fixed version we can take yet; review again when there
// is). Also fails when a reviewed advisory is gone, so the list doesn't go stale, and when npm gave
// no report (no network), so nothing passes unchecked.
//
//   node e2e/audit.mjs
import { execFileSync } from 'node:child_process';

// (GHSA-fc5q-39xc-vjpf, picomatch, was here until GitHub withdrew it on 2026-11-18.)
const REVIEWED = {
  // cross-spawn < 7.1.0: command injection on Windows, through batch files. Only the build and test
  // tools use it (Expo CLI, Metro, jest), the app doesn't have it. The fix (2026-11-28) is taken
  // once it is 7 days old: update cross-spawn and remove this on 2026-12-06.
  'GHSA-ghv9-86vm-4v8m': 'cross-spawn',
};

let out;
try {
  out = execFileSync('npm', ['audit', '--omit=dev', '--json'], { encoding: 'utf8', shell: process.platform === 'win32' });
} catch (e) {
  out = e.stdout; // npm audit exits 1 when it finds anything
}
let report;
try {
  report = JSON.parse(out);
} catch {
  // no JSON: refused below
}
// Without the registry, npm audit exits 1 too, with another JSON: no finding there means nothing.
if (!report?.vulnerabilities || report.error || !(report.metadata?.dependencies?.total > 0)) {
  console.error(`npm audit gave no report, nothing was checked: ${report?.message ?? report?.error?.summary ?? 'no JSON from npm'}`);
  process.exit(1);
}
const seen = new Set();
const unexpected = [];
for (const [name, v] of Object.entries(report.vulnerabilities)) {
  for (const via of v.via) {
    if (typeof via !== 'object' || !['high', 'critical'].includes(via.severity)) continue;
    const id = via.url.split('/').pop();
    seen.add(id);
    if (!(id in REVIEWED)) unexpected.push(`${name}: ${via.severity} ${id} ${via.title}`);
  }
}
const stale = Object.keys(REVIEWED).filter((id) => !seen.has(id));
for (const line of unexpected) console.error(`new advisory: ${line}`);
for (const id of stale) console.error(`reviewed advisory ${id} no longer applies: remove it from e2e/audit.mjs`);
if (unexpected.length || stale.length) process.exit(1);
console.log(`audit: no new high or critical advisories (${seen.size} reviewed)`);
