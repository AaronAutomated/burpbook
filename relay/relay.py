#!/usr/bin/env python3
"""BurpBook relay: lets paired phones share one log without any of them being a server.

The phones encrypt everything before it leaves them; the key travels phone to phone in the pairing
code and never comes here. This relay holds opaque blobs under opaque names, hands each phone the
ones it has not seen yet, and can read none of it. Python standard library + SQLite only.

A "room" is one family's shared log. A room's id and its access token are both derived from the
pairing key on the phones; the relay stores only a hash of the token.

  PUT  /v1/rooms/<room>                    create the room, or check access to it
  GET  /v1/rooms/<room>/items?after=<seq>  items changed since <seq>   (&wait=<s> holds the reply
                                           until there is something; &not=<src> skips your own)
  POST /v1/rooms/<room>/items?src=<src>    store several small items   {"items": [{"k", "v"}]}
  PUT  /v1/rooms/<room>/items/<k>?src=     store one item, raw body    (photos)
  GET  /v1/rooms/<room>/items/<k>          fetch one item, raw body
  GET  /health
"""
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

DB_PATH = os.environ.get("RELAY_DB", "/data/relay.db")
PORT = int(os.environ.get("RELAY_PORT", "8787"))
MAX_ITEM = int(os.environ.get("RELAY_MAX_ITEM_MB", "10")) * 1024 * 1024
MAX_ROOM = int(os.environ.get("RELAY_MAX_ROOM_MB", "500")) * 1024 * 1024
IDLE_DAYS = int(os.environ.get("RELAY_IDLE_DAYS", "365"))       # rooms nobody has touched this long are removed
NEW_ROOMS_PER_HOUR = int(os.environ.get("RELAY_NEW_ROOMS_PER_HOUR", "20"))  # per address
MAX_WAITERS = int(os.environ.get("RELAY_MAX_WAITERS", "400"))   # replies held open at once
TRUST_PROXY = os.environ.get("RELAY_TRUST_PROXY", "") == "1"    # take the caller's address from X-Forwarded-For

INLINE = 16 * 1024          # items up to this size ride along in the list; larger ones are fetched one by one
PAGE_ITEMS = 500
PAGE_BYTES = 1024 * 1024
MAX_WAIT = 25
ROOM_RE = re.compile(r"^[0-9a-f]{32}$")
KEY_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
SRC_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, epoch TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, used INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS items (
  room TEXT NOT NULL, k TEXT NOT NULL, seq INTEGER NOT NULL, src TEXT, v BLOB NOT NULL, PRIMARY KEY (room, k));
