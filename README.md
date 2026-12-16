# Burpbook

A small self-hosted app for a newborn's first months: a **feeding log** with one-tap diapers, a **vaccine
record** with a printable passport, and **milestones** with photos. Built for phones first, and it works on a
tablet too. One baby, one household, your own server. No account, no ads, no data leaving your network.

## What it does

**Feeds.** A big "Last feed" timer, then **+ Log feed**: time (defaults to now, with −15m/−30m/−1h chips for
logging after the fact), type (Nursed with an optional side, Pumped breast milk, and/or Formula; pumped and
formula each have an amount), length in minutes and an optional note. A new feed starts with the same type as
the last one. Amount and length are optional, so a nursing session with no measured amount logs fine.
**Wet / Dirty / Both** log a diaper in one tap, with Undo. You also get last-24-hour totals and a day-by-day log
with daily totals. Tap any row to edit or delete it. Each entry records who logged it (set once per phone in
Settings). Phones stay in sync by polling every 20 s.

**Vaccines.** Set the birth date in Settings and the app lays out the schedule as well-visits (2 months,
4 months...) with due dates. **Record ... shots** ticks off everything given at a visit in one go: date, clinic,
and optionally product, lot, site and any reaction for each shot. A dose can also be recorded as declined.
**+ Other vaccine** covers anything off-schedule (yearly flu, catch-up doses). **Passport / print** is a clean
record grouped by vaccine that you can print or save as PDF for daycare or a new doctor.

The schedule ships as `app/schedule.json` and follows the American Academy of Pediatrics 2026 childhood
schedule. It is a convenience, not medical advice: your pediatrician's plan wins, and you can edit the file to
match it.

**Milestones.** Name, date, optional details and up to 5 photos each, listed oldest first.

**Feeding alert.** Each phone can switch on a notification for when the last feed ended 4 hours ago (Settings →
*Feeding alert on this phone*). It uses the same clock as the "Last feed" timer and goes off once per gap.
It is standard web push, so it reaches the phone anywhere, even away from your network. Switching it on sends a
test notification. On Android the picture is the baby's photo; iPhones always show the Home Screen icon, so
there that icon is the photo too (iOS copies it when the app is added; to change it, remove and re-add). On an
iPhone alerts only work from the Home Screen app, not a Safari tab.

**Settings:** who's using this phone, the baby's name, birth details and photo, oz or mL (stored as mL, so
switching is lossless), and CSV export of feeds and vaccines.

## Run it

Needs Docker with the compose plugin.

```sh
cp .env.example .env        # optional: time zone, app name, caregiver names
docker compose up -d --build
```

The app is then at http://127.0.0.1:8000. Data lives in `./data` (SQLite database, daily snapshots, photos).

### Read this before putting it on a network

**Burpbook has no login.** Anyone who can reach it can read and change everything. The network is the gate:

- Keep it on your home LAN or a private VPN (Tailscale, WireGuard), or put it behind a reverse proxy that adds
  a login. Never forward a port to it from the internet.
- Installing it on a phone and the feeding alert both need **HTTPS** with a certificate the phone trusts.
  Put a reverse proxy in front (Caddy, nginx, Traefik) or use your VPN's HTTPS feature, and point it at the
  app's port. Allow request bodies up to 10 MB for photo uploads.
- By default the port is bound to `127.0.0.1` only. Change `BURPBOOK_BIND` once a proxy is in place.

### Settings in `.env`

| Variable | Default | What |
|---|---|---|
| `TZ` | `UTC` | Time zone for the times written in feeding alerts |
| `BURPBOOK_APP_NAME` | `Burpbook` | Name of the installed app (Home Screen, notifications). Set it to your baby's name if you like |
| `BURPBOOK_CAREGIVERS` | `Mom,Dad` | Quick picks for "Who's using this phone?"; anyone else types a name |
| `BURPBOOK_FEED_ALERT_HOURS` | `4` | Alert this long after the last feed ended |
| `BURPBOOK_PUSH_CONTACT` | placeholder | Contact the push services see for your server: your site's address or a `mailto:` link |
| `BURPBOOK_DATA` | `./data` | Where the data folder is |
| `BURPBOOK_BIND` | `127.0.0.1:8000` | Host address and port |
| `BURPBOOK_UID` / `BURPBOOK_GID` | `1000` | Owner of the data folder |

### Install on a phone

Open your HTTPS address in Chrome (Android) or Safari (iPhone) → *Add to Home screen* / *Install app*. On first
open it asks who's using the phone.

## Data and backups

Everything is in the data folder:

- `burpbook.db`: the database. `backups/burpbook-YYYY-MM-DD.db` holds one snapshot a day, 60 kept
  (`BURPBOOK_KEEP_BACKUPS`).
- `milestones/<id>.jpg`: milestone photos, resized on the phone to a 2048 px long side. The daily snapshots do
  **not** include them. Photos no milestone points to are removed after a day.
- `photo-*.jpg`: the profile photo.
- `vapid.pem`: the server's identity for notifications, made on first run. If it is lost a new one is made and
  each phone re-registers the next time the app is opened on it.

`ops/backup.sh` copies all of it to another folder (ideally another disk) and never deletes there:

```sh
BURPBOOK_BACKUP_DEST=/mnt/backup/burpbook ops/backup.sh
```

Run it nightly from cron or a systemd timer. Restore a snapshot by stopping the app, copying the snapshot over
`data/burpbook.db`, deleting `burpbook.db-wal` and `burpbook.db-shm`, and starting the app again.

## How it's put together

`app/` is the whole thing: a Python 3.12 server on the standard library plus SQLite (`server.py`; `push.py`
adds `cryptography` for web push) and a vanilla JS front end in `static/` with no build step.

API: `GET /api/bootstrap`, `GET /api/rev`, `POST|PUT|DELETE /api/events[/id]`, `POST|PUT|DELETE /api/doses[/id]`,
`POST|PUT|DELETE /api/milestones[/id]`, `POST /api/media`, `PUT /api/settings`, `POST|DELETE /api/push`,
`GET /api/export/{feeds,vaccines}.csv`. See the docstring at the top of `app/server.py`.
