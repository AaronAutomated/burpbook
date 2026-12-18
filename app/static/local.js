"use strict";
/* BurpBook on this device. The phone apps have no server, so this answers the same API as server.py
   from IndexedDB on the phone: same paths, same validation, same replies. Photos are stored here too.
   On the web it does nothing unless localStorage "burpbook.mode" is "local" (used for testing). */
(() => {
  const cap = window.Capacitor;
  const native = !!(cap && cap.isNativePlatform && cap.isNativePlatform());
  const on = native || localStorage.getItem("burpbook.mode") === "local";
  const plugin = (name) => (native && cap.Plugins && cap.Plugins[name]) || null;

  const DAY = 86400000;
  const FEED_ALERT_HOURS = 4, ALERT_HOURS_RANGE = [0.5, 12]; // the default, and what Settings may change it to
  const MAX_PHOTOS = 5;
  const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const TIME_RE = /^\d{2}:\d{2}$/;
  const MEDIA_RE = /^[0-9a-f]{24}$/;
  const SETTING_KEYS = ["name", "dob", "unit", "full_name", "birth_time", "birth_weight", "birth_length", "alert_hours"];
  const alertHours = (settings) => {
    const h = parseFloat(settings && settings.alert_hours);
    return h >= ALERT_HOURS_RANGE[0] && h <= ALERT_HOURS_RANGE[1] ? h : FEED_ALERT_HOURS;
  };
  const hoursText = (h) => (h === 1 ? "1 hour" : h + " hours");
  const DOSE_TEXT = ["product", "lot", "site", "provider", "notes"];
  const CONFIG = { app_name: "BurpBook", caregivers: ["Mom", "Dad"] };

  function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }

  /* ---------- storage ---------- */
  let opening;
  const open = () => opening || (opening = new Promise((res, rej) => {
    const r = indexedDB.open("burpbook", 2);
    r.onupgradeneeded = () => {
      const have = r.result.objectStoreNames;
      for (const s of ["events", "doses", "milestones"]) if (!have.contains(s)) r.result.createObjectStore(s, { keyPath: "id" });
      // media: id -> { bytes, created }.  kv: settings, settings-at, rev, photo-avatar, photo-full, sync.
      // outbox: names of things changed here that paired phones have not been sent yet (see sync.js).
      for (const s of ["media", "kv", "outbox"]) if (!have.contains(s)) r.result.createObjectStore(s);
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  // One transaction per call: everything in fn commits together or not at all.
  async function tx(stores, mode, fn) {
    if (mode === "readwrite" && !stores.includes("outbox")) stores = [...stores, "outbox"];
    const t = (await open()).transaction(stores, mode);
    const done = new Promise((res, rej) => {
      t.oncomplete = () => res();
      t.onerror = t.onabort = () => rej(t.error || new Error("couldn't save on this phone"));
    });
    let out;
    try { out = await fn((name) => t.objectStore(name)); } catch (err) { try { t.abort(); } catch (_) { /* already over */ } done.catch(() => {}); throw err; }
    await done;
    return out;
  }
  // Row ids are made here, not counted up, so two phones can never hand out the same one (needed to sync phones later).
  const newId = () => Date.now() * 1024 + Math.floor(Math.random() * 1024);
  const bump = async (s) => s("kv").put(((await req(s("kv").get("rev"))) || 0) + 1, "rev");
  // While this phone shares its log, every change is noted so sync.js can send it. The value is a fresh token:
  // if the same thing changes again while it is being sent, the note survives.
  let shared = false;
  const dirty = (s, key) => { if (shared) { s("outbox").put(Math.random(), key); window.Sync.nudge(); } };
  const bytesOf = (blob) => new Response(blob).arrayBuffer();
  const isJpeg = (buf) => { const b = new Uint8Array(buf, 0, Math.min(3, buf.byteLength)); return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff; };

  /* ---------- cleaning, as in server.py ---------- */
  function cleanStr(v, n = 200) {
    if (v == null) return null;
    if (!["string", "number"].includes(typeof v)) fail("expected text");
    return String(v).trim().slice(0, n) || null;
  }
  function cleanNum(v, lo, hi) {
    if (v == null || v === "") return null;
    const x = Number(v);
    if (!Number.isFinite(x)) fail("expected a number");
    if (x < lo || x > hi) fail("number out of range");
    return Math.round(x * 100) / 100;
  }
  function cleanEvent(body, partial, existingKind) {
    const out = {};
    if (!partial) {
      if (!["feed", "diaper"].includes(body.kind)) fail("kind must be feed or diaper");
      out.kind = body.kind;
    }
    if (!partial || "ts" in body) {
      if (typeof body.ts !== "number" || !(body.ts > 1.5e12 && body.ts < 4e12)) fail("ts must be epoch milliseconds");
      out.ts = Math.trunc(body.ts);
    }
    if ("by" in body) out.by = cleanStr(body.by, 40);
    if (!partial || "data" in body) {
      const d = body.data || {};
      if (typeof d !== "object" || Array.isArray(d)) fail("data must be an object");
      if ((out.kind || existingKind) === "feed") {
        // nurse = at the breast (no amount); breast = pumped breast milk by bottle
        const types = [...new Set((d.types || []).filter((t) => ["nurse", "breast", "formula"].includes(t)))].sort();
        if (!types.length) fail("pick nursed, pumped, or formula");
        const side = types.includes("nurse") ? d.side : null;
        if (![null, undefined, "", "L", "R", "LR"].includes(side)) fail("side must be L, R or LR");
        out.data = {
          types,
          side: side || null,
          breast_ml: types.includes("breast") ? cleanNum(d.breast_ml, 0, 1000) : null,
          formula_ml: types.includes("formula") ? cleanNum(d.formula_ml, 0, 1000) : null,
          minutes: cleanNum(d.minutes, 0, 300),
          note: cleanStr(d.note, 300),
        };
      } else {
        const wet = !!d.wet, dirty = !!d.dirty;
        if (!wet && !dirty) fail("diaper must be wet, dirty, or both");
        out.data = { wet, dirty, note: cleanStr(d.note, 300) };
      }
    }
    return out;
  }
  function cleanDose(body) {
    const vaccine = cleanStr(body.vaccine, 40), name = cleanStr(body.name, 80), given = cleanStr(body.given, 10);
    if (!vaccine || !name) fail("vaccine name is required");
    if (!given || !DATE_RE.test(given)) fail("date given must be YYYY-MM-DD");
    let dose = null;
    if (body.dose != null && body.dose !== "") {
      dose = parseInt(body.dose, 10);
      if (!Number.isFinite(dose)) fail("dose must be a number");
    }
    const out = { vaccine, name, dose, given, declined: !!body.declined, by: cleanStr(body.by, 40) };
    for (const k of DOSE_TEXT) out[k] = cleanStr(body[k], 300);
    return out;
  }
  async function cleanMilestone(body, s) {
    const title = cleanStr(body.title, 120), date = cleanStr(body.date, 10);
    if (!title) fail("give the milestone a name");
    if (!date || !DATE_RE.test(date)) fail("date must be YYYY-MM-DD");
    const photos = body.photos || [];
    if (!Array.isArray(photos) || photos.length > MAX_PHOTOS) fail(`up to ${MAX_PHOTOS} photos`);
    for (const id of photos) {
      if (typeof id !== "string" || !MEDIA_RE.test(id) || !(await req(s("media").getKey(id)))) fail("a photo is missing; try adding it again");
    }
    if (body.notes != null && typeof body.notes !== "string") fail("expected text");
    return { date, title, notes: (body.notes || "").trim().slice(0, 4000) || null, photos: [...new Set(photos)], by: cleanStr(body.by, 40) };
  }

  const eventOut = (r) => ({ id: r.id, kind: r.kind, ts: r.ts, data: r.data, by: r.by ?? null, updated: r.updated });
  const doseOut = (r) => ({ id: r.id, vaccine: r.vaccine, name: r.name, dose: r.dose, given: r.given, by: r.by, updated: r.updated,
    product: r.product, lot: r.lot, site: r.site, provider: r.provider, notes: r.notes, declined: !!r.declined });
  const milestoneOut = (r) => ({ id: r.id, date: r.date, title: r.title, notes: r.notes, photos: r.photos, by: r.by, updated: r.updated });
  const live = (rows) => rows.filter((r) => !r.deleted);
  const text = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  /* ---------- picture addresses: the page needs a URL for each stored photo ---------- */
  const urls = new Map();
  function setURL(key, bytes) {
    if (urls.has(key)) URL.revokeObjectURL(urls.get(key));
    urls.set(key, URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" })));
  }
  async function refreshURLs() {
    await tx(["media", "kv"], "readonly", async (s) => {
      const ids = await req(s("media").getAllKeys());
      for (const id of ids) if (!urls.has("media/" + id)) setURL("media/" + id, (await req(s("media").get(id))).bytes);
      for (const size of ["avatar", "full"]) {
        if (urls.has("photo-" + size)) continue;
        const bytes = await req(s("kv").get("photo-" + size));
        if (bytes) setURL("photo-" + size, bytes);
      }
    });
  }
  const url = (key) => urls.get(key) || "";

  // Photos no milestone points to (deleted ones included), a day old: a form that was never saved, or a photo taken off.
  async function sweepMedia() {
    await tx(["media", "milestones"], "readwrite", async (s) => {
      const used = new Set((await req(s("milestones").getAll())).flatMap((m) => m.photos));
      for (const id of await req(s("media").getAllKeys())) {
        if (used.has(id)) continue;
        if ((await req(s("media").get(id))).created < Date.now() - DAY) { s("media").delete(id); urls.delete("media/" + id); dirty(s, "media/" + id); }
      }
    });
  }

  /* ---------- the API ---------- */
  let schedule;
  const loadSchedule = async () => schedule || (schedule = await (await fetch("/schedule.json")).json());

  async function eventsBetween(since, before) {
    const all = live(await tx(["events"], "readonly", (s) => req(s("events").getAll())));
    return {
      events: all.filter((e) => e.ts >= since && e.ts < before).sort((a, b) => b.ts - a.ts || b.id - a.id).map(eventOut),
      more: all.some((e) => e.ts < since),
    };
  }

  // Soft delete and restore are the same for every kind of row.
  async function mark(store, id, deleted, out) {
    return tx([store, "kv"], "readwrite", async (s) => {
      const r = await req(s(store).get(id));
      if (!r) fail("not found", 404);
      const t = Date.now();
      Object.assign(r, { deleted: deleted ? t : null, updated: t });
      s(store).put(r);
      dirty(s, store + "/" + id);
      await bump(s);
      return deleted ? { ok: true } : out(r);
    });
  }

  async function api(method, path, body) {
    const [route, query] = path.split("?");
    const q = new URLSearchParams(query || "");
    const parts = route.split("/").filter(Boolean);
    const head = parts[0];
    const id = parts.length > 1 && /^\d+$/.test(parts[1]) ? +parts[1] : null;
    const restore = method === "POST" && parts[2] === "restore";
    body = body ? JSON.parse(JSON.stringify(body)) : {};
    const days = Math.min(parseInt(q.get("days") ?? "14", 10) || 0, 365);
    const now = Date.now();

    if (head === "rev" && method === "GET") return { rev: (await tx(["kv"], "readonly", (s) => req(s("kv").get("rev")))) || 0 };

    if (head === "bootstrap" && method === "GET") {
      const since = now - days * DAY;
      const [doses, milestones, settings, rev] = await tx(["doses", "milestones", "kv"], "readonly", async (s) => [
        await req(s("doses").getAll()), await req(s("milestones").getAll()), await req(s("kv").get("settings")), await req(s("kv").get("rev"))]);
      await refreshURLs();
      sweepMedia().catch(() => {});
      return {
        rev: rev || 0, settings: settings || {}, since, ...(await eventsBetween(since, Infinity)),
        doses: live(doses).sort((a, b) => text(a.given, b.given) || text(a.name, b.name) || (a.dose || 0) - (b.dose || 0)).map(doseOut),
        milestones: live(milestones).sort((a, b) => text(a.date, b.date) || a.created - b.created).map(milestoneOut),
        schedule: await loadSchedule(), push_key: null, feed_alert_hours: alertHours(settings), config: CONFIG,
      };
    }

    if (head === "events") {
      if (method === "GET") {
        const before = parseInt(q.get("before") ?? String(now), 10);
        const since = before - days * DAY;
        return { since, ...(await eventsBetween(since, before)) };
      }
      if (method === "POST" && id == null) {
        const e = cleanEvent(body, false);
        return tx(["events", "kv"], "readwrite", async (s) => {
          const row = { id: newId(), kind: e.kind, ts: e.ts, data: e.data, by: e.by ?? null, created: now, updated: now, deleted: null };
          await req(s("events").add(row));
          dirty(s, "events/" + row.id);
          await bump(s);
          return eventOut(row);
        });
      }
      if (id != null && method === "PUT") {
        return tx(["events", "kv"], "readwrite", async (s) => {
          const r = await req(s("events").get(id));
          if (!r) fail("not found", 404);
          Object.assign(r, cleanEvent(body, true, r.kind), { updated: now });
          s("events").put(r);
          dirty(s, "events/" + id);
          await bump(s);
          return eventOut(r);
        });
      }
      if (id != null && (method === "DELETE" || restore)) return mark("events", id, method === "DELETE", eventOut);
    }

    if (head === "doses") {
      if (method === "POST" && id == null) {
        const d = cleanDose(body);
        return tx(["doses", "kv"], "readwrite", async (s) => {
          const row = { id: newId(), ...d, created: now, updated: now, deleted: null };
          await req(s("doses").add(row));
          dirty(s, "doses/" + row.id);
          await bump(s);
          return doseOut(row);
        });
      }
      if (id != null && method === "PUT") {
        const d = cleanDose(body);
        return tx(["doses", "kv"], "readwrite", async (s) => {
          const r = await req(s("doses").get(id));
          if (!r || r.deleted) fail("not found", 404);
          Object.assign(r, d, { updated: now });
          s("doses").put(r);
          dirty(s, "doses/" + id);
          await bump(s);
          return doseOut(r);
        });
      }
      if (id != null && method === "DELETE") return mark("doses", id, true, doseOut);
    }

    if (head === "milestones") {
      if (method === "POST" && id == null) {
        return tx(["milestones", "media", "kv"], "readwrite", async (s) => {
          const row = { id: newId(), ...(await cleanMilestone(body, s)), created: now, updated: now, deleted: null };
          await req(s("milestones").add(row));
          dirty(s, "milestones/" + row.id);
          await bump(s);
          return milestoneOut(row);
        });
      }
      if (id != null && method === "PUT") {
        return tx(["milestones", "media", "kv"], "readwrite", async (s) => {
          const r = await req(s("milestones").get(id));
          if (!r) fail("not found", 404);
          const { date, title, notes, photos } = await cleanMilestone(body, s); // "by" stays whoever first added it
          Object.assign(r, { date, title, notes, photos, updated: now });
          s("milestones").put(r);
          dirty(s, "milestones/" + id);
          await bump(s);
          return milestoneOut(r);
        });
      }
      if (id != null && (method === "DELETE" || restore)) return mark("milestones", id, method === "DELETE", milestoneOut);
    }

    if (head === "settings" && method === "PUT") {
      for (const [k, raw] of Object.entries(body)) {
        if (!SETTING_KEYS.includes(k)) fail("unknown setting " + k);
        const v = body[k] = cleanStr(raw, 80);
        if (k === "dob" && v && !DATE_RE.test(v)) fail("birth date must be YYYY-MM-DD");
        if (k === "birth_time" && v && !TIME_RE.test(v)) fail("birth time must be HH:MM");
        if (k === "unit" && !["oz", "ml"].includes(v)) fail("unit must be oz or ml");
        if (k === "alert_hours" && v) {
          const h = Number(v);
          if (!(h >= ALERT_HOURS_RANGE[0] && h <= ALERT_HOURS_RANGE[1])) fail(`alert hours must be between ${ALERT_HOURS_RANGE[0]} and ${ALERT_HOURS_RANGE[1]}`);
          body[k] = String(h);
        }
      }
      return tx(["kv"], "readwrite", async (s) => {
        const next = { ...((await req(s("kv").get("settings"))) || {}), ...body };
        s("kv").put(next, "settings");
        // When each setting last changed, so two phones that both changed settings keep the newer of each.
        const at = (await req(s("kv").get("settings-at"))) || {};
        for (const k of Object.keys(body)) at[k] = now;
        s("kv").put(at, "settings-at");
        dirty(s, "settings");
        await bump(s);
        return next;
      });
    }

    fail("not found", 404);
  }

  /* ---------- photos ---------- */
  async function putMedia(blob) {
    if (!blob || !blob.size || blob.size > MAX_MEDIA_BYTES) fail("photo must be under 8 MB");
    const bytes = await bytesOf(blob);
    if (!isJpeg(bytes)) fail("photo must be a JPEG");
    const id = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await tx(["media"], "readwrite", async (s) => { s("media").put({ bytes, created: Date.now() }, id); dirty(s, "media/" + id); });
    setURL("media/" + id, bytes);
    return { id };
  }
  async function putPhoto(size, blob) {
    if (!["avatar", "full"].includes(size)) fail("not found", 404);
    if (!blob || !blob.size || blob.size > 4 * 1024 * 1024) fail("photo must be under 4 MB");
    const bytes = await bytesOf(blob);
    if (!isJpeg(bytes)) fail("photo must be a JPEG");
    await tx(["kv"], "readwrite", async (s) => {
      s("kv").put(bytes, "photo-" + size);
      s("kv").put({ ...((await req(s("kv").get("settings"))) || {}), photo: String(Date.now()) }, "settings");
      dirty(s, "photo");
      await bump(s);
    });
    setURL("photo-" + size, bytes);
    return { ok: true };
  }

  /* ---------- CSV export ---------- */
  const pad = (n) => String(n).padStart(2, "0");
  const csv = (rows) => rows.map((cells) => cells.map((c) => {
    c = String(c ?? "");
    return /[",\r\n]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c;
  }).join(",")).join("\r\n") + "\r\n";

  async function exportCsv(which) {
    const rows = [];
    if (which === "feeds") {
      rows.push(["date", "time", "kind", "nursed", "side", "pumped_ml", "formula_ml", "total_oz", "minutes", "wet", "dirty", "note", "by"]);
      const events = live(await tx(["events"], "readonly", (s) => req(s("events").getAll()))).sort((a, b) => a.ts - b.ts);
      for (const r of events) {
        const d = r.data, t = new Date(r.ts), total = (d.breast_ml || 0) + (d.formula_ml || 0);
        rows.push([`${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`, `${pad(t.getHours())}:${pad(t.getMinutes())}`, r.kind,
          (d.types || []).includes("nurse") ? "y" : "", d.side || "", d.breast_ml || "", d.formula_ml || "",
          total ? Math.round((total / 29.5735) * 100) / 100 : "", d.minutes || "", d.wet ? "y" : "", d.dirty ? "y" : "", d.note || "", r.by || ""]);
      }
    } else {
      rows.push(["vaccine", "dose", "status", "date", "product", "lot", "site", "provider", "notes"]);
      const doses = live(await tx(["doses"], "readonly", (s) => req(s("doses").getAll())))
        .sort((a, b) => text(a.vaccine, b.vaccine) || (a.dose || 0) - (b.dose || 0) || text(a.given, b.given));
      for (const r of doses) rows.push([r.name, r.dose || "", r.declined ? "declined" : "given", r.given, r.product || "", r.lot || "", r.site || "", r.provider || "", r.notes || ""]);
    }
    const t = new Date();
    const name = `burpbook-${which}-${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}.csv`;
    const body = csv(rows);
    const files = plugin("Filesystem"), share = plugin("Share");
    if (files && share) { // in the app: hand the file to the phone's share sheet (save, email, message...)
      const saved = await files.writeFile({ path: name, data: body, directory: "CACHE", encoding: "utf8" });
      await share.share({ title: name, files: [saved.uri] });
    } else {
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(new Blob([body], { type: "text/csv" })), download: name });
      document.body.append(a);
      a.click();
      a.remove();
    }
  }

  /* ---------- feeding alert: a notification the phone schedules for itself ---------- */
  const ALERT_ID = 1, TEST_ID = 2;
  const notes = () => plugin("LocalNotifications");
  let granted = false, exact = true;
  const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const alerts = {
    supported: () => !!notes(),
    granted: () => granted,
    // Android only delivers an alert on the minute if the app may set exact alarms ("Alarms & reminders" in the
    // phone's settings, off by default); without it the alert can run up to an hour late. iPhones are on time anyway.
    exact: () => exact,
    async check() {
      if (!notes()) return granted;
      granted = (await notes().checkPermissions()).display === "granted";
      if (cap.getPlatform() === "android") exact = (await notes().checkExactNotificationSetting()).exact_alarm === "granted";
      return granted;
    },
    async request() { if (notes()) granted = (await notes().requestPermissions()).display === "granted"; return granted; },
    // Opens the phone's "Alarms & reminders" page for this app; answers once the person comes back.
    async askExact() {
      if (notes() && cap.getPlatform() === "android") exact = (await notes().changeExactNotificationSetting()).exact_alarm === "granted";
      return exact;
    },
    async test(hours) {
      await notes().schedule({ notifications: [{ id: TEST_ID, title: "Feeding alerts are on",
        body: `This phone will hear about it when the last feed ended ${hoursText(hours || FEED_ALERT_HOURS)} ago.`, isExactNotification: false }] }); // no schedule = shown straight away
    },
    // Called whenever the log changes: one pending alert, for the latest feed's end + the hours chosen in Settings.
    async plan(enabled, events, name, hours) {
      if (!notes()) return;
      await notes().cancel({ notifications: [{ id: ALERT_ID }] });
      const last = enabled && events.find((e) => e.kind === "feed");
      if (!last) return;
      const mins = +last.data.minutes || 0, end = last.ts + mins * 60000, due = end + (hours = hours || FEED_ALERT_HOURS) * 3600000;
      if (due <= Date.now()) return;
      await notes().schedule({ notifications: [{ id: ALERT_ID, title: `${name} hasn't been fed in ${hoursText(hours)}`,
        body: `Last logged feed: ${mins ? clock(last.ts) + "–" + clock(end) : clock(last.ts)}. If there's been one since, log it.`,
        // Exact only when already allowed: asking for an exact alarm without the permission makes the plugin
        // open the settings page by itself. The app asks in its own words instead (see askExact).
        schedule: { at: new Date(due), allowWhileIdle: true }, isExactNotification: exact }] });
    },
  };

  // For sync.js, which reads and writes the same storage.
  const store = { tx, req, bump, setURL, dropURL: (key) => { if (urls.has(key)) { URL.revokeObjectURL(urls.get(key)); urls.delete(key); } },
    share: (yes) => { shared = !!yes; }, stores: ["events", "doses", "milestones"] };

  window.Local = { on, native, plugin, api, putMedia, putPhoto, url, exportCsv, alerts, store };
})();
