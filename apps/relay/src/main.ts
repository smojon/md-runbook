/** Starts the relay with the settings from the environment (see README.md). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config';
import { createRelay } from './relay';

const version = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version: string }).version;

let config;
try {
  config = loadConfig();
} catch (e) {
  console.error(`md-runbook relay: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}
// A connector line without source ranges takes its token from anywhere (threat-model review of
// option B, M1): said at every start, never the token.
for (const c of config.connectors ?? [])
  if (c.sources.length === 0)
    console.log(JSON.stringify({ t: new Date().toISOString(), event: 'warning', why: 'connector line without source ranges: its token works from any address', name: c.name }));
const relay = createRelay(config, version);
relay.server.listen(config.port, config.host, () => {
  console.log(
    JSON.stringify({
      t: new Date().toISOString(),
      event: 'listening',
      version,
      address: `${config.host}:${config.port}`,
      targets: config.targets.join(','),
      // Pairing mode: the names connectors may register (never their tokens).
      connectors: [...new Set((config.connectors ?? []).map((c) => c.name))].join(','),
      origins: config.origins.join(',') || '*',
    }),
  );
});
const stop = (): void => void relay.close().then(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
