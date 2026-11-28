/**
 * Whether this is a CI device build (MD_RUNBOOK_E2E=1, app.config.js: `extra.e2e`). Never true
 * in a release: the APK of a release (app-apk.yml) and the store builds don't set it. Such a
 * build has the relay probe screen (src/app/e2e-relay.tsx) and takes ws:// and http:// relays
 * at 127.0.0.1 (the runner's test relay: relaySettings.ts's relayUrlProblem), which Android
 * allows it then (cleartext to 127.0.0.1 only).
 */
import Constants from 'expo-constants';

export function isE2eBuild(): boolean {
  return (Constants.expoConfig?.extra as { e2e?: unknown } | undefined)?.e2e === true;
}
