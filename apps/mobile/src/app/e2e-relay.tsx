/**
 * CI only: the relay probe of the device flow e2e/maestro/relay.yaml (src/e2e/relayProbe.ts).
 * Builds without MD_RUNBOOK_E2E=1 (every release) send this address to the start screen.
 */
import { Redirect } from 'expo-router';
import { useEffect, useState } from 'react';
import { ScrollView, Text } from 'react-native';
import { isE2eBuild } from '../e2e/build';
import { ProbeResult, runRelayProbe } from '../e2e/relayProbe';

export default function E2eRelay() {
  if (!isE2eBuild()) return <Redirect href="/" />;
  return <Probe />;
}

function Probe() {
  const [result, setResult] = useState<ProbeResult | undefined>();
  useEffect(() => {
    let live = true;
    void runRelayProbe()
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
  }, []);
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingTop: 64 }}>
      <Text testID={result ? 'e2e-relay-done' : 'e2e-relay-running'}>{result ? result.summary : '…'}</Text>
      {result ? <Text style={{ fontFamily: 'monospace', fontSize: 9 }}>{JSON.stringify(result.report, null, 1)}</Text> : null}
    </ScrollView>
  );
}
