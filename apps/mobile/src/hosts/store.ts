/**
 * The hosts the app can run cells on: name, address, user and, once the user trusted it, the
 * server's host key. A host may go through a relay (an ops host that only dials out): then its
 * name at the relay is what connects; hostname and port still name the host key's pin. Kept in storage/kv (no secrets here: the app's key is in storage/secure) and
 * loaded once at start; screens read it with useHosts().
 */
import { RELAY_NAME } from '@md-runbook/ssh/relayRules';
import { useSyncExternalStore } from 'react';
import { getJson, setJson } from '../storage/kv';

export interface Host {
  id: string;
  name: string;
  hostname: string;
  port: number;
  username: string;
  /** A customer, a site, a team: hosts are listed and run on by group (empty: none). */
  group?: string;
  /** `type base64` of the host key the user trusted (see hostKeyId); absent until the first run. */
  hostKey?: string;
  /** What the server runs, learnt on the first connection: sh/bash (Linux, macOS) or Windows PowerShell. */
  platform?: 'posix' | 'windows';
  /**
   * 'relay': reached through the relays (ssh/relaySettings.ts) by its name there, `relayName`,
   * not at hostname:port. Absent: straight to hostname:port (the web: through the relay's /v1/ssh).
   */
  via?: 'relay';
  /** The host's name at the relays (`a-z`, `0-9`, `-`, up to 63): set exactly when `via` is. */
  relayName?: string;
}

export type HostInput = Omit<Host, 'id' | 'hostKey' | 'platform'>;

export interface HostMessages {
  nameMissing: string;
  hostnameMissing: string;
  portInvalid: string;
  usernameMissing: string;
  relayNameInvalid: string;
}

const KEY = 'hosts.v1';
let hosts: readonly Host[] = [];
let loaded: Promise<void> | undefined;
/** The saved hosts have been read (until then an empty list says nothing). */
let ready = false;
const listeners = new Set<() => void>();

const isHost = (v: unknown): v is Host => {
  if (typeof v !== 'object' || v === null) return false;
  const h = v as Record<string, unknown>;
  return (
    typeof h.id === 'string' &&
    typeof h.name === 'string' &&
    typeof h.hostname === 'string' &&
    typeof h.port === 'number' &&
    typeof h.username === 'string' &&
    (h.hostKey === undefined || typeof h.hostKey === 'string') &&
    (h.group === undefined || typeof h.group === 'string') &&
    (h.platform === undefined || h.platform === 'posix' || h.platform === 'windows') &&
    (h.via === undefined ? h.relayName === undefined : h.via === 'relay' && typeof h.relayName === 'string')
  );
};
const isHostList = (v: unknown): v is Host[] => Array.isArray(v) && v.every(isHost);

/** Read the saved hosts once (later calls return the same promise). */
export function loadHosts(): Promise<void> {
  loaded ??= getJson(KEY, isHostList).then((saved) => {
    ready = true;
    if (saved) publish(saved, false);
    else listeners.forEach((l) => l());
  });
  return loaded;
}

function publish(next: readonly Host[], save = true): void {
  hosts = next;
  listeners.forEach((l) => l());
  if (save) void setJson(KEY, next).catch(() => undefined);
}

/** Problems with a host as typed, one line each; empty when it can be saved. */
export function validateHost(input: HostInput, messages: HostMessages): string[] {
  const errors: string[] = [];
  if (input.name.trim() === '') errors.push(messages.nameMissing);
  if (input.hostname.trim() === '' || /\s/.test(input.hostname.trim())) errors.push(messages.hostnameMissing);
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) errors.push(messages.portInvalid);
  if (input.username.trim() === '' || /\s/.test(input.username.trim())) errors.push(messages.usernameMissing);
  if (input.via === 'relay' && !RELAY_NAME.test(input.relayName?.trim() ?? '')) errors.push(messages.relayNameInvalid);
  return errors;
}

/** A host as it is stored: trimmed, no empty group, a relay name only with the relay route. */
export const cleanHost = (input: HostInput): HostInput => ({
  name: input.name.trim(),
  hostname: input.hostname.trim(),
  port: input.port,
  username: input.username.trim(),
  ...(input.group?.trim() ? { group: input.group.trim() } : {}),
  ...(input.via === 'relay' ? { via: 'relay' as const, relayName: input.relayName?.trim() ?? '' } : {}),
});

export function addHost(input: HostInput): Host {
  const h: Host = { id: `h${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`, ...cleanHost(input) };
  publish([...hosts, h]);
  return h;
}

/**
 * Address changes drop the trusted host key: another machine may answer there. Going through the
 * relay or not keeps it (as VS Code does): a different server behind the relay shows a changed key.
 */
export function updateHost(id: string, input: HostInput): Host | undefined {
  const old = hosts.find((h) => h.id === id);
  if (!old) return undefined;
  const next = cleanHost(input);
  const sameServer = next.hostname === old.hostname && next.port === old.port;
  // Another address may be another server: its key and what it runs are learnt again.
  const h: Host = {
    id,
    ...next,
    ...(sameServer && old.hostKey ? { hostKey: old.hostKey } : {}),
    ...(sameServer && old.platform ? { platform: old.platform } : {}),
  };
  publish(hosts.map((x) => (x.id === id ? h : x)));
  return h;
}

export function removeHost(id: string): void {
  publish(hosts.filter((h) => h.id !== id));
}

/** Remove every host reached through a relay (Forget relays and keys); returns their names. */
export async function removeRelayHosts(): Promise<string[]> {
  await loadHosts();
  const gone = hosts.filter((h) => h.via === 'relay');
  if (gone.length > 0) publish(hosts.filter((h) => h.via !== 'relay'));
  return gone.map((h) => h.name);
}

/** Remember (or forget, with undefined) the server's host key after the user trusted it. */
export function pinHostKey(id: string, hostKey: string | undefined): void {
  publish(hosts.map((h) => (h.id === id ? { ...h, hostKey } : h)));
}

export function setHostPlatform(id: string, platform: 'posix' | 'windows'): void {
  if (hosts.some((h) => h.id === id && h.platform !== platform)) publish(hosts.map((h) => (h.id === id ? { ...h, platform } : h)));
}

/** All hosts (outside React; useHosts in a screen). */
export const getHosts = (): readonly Host[] => hosts;

export function getHost(id: string | undefined): Host | undefined {
  return hosts.find((h) => h.id === id);
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useHosts(): readonly Host[] {
  return useSyncExternalStore(subscribe, () => hosts);
}

/** Whether the saved hosts have been read: a screen that compares with them waits for it. */
export function useHostsLoaded(): boolean {
  return useSyncExternalStore(subscribe, () => ready);
}

/** `user@host` or `user@host:port` when the port is not 22 (the pin's name, also through a relay). */
export function hostLabel(h: Host): string {
  return `${h.username}@${h.hostname}${h.port === 22 ? '' : `:${h.port}`}`;
}

/** Tests only. */
export function resetHosts(): void {
  hosts = [];
  loaded = undefined;
  ready = false;
  listeners.forEach((l) => l());
}
