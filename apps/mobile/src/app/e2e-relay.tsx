/**
 * CI only: the relay probe of the device flow e2e/maestro/relay.yaml (src/e2e/relayProbe.ts).
 * - The probe is in the bundle only when EXPO_PUBLIC_MD_RUNBOOK_E2E=1 at build time: the constant
 *   is inlined and the require below folds away (the App workflow checks the web bundle).
 * - The route stays (Expo Router takes every file in src/app), and sends every other build, each
 *   release among them, to the start screen (isE2eBuild: app.config.js's `extra.e2e`).
 */
import { Redirect } from 'expo-router';
import { useEffect, useState } from 'react';
import { ScrollView, Text } from 'react-native';
import { isE2eBuild } from '../e2e/build';
import type { ProbeResult } from '../e2e/relayProbe';

const probe: typeof import('../e2e/relayProbe') | undefined =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  process.env.EXPO_PUBLIC_MD_RUNBOOK_E2E === '1' ? (require('../e2e/relayProbe') as typeof import('../e2e/relayProbe')) : undefined;

export default function E2eRelay() {
  if (!probe || !isE2eBuild()) return <Redirect href="/" />;
  return <Probe run={probe.runRelayProbe} />;
}

function Probe({ run }: { run: () => Promise<ProbeResult> }) {
  const [result, setResult] = useState<ProbeResult | undefined>();
  useEffect(() => {
    let live = true;
    void run()
      .catch(
        (e: unknown): ProbeResult => ({
          ok: false,
          summary: `relay probe: FAIL ${e instanceof Error ? e.message : String(e)}`,
          report: {},
        }),
      )
      .then((r) => live && setResult(r));
    return () => {
      live = false;
    };
  }, [run]);
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingTop: 64 }}>
      <Text testID={result ? 'e2e-relay-done' : 'e2e-relay-running'}>{result ? result.summary : '…'}</Text>
      {result ? <Text style={{ fontFamily: 'monospace', fontSize: 9 }}>{JSON.stringify(result.report, null, 1)}</Text> : null}
    </ScrollView>
  );
}
