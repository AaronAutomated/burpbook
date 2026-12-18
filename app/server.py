"""BurpBook — feeding log, vaccine record and milestones for one baby. Python stdlib (plus cryptography for push.py), SQLite on /data.

API (JSON):
  GET    /api/health
  GET    /api/bootstrap?days=14         settings, recent events, all doses, schedule, rev
  GET    /api/events?before=<ms>&days=14 older events, for "load more"
  GET    /api/rev                       change counter, polled so two phones stay in sync
  POST   /api/events                    {kind, ts, data, by}
  PUT    /api/events/<id>
  DELETE /api/events/<id>               soft delete (undo = POST /api/events/<id>/restore)
  POST   /api/doses   PUT/DELETE /api/doses/<id>
  PUT    /api/settings                  {key: value, ...}
  GET    /api/export/feeds.csv | /api/export/vaccines.csv
  POST   /api/milestones                {date, title, notes, photos: [media id, ...], by}
  PUT    /api/milestones/<id>   DELETE /api/milestones/<id>   POST /api/milestones/<id>/restore
  POST   /api/media                     raw JPEG body (resized on the phone) -> {id}
  GET    /api/media/<id>                the JPEG; ids never change, so it is cached for good
  POST   /api/push                      {endpoint, p256dh, auth, by, hello} turn the feeding alert on for a phone
  DELETE /api/push                      {endpoint} turn it off

No auth: the network is the gate (home LAN, VPN or a proxy that adds a login). Never expose it to the internet as is.
"""
import csv
import io
import json
import mimetypes
import os
import re
import secrets
import sqlite3
import threading
import time
from datetime import date, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import push

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(HERE, "static")
SCHEDULE_PATH = os.path.join(HERE, "schedule.json")
DATA = os.environ.get("BURPBOOK_DATA", "/data")
DB_PATH = os.path.join(DATA, "burpbook.db")
BACKUPS = os.path.join(DATA, "backups")
MEDIA = os.path.join(DATA, "milestones")   # milestone photos, <id>.jpg; not in the SQLite snapshots
KEEP_BACKUPS = int(os.environ.get("BURPBOOK_KEEP_BACKUPS", "60"))
PORT = int(os.environ.get("PORT", "8000"))
FEED_ALERT_HOURS = float(os.environ.get("BURPBOOK_FEED_ALERT_HOURS", "4"))
# Push services want a contact for the sender: the site's own https address or a mailto: link.
PUSH_CONTACT = os.environ.get("BURPBOOK_PUSH_CONTACT", "https://burpbook.invalid")
# Shown as the installed app's name (Home Screen, notifications). The header always shows the baby's name.
APP_NAME = os.environ.get("BURPBOOK_APP_NAME", "").strip() or "BurpBook"
# Quick picks for "Who's using this phone?"; anyone else types a name.
CAREGIVERS = [c.strip()[:40] for c in os.environ.get("BURPBOOK_CAREGIVERS", "Mom,Dad").split(",") if c.strip()][:6]

SCHEMA = """
CREATE TABLE IF NOT EXISTS events(
  id      INTEGER PRIMARY KEY,
  kind    TEXT NOT NULL CHECK (kind IN ('feed', 'diaper')),
  ts      INTEGER NOT NULL,              -- epoch ms: when it happened (not when it was typed)
  data    TEXT NOT NULL DEFAULT '{}',    -- feed: types (nurse|breast|formula), side, breast_ml, formula_ml, minutes, note; diaper: wet, dirty
  by      TEXT,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  deleted INTEGER
);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE TABLE IF NOT EXISTS doses(
  id       INTEGER PRIMARY KEY,
  vaccine  TEXT NOT NULL,                -- schedule id (e.g. 'dtap') or 'other'
  name     TEXT NOT NULL,                -- display name
  dose     INTEGER,                      -- dose number in the series; null for 'other'
  given    TEXT NOT NULL,                -- YYYY-MM-DD
  product  TEXT, lot TEXT, site TEXT, provider TEXT, notes TEXT,
  by       TEXT,
  created  INTEGER NOT NULL,
  updated  INTEGER NOT NULL,
  deleted  INTEGER
);
CREATE TABLE IF NOT EXISTS milestones(
  id       INTEGER PRIMARY KEY,
  date     TEXT NOT NULL,                -- YYYY-MM-DD
  title    TEXT NOT NULL,
  notes    TEXT,
  photos   TEXT NOT NULL DEFAULT '[]',   -- JSON list of media ids, in display order
  by       TEXT,
  created  INTEGER NOT NULL,
  updated  INTEGER NOT NULL,
  deleted  INTEGER
);
CREATE TABLE IF NOT EXISTS push_subs(      -- phones with the feeding alert on
  endpoint TEXT PRIMARY KEY,
  p256dh   TEXT NOT NULL,
  auth     TEXT NOT NULL,
  by       TEXT,
  created  INTEGER NOT NULL,
  alerted  INTEGER NOT NULL DEFAULT 0     -- epoch ms of the last feeding alert this phone got
);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER);
INSERT OR IGNORE INTO meta(key, value) VALUES ('rev', 0);
"""

