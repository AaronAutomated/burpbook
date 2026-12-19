#!/usr/bin/env bash
# Builds the Android app in Docker.
#   mobile/build-android.sh            a test build: mobile/dist/burpbook-debug.apk
#   mobile/build-android.sh release    a build to hand out: mobile/dist/burpbook.apk, signed with your own key.
#   mobile/build-android.sh bundle     the same for Google Play: mobile/dist/burpbook.aab (an app bundle; Play
#       turns it into installable files itself). Signed with the same key and needs the same settings as release.
#       Needs BURPBOOK_KEYSTORE (path to a keystore file), BURPBOOK_KEYSTORE_PASSWORD and, if the key is not
#       called "burpbook", BURPBOOK_KEY_ALIAS. Make a key once with:
#       keytool -genkeypair -keystore release.jks -alias burpbook -keyalg RSA -keysize 4096 -validity 10950
#       Keep it safe: Android only updates an app with a build signed by the same key.
# BURPBOOK_RELAY=https://relay.example.org builds a sync relay address in.
# The first run downloads the build tools (a few GB) and takes a while; later runs reuse them.
set -euo pipefail
cd "$(dirname "$0")"
kind=${1:-debug}
case "$kind" in
  debug) task=assembleDebug; built=apk/debug/app-debug.apk; out=burpbook-debug.apk; keys=() ;;
  release|bundle)
    : "${BURPBOOK_KEYSTORE:?set BURPBOOK_KEYSTORE to your keystore file}" "${BURPBOOK_KEYSTORE_PASSWORD:?set BURPBOOK_KEYSTORE_PASSWORD}"
    [ -f "$BURPBOOK_KEYSTORE" ] || { echo "no keystore at $BURPBOOK_KEYSTORE" >&2; exit 1; }
    if [ "$kind" = bundle ]; then task=bundleRelease; built=bundle/release/app-release.aab; out=burpbook.aab
    else task=assembleRelease; built=apk/release/app-release.apk; out=burpbook.apk; fi
    keys=(-v "$(cd "$(dirname "$BURPBOOK_KEYSTORE")" && pwd)/$(basename "$BURPBOOK_KEYSTORE")":/keystore:ro -e BURPBOOK_KEYSTORE=/keystore
          -e BURPBOOK_KEYSTORE_PASSWORD -e BURPBOOK_KEY_ALIAS="${BURPBOOK_KEY_ALIAS:-burpbook}") ;;
  *) echo "usage: $0 [debug|release|bundle]" >&2; exit 1 ;;
esac

docker build -q -t burpbook-android-build . >/dev/null
mkdir -p .cache dist
docker run --rm -v "$PWD/..":/src -w /src/mobile -e BURPBOOK_RELAY="${BURPBOOK_RELAY:-}" -e GRADLE_TASK="$task" "${keys[@]}" \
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
    cd android && ./gradlew --no-daemon -q "$GRADLE_TASK"
  '
cp "android/app/build/outputs/$built" "dist/$out"
echo "Built dist/$out"
