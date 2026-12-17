#!/bin/sh
# Assembles www/, the web content packed into the phone apps: the same front end the server ships,
# plus the vaccine schedule (which the server would otherwise send) and the two QR code libraries
# used for pairing phones (from node_modules: run "npm ci" first).
#
# BURPBOOK_RELAY=https://relay.example.org  builds in the address of the sync relay (relay/ in this
# repo), so nobody has to type it when pairing. Without it the app asks for the address.
set -eu
cd "$(dirname "$0")"
mkdir -p www/vendor
cp -R ../app/static/. www/
cp ../app/schedule.json www/schedule.json
cp node_modules/qrcode-generator/dist/qrcode.js www/vendor/qrcode.js
cp node_modules/jsqr/dist/jsQR.js www/vendor/jsQR.js
cp node_modules/jsqr/LICENSE www/vendor/jsQR.LICENSE.txt
if [ -n "${BURPBOOK_RELAY:-}" ]; then
  case "$BURPBOOK_RELAY" in *[\"\\\|]*) echo "BURPBOOK_RELAY has characters that don't belong in an address" >&2; exit 1 ;; esac
  sed -i "s|const DEFAULT_RELAY = \"\";|const DEFAULT_RELAY = \"$BURPBOOK_RELAY\";|" www/sync.js
  grep -q "const DEFAULT_RELAY = \"$BURPBOOK_RELAY\";" www/sync.js || { echo "couldn't set the relay address in sync.js" >&2; exit 1; }
fi
echo "www/ ready"
