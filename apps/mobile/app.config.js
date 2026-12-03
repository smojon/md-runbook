/**
 * Expo reads app.json, then this: push notifications from the team library server go into a
 * build only when it has what they need, so CI and builds without the owner's accounts still
 * work (the app then says "Not set up in this build"). docs/push-and-testflight.md.
 *
 * - Android: Firebase's google-services.json, at GOOGLE_SERVICES_JSON (a path) or next to this
 *   file. Expo then adds the Google services Gradle plugin.
 * - iOS: MD_RUNBOOK_IOS_PUSH=1 adds the APNs entitlement (aps-environment). Only for builds signed
 *   with a profile that has Push Notifications: other signing fails with it.
 * - MD_RUNBOOK_ANDROID_VERSION: X.Y.Z, the release. Android shows it, and its versionCode comes from
 *   it (androidVersionCode), so each release updates the one before, from Google Play or from an APK.
 * - MD_RUNBOOK_IOS_BUILD_NUMBER: CFBundleVersion (TestFlight wants a new one per upload).
 * - MD_RUNBOOK_E2E=1 with EXPO_PUBLIC_MD_RUNBOOK_E2E=1, on CI (CI=true), not on EAS: the App
 *   workflow's device builds only, never a release. The relay probe screen (src/app/e2e-relay.tsx),
 *   and on Android cleartext to 127.0.0.1 (the test relay and server on the runner, through adb
 *   reverse). Release builds keep Android's default: no cleartext.
 */
/* global __dirname */
const fs = require('node:fs');
const path = require('node:path');
const { withAndroidManifest, withDangerousMod } = require('expo/config-plugins');

/** E2E builds: cleartext to 127.0.0.1 only (a network security config; localhost stays refused). */
const NETWORK_SECURITY_CONFIG = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
</network-security-config>
`;
const withE2eCleartext = (config) => {
  config = withDangerousMod(config, [
    'android',
    async (c) => {
      const dir = path.join(c.modRequest.platformProjectRoot, 'app/src/main/res/xml');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'network_security_config.xml'), NETWORK_SECURITY_CONFIG);
      return c;
    },
  ]);
  return withAndroidManifest(config, (c) => {
    const app = c.modResults.manifest.application?.[0];
    if (app) app.$['android:networkSecurityConfig'] = '@xml/network_security_config';
    return c;
  });
};

/** 0.41.0 → 41000, 1.2.3 → 1002003: higher for each release. Google Play takes up to 2100000000. */
function androidVersionCode(version) {
  const m = /^(0|[1-9][0-9]{0,2})[.](0|[1-9][0-9]{0,2})[.](0|[1-9][0-9]{0,2})$/.exec(version);
  const code = m ? Number(m[1]) * 1_000_000 + Number(m[2]) * 1000 + Number(m[3]) : 0;
  if (code < 1) throw new Error(`MD_RUNBOOK_ANDROID_VERSION must be like 0.41.0, got ${JSON.stringify(version)}`);
  return code;
}

module.exports = ({ config }) => {
  const envFile = process.env.GOOGLE_SERVICES_JSON;
  const localFile = path.join(__dirname, 'google-services.json');
  const googleServicesFile = envFile && fs.existsSync(envFile) ? envFile : fs.existsSync(localFile) ? './google-services.json' : undefined;
  const iosPush = /^(1|true|yes)$/i.test(process.env.MD_RUNBOOK_IOS_PUSH ?? '');
  const buildNumber = process.env.MD_RUNBOOK_IOS_BUILD_NUMBER;
  if (buildNumber !== undefined && !/^\d{1,9}(\.\d{1,9}){0,2}$/.test(buildNumber))
    throw new Error(`MD_RUNBOOK_IOS_BUILD_NUMBER must be like 42 or 1.0.42, got ${JSON.stringify(buildNumber)}`);
  const androidVersion = process.env.MD_RUNBOOK_ANDROID_VERSION;
  const versionCode = androidVersion !== undefined ? androidVersionCode(androidVersion) : undefined;
  const e2e = process.env.MD_RUNBOOK_E2E === '1';
  const e2eBundle = process.env.EXPO_PUBLIC_MD_RUNBOOK_E2E === '1';
  // Positive: a CI device build is asked for (MD_RUNBOOK_E2E=1, its probe bundled with
  // EXPO_PUBLIC_MD_RUNBOOK_E2E=1), on a CI runner (CI=true), and not on EAS (a store build).
  if (e2e || e2eBundle) {
    const missing = [
      !e2e && 'MD_RUNBOOK_E2E=1',
      !e2eBundle && 'EXPO_PUBLIC_MD_RUNBOOK_E2E=1',
      process.env.CI !== 'true' && 'CI=true',
      process.env.EAS_BUILD !== undefined && process.env.EAS_BUILD !== '' && 'not EAS_BUILD',
    ].filter(Boolean);
    if (missing.length > 0) throw new Error(`A CI device build needs ${missing.join(', ')}`);
  }
  // A release never: TestFlight sets the build number (and push), a store or phone APK has
  // Firebase or is built for arm64 (app-apk.yml, ABIS=arm64-v8a).
  const release = [
    buildNumber !== undefined && 'MD_RUNBOOK_IOS_BUILD_NUMBER',
    androidVersion !== undefined && 'MD_RUNBOOK_ANDROID_VERSION',
    iosPush && 'MD_RUNBOOK_IOS_PUSH',
    googleServicesFile !== undefined && 'google-services.json',
    /arm64/.test(process.env.ABIS ?? '') && `ABIS=${process.env.ABIS}`,
  ].filter(Boolean);
  if (e2e && release.length > 0)
    throw new Error(`MD_RUNBOOK_E2E=1 is for CI device builds only, not with ${release.join(', ')} (a release build)`);
  const plugins = (config.plugins ?? []).map((p) =>
    Array.isArray(p) && p[0] === 'expo-notifications' ? ['expo-notifications', { ...p[1], enableRemoteNotifications: iosPush }] : p,
  );
  const result = {
    ...config,
    plugins,
    ios: { ...config.ios, ...(buildNumber ? { buildNumber } : {}) },
    ...(androidVersion !== undefined ? { version: androidVersion } : {}),
    android: {
      ...config.android,
      ...(versionCode !== undefined ? { versionCode } : {}),
      ...(googleServicesFile ? { googleServicesFile } : {}),
    },
    // What alertPush.ts reads (expo-constants): whether this build can register for pushes.
    // e2e: what src/app/e2e-relay.tsx reads.
    extra: { ...config.extra, push: { android: googleServicesFile !== undefined, ios: iosPush }, ...(e2e ? { e2e: true } : {}) },
  };
  return e2e ? withE2eCleartext(result) : result;
};
