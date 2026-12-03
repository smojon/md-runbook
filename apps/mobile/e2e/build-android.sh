#!/usr/bin/env bash
# Build the release APK the Maestro flows run against, from source (no EAS), for x86_64 (the
# emulator's ABI) unless ABIS says otherwise (ABIS=arm64-v8a for a phone). Expects `npm ci` done in apps/mobile.
# FORMAT=aab: the bundle Google Play takes, instead (app-play.yml).
#
#   bash e2e/build-android.sh <out-dir>   -> <out-dir>/app-release.apk or app-release.aab
set -euo pipefail
out="$(mkdir -p "$1" && cd "$1" && pwd)"
format="${FORMAT:-apk}"
case "$format" in
  apk) task=assembleRelease ;;
  aab) task=bundleRelease ;;
  *) echo "FORMAT must be apk or aab, got $format" >&2; exit 2 ;;
esac
cd "$(dirname "$0")/.."
npx expo prebuild --platform android --no-install --clean
cd android
# Memory on a 16 GB runner (the other app's lesson: the template's JVM settings died of Metaspace
# OOM, and a large Gradle + Kotlin daemon next to Metro got the build killed).
cat >>gradle.properties <<'PROPS'

# CI (apps/mobile/e2e/build-android.sh)
org.gradle.jvmargs=-Xmx5g -XX:MaxMetaspaceSize=2g -Dfile.encoding=UTF-8
kotlin.compiler.execution.strategy=in-process
org.gradle.workers.max=3
PROPS
./gradlew "$task" -PreactNativeArchitectures="${ABIS:-x86_64}" --no-daemon -x lintVitalAnalyzeRelease
# The manifest every library adds to: a permission app.json blocks must not be in what we ship.
manifest="$(find app/build/intermediates/merged_manifests/release -name AndroidManifest.xml | head -n 1)"
[ -n "$manifest" ] || { echo "no merged manifest found" >&2; exit 1; }
for permission in $(node -p "require('../app.json').expo.android.blockedPermissions.join(' ')"); do
  if grep -q "uses-permission[^>]*\"$permission\"" "$manifest"; then
    echo "$permission is in the merged manifest (app.json blocks it)" >&2
    exit 1
  fi
done
cp "app/build/outputs/$([ "$format" = aab ] && echo bundle || echo apk)/release/app-release.$format" "$out/app-release.$format"
ls -la "$out"