CREATE INDEX IF NOT EXISTS items_seq ON items (room, seq);
"""

write_lock = threading.Lock()   # one writer at a time; a room's seq must never repeat
news = threading.Condition()    # woken on every write; held replies then look again
waiters = 0
new_rooms = {}                  # address -> times of recent room creations
local = threading.local()


def db():
    if not hasattr(local, "con"):
        local.con = sqlite3.connect(DB_PATH, timeout=30, isolation_level=None)
        local.con.execute("PRAGMA journal_mode=WAL")
        local.con.execute("PRAGMA synchronous=NORMAL")
    return local.con


class Refuse(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def hash_token(token):
    return hashlib.sha256(token.encode()).hexdigest()


def sweep():
    """Once a day: drop rooms nobody has used in IDLE_DAYS."""
    while True:
        try:
            cutoff = int(time.time()) - IDLE_DAYS * 86400
            with write_lock:
                con = db()
                con.execute("BEGIN IMMEDIATE")
                con.execute("DELETE FROM items WHERE room IN (SELECT id FROM rooms WHERE used < ?)", (cutoff,))
                con.execute("DELETE FROM rooms WHERE used < ?", (cutoff,))
                con.execute("COMMIT")
        except Exception as err:  # keep the relay up whatever happens here
            print("sweep failed:", err, flush=True)
        time.sleep(86400)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "burpbook-relay"

    def log_message(self, *args):  # no request log: nothing about who syncs when is kept
        pass

    # ---- plumbing ----
    def reply(self, status, body=None, raw=None, headers=()):
        data = raw if raw is not None else json.dumps(body if body is not None else {}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/octet-stream" if raw is not None else "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Expose-Headers", "X-Seq")
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def body(self, limit):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise Refuse(400, "bad length")
        if n < 0 or n > limit:
            self.close_connection = True  # the unread body would be taken for the next request
            raise Refuse(413, "too large")
        return self.rfile.read(n)

    def caller(self):
        if TRUST_PROXY:
            fwd = self.headers.get("X-Forwarded-For", "")
            if fwd:
                return fwd.split(",")[-1].strip()
        return self.client_address[0]

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, PUT, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def handle_any(self):
        try:
            url = urlsplit(self.path)
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            parts = [p for p in url.path.split("/") if p]
            if parts == ["health"] and self.command == "GET":
                return self.reply(200, {"ok": True})
            if len(parts) < 3 or parts[0] != "v1" or parts[1] != "rooms" or not ROOM_RE.match(parts[2]):
                raise Refuse(404, "not found")
            room, rest = parts[2], parts[3:]
            token = self.headers.get("Authorization", "")
            if not token.startswith("Bearer ") or not 20 <= len(token) <= 200:
                raise Refuse(401, "missing token")
            token = token[7:]
            src = q.get("src") or q.get("not") or ""
            if src and not SRC_RE.match(src):
                raise Refuse(400, "bad src")

            if not rest and self.command == "PUT":
                return self.open_room(room, token)
            if rest == ["items"] and self.command == "GET":
                return self.list_items(room, token, q, src)
            if rest == ["items"] and self.command == "POST":
                return self.put_many(room, token, src)
            if len(rest) == 2 and rest[0] == "items" and KEY_RE.match(rest[1]):
                if self.command == "PUT":
                    return self.put_one(room, token, rest[1], src)
                if self.command == "GET":
                    return self.get_one(room, token, rest[1])
            raise Refuse(404, "not found")
        except Refuse as err:
            self.close_connection = True  # a body may be sitting unread
            self.reply(err.status, {"error": str(err)})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as err:
            print("error:", repr(err), flush=True)
            try:
                self.reply(500, {"error": "relay error"})
            except Exception:
                pass

    do_GET = do_PUT = do_POST = handle_any

    # ---- rooms ----
    def room_row(self, room, token):
        row = db().execute("SELECT token_hash, epoch, seq, bytes FROM rooms WHERE id = ?", (room,)).fetchone()
        if not row:
            raise Refuse(404, "no such room")
        if not hmac.compare_digest(row[0], hash_token(token)):
            raise Refuse(403, "wrong token")
        return row

    def open_room(self, room, token):
        self.body(1024)
        with write_lock:
            con = db()
            row = con.execute("SELECT token_hash, epoch, seq FROM rooms WHERE id = ?", (room,)).fetchone()
            if row:
                if not hmac.compare_digest(row[0], hash_token(token)):
                    raise Refuse(403, "wrong token")
                return self.reply(200, {"epoch": row[1], "seq": row[2]})
            now = time.time()
            recent = [t for t in new_rooms.get(self.caller(), []) if t > now - 3600]
            if len(recent) >= NEW_ROOMS_PER_HOUR:
                raise Refuse(429, "too many new rooms from this address; try again later")
            new_rooms[self.caller()] = recent + [now]
            if len(new_rooms) > 10000:
                new_rooms.clear()
            epoch = secrets.token_hex(8)
            con.execute("INSERT INTO rooms (id, token_hash, epoch, created, used) VALUES (?, ?, ?, ?, ?)",
                        (room, hash_token(token), epoch, int(now), int(now)))
        self.reply(201, {"epoch": epoch, "seq": 0})

    # ---- writing ----
    def store(self, room, token, src, items):
        with write_lock:
            con = db()
            _, epoch, seq, used_bytes = self.room_row(room, token)
            con.execute("BEGIN IMMEDIATE")
            try:
                for k, v in items:
                    old = con.execute("SELECT length(v) FROM items WHERE room = ? AND k = ?", (room, k)).fetchone()
                    used_bytes += len(v) - (old[0] if old else 0)
                    if used_bytes > MAX_ROOM:
                        raise Refuse(507, "this shared log is full")
                    seq += 1
                    con.execute("INSERT OR REPLACE INTO items (room, k, seq, src, v) VALUES (?, ?, ?, ?, ?)", (room, k, seq, src or None, v))
                con.execute("UPDATE rooms SET seq = ?, bytes = ?, used = ? WHERE id = ?", (seq, used_bytes, int(time.time()), room))
                con.execute("COMMIT")
            except BaseException:
                con.execute("ROLLBACK")
                raise
        with news:
            news.notify_all()
        return {"epoch": epoch, "seq": seq}

    def put_many(self, room, token, src):
        try:
            sent = json.loads(self.body(PAGE_BYTES * 2))["items"]
            items = [(i["k"], base64.b64decode(i["v"], validate=True)) for i in sent]
        except Refuse:
            raise
        except Exception:
            raise Refuse(400, "bad items")
        if not items or len(items) > PAGE_ITEMS or any(not KEY_RE.match(k) or not v or len(v) > MAX_ITEM for k, v in items):
            raise Refuse(400, "bad items")
        self.reply(200, self.store(room, token, src, items))

    def put_one(self, room, token, k, src):
        v = self.body(MAX_ITEM)
        if not v:
            raise Refuse(400, "empty item")
        self.reply(200, self.store(room, token, src, [(k, v)]))

    # ---- reading ----
    def get_one(self, room, token, k):
        self.room_row(room, token)
        row = db().execute("SELECT v, seq FROM items WHERE room = ? AND k = ?", (room, k)).fetchone()
        if not row:
            raise Refuse(404, "no such item")
        self.reply(200, raw=bytes(row[0]), headers=[("X-Seq", str(row[1]))])

    def page(self, room, token, after, skip):
        _, epoch, _, _ = self.room_row(room, token)
        rows = db().execute("SELECT k, seq, src, length(v) FROM items WHERE room = ? AND seq > ? ORDER BY seq LIMIT ?",
                            (room, after, PAGE_ITEMS + 1)).fetchall()
        more = len(rows) > PAGE_ITEMS
        out, size, nxt = [], 0, after
        for k, s, src, n in rows[:PAGE_ITEMS]:
            if size > PAGE_BYTES:
                more = True
                break
            nxt = s
            if skip and src == skip:
                continue
            if n <= INLINE:
                v = db().execute("SELECT v FROM items WHERE room = ? AND k = ? AND seq = ?", (room, k, s)).fetchone()
                if not v:
                    continue  # replaced a moment ago; it comes round again under its new seq
                out.append({"k": k, "seq": s, "v": base64.b64encode(v[0]).decode()})
                size += n
            else:
                out.append({"k": k, "seq": s, "size": n})
        return {"epoch": epoch, "items": out, "next": nxt, "more": more}

    def list_items(self, room, token, q, skip):
        global waiters
        try:
            after = max(0, int(q.get("after", "0")))
            wait = min(MAX_WAIT, max(0, int(q.get("wait", "0"))))
        except ValueError:
            raise Refuse(400, "bad number")
        out = self.page(room, token, after, skip)
        if out["items"] or out["more"] or not wait:
            return self.reply(200, out)
        deadline = time.time() + wait
        with news:
            if waiters >= MAX_WAITERS:
                return self.reply(200, out)
            waiters += 1
        try:
            while True:
                left = deadline - time.time()
                if left <= 0:
                    break
                with news:
                    news.wait(left)
                out = self.page(room, token, out["next"], skip)
                if out["items"] or out["more"]:
                    break
        finally:
            with news:
                waiters -= 1
        self.reply(200, out)


def main():
    os.makedirs(os.path.dirname(DB_PATH) or ".", exist_ok=True)
    db().executescript(SCHEMA)
    threading.Thread(target=sweep, daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.daemon_threads = True
    print(f"burpbook relay listening on :{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
