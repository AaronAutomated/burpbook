# BurpBook

A baby log for the first months: a **feeding log** with one-tap diapers, a **vaccine record** with a printable
passport, and **milestones** with photos. One baby, one household. No account, no ads, no tracking.

It comes in two forms that share the same screens:

- **A phone app** (Android now, iOS to follow) that keeps everything on the phone. Two phones can share one
  log, encrypted end to end. Not in the app stores yet:
  [download the Android app](https://github.com/AaronAutomated/burpbook/releases/latest) or build it yourself,
  see [Phone app](#phone-app).
- **A self-hosted web app** for your own server, see [Self-hosted server](#self-hosted-server).

<p>
  <img src="docs/screenshots/feeds.png" width="24%" alt="Feeds: time since the last feed, one-tap diapers, the day's log">
  <img src="docs/screenshots/log-feed.png" width="24%" alt="Logging a feed">
  <img src="docs/screenshots/vaccines.png" width="24%" alt="Vaccine visits and the record">
  <img src="docs/screenshots/milestone.png" width="24%" alt="A milestone with a photo">
</p>

Screenshots show invented data.

## What it does

**Feeds.** A big "Last feed" timer, then **+ Log feed**: time (defaults to now, with −15m/−30m/−1h chips for
logging after the fact), type (Nursed with an optional side, Pumped breast milk, and/or Formula; pumped and
formula each have an amount), length in minutes and an optional note. A new feed starts with the same type as
the last one. Amount and length are optional, so a nursing session with no measured amount logs fine.
**Wet / Dirty / Both** log a diaper in one tap, with Undo. You also get last-24-hour totals and a day-by-day log
with daily totals. Tap any row to edit or delete it. Each entry records who logged it (set once per phone in
Settings).

**Vaccines.** Set the birth date in Settings and the app lays out the schedule as well-visits (2 months,
4 months...) with due dates. **Record ... shots** ticks off everything given at a visit in one go: date, clinic,
and optionally product, lot, site and any reaction for each shot. A dose can also be recorded as declined.
**+ Other vaccine** covers anything off-schedule (yearly flu, catch-up doses). **Passport / print** is a clean
record grouped by vaccine that you can print or save as PDF for daycare or a new doctor.

The schedule ships as `app/schedule.json` and follows the American Academy of Pediatrics 2026 childhood
schedule. It is a convenience, not medical advice: your pediatrician's plan wins, and you can edit the file to
match it.

**Milestones.** Name, date, optional details and up to 5 photos each, listed oldest first.

**Feeding alert.** Each phone can switch on a notification for when the last feed ended a set time ago (Settings →
*Feeding alert on this phone*). **Alert after** sets how long, from 1 to 8 hours (4 to start with), for every
phone on the log. It uses the same clock as the "Last feed" timer and goes off once per gap.

**Settings:** who's using this phone, the baby's name, birth details and photo, oz or mL (stored as mL, so
switching is lossless), and CSV export of feeds and vaccines.

## Phone app

`mobile/` packages the same screens as a standalone Android app (iOS to follow) that needs no server:
everything is stored on the phone. `app/static/local.js` answers the same API as `server.py` from the phone's
own storage, and the feeding alert becomes a notification the phone schedules for itself.

### Install on Android

Until it is in the app stores, the app is a file you install yourself:

1. On the phone, open the [latest release](https://github.com/AaronAutomated/burpbook/releases/latest) and
   download `burpbook.apk`.
2. Open the downloaded file. The first time, Android asks whether your browser (or Files) may install apps:
   allow it, then tap **Install**. Play Protect may ask to scan the app first because it has not seen it before.
3. Later versions install the same way, over the old one, and keep your log.

Sharing a log between phones with this download goes through a relay run by the author. It only ever holds
encrypted data (see [Sharing the log between phones](#sharing-the-log-between-phones)); build the app yourself
to use your own.

### Build it

```sh
mobile/build-android.sh                                        # needs Docker; a test build in mobile/dist/
BURPBOOK_RELAY=https://relay.example.org mobile/build-android.sh   # with a sync relay address built in
mobile/build-android.sh release                                # signed with your own key: see the script
mobile/build-android.sh bundle                                 # the same as a bundle for Google Play
```

### First run

A phone with nothing on it opens on a welcome with three ways in: **Set up for our baby** (name and birth
date, both optional), **Partner already set up? Scan their code** (pairs with the other phone and brings the
whole log over), or **Restore from a backup**. Each asks who is using the phone, then offers feeding alerts.

### Feeding alerts on time

Android delivers a scheduled notification on the minute only if the app may set exact alarms ("Alarms &
reminders" in the phone's settings, off by default); otherwise it can run up to an hour late. When alerts are
on without that permission the app says so, on the main screen and in Settings, with a button that opens the
right settings page. iPhones need nothing extra.

### Sharing the log between phones

Two (or more) phones can keep one log. In Settings one phone taps **Show a pairing code** and the other taps
**Scan a code**; both logs are combined and stay in step from then on.

- The code holds a random key and the address of a relay. Changes are encrypted on the phone (AES-GCM) before
  they leave it, and even the names they are stored under are scrambled, so the relay holds blobs it cannot
  read. Anyone who has the code can read and change the log: it is the only key.
- `relay/` is that relay, in two interchangeable forms. Neither keeps a request log. Rooms nobody has used for
  a year are removed; if that ever happens the phones rebuild the room from their own copies.
  - `relay/cloudflare/`: a Cloudflare Worker (one Durable Object per shared log). Nothing to look after, and
    phones hear about changes at once over a WebSocket. `npm install`, then
    `npx wrangler deploy --domain relay.example.org`.
  - `relay/relay.py`: one Python file plus SQLite, for your own server. `docker compose up -d` in `relay/`,
    behind HTTPS (phones refuse plain HTTP).
- Merging is "the newer change wins" for each entry; deletes travel as entries marked deleted; settings merge
  one setting at a time. Phones that are offline keep working and catch up later.
- **Limit:** a phone picks up the other phone's changes while the app is open, and again whenever it is opened.
  It does not sync in the background, so a feed logged on one phone does not move the pending alert on the
  other until that phone opens the app. Fixing this needs push messages to wake the app (a later step).

### Backup and restore

Settings has **Save a backup** and **Restore a backup**. A backup is one ordinary `.zip` with everything on
the phone: `backup.json` (feeds, diapers, vaccine doses, milestones, settings), the milestone photos and the
baby's photo. On a phone it goes to the share sheet (Files, Drive, email). It is not encrypted. Restoring
merges the file into what is already there by the same rule as syncing, so it can be restored onto a new
phone, twice, or onto a phone that already has entries, without duplicates or losing newer changes. A phone
that shares its log passes restored entries on to the others.

Not there yet: background sync (above), printing the vaccine passport from inside the app, and the iOS build.
A phone that is not paired holds the only copy of its log, so save a backup before uninstalling or changing
phones.

## Self-hosted server

The same screens served from your own machine, for a household that would rather keep the log at home.
Phones on this version stay in step by asking the server for changes every 20 s.

### Run it

Needs Docker with the compose plugin.

```sh
cp .env.example .env        # optional: time zone, app name, caregiver names
docker compose up -d --build
```

The app is then at http://127.0.0.1:8000. Data lives in `./data` (SQLite database, daily snapshots, photos).

### Read this before putting it on a network

**BurpBook has no login.** Anyone who can reach it can read and change everything. The network is the gate:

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
| `BURPBOOK_APP_NAME` | `BurpBook` | Name of the installed app (Home Screen, notifications). Set it to your baby's name if you like |
| `BURPBOOK_CAREGIVERS` | `Mom,Dad` | Quick picks for "Who's using this phone?"; anyone else types a name |
| `BURPBOOK_FEED_ALERT_HOURS` | `4` | Alert this long after the last feed ended, until someone picks another time in Settings |
| `BURPBOOK_PUSH_CONTACT` | placeholder | Contact the push services see for your server: your site's address or a `mailto:` link |
| `BURPBOOK_DATA` | `./data` | Where the data folder is |
| `BURPBOOK_BIND` | `127.0.0.1:8000` | Host address and port |
| `BURPBOOK_UID` / `BURPBOOK_GID` | `1000` | Owner of the data folder |

### Install on a phone

Open your HTTPS address in Chrome (Android) or Safari (iPhone) → *Add to Home screen* / *Install app*. On first
open it asks who's using the phone.

### Feeding alert on the server version

Here the alert is standard web push, so it reaches the phone anywhere, even away from your network. Switching
it on sends a test notification. On Android the picture is the baby's photo; iPhones always show the Home
Screen icon, so there that icon is the photo too (iOS copies it when the app is added; to change it, remove and
re-add). On an iPhone alerts only work from the Home Screen app, not a Safari tab.

### Data and backups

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

`app/` is the server version: a Python 3.12 server on the standard library plus SQLite (`server.py`; `push.py`
adds `cryptography` for web push) and a vanilla JS front end in `static/` with no build step.

API: `GET /api/bootstrap`, `GET /api/rev`, `POST|PUT|DELETE /api/events[/id]`, `POST|PUT|DELETE /api/doses[/id]`,
`POST|PUT|DELETE /api/milestones[/id]`, `POST /api/media`, `PUT /api/settings`, `POST|DELETE /api/push`,
`GET /api/export/{feeds,vaccines}.csv`. See the docstring at the top of `app/server.py`.

## Credits

The pairing code is drawn with [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT) and
read with [jsQR](https://github.com/cozmo/jsQR) (Apache-2.0). The app shell is [Capacitor](https://capacitorjs.com)
(MIT). "QR Code" is a registered trademark of DENSO WAVE INCORPORATED.

## License

Copyright © 2026 Onyx Automation. BurpBook is source-available under the
[PolyForm Shield License 1.0.0](LICENSE.md): you may use, modify and share it free of charge
for any purpose, including running it for your own family, except to provide a product or service that
competes with it.

Dependency licences are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
