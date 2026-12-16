#!/usr/bin/env bash
# Copies the app's data to another folder, ideally on a different disk: a fresh database snapshot, the
# app's daily snapshots, the profile photo and every milestone photo. Never deletes at the destination:
# a photo removed in the app stays in the backup. Safe to run by hand or from cron / a systemd timer.
#
#   BURPBOOK_BACKUP_DEST=/mnt/backup/burpbook ops/backup.sh
#   BURPBOOK_DATA=/path/to/data   (default: ./data next to compose.yaml)
set -euo pipefail

SRC="${BURPBOOK_DATA:-$(cd "$(dirname "$0")/.." && pwd)/data}"
DEST="${BURPBOOK_BACKUP_DEST:?set BURPBOOK_BACKUP_DEST to the backup folder}"

# The folder must already exist, so an unmounted drive fails here instead of filling the wrong disk.
if [ ! -d "$DEST" ] || [ ! -w "$DEST" ]; then
    echo "backup folder $DEST is missing or not writable (is the drive mounted?)" >&2
    exit 1
fi
mkdir -p "$DEST/db-daily" "$DEST/milestones"

# Fresh, consistent snapshot of the live database (SQLite's online backup is safe while the app runs).
python3 - "$SRC/burpbook.db" "$DEST/burpbook-latest.db.tmp" <<'PY'
import sqlite3, sys
src, dst = sqlite3.connect(sys.argv[1]), sqlite3.connect(sys.argv[2])
src.backup(dst)
assert dst.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
dst.close(); src.close()
PY
mv -f "$DEST/burpbook-latest.db.tmp" "$DEST/burpbook-latest.db"

[ -d "$SRC/backups" ] && rsync -a "$SRC/backups/" "$DEST/db-daily/"
[ -d "$SRC/milestones" ] && rsync -a "$SRC/milestones/" "$DEST/milestones/"
shopt -s nullglob
profile=("$SRC"/photo-*.jpg)
[ ${#profile[@]} -gt 0 ] && rsync -a "${profile[@]}" "$DEST/"
chmod 700 "$DEST"   # owner-only, like the app's data

echo "ok: $(ls "$DEST/milestones" | wc -l) milestone photos, $(ls "$DEST/db-daily" | wc -l) daily snapshots, $(du -sh "$DEST" | cut -f1) total"
