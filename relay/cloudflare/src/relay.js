/* BurpBook relay on Cloudflare Workers: the same job and the same HTTP API as ../relay.py, with no
   server to look after.

   Each room (one family's shared log) is its own Durable Object with its own small SQLite database.
   The phones encrypt everything before sending, so what is stored here is unreadable blobs under
   scrambled names. Instead of holding requests open, phones keep a WebSocket to their room and are
   told "changed" when another phone writes; Cloudflare lets the room sleep in between.

     PUT  /v1/rooms/<room>                    create the room, or check access to it
     GET  /v1/rooms/<room>/items?after=<seq>  items changed since <seq>   (&not=<src> skips your own)
     POST /v1/rooms/<room>/items?src=<src>    store several small items   {"items": [{"k", "v"}]}
     PUT  /v1/rooms/<room>/items/<k>?src=     store one item, raw body    (photos)
     GET  /v1/rooms/<room>/items/<k>          fetch one item, raw body
     GET  /v1/rooms/<room>/live               WebSocket: send {"token", "src"}, then receive "changed"
     GET  /health
*/
import { DurableObject } from "cloudflare:workers";

const ROOM_RE = /^[0-9a-f]{32}$/;
const KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SRC_RE = /^[A-Za-z0-9_-]{1,32}$/;
const INLINE = 16 * 1024;       // items up to this size ride along in the list; larger ones are fetched one by one
const PAGE_ITEMS = 500;
const PAGE_BYTES = 1024 * 1024;
const CHUNK = 1024 * 1024;      // a stored value may not exceed 2 MB, so large items are kept in pieces
const MAX_SOCKETS = 40;         // per room
const DAY = 86400000;

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "X-Seq" };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
const refuse = (status, message) => json(status, { error: message });
const num = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fallback);

async function hashToken(token) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function b64(bytes) {
  const b = new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(str) {
  if (typeof str !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(str) || str.length % 4) throw new Error("bad base64");
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...CORS, "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400" } });
    }
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length === 1 && parts[0] === "health" && request.method === "GET") return json(200, { ok: true });
    if (parts.length < 3 || parts[0] !== "v1" || parts[1] !== "rooms" || !ROOM_RE.test(parts[2])) return refuse(404, "not found");
    if (Number(request.headers.get("Content-Length") || 0) > num(env.MAX_ITEM_MB, 10) * 1024 * 1024) return refuse(413, "too large");

    const room = env.ROOMS.get(env.ROOMS.idFromName(parts[2]));
    const headers = new Headers(request.headers);
    headers.delete("X-Create"); // only this Worker may say a new room is allowed
    if (parts.length === 3 && request.method === "PUT") {
      const first = await room.fetch(new Request(request.url, { method: "PUT", headers }));
      if (first.status !== 428) return first; // the room exists (or the token was wrong)
      const caller = request.headers.get("CF-Connecting-IP") || "unknown";
      const allowed = await env.GATES.get(env.GATES.idFromName(caller)).allow(num(env.NEW_ROOMS_PER_HOUR, 20));
      if (!allowed) return refuse(429, "too many new rooms from this address; try again later");
      headers.set("X-Create", "1");
      return room.fetch(new Request(request.url, { method: "PUT", headers }));
    }
    return room.fetch(new Request(request, { headers }));
  },
};

