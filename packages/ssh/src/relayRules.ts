/**
 * The relay's pairing-mode rules every client shares (docs/design/relay-pairing.md), with no
 * Node module and no SSH library: the CLI and VS Code use them through relay.ts, the app (iOS,
 * Android, web) imports this file itself. Words for the user stay with each client: the app has
 * its own catalog (apps/mobile/src/i18n.ts).
 */

export const RELAY_PROTOCOL = 1;
export const RELAY_SUBPROTOCOL = 'mdrb-relay.v1';
export const PAIR_CAPABILITY = 'pair.v1';
/** A host's name at the relay (the relay checks the same). */
export const RELAY_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A connector's token (the relay's RELAY_CONNECTORS_FILE) starts with this; no client token does. */
export const CONNECTOR_TOKEN_PREFIX = 'mdrbc-';
/** The relay refuses shorter tokens of any kind (apps/relay). */
export const RELAY_TOKEN_MIN_LENGTH = 24;
/** The header of a 503 from /v1/connect, and the words it may hold. An older relay sends none. */
export const RELAY_REASON_HEADER = 'x-md-runbook-reason';
export const RELAY_REASONS = ['no-connector', 'busy', 'sshd', 'connector-gone', 'refused', 'stopping'] as const;
export type RelayReason = (typeof RELAY_REASONS)[number];

/** One fixed word from the reason header, or undefined: nothing else a relay sends is shown. */
export function relayReason(header: string | null | undefined): RelayReason | undefined {
  return RELAY_REASONS.find((r) => r === header?.trim());
}

/** What is wrong with a client token, without saying the token: see relayTokenIssue. */
export type RelayTokenIssue = 'empty' | 'connector' | 'space' | 'control' | 'non-ascii' | 'punctuation' | 'short';

/**
 * Why this can't be a client token, or undefined: empty, a connector's token (`mdrbc-`: the relay
 * would refuse it and count a failed check), a character a WebSocket subprotocol can't carry
 * (RFC 7230 token characters: a browser's `new WebSocket` throws on base64's `/` and `=`), or
 * shorter than the relay takes. The character itself is never named: it is part of a secret.
 */
export function relayTokenIssue(token: string): RelayTokenIssue | undefined {
  if (token === '') return 'empty';
  if (token.startsWith(CONNECTOR_TOKEN_PREFIX)) return 'connector';
  const bad = [...token].find((ch) => !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/.test(ch));
  if (bad === undefined) return token.length < RELAY_TOKEN_MIN_LENGTH ? 'short' : undefined;
  if (bad === ' ' || bad === '\t') return 'space';
  if (/[\x00-\x1f\x7f]/.test(bad)) return 'control';
  return bad.codePointAt(0)! > 0x7f ? 'non-ascii' : 'punctuation';
}
