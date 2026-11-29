/** Starts the relay with the settings from the environment (see README.md). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RelayConfig, loadConfig } from './config';
import { Relay, createRelay } from './relay';

// First of all: SIGHUP ends a process without a listener. Signals arrive between events, so after
// the start below has run: `relay` is set by then, unless the start failed.
let relay: Relay | undefined;
// Re-reads the token files; env values are as at start. Windows has no SIGHUP to send: the listener
// is harmless there (Node emits SIGHUP there only when the console window closes).
process.on('SIGHUP', () => {
  // A throw here would end the relay: logged instead (review).
  try {
    const next = relay?.reload(() => loadConfig(process.env, { reload: true }));
    if (next) warn(next);
  } catch (e) {
    console.log(JSON.stringify({ t: new Date().toISOString(), event: 'reload-error', why: e instanceof Error ? e.message : String(e) }));
  }
});

const version = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version: string }).version;

/**
 * A connector line without source ranges takes its token from anywhere (threat-model review of
 * option B, M1): said at every start and reload, never the token.
 */
function warn(config: RelayConfig): void {
  for (const c of config.connectors ?? [])
    if (c.sources.length === 0)
      console.log(JSON.stringify({ t: new Date().toISOString(), event: 'warning', why: 'connector line without source ranges: its token works from any address', name: c.name }));
}

let config: RelayConfig;
try {
  config = loadConfig();
} catch (e) {
  console.error(`md-runbook relay: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}
warn(config);
relay = createRelay(config, version);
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
const stop = (): void => void relay?.close().then(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