/* One room: the encrypted items of one shared log, and the phones currently listening for changes. */
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v);
      CREATE TABLE IF NOT EXISTS items (k TEXT PRIMARY KEY, seq INTEGER NOT NULL, src TEXT, size INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS items_seq ON items (seq);
      CREATE TABLE IF NOT EXISTS parts (k TEXT NOT NULL, n INTEGER NOT NULL, v BLOB NOT NULL, PRIMARY KEY (k, n));`);
    // Phones send "ping" to keep the connection alive; answered without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  meta(k) {
    const rows = this.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray();
    return rows.length ? rows[0].v : null;
  }
  setMeta(k, v) { this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, v); }
  // Rooms nobody has touched for IDLE_DAYS are emptied (see alarm). Every use pushes that date back.
  touch() { return this.ctx.storage.setAlarm(Date.now() + num(this.env.IDLE_DAYS, 365) * DAY); }

  async fetch(request) {
    const url = new URL(request.url);
    const rest = url.pathname.split("/").filter(Boolean).slice(3);
    const have = this.meta("token");

    if (rest.length === 1 && rest[0] === "live" && request.headers.get("Upgrade") === "websocket") {
      if (!have) return refuse(404, "no such room");
      if (this.ctx.getWebSockets().length >= MAX_SOCKETS) return refuse(429, "too many phones connected");
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]); // it proves itself with its first message
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    const auth = request.headers.get("Authorization") || "";
    if (!auth.startsWith("Bearer ") || auth.length < 20 || auth.length > 200) return refuse(401, "missing token");
    const given = await hashToken(auth.slice(7));
    const src = url.searchParams.get("src") || url.searchParams.get("not") || "";
    if (src && !SRC_RE.test(src)) return refuse(400, "bad src");

    if (!rest.length && request.method === "PUT") {
      if (have) return have === given ? json(200, { epoch: this.meta("epoch"), seq: this.meta("seq"), live: true }) : refuse(403, "wrong token");
      if (request.headers.get("X-Create") !== "1") return refuse(428, "no such room");
      const epoch = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
      this.ctx.storage.transactionSync(() => { this.setMeta("token", given); this.setMeta("epoch", epoch); this.setMeta("seq", 0); this.setMeta("bytes", 0); });
      await this.touch();
      return json(201, { epoch, seq: 0, live: true });
    }

    if (!have) return refuse(404, "no such room");
    if (have !== given) return refuse(403, "wrong token");

    if (rest.length === 1 && rest[0] === "items" && request.method === "GET") {
      const after = Number(url.searchParams.get("after") || 0);
      if (!Number.isInteger(after) || after < 0) return refuse(400, "bad number");
      return json(200, this.page(after, src));
    }
    if (rest.length === 1 && rest[0] === "items" && request.method === "POST") {
      let items;
      try { items = (await request.json()).items.map((i) => [i.k, unb64(i.v)]); } catch (_) { return refuse(400, "bad items"); }
      const max = num(this.env.MAX_ITEM_MB, 10) * 1024 * 1024;
      if (!items.length || items.length > PAGE_ITEMS || items.some(([k, v]) => typeof k !== "string" || !KEY_RE.test(k) || !v.length || v.length > max)) return refuse(400, "bad items");
      return this.store(src, items);
    }
    if (rest.length === 2 && rest[0] === "items" && KEY_RE.test(rest[1])) {
      if (request.method === "PUT") {
        const v = new Uint8Array(await request.arrayBuffer());
        if (!v.length) return refuse(400, "empty item");
        if (v.length > num(this.env.MAX_ITEM_MB, 10) * 1024 * 1024) return refuse(413, "too large");
        return this.store(src, [[rest[1], v]]);
      }
      if (request.method === "GET") {
        const row = this.sql.exec("SELECT seq FROM items WHERE k = ?", rest[1]).toArray()[0];
        if (!row) return refuse(404, "no such item");
        return new Response(this.read(rest[1]), { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store", "X-Seq": String(row.seq), ...CORS } });
      }
    }
    return refuse(404, "not found");
  }

  read(k) {
    const parts = this.sql.exec("SELECT v FROM parts WHERE k = ? ORDER BY n", k).toArray().map((r) => new Uint8Array(r.v));
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  async store(src, items) {
    const limit = num(this.env.MAX_ROOM_MB, 200) * 1024 * 1024;
    let seq = this.meta("seq"), bytes = this.meta("bytes"), full = false;
    try {
      this.ctx.storage.transactionSync(() => {
        for (const [k, v] of items) {
          const old = this.sql.exec("SELECT size FROM items WHERE k = ?", k).toArray()[0];
          bytes += v.length - (old ? old.size : 0);
          if (bytes > limit) { full = true; throw new Error("full"); } // undoes the whole batch
          seq += 1;
          this.sql.exec("DELETE FROM parts WHERE k = ?", k);
          for (let n = 0, at = 0; at < v.length; n++, at += CHUNK) this.sql.exec("INSERT INTO parts (k, n, v) VALUES (?, ?, ?)", k, n, v.slice(at, at + CHUNK).buffer);
          this.sql.exec("INSERT OR REPLACE INTO items (k, seq, src, size) VALUES (?, ?, ?, ?)", k, seq, src || null, v.length);
        }
        this.setMeta("seq", seq);
        this.setMeta("bytes", bytes);
      });
    } catch (err) {
      if (full) return refuse(507, "this shared log is full");
      throw err;
    }
    await this.touch();
    for (const ws of this.ctx.getWebSockets()) {
      const who = ws.deserializeAttachment();
      if (who && who.ok && who.src !== src) { try { ws.send("changed"); } catch (_) { /* it has gone */ } }
    }
    return json(200, { epoch: this.meta("epoch"), seq });
  }

  page(after, skip) {
    const rows = this.sql.exec("SELECT k, seq, src, size FROM items WHERE seq > ? ORDER BY seq LIMIT ?", after, PAGE_ITEMS + 1).toArray();
    let more = rows.length > PAGE_ITEMS, size = 0, next = after;
    const out = [];
    for (const r of rows.slice(0, PAGE_ITEMS)) {
      if (size > PAGE_BYTES) { more = true; break; }
      next = r.seq;
      if (skip && r.src === skip) continue;
      if (r.size <= INLINE) { out.push({ k: r.k, seq: r.seq, v: b64(this.read(r.k)) }); size += r.size; }
      else out.push({ k: r.k, seq: r.seq, size: r.size });
    }
    return { epoch: this.meta("epoch"), items: out, next, more, live: true };
  }

  async webSocketMessage(ws, message) {
    const who = ws.deserializeAttachment();
    if (who && who.ok) return;
    try {
      const m = JSON.parse(message);
      if (typeof m.token === "string" && (await hashToken(m.token)) === this.meta("token")) {
        ws.serializeAttachment({ ok: true, src: SRC_RE.test(m.src || "") ? m.src : "" });
        ws.send("ok");
        return;
      }
    } catch (_) { /* not ours */ }
    ws.close(4003, "wrong token");
  }
  webSocketClose(ws) { try { ws.close(1000, "bye"); } catch (_) { /* already closed */ } }
  webSocketError(ws) { try { ws.close(1011, "error"); } catch (_) { /* already closed */ } }

  // Nobody has used this room for IDLE_DAYS. If the phones come back they rebuild it from their own copies.
  async alarm() {
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(1001, "room closed"); } catch (_) { /* gone */ } }
    this.sql.exec("DELETE FROM parts; DELETE FROM items; DELETE FROM meta;");
  }
}

/* Limits how many new rooms one address can create per hour. One tiny object per address, gone after two hours. */
export class Gate extends DurableObject {
  async allow(limit) {
    const now = Date.now();
    const times = ((await this.ctx.storage.get("t")) || []).filter((t) => t > now - 3600000);
    if (times.length >= limit) return false;
    times.push(now);
    await this.ctx.storage.put("t", times);
    await this.ctx.storage.setAlarm(now + 2 * 3600000);
    return true;
  }
  async alarm() { await this.ctx.storage.deleteAll(); }
}