SETTING_KEYS = {"name", "dob", "unit", "full_name", "birth_time", "birth_weight", "birth_length", "alert_hours"}
ALERT_HOURS_RANGE = (0.5, 12)
PHOTO_SIZES = ("avatar", "full")
TIME_RE = re.compile(r"^\d{2}:\d{2}$")
DOSE_TEXT = ("product", "lot", "site", "provider", "notes")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MEDIA_RE = re.compile(r"^[0-9a-f]{24}$")
MAX_PHOTOS = 5
MAX_MEDIA_BYTES = 8 * 1024 * 1024

lock = threading.Lock()


def now_ms():
    return int(time.time() * 1000)


def connect():
    os.makedirs(DATA, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.executescript(SCHEMA)
    # 2026-12-12: a dose can be recorded as declined (given = the date it was declined)
    if "declined" not in [c[1] for c in conn.execute("PRAGMA table_info(doses)")]:
        conn.execute("ALTER TABLE doses ADD COLUMN declined INTEGER NOT NULL DEFAULT 0")
    conn.commit()
    return conn


DB = connect()
PUSH_KEY = push.load_key(os.path.join(DATA, "vapid.pem"))


def bump():
    DB.execute("UPDATE meta SET value = value + 1 WHERE key = 'rev'")


def rev():
    return DB.execute("SELECT value FROM meta WHERE key = 'rev'").fetchone()[0]


def event_out(r):
    return {"id": r["id"], "kind": r["kind"], "ts": r["ts"], "data": json.loads(r["data"]),
            "by": r["by"], "updated": r["updated"]}


def dose_out(r):
    d = {k: r[k] for k in ("id", "vaccine", "name", "dose", "given", "by", "updated") + DOSE_TEXT}
    d["declined"] = bool(r["declined"])
    return d


def milestone_out(r):
    return {"id": r["id"], "date": r["date"], "title": r["title"], "notes": r["notes"],
            "photos": json.loads(r["photos"]), "by": r["by"], "updated": r["updated"]}


def media_path(mid):
    return os.path.join(MEDIA, mid + ".jpg")


def settings():
    return {r["key"]: r["value"] for r in DB.execute("SELECT key, value FROM settings")}


def load_schedule():
    with open(SCHEDULE_PATH) as f:
        return json.load(f)


class BadRequest(Exception):
    pass


def clean_str(v, n=200):
    if v is None:
        return None
    if not isinstance(v, (str, int, float)):
        raise BadRequest("expected text")
    s = str(v).strip()[:n]
    return s or None


def clean_num(v, lo, hi):
    if v in (None, ""):
        return None
    try:
        x = float(v)
    except (TypeError, ValueError):
        raise BadRequest("expected a number")
    if not lo <= x <= hi:
        raise BadRequest("number out of range")
    x = round(x, 2)
    return int(x) if x == int(x) else x


def clean_event(body, partial=False):
    out = {}
    if not partial or "kind" in body:
        if body.get("kind") not in ("feed", "diaper"):
            raise BadRequest("kind must be feed or diaper")
        out["kind"] = body["kind"]
    if not partial or "ts" in body:
        ts = body.get("ts")
        if not isinstance(ts, (int, float)) or not 1.5e12 < ts < 4e12:
            raise BadRequest("ts must be epoch milliseconds")
        out["ts"] = int(ts)
    if "by" in body:
        out["by"] = clean_str(body.get("by"), 40)
    if not partial or "data" in body:
        d = body.get("data") or {}
        if not isinstance(d, dict):
            raise BadRequest("data must be an object")
        kind = out.get("kind") or body.get("_kind")
        if kind == "feed":
            # nurse = at the breast (no amount); breast = pumped breast milk by bottle
            types = [t for t in d.get("types", []) if t in ("nurse", "breast", "formula")]
            if not types:
                raise BadRequest("pick nursed, pumped, or formula")
            side = d.get("side") if "nurse" in types else None
            if side not in (None, "", "L", "R", "LR"):
                raise BadRequest("side must be L, R or LR")
            out["data"] = {
                "types": sorted(set(types)),
                "side": side or None,
                "breast_ml": clean_num(d.get("breast_ml"), 0, 1000) if "breast" in types else None,
                "formula_ml": clean_num(d.get("formula_ml"), 0, 1000) if "formula" in types else None,
                "minutes": clean_num(d.get("minutes"), 0, 300),
                "note": clean_str(d.get("note"), 300),
            }
        else:
            wet, dirty = bool(d.get("wet")), bool(d.get("dirty"))
            if not (wet or dirty):
                raise BadRequest("diaper must be wet, dirty, or both")
            out["data"] = {"wet": wet, "dirty": dirty, "note": clean_str(d.get("note"), 300)}
    return out


def clean_dose(body):
    vaccine = clean_str(body.get("vaccine"), 40)
    name = clean_str(body.get("name"), 80)
    given = clean_str(body.get("given"), 10)
    if not vaccine or not name:
        raise BadRequest("vaccine name is required")
    if not given or not DATE_RE.match(given):
        raise BadRequest("date given must be YYYY-MM-DD")
    dose = body.get("dose")
    if dose not in (None, ""):
        try:
            dose = int(dose)
        except (TypeError, ValueError):
            raise BadRequest("dose must be a number")
    else:
        dose = None
    out = {"vaccine": vaccine, "name": name, "dose": dose, "given": given,
           "declined": 1 if body.get("declined") else 0,
           "by": clean_str(body.get("by"), 40)}
    for k in DOSE_TEXT:
        out[k] = clean_str(body.get(k), 300)
    return out


def clean_milestone(body):
    title = clean_str(body.get("title"), 120)
    when = clean_str(body.get("date"), 10)
    if not title:
        raise BadRequest("give the milestone a name")
    if not when or not DATE_RE.match(when):
        raise BadRequest("date must be YYYY-MM-DD")
    photos = body.get("photos") or []
    if not isinstance(photos, list) or len(photos) > MAX_PHOTOS:
        raise BadRequest("up to %d photos" % MAX_PHOTOS)
    for mid in photos:
        if not isinstance(mid, str) or not MEDIA_RE.match(mid) or not os.path.isfile(media_path(mid)):
            raise BadRequest("a photo is missing; try adding it again")
    notes = body.get("notes")
    if notes is not None and not isinstance(notes, str):
        raise BadRequest("expected text")
    notes = (notes or "").strip()[:4000] or None
    return {"date": when, "title": title, "notes": notes, "photos": json.dumps(list(dict.fromkeys(photos))),
            "by": clean_str(body.get("by"), 40)}


# ---------- backups: one SQLite snapshot per day, keep KEEP_BACKUPS ----------

def backup_once():
    os.makedirs(BACKUPS, exist_ok=True)
    target = os.path.join(BACKUPS, "burpbook-%s.db" % date.today().isoformat())
    if os.path.exists(target):
        return
    with lock:
        dst = sqlite3.connect(target)
        DB.backup(dst)
        dst.close()
    files = sorted(f for f in os.listdir(BACKUPS) if f.startswith("burpbook-") and f.endswith(".db"))
    for f in files[:-KEEP_BACKUPS]:
        os.remove(os.path.join(BACKUPS, f))
    print("[backup] wrote %s" % target, flush=True)


def sweep_media():
    """Remove photos no milestone points to (deleted ones included), once they are a day old:
    uploads from a form that was never saved, or photos taken off a milestone."""
    if not os.path.isdir(MEDIA):
        return
    with lock:
        used = set()
        for (p,) in DB.execute("SELECT photos FROM milestones"):
            used.update(json.loads(p))
    cutoff = time.time() - 86400
    for f in os.listdir(MEDIA):
        mid, ext = os.path.splitext(f)
        full = os.path.join(MEDIA, f)
        if ext == ".jpg" and mid not in used and os.path.getmtime(full) < cutoff:
            os.remove(full)
            print("[media] removed unused %s" % f, flush=True)


def backup_loop():
    while True:
        for job in (backup_once, sweep_media):
            try:
                job()
            except Exception as e:  # never let a housekeeping error take the app down
                print("[%s] failed: %s" % (job.__name__, e), flush=True)
        time.sleep(3600)


# ---------- feeding alert: one push per phone when the last feed ended alert_hours() ago ----------

push_retry = {}   # endpoint -> (failures, don't try again before this epoch ms)


def alert_hours():
    """The household's choice in Settings, else BURPBOOK_FEED_ALERT_HOURS."""
    try:
        h = float(settings().get("alert_hours") or "")
    except ValueError:
        return FEED_ALERT_HOURS
    return h if ALERT_HOURS_RANGE[0] <= h <= ALERT_HOURS_RANGE[1] else FEED_ALERT_HOURS


def hours_text(h):
    return "1 hour" if h == 1 else "%g hours" % h


def clock_text(ms):
    return time.strftime("%I:%M %p", time.localtime(ms / 1000)).lstrip("0")


def feed_alert():
    """(due, message) for the latest feed, or None. Same clock as the app's "Last feed" timer: start + length."""
    r = DB.execute("SELECT ts, data FROM events WHERE kind = 'feed' AND deleted IS NULL "
                   "ORDER BY ts DESC LIMIT 1").fetchone()
    if not r:
        return None
    minutes = json.loads(r["data"]).get("minutes") or 0
    end = r["ts"] + int(minutes * 60000)
    name = settings().get("name") or "Baby"
    hours = alert_hours()
    when = "%s–%s" % (clock_text(r["ts"]), clock_text(end)) if minutes else clock_text(r["ts"])
    return end + int(hours * 3600000), {
        "title": "%s hasn't been fed in %s" % (name, hours_text(hours)),
        "body": "Last logged feed: %s. If there's been one since, log it." % when, "tag": "feed-alert"}


def push_to(sub, message):
    result = push.send(PUSH_KEY, PUSH_CONTACT, sub, message)
    who = sub["by"] or "someone"
    if result == "gone":
        with lock:
            DB.execute("DELETE FROM push_subs WHERE endpoint = ?", (sub["endpoint"],))
            DB.commit()
        print("[push] %s's phone is no longer registered; removed" % who, flush=True)
    else:
        print("[push] %s -> %s: %s" % (message["title"], who, result), flush=True)
    return result


def check_feed_alert():
    now = now_ms()
    with lock:
        alert = feed_alert()
        if not alert or alert[0] > now:
            return
        # A phone is owed an alert if the clock ran out after its last one. So: once per gap, undoing a feed doesn't
        # repeat it, and a phone that couldn't be reached is retried on its own. Correcting a feed to end later
        # restarts the clock and can alert again: better that than missing one after a feed logged late.
        owed = [dict(r) for r in DB.execute("SELECT * FROM push_subs WHERE alerted < ?", (alert[0],))]
    for sub in owed:
        fails, not_before = push_retry.get(sub["endpoint"], (0, 0))
        if now < not_before:
            continue
        result = push_to(sub, alert[1])
        if result == "ok":
            push_retry.pop(sub["endpoint"], None)
            with lock:
                DB.execute("UPDATE push_subs SET alerted = ? WHERE endpoint = ?", (now, sub["endpoint"]))
                DB.commit()
        elif result == "gone":
            push_retry.pop(sub["endpoint"], None)
        else:
            push_retry[sub["endpoint"]] = (fails + 1, now + min(60000 * 2 ** fails, 3600000))


def alert_loop():
    while True:
        try:
            check_feed_alert()
        except Exception as e:  # keep checking, whatever happens
            print("[push] check failed: %r" % e, flush=True)
        time.sleep(30)


# ---------- HTTP ----------

class Handler(BaseHTTPRequestHandler):
    server_version = "burpbook"

    def log_message(self, fmt, *args):
        if os.environ.get("BURPBOOK_ACCESS_LOG"):
            super().log_message(fmt, *args)

    # -- helpers
    def send(self, code, body=b"", ctype="application/json", extra=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if "Cache-Control" not in (extra or {}):
            self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 64 * 1024:
            raise BadRequest("request too large")
        try:
            data = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            raise BadRequest("invalid JSON")
        if not isinstance(data, dict):
            raise BadRequest("expected a JSON object")
        return data

    def route(self, method):
        u = urlparse(self.path)
        path, q = u.path, parse_qs(u.query)
        try:
            if path.startswith("/api/"):
                return self.api(method, path[5:].strip("/").split("/"), q)
            if method in ("GET", "HEAD"):
                return self.static(path)
            return self.send(405, {"error": "method not allowed"})
        except BadRequest as e:
            return self.send(400, {"error": str(e)})
        except Exception as e:
            print("[error] %s %s: %r" % (method, path, e), flush=True)
            return self.send(500, {"error": "server error"})

    do_GET = lambda self: self.route("GET")
    do_HEAD = lambda self: self.route("HEAD")
    do_POST = lambda self: self.route("POST")
    do_PUT = lambda self: self.route("PUT")
    do_DELETE = lambda self: self.route("DELETE")

    def static(self, path):
        if path in ("", "/"):
            path = "/index.html"
        full = os.path.realpath(os.path.join(STATIC, path.lstrip("/")))
        if not full.startswith(STATIC + os.sep) or not os.path.isfile(full):
            return self.send(404, "not found", "text/plain")
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if full.endswith(".webmanifest"):
            with open(full) as f:
                manifest = json.load(f)
            manifest["name"] = manifest["short_name"] = APP_NAME
            return self.send(200, json.dumps(manifest).encode(), "application/manifest+json")
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        extra = {}
        if full.endswith(".html"):
            extra["Content-Security-Policy"] = (
                "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; "
                "connect-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'")
        with open(full, "rb") as f:
            return self.send(200, f.read(), ctype, extra)

    def api(self, method, parts, q):
        head = parts[0]
        ident = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else None

        if head == "health":
            return self.send(200, {"ok": True})

        if head == "rev" and method == "GET":
            return self.send(200, {"rev": rev()})

        if head == "bootstrap" and method == "GET":
            days = min(int((q.get("days") or ["14"])[0]), 365)
            since = now_ms() - days * 86400000
            with lock:
                ev = [event_out(r) for r in DB.execute(
                    "SELECT * FROM events WHERE deleted IS NULL AND ts >= ? ORDER BY ts DESC", (since,))]
                older = DB.execute(
                    "SELECT COUNT(*) FROM events WHERE deleted IS NULL AND ts < ?", (since,)).fetchone()[0]
                doses = [dose_out(r) for r in DB.execute(
                    "SELECT * FROM doses WHERE deleted IS NULL ORDER BY given, name, dose")]
                ms = [milestone_out(r) for r in DB.execute(
                    "SELECT * FROM milestones WHERE deleted IS NULL ORDER BY date, created")]
                return self.send(200, {"rev": rev(), "settings": settings(), "events": ev,
                                       "since": since, "more": older > 0, "doses": doses,
                                       "milestones": ms, "schedule": load_schedule(),
                                       "push_key": push.b64(push.raw_public(PUSH_KEY)),
                                       "feed_alert_hours": alert_hours(),
                                       "config": {"app_name": APP_NAME, "caregivers": CAREGIVERS}})

        if head == "events":
            if method == "GET":
                before = int((q.get("before") or [str(now_ms())])[0])
                days = min(int((q.get("days") or ["14"])[0]), 365)
                since = before - days * 86400000
                with lock:
                    ev = [event_out(r) for r in DB.execute(
                        "SELECT * FROM events WHERE deleted IS NULL AND ts < ? AND ts >= ? ORDER BY ts DESC",
                        (before, since))]
                    older = DB.execute("SELECT COUNT(*) FROM events WHERE deleted IS NULL AND ts < ?",
                                       (since,)).fetchone()[0]
                return self.send(200, {"events": ev, "since": since, "more": older > 0})
            if method == "POST" and ident is None:
                e = clean_event(self.body())
                t = now_ms()
                with lock:
                    cur = DB.execute(
                        "INSERT INTO events(kind, ts, data, by, created, updated) VALUES (?,?,?,?,?,?)",
                        (e["kind"], e["ts"], json.dumps(e["data"]), e.get("by"), t, t))
                    bump()
                    DB.commit()
                    r = DB.execute("SELECT * FROM events WHERE id = ?", (cur.lastrowid,)).fetchone()
                return self.send(201, event_out(r))
            if ident is not None:
                with lock:
                    r = DB.execute("SELECT * FROM events WHERE id = ?", (ident,)).fetchone()
                if not r:
                    return self.send(404, {"error": "not found"})
                if method == "PUT":
                    b = self.body()
                    b["_kind"] = r["kind"]
                    b.pop("kind", None)
                    e = clean_event(b, partial=True)
                    sets = {"updated": now_ms()}
                    if "ts" in e:
                        sets["ts"] = e["ts"]
                    if "data" in e:
                        sets["data"] = json.dumps(e["data"])
                    if "by" in e:
                        sets["by"] = e["by"]
                    with lock:
                        DB.execute("UPDATE events SET %s WHERE id = ?" % ", ".join("%s = ?" % k for k in sets),
                                   (*sets.values(), ident))
                        bump()
                        DB.commit()
                        r = DB.execute("SELECT * FROM events WHERE id = ?", (ident,)).fetchone()
                    return self.send(200, event_out(r))
                if method == "DELETE":
                    with lock:
                        DB.execute("UPDATE events SET deleted = ?, updated = ? WHERE id = ?",
                                   (now_ms(), now_ms(), ident))
                        bump()
                        DB.commit()
                    return self.send(200, {"ok": True})
                if method == "POST" and len(parts) > 2 and parts[2] == "restore":
                    with lock:
                        DB.execute("UPDATE events SET deleted = NULL, updated = ? WHERE id = ?", (now_ms(), ident))
                        bump()
                        DB.commit()
                        r = DB.execute("SELECT * FROM events WHERE id = ?", (ident,)).fetchone()
                    return self.send(200, event_out(r))

        if head == "doses":
            if method == "POST" and ident is None:
                d = clean_dose(self.body())
                t = now_ms()
                cols = list(d.keys()) + ["created", "updated"]
                with lock:
                    cur = DB.execute("INSERT INTO doses(%s) VALUES (%s)" % (", ".join(cols), ",".join("?" * len(cols))),
                                     (*d.values(), t, t))
                    bump()
                    DB.commit()
                    r = DB.execute("SELECT * FROM doses WHERE id = ?", (cur.lastrowid,)).fetchone()
                return self.send(201, dose_out(r))
            if ident is not None:
                with lock:
                    r = DB.execute("SELECT * FROM doses WHERE id = ? AND deleted IS NULL", (ident,)).fetchone()
                if not r:
                    return self.send(404, {"error": "not found"})
                if method == "PUT":
                    d = clean_dose(self.body())
                    d["updated"] = now_ms()
                    with lock:
                        DB.execute("UPDATE doses SET %s WHERE id = ?" % ", ".join("%s = ?" % k for k in d),
                                   (*d.values(), ident))
                        bump()
                        DB.commit()
                        r = DB.execute("SELECT * FROM doses WHERE id = ?", (ident,)).fetchone()
                    return self.send(200, dose_out(r))
                if method == "DELETE":
                    with lock:
                        DB.execute("UPDATE doses SET deleted = ?, updated = ? WHERE id = ?", (now_ms(), now_ms(), ident))
                        bump()
                        DB.commit()
                    return self.send(200, {"ok": True})

        if head == "milestones":
            if method == "POST" and ident is None:
                m = clean_milestone(self.body())
                t = now_ms()
                with lock:
                    cur = DB.execute("INSERT INTO milestones(date, title, notes, photos, by, created, updated) "
                                     "VALUES (?,?,?,?,?,?,?)",
                                     (m["date"], m["title"], m["notes"], m["photos"], m["by"], t, t))
                    bump()
                    DB.commit()
                    r = DB.execute("SELECT * FROM milestones WHERE id = ?", (cur.lastrowid,)).fetchone()
                return self.send(201, milestone_out(r))
            if ident is not None:
                with lock:
                    r = DB.execute("SELECT * FROM milestones WHERE id = ?", (ident,)).fetchone()
                if not r:
                    return self.send(404, {"error": "not found"})
                if method == "PUT":
                    m = clean_milestone(self.body())  # "by" stays whoever first added it
                    with lock:
                        DB.execute("UPDATE milestones SET date = ?, title = ?, notes = ?, photos = ?, updated = ? "
                                   "WHERE id = ?", (m["date"], m["title"], m["notes"], m["photos"], now_ms(), ident))
                        bump()
                        DB.commit()
                        r = DB.execute("SELECT * FROM milestones WHERE id = ?", (ident,)).fetchone()
                    return self.send(200, milestone_out(r))
                if method == "DELETE":
                    with lock:
                        DB.execute("UPDATE milestones SET deleted = ?, updated = ? WHERE id = ?",
                                   (now_ms(), now_ms(), ident))
                        bump()
                        DB.commit()
                    return self.send(200, {"ok": True})
                if method == "POST" and len(parts) > 2 and parts[2] == "restore":
                    with lock:
                        DB.execute("UPDATE milestones SET deleted = NULL, updated = ? WHERE id = ?", (now_ms(), ident))
                        bump()
                        DB.commit()
                        r = DB.execute("SELECT * FROM milestones WHERE id = ?", (ident,)).fetchone()
                    return self.send(200, milestone_out(r))

        if head == "media":
            if method == "POST" and len(parts) == 1:
                n = int(self.headers.get("Content-Length") or 0)
                if not 0 < n <= MAX_MEDIA_BYTES:
                    raise BadRequest("photo must be under 8 MB")
                data = self.rfile.read(n)
                if data[:3] != b"\xff\xd8\xff":
                    raise BadRequest("photo must be a JPEG")
                os.makedirs(MEDIA, exist_ok=True)
                mid = secrets.token_hex(12)
                with open(media_path(mid) + ".tmp", "wb") as f:
                    f.write(data)
                os.replace(media_path(mid) + ".tmp", media_path(mid))
                return self.send(201, {"id": mid})
            if method in ("GET", "HEAD") and len(parts) == 2 and MEDIA_RE.match(parts[1]):
                if not os.path.isfile(media_path(parts[1])):
                    return self.send(404, {"error": "no such photo"})
                with open(media_path(parts[1]), "rb") as f:
                    return self.send(200, f.read(), "image/jpeg",
                                     {"Cache-Control": "private, max-age=31536000, immutable"})

        if head == "push" and len(parts) == 1:
            b = self.body()
            if method == "POST":
                sub = {"endpoint": b.get("endpoint"), "p256dh": b.get("p256dh"), "auth": b.get("auth"),
                       "by": clean_str(b.get("by"), 40)}
                if not push.valid_subscription(sub["endpoint"], sub["p256dh"], sub["auth"]):
                    raise BadRequest("this browser's notifications aren't supported")
                if b.get("hello"):  # just switched on: prove it works
                    result = push_to(sub, {"title": "Feeding alerts are on", "tag": "feed-alert-on",
                                           "body": "This phone will hear about it when the last feed ended %s ago."
                                                   % hours_text(alert_hours())})
                    if result == "gone":  # the app waits, then retries with a fresh registration
                        return self.send(410, {"error": "the phone's notification service didn't accept it"})
                    if result != "ok":
                        return self.send(502, {"error": "couldn't send a test notification; try again"})
                with lock:
                    DB.execute("INSERT INTO push_subs(endpoint, p256dh, auth, by, created) VALUES (?,?,?,?,?) "
                               "ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, "
                               "by = excluded.by", (*sub.values(), now_ms()))
                    DB.commit()
                return self.send(200, {"ok": True})
            if method == "DELETE":
                with lock:
                    DB.execute("DELETE FROM push_subs WHERE endpoint = ?", (clean_str(b.get("endpoint"), 2000),))
                    DB.commit()
                return self.send(200, {"ok": True})

        if head == "settings" and method == "PUT":
            b = self.body()
            with lock:
                for k, v in b.items():
                    if k not in SETTING_KEYS:
                        raise BadRequest("unknown setting %s" % k)
                    v = clean_str(v, 80)
                    if k == "dob" and v and not DATE_RE.match(v):
                        raise BadRequest("birth date must be YYYY-MM-DD")
                    if k == "birth_time" and v and not TIME_RE.match(v):
                        raise BadRequest("birth time must be HH:MM")
                    if k == "unit" and v not in ("oz", "ml"):
                        raise BadRequest("unit must be oz or ml")
                    if k == "alert_hours" and v:
                        try:
                            h = float(v)
                        except ValueError:
                            h = 0
                        if not ALERT_HOURS_RANGE[0] <= h <= ALERT_HOURS_RANGE[1]:
                            raise BadRequest("alert hours must be between %g and %g" % ALERT_HOURS_RANGE)
                        v = "%g" % h
                    DB.execute("INSERT INTO settings(key, value) VALUES (?, ?) "
                               "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (k, v))
                bump()
                DB.commit()
                return self.send(200, settings())

        if parts == ["photo", "icon"] and method in ("GET", "HEAD"):
            # iPhone Home Screen icon, which is also the picture on its notifications: the baby's photo if there is one
            path = os.path.join(DATA, "photo-avatar.jpg")
            if not os.path.isfile(path):
                return self.static("/icon-192.png")
            with open(path, "rb") as f:
                return self.send(200, f.read(), "image/jpeg")

        if head == "photo" and len(parts) == 2 and parts[1] in PHOTO_SIZES:
            path = os.path.join(DATA, "photo-%s.jpg" % parts[1])
            if method == "GET":
                if not os.path.isfile(path):
                    return self.send(404, {"error": "no photo"})
                with open(path, "rb") as f:
                    return self.send(200, f.read(), "image/jpeg")
            if method == "PUT":
                n = int(self.headers.get("Content-Length") or 0)
                if not 0 < n <= 4 * 1024 * 1024:
                    raise BadRequest("photo must be under 4 MB")
                data = self.rfile.read(n)
                if data[:3] != b"\xff\xd8\xff":
                    raise BadRequest("photo must be a JPEG")
                with lock:
                    with open(path + ".tmp", "wb") as f:
                        f.write(data)
                    os.replace(path + ".tmp", path)
                    DB.execute("INSERT INTO settings(key, value) VALUES ('photo', ?) "
                               "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (str(now_ms()),))
                    bump()
                    DB.commit()
                return self.send(200, {"ok": True})

        if head == "export" and method == "GET" and len(parts) == 2:
            return self.export(parts[1], q)

        return self.send(404, {"error": "not found"})

    def export(self, which, q):
        tz = (q.get("tzo") or ["0"])[0]  # browser's getTimezoneOffset(), minutes
        try:
            offset_ms = -int(tz) * 60000
        except ValueError:
            offset_ms = 0
        buf = io.StringIO()
        w = csv.writer(buf)
        with lock:
            if which == "feeds.csv":
                w.writerow(["date", "time", "kind", "nursed", "side", "pumped_ml", "formula_ml", "total_oz",
                            "minutes", "wet", "dirty", "note", "by"])
                for r in DB.execute("SELECT * FROM events WHERE deleted IS NULL ORDER BY ts"):
                    d = json.loads(r["data"])
                    local = datetime.utcfromtimestamp((r["ts"] + offset_ms) / 1000)
                    total = (d.get("breast_ml") or 0) + (d.get("formula_ml") or 0)
                    w.writerow([local.strftime("%Y-%m-%d"), local.strftime("%H:%M"), r["kind"],
                                "y" if "nurse" in d.get("types", []) else "", d.get("side") or "",
                                d.get("breast_ml") or "", d.get("formula_ml") or "",
                                round(total / 29.5735, 2) if total else "", d.get("minutes") or "",
                                "y" if d.get("wet") else "", "y" if d.get("dirty") else "",
                                d.get("note") or "", r["by"] or ""])
            elif which == "vaccines.csv":
                w.writerow(["vaccine", "dose", "status", "date", "product", "lot", "site", "provider", "notes"])
                for r in DB.execute("SELECT * FROM doses WHERE deleted IS NULL ORDER BY vaccine, dose, given"):
                    w.writerow([r["name"], r["dose"] or "", "declined" if r["declined"] else "given", r["given"], r["product"] or "", r["lot"] or "",
                                r["site"] or "", r["provider"] or "", r["notes"] or ""])
            else:
                return self.send(404, {"error": "not found"})
        name = "burpbook-%s-%s" % (which.split(".")[0], date.today().isoformat())
        return self.send(200, buf.getvalue(), "text/csv; charset=utf-8",
                         {"Content-Disposition": 'attachment; filename="%s.csv"' % name})


if __name__ == "__main__":
    mimetypes.add_type("application/javascript", ".js")
    mimetypes.add_type("image/svg+xml", ".svg")
    threading.Thread(target=backup_loop, daemon=True).start()
    threading.Thread(target=alert_loop, daemon=True).start()
    print("[burpbook] listening on :%d, data in %s" % (PORT, DB_PATH), flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
