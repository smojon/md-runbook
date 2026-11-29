/**
 * Secret strings, on every platform (the stores themselves: ./secureRaw, the Keychain and Keystore
 * on the phones, localStorage on the web), with an index of the keys written.
 *
 * Why the index: the secure stores can't list their keys, and on iOS Keychain items outlive an
 * uninstall (threat model L5, 0.38.0). Many keys are made from names or addresses kept in kv (a
 * relay's address, a secret's name), and an uninstall does remove kv: a reinstalled app couldn't
 * name those keys to delete them. So the key names are kept in the secure store too, under one
 * fixed key (INDEX_KEY), next to the values they name:
 * - setSecret adds the name before it writes the value, and deleteSecret drops it after the value
 *   is gone: a crash in between leaves a name with no value (harmless), never a value unlisted;
 * - the fresh-install check (./freshInstall) deletes every key listed; Forget relays and keys
 *   deletes the relay tokens listed, those of relays no longer saved included;
 * - changes go one at a time (a queue), so two writes never lose each other's names;
 * - the index is read each time, never cached: an unreadable index (the Keychain before the first
 *   unlock) fails the write, rather than replacing the stored list with a shorter one.
 *
 * Every read and write waits for the fresh-install check once it has started (holdSecretsUntil),
 * so nothing reads a secret the check is about to delete.
 */
import * as raw from './secureRaw';

const INDEX_KEY = 'secure-keys.v1';
const isKeyList = (v: unknown): v is string[] => Array.isArray(v) && v.every((k) => typeof k === 'string');

let gate: Promise<void> = Promise.resolve();
let queue: Promise<void> = Promise.resolve();

/** The start-up check: secret reads and writes wait until `check` has settled. */
export function holdSecretsUntil(check: Promise<unknown>): void {
  gate = check.then(
    () => undefined,
    () => undefined,
  );
}

async function readIndex(): Promise<Set<string>> {
  const text = await raw.getSecret(INDEX_KEY);
  if (text === null) return new Set();
  try {
    const v: unknown = JSON.parse(text);
    return new Set(isKeyList(v) ? v : []);
  } catch {
    return new Set();
  }
}

/** Change the index, one change at a time; `change` returns whether anything changed. */
function changeIndex(change: (keys: Set<string>) => boolean): Promise<void> {
  const run = queue.then(async () => {
    const keys = await readIndex();
    if (change(keys)) await raw.setSecret(INDEX_KEY, JSON.stringify([...keys].sort()));
  });
  queue = run.catch(() => undefined);
  return run;
}

const addKeys = (add: readonly string[]): Promise<void> =>
  changeIndex((keys) => {
    const before = keys.size;
    for (const k of add) if (k !== INDEX_KEY) keys.add(k);
    return keys.size !== before;
  });

export async function getSecret(key: string): Promise<string | null> {
  await gate;
  return raw.getSecret(key);
}

export async function setSecret(key: string, value: string): Promise<void> {
  if (key === INDEX_KEY) throw new Error(`reserved secure-storage key: ${key}`);
  await gate;
  await addKeys([key]);
  await raw.setSecret(key, value);
}

export async function deleteSecret(key: string): Promise<void> {
  if (key === INDEX_KEY) throw new Error(`reserved secure-storage key: ${key}`);
  await gate;
  await raw.deleteSecret(key);
  await changeIndex((keys) => keys.delete(key));
}

/** The keys written and not deleted since (or listed by seedSecretIndex), sorted. */
export async function secretKeys(): Promise<string[]> {
  await gate;
  await queue;
  return [...(await readIndex())].sort();
}

// ---- for the start-up check only (./freshInstall): these don't wait for it ----

/** An existing install's keys, written before there was an index: listed when they hold a value. */
export async function seedSecretIndex(candidates: readonly string[]): Promise<void> {
  const present: string[] = [];
  for (const k of new Set(candidates)) if (k !== INDEX_KEY && (await raw.getSecret(k).catch(() => null)) !== null) present.push(k);
  await addKeys(present);
}

/** A fresh install: delete every key the index lists, and `known` (fixed keys), then the index. */
export async function wipeSecrets(known: readonly string[]): Promise<void> {
  await queue;
  const keys = new Set([...(await readIndex()), ...known]);
  keys.delete(INDEX_KEY);
  for (const k of keys) await raw.deleteSecret(k);
  await raw.deleteSecret(INDEX_KEY);
}
