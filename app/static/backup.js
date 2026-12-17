"use strict";
/* Backup and restore for the phone apps (with a server, the server's own backups cover this).

   A backup is one ordinary .zip file holding everything on this phone:
     backup.json        feeds, diapers, vaccine doses, milestones and settings
     photos/<id>.jpg    milestone photos
     baby.jpg, baby-small.jpg   the baby's photo
     README.txt
   It is not encrypted: it is the family's own file to keep wherever they like.

   Restoring merges the file into what is already on the phone, by the same rule as syncing two phones
   (for each entry the newer change wins), so restoring twice, or onto a phone that already has entries,
   never duplicates or loses anything. */
(() => {
  const L = window.Local, Y = window.Sync;
  if (!L || !L.on || !Y || !Y.merge) { window.Backup = { on: false }; return; }
  const { tx, req, stores } = L.store;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const MEDIA_RE = /^[0-9a-f]{24}$/;
  const pad = (n) => String(n).padStart(2, "0");

  /* ---------- a minimal zip writer (files stored as they are; JPEGs don't compress anyway) ---------- */
  const CRC = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function zip(files) { // [{ name, bytes: Uint8Array }] -> Blob
    const now = new Date();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const parts = [], central = [];
    let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name), crc = crc32(f.bytes);
      const head = new DataView(new ArrayBuffer(30));
      head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true); // names are UTF-8
      head.setUint16(10, time, true); head.setUint16(12, date, true); head.setUint32(14, crc, true);
      head.setUint32(18, f.bytes.length, true); head.setUint32(22, f.bytes.length, true); head.setUint16(26, name.length, true);
      parts.push(head.buffer, name, f.bytes);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, crc, true);
      c.setUint32(20, f.bytes.length, true); c.setUint32(24, f.bytes.length, true); c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
      central.push(c.buffer, name);
      offset += 30 + name.length + f.bytes.length;
    }
    const size = central.reduce((n, p) => n + p.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, size, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
  }

  /* ---------- a minimal zip reader: reads only the parts it is asked for, so large backups are fine ---------- */
  const slice = async (file, from, to) => new Uint8Array(await new Response(file.slice(from, to)).arrayBuffer());
  async function unzip(file) { // -> Map(name -> () => Promise<Uint8Array>)
    const bad = () => new Error("That file isn't a BurpBook backup.");
    if (file.size < 22) throw bad();
    const tailStart = Math.max(0, file.size - 66000), tail = await slice(file, tailStart, file.size);
    let at = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 5 && tail[i + 3] === 6) { at = i; break; }
    if (at < 0) throw bad();
    const end = new DataView(tail.buffer, at, 22);
    const count = end.getUint16(10, true), cdSize = end.getUint32(12, true), cdAt = end.getUint32(16, true);
    if (cdAt === 0xffffffff || cdAt + cdSize > file.size) throw bad();
    const cd = await slice(file, cdAt, cdAt + cdSize), view = new DataView(cd.buffer);
    const out = new Map();
    for (let p = 0, n = 0; n < count && p + 46 <= cd.length; n++) {
      if (view.getUint32(p, true) !== 0x02014b50) throw bad();
      const method = view.getUint16(p + 10, true), packed = view.getUint32(p + 20, true), nameLen = view.getUint16(p + 28, true);
      const skip = view.getUint16(p + 30, true) + view.getUint16(p + 32, true), where = view.getUint32(p + 42, true);
      const name = dec.decode(cd.subarray(p + 46, p + 46 + nameLen));
      out.set(name, async () => {
        const h = new DataView((await slice(file, where, where + 30)).buffer);
        if (h.getUint32(0, true) !== 0x04034b50) throw bad();
        const start = where + 30 + h.getUint16(26, true) + h.getUint16(28, true);
        const body = file.slice(start, start + packed);
        if (method === 0) return new Uint8Array(await new Response(body).arrayBuffer());
        if (method === 8 && window.DecompressionStream) { // someone re-zipped it with compression: still fine
          return new Uint8Array(await new Response(body.stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
        }
        throw new Error("This backup was repacked in a way the app can't read.");
      });
      p += 46 + nameLen + skip;
    }
    return out;
  }

  /* ---------- save ---------- */
  const NOTE = `BurpBook backup

backup.json holds the feeds, diapers, vaccine doses, milestones and settings.
photos/ holds the milestone photos; baby.jpg is the baby's photo.

To put it back: in BurpBook open Settings and tap "Restore a backup", then pick this file.
Restoring adds to what is already on the phone. Nothing is duplicated or overwritten by something older.

This file is not encrypted. Keep it somewhere you trust.
`;

  async function build() {
    const got = await tx([...stores, "media", "kv"], "readonly", async (s) => {
      const out = { rows: {}, media: [] };
      for (const st of stores) out.rows[st] = await req(s(st).getAll());
      const ids = await req(s("media").getAllKeys());
      for (const id of ids) out.media.push([id, (await req(s("media").get(id))).bytes]);
      out.settings = (await req(s("kv").get("settings"))) || {};
      out.at = (await req(s("kv").get("settings-at"))) || {};
      out.avatar = await req(s("kv").get("photo-avatar"));
      out.full = await req(s("kv").get("photo-full"));
      return out;
    });
    const { photo, ...settings } = got.settings;
    const hasPhoto = !!(photo && got.avatar && got.full);
    const doc = { format: "burpbook-backup", version: 1, made: Date.now(), rows: got.rows, settings, settings_at: got.at, photo: hasPhoto ? { stamp: photo } : null };
    const files = [{ name: "backup.json", bytes: enc.encode(JSON.stringify(doc)) }, { name: "README.txt", bytes: enc.encode(NOTE) }];
    if (hasPhoto) files.push({ name: "baby.jpg", bytes: new Uint8Array(got.full) }, { name: "baby-small.jpg", bytes: new Uint8Array(got.avatar) });
    for (const [id, bytes] of got.media) files.push({ name: `photos/${id}.jpg`, bytes: new Uint8Array(bytes) });
    const live = (rows) => rows.filter((r) => !r.deleted).length;
    return { blob: zip(files), counts: { entries: live(got.rows.events), doses: live(got.rows.doses), milestones: live(got.rows.milestones), photos: got.media.length } };
  }

  function b64(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  async function save() {
    const { blob, counts } = await build();
    const t = new Date();
    const name = `burpbook-backup-${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}.zip`;
    const files = L.plugin("Filesystem"), share = L.plugin("Share");
    if (files && share) {
      // In the app: write it out in pieces (one huge message to the phone would not fit), then hand it to the
      // share sheet so it can go to Files, Drive, email...
      const STEP = 768 * 1024;
      let uri = "";
      for (let at = 0; at < blob.size || at === 0; at += STEP) {
        const data = b64(await slice(blob, at, Math.min(at + STEP, blob.size)));
        if (at === 0) uri = (await files.writeFile({ path: name, data, directory: "CACHE" })).uri;
        else await files.appendFile({ path: name, data, directory: "CACHE" });
      }
      await share.share({ title: name, files: [uri] }).catch((err) => { if (!/cancel/i.test(err.message || "")) throw err; });
    } else {
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name });
      document.body.append(a);
      a.click();
      a.remove();
    }
    return { name, size: blob.size, ...counts };
  }

  /* ---------- restore ---------- */
  const text = (v) => typeof v === "string" && v.length > 0;
  const sane = {
    events: (r) => ["feed", "diaper"].includes(r.kind) && Number.isFinite(r.ts) && r.data && typeof r.data === "object",
    doses: (r) => text(r.vaccine) && text(r.name) && text(r.given),
    milestones: (r) => text(r.title) && text(r.date) && Array.isArray(r.photos) && r.photos.every((p) => MEDIA_RE.test(p)),
  };

  async function restore(file) {
    const zipped = await unzip(file);
    let doc;
    try { doc = JSON.parse(dec.decode(await zipped.get("backup.json")())); } catch (_) { doc = null; }
    if (!doc || doc.format !== "burpbook-backup" || !doc.rows) throw new Error("That file isn't a BurpBook backup.");
    if (doc.version > 1) throw new Error("This backup was made by a newer version of the app. Update the app, then try again.");

    const items = [], counts = { entries: 0, doses: 0, milestones: 0, photos: 0 };
    for (const st of stores) {
      for (const r of Array.isArray(doc.rows[st]) ? doc.rows[st] : []) {
        if (!r || !Number.isFinite(r.id) || !Number.isFinite(r.updated) || !sane[st](r)) continue;
        items.push({ head: { t: "row", s: st, r }, tail: new Uint8Array(0) });
        if (!r.deleted) counts[st === "events" ? "entries" : st]++;
      }
    }
    if (doc.settings && typeof doc.settings === "object") {
      const at = { ...(doc.settings_at || {}) };
      for (const k of Object.keys(doc.settings)) at[k] = at[k] || 1;
      items.push({ head: { t: "settings", v: doc.settings, at }, tail: new Uint8Array(0) });
    }
    await Y.merge(items);

    if (doc.photo && zipped.has("baby.jpg") && zipped.has("baby-small.jpg")) {
      const a = await zipped.get("baby-small.jpg")(), f = await zipped.get("baby.jpg")();
      const tail = new Uint8Array(a.length + f.length);
      tail.set(a, 0);
      tail.set(f, a.length);
      await Y.merge([{ head: { t: "photo", stamp: doc.photo.stamp, a: a.length }, tail }]);
    }
    for (const [name, read] of zipped) { // one at a time: a year of photos should not all sit in memory at once
      const m = /^photos\/([0-9a-f]{24})\.jpg$/.exec(name);
      if (!m) continue;
      const bytes = await read();
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8) continue;
      await Y.merge([{ head: { t: "media", id: m[1] }, tail: bytes }]);
      counts.photos++;
    }
    await Y.requeue(); // a phone that shares its log passes the restored entries on
    return counts;
  }

  window.Backup = { on: true, save, restore };
})();
