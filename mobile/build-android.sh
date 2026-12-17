#!/usr/bin/env bash
# Builds the Android app in Docker. Output: mobile/dist/burpbook-debug.apk, installable on a phone for testing.
# The first run downloads the build tools (a few GB) and takes a while; later runs reuse them.
set -euo pipefail
cd "$(dirname "$0")"

docker build -q -t burpbook-android-build . >/dev/null
mkdir -p .cache dist
docker run --rm -v "$PWD/..":/src -w /src/mobile -e BURPBOOK_RELAY="${BURPBOOK_RELAY:-}" \
  -e HOME=/src/mobile/.cache/home -e GRADLE_USER_HOME=/src/mobile/.cache/gradle \
  -u "$(id -u):$(id -g)" burpbook-android-build sh -c '
    set -e
    # Keep the Android SDK in .cache so the parts the build downloads are kept between runs.
    [ -d .cache/android-sdk ] || cp -R /opt/android-sdk .cache/android-sdk
    export ANDROID_HOME=/src/mobile/.cache/android-sdk ANDROID_SDK_ROOT=/src/mobile/.cache/android-sdk
    # Keep the debug signing key between builds. Android only installs an update over an app signed with the
    # same key, so without this every build would have to be uninstalled (losing its data) before the next.
    export ANDROID_USER_HOME=/src/mobile/.cache/android-user
    npm ci --no-audit --no-fund >/dev/null
    sh ./www.sh
    npx cap sync android >/dev/null
    cd android && ./gradlew --no-daemon -q assembleDebug
  '
cp android/app/build/outputs/apk/debug/app-debug.apk dist/burpbook-debug.apk
echo "Built dist/burpbook-debug.apk"
