"use strict";
/* Sharing one log between phones (phone apps only; with a server, the server is what everyone shares).

   One phone shows a pairing code, the other scans it. The code holds a random key and the address of a
   relay (relay/relay.py). From then on each phone sends its changes to the relay and collects the other's.
   Everything is encrypted on the phone with the key from the code (AES-GCM), and even the names things
   are filed under are scrambled, so the relay stores blobs it cannot read.

   Merging is "the newer change wins", per row: each feed, diaper, dose and milestone carries the time it
   was last changed. Deletes are rows marked deleted, so they travel the same way. Settings merge per setting. */
(() => {
  const L = window.Local;
  if (!L || !L.on || !window.crypto || !crypto.subtle) {
    window.Sync = { on: false, init: async () => {}, nudge() {}, onData() {}, onStatus() {}, status: () => ({ paired: false }) };
    return;
  }
  const { tx, req, bump, setURL, dropURL, share, stores } = L.store;

  const DEFAULT_RELAY = ""; // mobile/www.sh fills this in from BURPBOOK_RELAY when the app is built
  const CODE_RE = /^burpbook1:([A-Za-z0-9_-]{43}):(https?:\/\/\S+)$/;
  const MEDIA_RE = /^[0-9a-f]{24}$/;
  const INLINE = 12 * 1024; // bigger than this (photos) goes up on its own instead of in a batch
  const enc = new TextEncoder(), dec = new TextDecoder();
  const sleep = (ms, signal) => new Promise((res) => {
    const t = setTimeout(res, ms);
    if (signal) signal.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true });
  });

  /* ---------- bytes and text ---------- */
  function b64(bytes) {
    const b = new Uint8Array(bytes);
    let s = "";
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  }
  const unb64 = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
  const b64u = (bytes) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const unb64u = (str) => unb64(str.replace(/-/g, "+").replace(/_/g, "/"));
  const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const mark = () => Math.random();

  /* ---------- keys: everything comes from the one secret in the pairing code ---------- */
  let cfg = null;  // { relay, secret, device, epoch, cursor, paired } — kept in storage under "sync"
  let keys = null; // { room, token, data, names }

  async function deriveKeys(secret) {
    const base = await crypto.subtle.importKey("raw", unb64u(secret), "HKDF", false, ["deriveBits"]);
    const bits = (label, n) => crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: enc.encode("burpbook-sync-1"), info: enc.encode(label) }, base, n * 8);
    const [room, token, data, names] = await Promise.all([bits("room", 16), bits("token", 32), bits("data", 32), bits("names", 32)]);
    return {
      room: hex(room),      // where on the relay this log lives
      token: b64u(token),   // proves to the relay that this phone belongs to the room
      data: await crypto.subtle.importKey("raw", data, "AES-GCM", false, ["encrypt", "decrypt"]),
      names: await crypto.subtle.importKey("raw", names, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    };
  }
  // The relay files each thing under a name it can't trace back to "events/123".
  const nameOf = async (key) => b64u(new Uint8Array(await crypto.subtle.sign("HMAC", keys.names, enc.encode(key))).subarray(0, 18));

  // A sealed item is: version byte, 12-byte nonce, then the encrypted [length, JSON head, raw tail (photo bytes)].
  async function seal(name, head, tail) {
    const h = enc.encode(JSON.stringify(head));
    const plain = new Uint8Array(4 + h.length + (tail ? tail.byteLength : 0));
    new DataView(plain.buffer).setUint32(0, h.length);
    plain.set(h, 4);
    if (tail) plain.set(new Uint8Array(tail), 4 + h.length);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(name) }, keys.data, plain);
    const out = new Uint8Array(13 + ct.byteLength);
    out[0] = 1;
    out.set(iv, 1);
    out.set(new Uint8Array(ct), 13);
    return out;
  }
  async function unseal(name, bytes) {
    if (bytes[0] !== 1) throw new Error("unknown format");
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(1, 13), additionalData: enc.encode(name) }, keys.data, bytes.subarray(13)));
    const n = new DataView(plain.buffer).getUint32(0);
    return { head: JSON.parse(dec.decode(plain.subarray(4, 4 + n))), tail: plain.slice(4 + n) };
  }

  /* ---------- talking to the relay ---------- */
  async function relay(method, path, { json, raw, bytes, signal } = {}) {
    let r;
    try {
      r = await fetch(`${cfg.relay}/v1/rooms/${keys.room}${path}`, {
        method, signal, cache: "no-store",
        headers: { Authorization: "Bearer " + keys.token, ...(json ? { "Content-Type": "application/json" } : {}) },
        body: json ? JSON.stringify(json) : raw,
      });
    } catch (err) {
      if (signal && signal.aborted) throw err;
      throw Object.assign(new Error("the sync service can't be reached"), { offline: true });
    }
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw Object.assign(new Error(j.error || "the sync service answered " + r.status), { status: r.status });
    }
    return bytes ? new Uint8Array(await r.arrayBuffer()) : r.json();
  }

  // Only ever changed inside a transaction, so sending and receiving can't overwrite each other's update.
  const saveCfg = (patch) => tx(["kv"], "readwrite", async (s) => {
    const cur = await req(s("kv").get("sync"));
    if (!cur) return;
    cfg = { ...cur, ...patch };
    s("kv").put(cfg, "sync");
  });

  // Queue everything on this phone for sending: on pairing, and if the relay ever loses the room.
  const enqueueAll = () => tx([...stores, "media", "outbox"], "readwrite", async (s) => {
    for (const st of stores) for (const id of await req(s(st).getAllKeys())) s("outbox").put(mark(), st + "/" + id);
    for (const id of await req(s("media").getAllKeys())) s("outbox").put(mark(), "media/" + id);
    s("outbox").put(mark(), "settings");
    s("outbox").put(mark(), "photo");
  });

  // The relay forgot the room (unused for a long time, or the relay was rebuilt): start it again from this phone.
  async function reopen() {
    const j = await relay("PUT", "");
    await saveCfg({ epoch: j.epoch, cursor: 0 });
    await enqueueAll();
  }
  async function safe(fn) {
    try { return await fn(); } catch (err) {
      if (err.status !== 404 || !/room/.test(err.message)) throw err;
      await reopen();
      return fn();
    }
  }

  /* ---------- sending ---------- */
  // Reads what is to be sent. Encrypting happens afterwards: a storage transaction closes if it is kept waiting.
  const collect = (marks) => tx([...stores, "media", "kv"], "readonly", async (s) => {
    const out = [];
    for (const [key, token] of marks) {
      const [kind, id] = key.split("/");
      let head = null, tail = null;
      if (stores.includes(kind)) {
        const r = await req(s(kind).get(+id));
        if (r) head = { t: "row", s: kind, r };
      } else if (kind === "media") {
        const m = await req(s("media").get(id));
        head = m ? { t: "media", id } : { t: "media", id, gone: true };
        tail = m ? m.bytes : null;
      } else if (key === "settings") {
        const { photo, ...v } = (await req(s("kv").get("settings"))) || {};
        const at = { ...((await req(s("kv").get("settings-at"))) || {}) };
        for (const k of Object.keys(v)) at[k] = at[k] || 1; // set before changes were timed: counts as oldest
        head = { t: "settings", v, at };
      } else if (key === "photo") {
        const stamp = ((await req(s("kv").get("settings"))) || {}).photo;
        const a = await req(s("kv").get("photo-avatar")), f = await req(s("kv").get("photo-full"));
        if (stamp && a && f) {
          tail = new Uint8Array(a.byteLength + f.byteLength);
          tail.set(new Uint8Array(a), 0);
          tail.set(new Uint8Array(f), a.byteLength);
          head = { t: "photo", stamp, a: a.byteLength };
        }
      }
      out.push({ key, token, head, tail });
    }
    return out;
  });

  let pushing = false, again = false;
  async function push() {
    if (!cfg) return;
    if (pushing) { again = true; return; }
    pushing = true;
    try {
      do {
        again = false;
        for (;;) {
          const marks = await tx(["outbox"], "readonly", async (s) => {
            const ks = await req(s("outbox").getAllKeys(null, 40)), vs = await req(s("outbox").getAll(null, 40));
            return ks.map((k, i) => [k, vs[i]]);
          });
          if (!marks.length || !cfg) break;
          const batch = [];
          const done = await collect(marks);
          for (const p of done) {
            if (!p.head) continue; // nothing there any more
            const name = await nameOf(p.key), sealed = await seal(name, p.head, p.tail);
            if (sealed.length > INLINE) await relay("PUT", `/items/${name}?src=${cfg.device}`, { raw: sealed });
            else batch.push({ k: name, v: b64(sealed) });
          }
          if (batch.length) await relay("POST", `/items?src=${cfg.device}`, { json: { items: batch } });
          // Sent. Cross each off, unless it changed again in the meantime.
          await tx(["outbox"], "readwrite", async (s) => {
            for (const p of done) if ((await req(s("outbox").get(p.key))) === p.token) s("outbox").delete(p.key);
          });
        }
      } while (again);
    } finally { pushing = false; }
  }

  /* ---------- receiving ---------- */
  const newer = (theirs, mine) => !mine || theirs.updated > mine.updated
    || (theirs.updated === mine.updated && JSON.stringify(theirs) > JSON.stringify(mine)); // a tie: both phones pick the same one

  async function apply(items, cursor) {
    const show = [], hide = [];
    let resend = 0;
    const changed = await tx([...stores, "media", "kv", "outbox"], "readwrite", async (s) => {
      let n = 0, used = null;
      // The relay keeps whatever arrived last, which is not always the newest (a phone back from being offline
      // uploads its older edit). Whoever holds the newer one sends it again, so the relay ends up right too.
      const again = (key) => { s("outbox").put(mark(), key); resend++; };
      for (const { head: h, tail } of items) {
        if (h.t === "row" && stores.includes(h.s) && h.r && Number.isFinite(h.r.id) && Number.isFinite(h.r.updated)) {
          const mine = await req(s(h.s).get(h.r.id));
          if (newer(h.r, mine)) { s(h.s).put(h.r); n++; used = null; }
          else if (newer(mine, h.r)) again(h.s + "/" + h.r.id);
        } else if (h.t === "settings" && h.v && h.at) {
          const cur = (await req(s("kv").get("settings"))) || {}, at = (await req(s("kv").get("settings-at"))) || {};
          let any = false;
          if (Object.entries(at).some(([k, t]) => t > (h.at[k] || 0))) again("settings");
          for (const [k, t] of Object.entries(h.at)) {
            if (k === "photo" || !(t > (at[k] || 0))) continue;
            cur[k] = h.v[k] ?? null;
            at[k] = t;
            any = true;
          }
          if (any) { s("kv").put(cur, "settings"); s("kv").put(at, "settings-at"); n++; }
        } else if (h.t === "photo" && h.a > 0 && tail.length > h.a) {
          const cur = (await req(s("kv").get("settings"))) || {};
          if (+cur.photo > +h.stamp) again("photo");
          if (!(+h.stamp > (+cur.photo || 0))) continue;
          const a = tail.slice(0, h.a).buffer, f = tail.slice(h.a).buffer;
          s("kv").put(a, "photo-avatar");
          s("kv").put(f, "photo-full");
          s("kv").put({ ...cur, photo: String(h.stamp) }, "settings");
          show.push(["photo-avatar", a], ["photo-full", f]);
          n++;
        } else if (h.t === "media" && typeof h.id === "string" && MEDIA_RE.test(h.id)) {
          const have = await req(s("media").getKey(h.id));
          if (h.gone) {
            if (!have) continue;
            used = used || new Set((await req(s("milestones").getAll())).flatMap((m) => m.photos || []));
            if (used.has(h.id)) s("outbox").put(mark(), "media/" + h.id); // a milestone here still shows it: send it back
            else { s("media").delete(h.id); hide.push("media/" + h.id); n++; }
          } else if (!have && tail.length) {
            s("media").put({ bytes: tail.buffer, created: Date.now() }, h.id);
            show.push(["media/" + h.id, tail.buffer]);
            n++;
          }
        }
      }
      const cur = await req(s("kv").get("sync"));
      if (cur && cursor != null) { cfg = { ...cur, cursor }; s("kv").put(cfg, "sync"); }
      if (n) await bump(s);
      return n;
    });
    if (resend) nudge();
    for (const [key, bytes] of show) setURL(key, bytes);
    for (const key of hide) dropURL(key);
    return changed;
  }

  async function pull(wait, signal) {
    const j = await relay("GET", `/items?after=${cfg.cursor}&not=${cfg.device}${wait ? "&wait=25" : ""}`, { signal });
    if (j.epoch !== cfg.epoch) { // not the room this phone last spoke to: offer it everything again
      await saveCfg({ epoch: j.epoch, cursor: 0 });
      await enqueueAll();
      nudge();
      return { more: true, n: 0 };
    }
    const got = [];
    for (const it of j.items) {
      try {
        const bytes = it.v ? unb64(it.v) : await relay("GET", "/items/" + it.k, { bytes: true, signal });
        got.push(await unseal(it.k, bytes));
      } catch (err) {
        if (err.offline || (signal && signal.aborted) || (err.status && err.status !== 404)) throw err;
        // unreadable or just replaced: leave it, the rest still counts
      }
    }
    const n = await apply(got, j.next);
    if (n) for (const fn of dataFns) fn();
    return { more: j.more, n: j.items.length, live: !!j.live };
  }

  /* ---------- keeping in step while the app is open ---------- */
  let run = null, lastOk = 0, problem = "", nudgeTimer = null;
  const dataFns = [], statusFns = [];
  const tell = () => { for (const fn of statusFns) fn(); };
  const good = () => { lastOk = Date.now(); if (problem) { problem = ""; } tell(); };
  const bad = (err) => { if (!cfg) return; problem = err.message; tell(); };

  /* Some relays (the Cloudflare one) offer a live connection that says "changed" the moment another phone
     writes. Others (relay.py) hold the request open instead. The loop below works with either. */
  let live = null, poked = false, wake = null, lastListen = 0;
  const poke = () => { poked = true; if (wake) wake(); };
  function listen(ctl) {
    if (live || !cfg || Date.now() - lastListen < 10000) return; // one attempt every 10 s at most
    lastListen = Date.now();
    let ws;
    try { ws = new WebSocket(cfg.relay.replace(/^http/, "ws") + `/v1/rooms/${keys.room}/live`); } catch (_) { return; }
    const beat = setInterval(() => { if (ws.readyState === 1) ws.send("ping"); }, 30000); // quiet links get dropped
    live = ws;
    ws.onopen = () => ws.send(JSON.stringify({ token: keys.token, src: cfg.device }));
    ws.onmessage = (e) => { if (e.data === "ok" || e.data === "changed") poke(); };
    ws.onclose = ws.onerror = () => { clearInterval(beat); if (live === ws) live = null; poke(); };
    ctl.signal.addEventListener("abort", () => { try { ws.close(); } catch (_) { /* never opened */ } }, { once: true });
  }
  // Rest until the relay says something changed, or for at most ms.
  const rest = (ms, signal) => new Promise((res) => {
    if (poked || signal.aborted) return res();
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); wake = null; res(); }
    wake = done;
    signal.addEventListener("abort", done, { once: true });
  });

  function start() {
    if (!cfg || run || document.visibilityState !== "visible") return;
    const ctl = run = new AbortController();
    (async () => {
      let wait = false, pause = 2000, canLive = false;
      while (!ctl.signal.aborted && cfg) {
        try {
          if (!wait) await safe(push);
          const began = Date.now();
          poked = false;
          const r = await safe(() => pull(wait && !canLive, ctl.signal));
          if (ctl.signal.aborted) break;
          good();
          pause = 2000;
          canLive = r.live;
          wait = !r.more;
          if (!wait) continue;
          if (canLive) {
            listen(ctl);
            await rest(live && live.readyState === 1 ? 120000 : 10000, ctl.signal); // connected: just a safety check now and then
          } else if (!r.n && Date.now() - began < 1500) {
            await sleep(10000, ctl.signal); // a relay too busy to hold the request open answers at once: don't hammer it
          }
        } catch (err) {
          if (ctl.signal.aborted) break;
          bad(err);
          await sleep(pause, ctl.signal);
          pause = Math.min(pause * 2, 60000);
          wait = false;
        }
      }
    })();
  }
  function stop() { if (run) run.abort(); run = null; lastListen = 0; }

  // Something changed on this phone: send it shortly (a pause, so a burst of changes goes up together).
  function nudge() {
    if (!cfg) return;
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(() => { safe(push).then(good, bad); }, 300);
  }

  /* ---------- pairing ---------- */
  function cleanRelay(url) {
    url = String(url || "").trim().replace(/\/+$/, "");
    if (!/^https:\/\/[^\s/]+/.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url)) throw new Error("The sync service address must start with https://");
    return url;
  }

  async function begin(secret, url) {
    if (cfg) throw new Error("This phone is already sharing. Stop sharing first.");
    cfg = { relay: url, secret, device: b64u(crypto.getRandomValues(new Uint8Array(9))), epoch: null, cursor: 0, paired: Date.now() };
    try {
      keys = await deriveKeys(secret);
      cfg.epoch = (await relay("PUT", "")).epoch;
    } catch (err) {
      cfg = keys = null;
      throw new Error(err.offline ? "Couldn't reach the sync service. Check the address and the connection." : "The sync service said: " + err.message);
    }
    await tx(["kv"], "readwrite", async (s) => { s("kv").put(cfg, "sync"); });
    share(true);
    await enqueueAll();
    localStorage.setItem("burpbook.relay", url);
  }

  // This phone starts sharing. Returns the pairing code to show the other phone.
  async function host(url) {
    await begin(b64u(crypto.getRandomValues(new Uint8Array(32))), cleanRelay(url));
    start();
    nudge();
    return code();
  }
  const code = () => (cfg ? `burpbook1:${cfg.secret}:${cfg.relay}` : "");

  // This phone joins using the other phone's code. Both logs end up combined on both.
  async function join(text) {
    const m = CODE_RE.exec(String(text || "").trim());
    if (!m) throw new Error("That isn't a BurpBook pairing code.");
    await begin(m[1], cleanRelay(m[2]));
    try {
      let r;
      do { r = await pull(false); } while (r.more);
      good();
    } catch (err) { bad(err); }
    start();
    nudge();
  }

  async function leave() {
    stop();
    clearTimeout(nudgeTimer);
    cfg = keys = null;
    share(false);
    await tx(["kv", "outbox"], "readwrite", async (s) => { s("kv").delete("sync"); s("outbox").clear(); });
    lastOk = 0;
    problem = "";
    tell();
  }

  async function init() {
    cfg = (await tx(["kv"], "readonly", (s) => req(s("kv").get("sync")))) || null;
    if (cfg) {
      keys = await deriveKeys(cfg.secret);
      share(true);
    }
    document.addEventListener("visibilitychange", () => (document.visibilityState === "visible" ? start() : stop()));
    window.addEventListener("online", () => { stop(); start(); });
    start();
  }

  /* ---------- the code as a picture, and reading one with the camera ---------- */
  const loaded = {};
  const need = (src) => loaded[src] || (loaded[src] = new Promise((res, rej) => {
    const el = Object.assign(document.createElement("script"), { src });
    el.onload = res;
    el.onerror = () => { delete loaded[src]; rej(new Error("A part of the app is missing (" + src + ").")); };
    document.head.append(el);
  }));

  async function qr(text) {
    await need("/vendor/qrcode.js");
    const q = window.qrcode(0, "M");
    q.addData(text);
    q.make();
    return q.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
  }

  // Shows the camera in <video> and answers with the first pairing code it sees; null if stopped first.
  async function scan(video, signal) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("The camera isn't available here. Paste the code instead.");
    await need("/vendor/jsQR.js");
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false }); }
    catch (_) { throw new Error("The camera is blocked. Allow it in the phone's settings, or paste the code instead."); }
    try {
      video.srcObject = stream;
      await video.play();
      const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d", { willReadFrequently: true });
      while (!signal.aborted) {
        await sleep(150, signal);
        if (signal.aborted || video.readyState < 2 || !video.videoWidth) continue;
        const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const px = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const found = (window.jsQR.default || window.jsQR)(px.data, px.width, px.height, { inversionAttempts: "dontInvert" });
        if (found && CODE_RE.test(found.data)) return found.data;
      }
      return null;
    } finally {
      stream.getTracks().forEach((t) => t.stop());
      video.srcObject = null;
    }
  }

  window.Sync = {
    on: true, init, nudge, host, join, leave, code, qr, scan,
    // For backup.js: merge entries from a backup file by the same rules, then pass them on if this phone shares.
    merge: (items) => apply(items, null),
    requeue: async () => { if (cfg) { await enqueueAll(); nudge(); } },
    defaultRelay: () => DEFAULT_RELAY || localStorage.getItem("burpbook.relay") || "",
    status: () => ({ paired: !!cfg, relay: cfg ? cfg.relay : "", last: lastOk, problem }),
    onData: (fn) => dataFns.push(fn),
    onStatus: (fn) => statusFns.push(fn),
  };
})();
