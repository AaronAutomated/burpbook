"use strict";
/* BurpBook — feeding log, vaccine record, milestones. Vanilla JS, no build step. */

const ML_PER_OZ = 29.5735;
const DAY = 86400000;
const S = { settings: {}, events: [], doses: [], milestones: [], schedule: null, rev: null, days: 14, more: false, view: "feeds" };
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------- who's on this device ---------- */
const appName = () => S.config?.app_name || "BurpBook";
const caregivers = () => S.config?.caregivers || [];
const who = () => localStorage.getItem("burpbook.who") || "";

/* ---------- API ---------- */
// In the phone apps there is no server: local.js answers the same calls from storage on the phone.
async function api(method, path, body) {
  if (Local.on) return Local.api(method, path, body);
  const r = await fetch("/api/" + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || "Something went wrong (" + r.status + ")"), { status: r.status });
  return j;
}

async function load() {
  const j = await api("GET", "bootstrap?days=" + S.days);
  Object.assign(S, { settings: j.settings, events: j.events, doses: j.doses, milestones: j.milestones || [], schedule: j.schedule, rev: j.rev, more: j.more, config: j.config || {}, pushKey: j.push_key, alertHours: j.feed_alert_hours });
  render();
  if (Local.on) Local.alerts.plan(alertsOn(), S.events, S.settings.name || "Baby", S.alertHours).catch(() => {});
  else savePhotoIcon().catch(() => {});
  renderAlertNotice();
}

async function poll() {
  if (document.visibilityState !== "visible") return;
  // Back from the phone's settings, perhaps: a permission may have changed while the app was away.
  if (Local.on) Local.alerts.check().then(() => { renderAlertNotice(); if ($("#sheet-settings").open) renderAlertSwitch(); }).catch(() => {});
  try {
    const { rev } = await api("GET", "rev");
    if (rev !== S.rev) await load();
  } catch (_) { /* offline for a moment; try again next tick */ }
}

/* ---------- units + time ---------- */
const unit = () => (S.settings.unit === "ml" ? "ml" : "oz");
const unitLabel = () => (unit() === "ml" ? "mL" : "oz");
const stepSize = () => (unit() === "ml" ? 5 : 0.5);
const quickAmounts = () => (unit() === "ml" ? [10, 20, 30, 45, 60, 90] : [1, 2, 3, 4, 5]);
function toDisplay(ml) {
  if (ml == null || ml === "") return null;
  return unit() === "ml" ? Math.round(ml) : Math.round((ml / ML_PER_OZ) * 10) / 10;
}
const fromDisplay = (v) => (v === "" || v == null || isNaN(+v) ? null : unit() === "ml" ? +v : +v * ML_PER_OZ);
const amountText = (ml) => (ml ? toDisplay(ml) + " " + unitLabel() : "");

const pad = (n) => String(n).padStart(2, "0");
function toLocalInput(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const fromLocalInput = (s) => new Date(s).getTime();
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const todayISO = () => dayKey(Date.now());
const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const parseISODate = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const fmtDate = (s, opts = { month: "short", day: "numeric", year: "numeric" }) => parseISODate(s).toLocaleDateString([], opts);
function dayLabel(key) {
  if (key === todayISO()) return "Today";
  if (key === dayKey(Date.now() - DAY)) return "Yesterday";
  return parseISODate(key).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}
function since(ms) {
  const mins = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return mins + "m";
  const h = Math.floor(mins / 60);
  if (h < 48) return `${h}h ${mins % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
function ageText(dob) {
  if (!dob) return "";
  const b = parseISODate(dob), now = new Date();
  const days = Math.floor((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - b) / DAY);
  if (days < 0) return "";
  if (days === 0) return "Born today";
  if (days < 14) return days + (days === 1 ? " day old" : " days old");
  if (days < 56) { const w = Math.floor(days / 7), d = days % 7; return `${w} weeks${d ? ` ${d} day${d > 1 ? "s" : ""}` : ""} old`; }
  let months = (now.getFullYear() - b.getFullYear()) * 12 + now.getMonth() - b.getMonth();
  if (now.getDate() < b.getDate()) months--;
  const anchor = new Date(b.getFullYear(), b.getMonth() + months, b.getDate());
  const weeks = Math.floor((now - anchor) / (7 * DAY));
  if (months < 24) return `${months} months${weeks ? ` ${weeks} wk` : ""} old`;
  return `${Math.floor(months / 12)} years ${months % 12} mo old`;
}

/* ---------- feed helpers ---------- */
const SIDE = { L: "left", R: "right", LR: "both sides" };
function feedTags(d) {
  const parts = [];
  if (d.types.includes("nurse")) parts.push(`<span class="tag breast">Nursed${d.side ? " · " + SIDE[d.side] : ""}</span>`);
  if (d.types.includes("breast")) parts.push(`<span class="tag breast">Pumped${d.breast_ml ? " " + esc(amountText(d.breast_ml)) : ""}</span>`);
  if (d.types.includes("formula")) parts.push(`<span class="tag formula">Formula${d.formula_ml ? " " + esc(amountText(d.formula_ml)) : ""}</span>`);
  if (d.minutes) parts.push(`<span class="meta">${esc(d.minutes)} min</span>`);
  return parts.join("");
}
function feedSummary(d) {
  const bits = [];
  const total = (d.breast_ml || 0) + (d.formula_ml || 0);
  if (total) bits.push(amountText(total));
  const names = { nurse: "nursed" + (d.side ? " (" + SIDE[d.side] + ")" : ""), breast: "pumped", formula: "formula" };
  bits.push(["nurse", "breast", "formula"].filter((t) => d.types.includes(t)).map((t) => names[t]).join(" + "));
  if (d.minutes) bits.push(d.minutes + " min");
  return bits.join(" · ");
}
const diaperText = (d) => (d.wet && d.dirty ? "Wet + dirty" : d.wet ? "Wet" : "Dirty");
const initial = (by) => (by ? esc(by.trim()[0].toUpperCase()) : "");

function totals(events) {
  const t = { feeds: 0, ml: 0, wet: 0, dirty: 0 };
  for (const e of events) {
    if (e.kind === "feed") { t.feeds++; t.ml += (e.data.breast_ml || 0) + (e.data.formula_ml || 0); }
    else { if (e.data.wet) t.wet++; if (e.data.dirty) t.dirty++; }
  }
  return t;
}

/* ---------- render ---------- */
function birthLine(st = S.settings) {
  if (!st.dob) return "";
  const [y, m, d] = st.dob.split("-").map(Number);
  let when = new Date(y, m - 1, d).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  if (st.birth_time) {
    const [h, mi] = st.birth_time.split(":").map(Number);
    when += " at " + new Date(y, m - 1, d, h, mi).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  const keep = (t) => t && t.replace(/ /g, "\u00a0"); // "7 lb 4 oz" never splits across lines
  return ["Born " + when, keep(st.birth_weight), keep(st.birth_length)].filter(Boolean).join(" · ");
}

function render() {
  const name = S.settings.name || "Baby";
  document.title = name;
  $("#baby-name").textContent = name;
  $("#baby-age").textContent = ageText(S.settings.dob);
  $("#btn-photo").hidden = !S.settings.photo;
  if (S.settings.photo) $("#avatar-img").src = photoURL("avatar");
  renderFeeds();
  renderVax();
  renderMilestones();
}

function renderClock() {
  const lastFeed = S.events.find((e) => e.kind === "feed");
  if (lastFeed) {
    // Count from when the feed ended (start + length); with no length logged, from the start.
    const mins = +lastFeed.data.minutes || 0;
    const end = lastFeed.ts + mins * 60000;
    const ago = since(end);
    const when = mins ? `${fmtTime(lastFeed.ts)}–${fmtTime(end)}` : `at ${fmtTime(lastFeed.ts)}`;
    $("#since-feed").textContent = ago;
    $("#since-feed-sub").textContent = `${ago === "just now" ? "" : "ago "}${mins ? "· " : ""}${when} · ${feedSummary(lastFeed.data)}${lastFeed.by ? " · " + lastFeed.by : ""}`;
  } else {
    $("#since-feed").textContent = "—";
    $("#since-feed-sub").textContent = "No feeds logged yet";
  }
  const lastDiaper = S.events.find((e) => e.kind === "diaper");
  $("#since-diaper").textContent = lastDiaper ? `Last diaper ${since(lastDiaper.ts)}${since(lastDiaper.ts) === "just now" ? "" : " ago"} · ${diaperText(lastDiaper.data).toLowerCase()}` : "";
}

function renderFeeds() {
  renderClock();
  const t = totals(S.events.filter((e) => e.ts >= Date.now() - DAY));
  $("#stats-24h").innerHTML = `
    <div class="stat"><b>${t.feeds}</b><span>feeds</span></div>
    <div class="stat"><b>${t.ml ? toDisplay(t.ml) : 0}</b><span>${unitLabel()} bottle</span></div>
    <div class="stat"><b>${t.wet}</b><span>wet</span></div>
    <div class="stat"><b>${t.dirty}</b><span>dirty</span></div>
    <div class="stats-caption">last 24 hours</div>`;

  const groups = new Map();
  for (const e of S.events) {
    const k = dayKey(e.ts);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  if (!groups.size) {
    $("#log").innerHTML = `<div class="card empty">Feeds you log show up here.</div>`;
  } else {
    $("#log").innerHTML = [...groups].map(([k, evs]) => {
      const dt = totals(evs);
      const sum = [`${dt.feeds} feed${dt.feeds === 1 ? "" : "s"}`];
      if (dt.ml) sum.push(amountText(dt.ml));
      if (dt.wet) sum.push(`${dt.wet} wet`);
      if (dt.dirty) sum.push(`${dt.dirty} dirty`);
      return `<div class="day-head"><h3>${esc(dayLabel(k))}</h3><span>${esc(sum.join(" · "))}</span></div>
        <div class="entries">${evs.map(entryHTML).join("")}</div>`;
    }).join("");
  }
  $("#btn-more").hidden = !S.more;
}

function entryHTML(e) {
  const d = e.data;
  const what = e.kind === "feed" ? feedTags(d) : `<span class="tag diaper">${diaperText(d)} diaper</span>`;
  return `<button class="entry${e.kind === "diaper" ? " is-diaper" : ""}" data-id="${e.id}">
    <span class="entry-time">${esc(fmtTime(e.ts))}</span>
    <span class="entry-main"><span class="entry-what">${what}</span>${d.note ? `<span class="entry-note">${esc(d.note)}</span>` : ""}</span>
    <span class="entry-by" title="${esc(e.by || "")}">${initial(e.by)}</span>
  </button>`;
}

/* ---------- vaccines ---------- */
const doseKey = (v, n) => `${v}:${n}`;
const vaccineById = (id) => S.schedule.vaccines.find((v) => v.id === id);
const doseLabel = (d) => (d.dose ? `${d.name} · dose ${d.dose}` : d.name);
const isDeclined = () => $('#dose-status [data-status="declined"]').getAttribute("aria-pressed") === "true";
function setStatus(declined) {
  $$("#dose-status [data-status]").forEach((b) => b.setAttribute("aria-pressed", String((b.dataset.status === "declined") === declined)));
  $("#dose-date-label").textContent = declined ? "Date declined" : "Date given";
  const pl = $("#pick-label"); if (pl) pl.textContent = declined ? "Declined at this visit" : "Given at this visit";
  $("#dose-details").hidden = declined;
}
let showLaterVisits = false;

function visitPlan() {
  const given = new Map(S.doses.filter((d) => d.dose != null).map((d) => [doseKey(d.vaccine, d.dose), d]));
  const dob = S.settings.dob ? parseISODate(S.settings.dob) : null;
  const today = parseISODate(todayISO());
  return S.schedule.visits.map((v) => {
    const doses = S.schedule.doses.filter((d) => d.visit === v.id).map((d) => ({ ...d, v: vaccineById(d.vaccine), given: given.get(doseKey(d.vaccine, d.dose)) }));
    const due = dob ? new Date(dob.getFullYear(), dob.getMonth(), dob.getDate() + v.days) : null;
    const complete = doses.every((d) => d.given || d.optional);
    return { ...v, doses, due, complete, isDue: !complete && due && due <= today };
  });
}

function renderVax() {
  if (!S.schedule) return;
  $("#vax-source").textContent = `Schedule: ${S.schedule.source}. ${S.schedule.caveat}`;
  const hasDob = !!S.settings.dob;
  $("#vax-need-dob").hidden = hasDob;

  if (hasDob) {
    const open = visitPlan().filter((v) => !v.complete);
    const due = open.filter((v) => v.isDue), later = open.filter((v) => !v.isDue);
    const shown = [...due, ...later.slice(0, showLaterVisits ? later.length : 2)];
    const hidden = later.length - (shown.length - due.length);
    $("#vax-visits").innerHTML = (shown.length ? shown.map(visitHTML).join("") : `<div class="card empty">All scheduled vaccines are recorded.</div>`)
      + (hidden > 0 ? `<button class="btn-ghost later-toggle" id="btn-later">Show ${hidden} later visit${hidden > 1 ? "s" : ""}</button>` : "")
      + (showLaterVisits && later.length > 2 ? `<button class="btn-ghost later-toggle" id="btn-later">Show fewer</button>` : "");
  } else {
    $("#vax-visits").innerHTML = "";
  }

  const recs = [...S.doses].sort((a, b) => b.given.localeCompare(a.given) || a.name.localeCompare(b.name));
  $("#vax-record").innerHTML = recs.length
    ? recs.map((d) => `<button class="rec" data-dose="${d.id}">
        <span class="rec-name">${esc(doseLabel(d))}${d.declined ? ' <span class="declined-tag">Declined</span>' : ""}</span><span class="rec-date">${esc(fmtDate(d.given))}</span>
        ${[d.provider, d.lot && "Lot " + d.lot, d.site].filter(Boolean).length ? `<span class="rec-meta">${esc([d.provider, d.lot && "Lot " + d.lot, d.site].filter(Boolean).join(" · "))}</span>` : ""}
      </button>`).join("")
    : `<div class="empty">Nothing recorded yet. The hospital usually gives the first Hepatitis B dose (and sometimes the RSV antibody) before you go home.</div>`;

  const providers = [...new Set(S.doses.map((d) => d.provider).filter(Boolean))];
  $("#providers").innerHTML = providers.map((p) => `<option value="${esc(p)}">`).join("");
}

function visitHTML(v) {
  const today = parseISODate(todayISO());
  const when = v.isDue ? (v.due < today ? `Due since ${v.due.toLocaleDateString([], { month: "short", day: "numeric" })}` : "Due today")
    : v.due.toLocaleDateString([], { month: "short", day: "numeric", year: v.due.getFullYear() !== today.getFullYear() ? "numeric" : undefined });
  const items = v.doses.map((d) => `<li class="${d.given ? (d.given.declined ? "done declined" : "done") : d.optional ? "optional" : ""}" title="${esc(d.v.name)}${d.given?.declined ? " (declined)" : ""}">${esc(d.v.short)}${d.dose > 1 || S.schedule.doses.some((x) => x.vaccine === d.vaccine && x.dose > 1) ? " " + d.dose : ""}${d.optional && !d.given ? "?" : ""}</li>`).join("");
  return `<div class="card visit${v.isDue ? " due" : ""}">
    <div class="visit-head"><h3>${esc(v.label)}</h3><span class="visit-when">${esc(when)}</span></div>
    <ul class="visit-list">${items}</ul>
    <button class="btn-primary" data-visit="${v.id}">Record ${esc(v.label.toLowerCase())} shots</button>
  </div>`;
}

/* ---------- milestones ---------- */
const MAX_PHOTOS = 5;
const usDate = (iso) => { const [y, m, d] = iso.split("-"); return `${m}/${d}/${y}`; }; // 03/09/2026
const mediaURL = (id) => (Local.on ? Local.url("media/" + id) : "/api/media/" + id);
const CAMERA = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M9 4 7.2 6H4a2 2 0 0 0-2 2v10c0 1.1.9 2 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-3.2L15 4H9Zm3 4.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9Zm0 2a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z"/></svg>`;
const sortedMilestones = () => [...S.milestones].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);

function renderMilestones() {
  const list = sortedMilestones();
  $("#ms-list").innerHTML = list.length
    ? list.map((m) => `<button class="rec ms-row" data-ms="${m.id}">
        <span class="ms-line"><span class="ms-date">${esc(usDate(m.date))}</span> - ${esc(m.title)}</span>
        ${m.photos.length ? `<span class="ms-count" title="${m.photos.length} photo${m.photos.length > 1 ? "s" : ""}">${CAMERA}${m.photos.length}</span>` : "<span></span>"}
      </button>`).join("")
    : `<div class="empty">No milestones yet. Add one for today, or set an earlier date to fill in the past.</div>`;
}

let viewingMs = null;
function openMsView(m) {
  viewingMs = m;
  $("#msv-date").textContent = usDate(m.date);
  $("#msv-title").textContent = m.title;
  $("#msv-notes").textContent = m.notes || "";
  $("#msv-notes").hidden = !m.notes;
  $("#msv-photos").innerHTML = m.photos.map((id, i) => `<button type="button" data-photo="${i}"><img src="${mediaURL(id)}" alt="Photo ${i + 1}" loading="lazy"></button>`).join("");
  $("#msv-photos").hidden = !m.photos.length;
  $("#msv-by").textContent = m.by ? "Added by " + m.by : "";
  openSheet("#sheet-ms-view");
}

/* add / edit: photos are {id} (already on the server) or {blob, url} (picked, uploaded on save) */
let editingMs = null;
let msPhotos = [];
function renderMsPhotos() {
  $("#ms-photo-grid").innerHTML = msPhotos.map((p, i) => `<div class="ms-thumb">
      <img src="${p.id ? mediaURL(p.id) : p.url}" alt="Photo ${i + 1}">
      <button type="button" class="ms-remove" data-remove="${i}" aria-label="Remove photo ${i + 1}">✕</button>
    </div>`).join("");
  $("#ms-photo-grid").hidden = !msPhotos.length;
  $("#ms-photo-count").textContent = msPhotos.length ? `${msPhotos.length} of ${MAX_PHOTOS}` : `up to ${MAX_PHOTOS}`;
  $("#ms-photo-add").hidden = msPhotos.length >= MAX_PHOTOS;
}
function dropPickedPhotos() { msPhotos.forEach((p) => p.url && URL.revokeObjectURL(p.url)); msPhotos = []; }

function openMsForm(m) {
  editingMs = m || null;
  dropPickedPhotos();
  msPhotos = m ? m.photos.map((id) => ({ id })) : [];
  $("#ms-form-title").textContent = m ? "Edit milestone" : "New milestone";
  $("#ms-title").value = m ? m.title : "";
  $("#ms-date").value = m ? m.date : todayISO();
  $("#ms-notes").value = m ? m.notes || "" : "";
  $("#ms-delete").hidden = !m;
  showError("#ms-error");
  renderMsPhotos();
  openSheet("#sheet-ms");
  if (!m) $("#ms-title").focus();
}

// Long side capped at 2048 px; createImageBitmap applies the camera's EXIF rotation.
async function shrinkPhoto(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 2048 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("Couldn't read that photo"))), "image/jpeg", 0.85));
}

async function addMsPhotos(files) {
  const room = MAX_PHOTOS - msPhotos.length;
  if (files.length > room) toast(`Only ${MAX_PHOTOS} photos per milestone, so ${room === 1 ? "1 was" : room + " were"} added`);
  for (const f of files.slice(0, room)) {
    try {
      const blob = await shrinkPhoto(f);
      msPhotos.push({ blob, url: URL.createObjectURL(blob) });
      renderMsPhotos();
    } catch (_) { toast("Couldn't read one of those photos"); }
  }
}

async function saveMs(e) {
  e.preventDefault();
  const title = $("#ms-title").value.trim();
  const date = $("#ms-date").value;
  if (!title) return showError("#ms-error", "Give it a name.");
  if (!date) return showError("#ms-error", "Set a date.");
  const btn = $("#ms-save");
  btn.disabled = true;
  try {
    const pending = msPhotos.filter((p) => !p.id);
    let n = 0;
    for (const p of pending) {
      btn.textContent = `Uploading ${++n} of ${pending.length}…`;
      if (Local.on) { p.id = (await Local.putMedia(p.blob)).id; continue; }
      const r = await fetch("/api/media", { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: p.blob });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || (r.status === 413 ? "That photo is too large" : "Photo upload failed"));
      p.id = j.id;
    }
    btn.textContent = "Saving…";
    const body = { title, date, notes: $("#ms-notes").value.trim() || null, photos: msPhotos.map((p) => p.id) };
    const saved = editingMs ? await api("PUT", "milestones/" + editingMs.id, body)
      : await api("POST", "milestones", { ...body, by: who() || null });
    closeSheet("#sheet-ms");
    toast(editingMs ? "Milestone updated" : "Milestone added");
    await load();
    if (editingMs) openMsView(saved);
  } catch (err) {
    showError("#ms-error", err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Save";
  }
}

/* full-screen photo viewer */
let viewer = { photos: [], i: 0 };
function showPhoto(i) {
  const n = viewer.photos.length;
  viewer.i = (i + n) % n;
  $("#viewer-img").src = mediaURL(viewer.photos[viewer.i]);
  $("#viewer-count").textContent = n > 1 ? `${viewer.i + 1} / ${n}` : "";
  $("#viewer-prev").hidden = $("#viewer-next").hidden = n < 2;
}
function openViewer(photos, i) {
  viewer.photos = photos;
  showPhoto(i);
  if (!$("#viewer").open) $("#viewer").showModal();
}

/* ---------- sheets ---------- */
function openSheet(id) { const d = $(id); if (!d.open) d.showModal(); }
function closeSheet(id) { const d = $(id); if (d.open) d.close(); }
function showError(id, msg) { const el = $(id); el.textContent = msg || ""; el.hidden = !msg; }

/* feed */
let editingFeed = null;
let feedSide = null;
function setTypes(types) {
  $$("#form-feed [data-type]").forEach((b) => b.setAttribute("aria-pressed", String(types.includes(b.dataset.type))));
  $("#amount-breast").hidden = !types.includes("breast");
  $("#side-nurse").hidden = !types.includes("nurse");
  $("#amount-formula").hidden = !types.includes("formula");
}
const selectedTypes = () => $$("#form-feed [data-type][aria-pressed=true]").map((b) => b.dataset.type);
function markChips() {
  $$("#form-feed [data-quick]").forEach((wrap) => {
    const val = $(`[data-amount="${wrap.dataset.quick}"]`).value;
    $$(".chip", wrap).forEach((c) => c.classList.toggle("on", val !== "" && +c.dataset.val === +val));
  });
  $$("#side-chips .chip").forEach((c) => c.classList.toggle("on", c.dataset.side === feedSide));
  const m = $("#feed-minutes").value;
  $$("#minute-chips .chip").forEach((c) => c.classList.toggle("on", m !== "" && +c.dataset.min === +m));
}

function openFeed(ev) {
  editingFeed = ev || null;
  showError("#feed-error");
  $("#feed-title").textContent = ev ? "Edit feed" : "Log feed";
  $("#feed-delete").hidden = !ev;
  $$("#form-feed .unit").forEach((u) => { if (u.textContent !== "min") u.textContent = unitLabel(); });
  $$("#form-feed [data-quick]").forEach((wrap) => {
    wrap.innerHTML = quickAmounts().map((a) => `<button type="button" class="chip" data-val="${a}">${a}</button>`).join("");
  });
  $$("#feed-time-chips .chip").forEach((c) => c.classList.remove("on"));
  const lastNurse = S.events.find((e) => e.kind === "feed" && e.data.side && e !== ev);
  $("#side-last").textContent = lastNurse ? `optional · last time: ${SIDE[lastNurse.data.side]}` : "optional";
  feedSide = ev ? ev.data.side || null : null;
  if (ev) {
    $("#feed-time").value = toLocalInput(ev.ts);
    setTypes(ev.data.types);
    $('[data-amount="breast"]').value = toDisplay(ev.data.breast_ml) ?? "";
    $('[data-amount="formula"]').value = toDisplay(ev.data.formula_ml) ?? "";
    $("#feed-minutes").value = ev.data.minutes ?? "";
    $("#feed-note").value = ev.data.note || "";
  } else {
    $("#feed-time").value = toLocalInput(Date.now());
    $('#feed-time-chips [data-ago="0"]').classList.add("on");
    const last = S.events.find((e) => e.kind === "feed");
    setTypes(last ? last.data.types : []);   // most feeds look like the last one
    $('[data-amount="breast"]').value = "";
    $('[data-amount="formula"]').value = "";
    $("#feed-minutes").value = "";
    $("#feed-note").value = "";
  }
  markChips();
  openSheet("#sheet-feed");
}

async function saveFeed(e) {
  e.preventDefault();
  const types = selectedTypes();
  if (!types.length) return showError("#feed-error", "Pick nursed, pumped or formula.");
  const ts = fromLocalInput($("#feed-time").value);
  if (!ts) return showError("#feed-error", "Set a time.");
  if (ts > Date.now() + 5 * 60000) return showError("#feed-error", "That time is in the future.");
  const data = {
    types,
    side: types.includes("nurse") ? feedSide : null,
    breast_ml: types.includes("breast") ? fromDisplay($('[data-amount="breast"]').value) : null,
    formula_ml: types.includes("formula") ? fromDisplay($('[data-amount="formula"]').value) : null,
    minutes: $("#feed-minutes").value === "" ? null : +$("#feed-minutes").value,
    note: $("#feed-note").value.trim() || null,
  };
  try {
    $("#feed-save").disabled = true;
    if (editingFeed) await api("PUT", "events/" + editingFeed.id, { ts, data });
    else await api("POST", "events", { kind: "feed", ts, data, by: who() || null });
    closeSheet("#sheet-feed");
    toast(editingFeed ? "Feed updated" : "Feed logged");
    await load();
  } catch (err) {
    showError("#feed-error", err.message);
  } finally {
    $("#feed-save").disabled = false;
  }
}

async function deleteEvent(id, label) {
  await api("DELETE", "events/" + id);
  toast(label + " deleted", async () => { await api("POST", `events/${id}/restore`); await load(); });
  await load();
}

/* diaper */
let editingDiaper = null;
async function quickDiaper(kind) {
  const data = { wet: kind !== "dirty", dirty: kind !== "wet" };
  try {
    const ev = await api("POST", "events", { kind: "diaper", ts: Date.now(), data, by: who() || null });
    toast(`${diaperText(data)} diaper logged`, async () => { await api("DELETE", "events/" + ev.id); await load(); });
    await load();
  } catch (err) { toast(err.message); }
}
function openDiaper(ev) {
  editingDiaper = ev;
  showError("#diaper-error");
  $("#diaper-time").value = toLocalInput(ev.ts);
  $$("#form-diaper [data-dtype]").forEach((b) => b.setAttribute("aria-pressed", String(!!ev.data[b.dataset.dtype])));
  $("#diaper-note").value = ev.data.note || "";
  openSheet("#sheet-diaper");
}
async function saveDiaper(e) {
  e.preventDefault();
  const data = { note: $("#diaper-note").value.trim() || null };
  $$("#form-diaper [data-dtype]").forEach((b) => { data[b.dataset.dtype] = b.getAttribute("aria-pressed") === "true"; });
  if (!data.wet && !data.dirty) return showError("#diaper-error", "Wet, dirty, or both.");
  try {
    await api("PUT", "events/" + editingDiaper.id, { ts: fromLocalInput($("#diaper-time").value), data });
    closeSheet("#sheet-diaper");
    await load();
  } catch (err) { showError("#diaper-error", err.message); }
}

/* vaccine doses: three modes — a scheduled visit, one existing record, or an "other" vaccine */
let doseMode = null; // {kind:'visit', visit} | {kind:'edit', dose} | {kind:'other'}
const SITES = ["", "Left thigh", "Right thigh", "Left arm", "Right arm", "Oral", "Nasal"];

function detailBlock(key, title, d = {}) {
  return `<div class="detail-block" data-key="${esc(key)}">
    ${title ? `<h4>${esc(title)}</h4>` : ""}
    <div class="detail-grid">
      <div><label class="field-label">Product</label><input type="text" data-f="product" maxlength="80" value="${esc(d.product || "")}" placeholder="e.g. Vaxelis" autocomplete="off"></div>
      <div><label class="field-label">Lot #</label><input type="text" data-f="lot" maxlength="40" value="${esc(d.lot || "")}" autocomplete="off"></div>
    </div>
    <label class="field-label">Site</label>
    <select data-f="site">${SITES.map((s) => `<option value="${esc(s)}"${(d.site || "") === s ? " selected" : ""}>${s || "—"}</option>`).join("")}</select>
    <label class="field-label">Reaction / notes</label>
    <input type="text" data-f="notes" maxlength="300" value="${esc(d.notes || "")}" autocomplete="off">
  </div>`;
}
const readDetail = (block) => Object.fromEntries($$("[data-f]", block).map((i) => [i.dataset.f, i.value.trim() || null]));

function openVisit(visitId) {
  const v = visitPlan().find((x) => x.id === visitId);
  const todo = v.doses.filter((d) => !d.given);
  doseMode = { kind: "visit", visit: v };
  $("#dose-title").textContent = `${v.label} shots`;
  $("#dose-other").hidden = true;
  $("#dose-delete").hidden = true;
  $("#dose-pick").innerHTML = `<div class="field-label" id="pick-label">Given at this visit</div>` + todo.map((d) => `
    <label class="pick"><input type="checkbox" data-pick="${esc(doseKey(d.vaccine, d.dose))}"${d.optional ? "" : " checked"}>
      <span>${esc(d.v.name)} · dose ${d.dose}<small>${esc(d.window)}${d.optional ? " · " + esc(d.v.note || "if needed") : ""}</small></span></label>`).join("");
  $("#dose-detail-fields").innerHTML = todo.map((d) => detailBlock(doseKey(d.vaccine, d.dose), `${d.v.short} · dose ${d.dose}`)).join("");
  syncDetailBlocks();
  setStatus(false);
  $("#dose-date").value = todayISO();
  $("#dose-provider").value = lastProvider();
  $("#dose-details").open = false;
  showError("#dose-error");
  openSheet("#sheet-dose");
}
function syncDetailBlocks() {
  $$("#dose-pick [data-pick]").forEach((cb) => {
    const block = $(`#dose-detail-fields [data-key="${cb.dataset.pick}"]`);
    if (block) block.hidden = !cb.checked;
  });
}
const lastProvider = () => [...S.doses].sort((a, b) => b.given.localeCompare(a.given)).find((d) => d.provider)?.provider || "";

function openDoseEdit(dose) {
  doseMode = { kind: "edit", dose };
  $("#dose-title").textContent = "Edit vaccine";
  $("#dose-other").hidden = dose.vaccine !== "other";
  $("#dose-name").value = dose.name;
  $("#dose-pick").innerHTML = dose.vaccine === "other" ? "" : `<p><b>${esc(doseLabel(dose))}</b></p>`;
  $("#dose-detail-fields").innerHTML = detailBlock("one", "", dose);
  $("#dose-date").value = dose.given;
  setStatus(!!dose.declined);
  $("#dose-provider").value = dose.provider || "";
  $("#dose-details").open = !!(dose.product || dose.lot || dose.site || dose.notes);
  $("#dose-delete").hidden = false;
  showError("#dose-error");
  openSheet("#sheet-dose");
}

function openOther() {
  doseMode = { kind: "other" };
  $("#dose-title").textContent = "Add a vaccine";
  $("#dose-delete").hidden = true;
  $("#dose-pick").innerHTML = `<label class="field-label" for="dose-which">Which vaccine</label>
    <select id="dose-which">${S.schedule.vaccines.map((v) => `<option value="${v.id}">${esc(v.name)}</option>`).join("")}<option value="other">Something else…</option></select>
    <label class="field-label" for="dose-num">Dose number <span class="opt">optional</span></label>
    <input type="number" id="dose-num" inputmode="numeric" min="1" max="20">`;
  $("#dose-other").hidden = true;
  $("#dose-name").value = "";
  $("#dose-detail-fields").innerHTML = detailBlock("one", "");
  setStatus(false);
  $("#dose-date").value = todayISO();
  $("#dose-provider").value = lastProvider();
  $("#dose-details").open = false;
  showError("#dose-error");
  $("#dose-which").addEventListener("change", (e) => { $("#dose-other").hidden = e.target.value !== "other"; });
  openSheet("#sheet-dose");
}

async function saveDose(e) {
  e.preventDefault();
  const given = $("#dose-date").value;
  const declined = isDeclined();
  if (!given) return showError("#dose-error", declined ? "Set the date declined." : "Set the date given.");
  const common = { given, declined, provider: $("#dose-provider").value.trim() || null, by: who() || null };
  try {
    if (doseMode.kind === "visit") {
      const picked = $$("#dose-pick [data-pick]").filter((c) => c.checked).map((c) => c.dataset.pick);
      if (!picked.length) return showError("#dose-error", "Tick at least one vaccine.");
      for (const key of picked) {
        const [vaccine, n] = key.split(":");
        const block = $(`#dose-detail-fields [data-key="${key}"]`);
        await api("POST", "doses", { vaccine, name: vaccineById(vaccine).name, dose: +n, ...common, ...readDetail(block) });
      }
      toast(`${picked.length} vaccine${picked.length > 1 ? "s" : ""} ${declined ? "marked declined" : "recorded"}`);
    } else if (doseMode.kind === "edit") {
      const d = doseMode.dose;
      const name = d.vaccine === "other" ? $("#dose-name").value.trim() : d.name;
      if (!name) return showError("#dose-error", "Name the vaccine.");
      await api("PUT", "doses/" + d.id, { vaccine: d.vaccine, name, dose: d.dose, ...common, by: d.by, ...readDetail($("#dose-detail-fields .detail-block")) });
      toast("Vaccine updated");
    } else {
      const which = $("#dose-which").value;
      const name = which === "other" ? $("#dose-name").value.trim() : vaccineById(which).name;
      if (!name) return showError("#dose-error", "Name the vaccine.");
      const n = $("#dose-num").value;
      await api("POST", "doses", { vaccine: which, name, dose: n === "" ? null : +n, ...common, ...readDetail($("#dose-detail-fields .detail-block")) });
      toast("Vaccine recorded");
    }
    closeSheet("#sheet-dose");
    await load();
  } catch (err) { showError("#dose-error", err.message); }
}

/* photo + birth details */
const photoURL = (size) => (Local.on ? Local.url("photo-" + size) : `/api/photo/${size}?v=${S.settings.photo}`);
function openAbout() {
  $("#about-img").src = photoURL("full");
  $("#about-name").textContent = S.settings.full_name || S.settings.name || "Baby";
  $("#about-birth").textContent = birthLine();
  openSheet("#sheet-about");
}

// Resize on the phone before upload: a square avatar (crop biased toward the top, where faces usually are)
// and a full photo with its long side capped. createImageBitmap applies the camera's EXIF rotation.
async function uploadPhoto(file) {
  const bmp = await createImageBitmap(file);
  const jpeg = (canvas) => new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.85));
  const side = Math.min(bmp.width, bmp.height);
  const a = document.createElement("canvas");
  a.width = a.height = 512;
  a.getContext("2d").drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) * 0.3, side, side, 0, 0, 512, 512);
  const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const f = document.createElement("canvas");
  f.width = Math.round(bmp.width * scale); f.height = Math.round(bmp.height * scale);
  f.getContext("2d").drawImage(bmp, 0, 0, f.width, f.height);
  for (const [size, canvas] of [["full", f], ["avatar", a]]) {
    if (Local.on) { await Local.putPhoto(size, await jpeg(canvas)); continue; }
    const r = await fetch("/api/photo/" + size, { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: await jpeg(canvas) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "Upload failed");
  }
}

/* feeding alert. With a server it is web push; in the phone apps the phone schedules its own notification (local.js).
   The switch is per phone and takes effect right away, not on Done. */
const canPush = () => (Local.on ? Local.alerts.supported() : "serviceWorker" in navigator && "PushManager" in window && "Notification" in window);
const alertsAllowed = () => (Local.on ? Local.alerts.granted() : Notification.permission === "granted");
const alertsOn = () => localStorage.getItem("burpbook.alerts") === "on" && canPush() && alertsAllowed();
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// The baby's photo is the notification's picture. A small copy is kept on the phone for sw.js, because an alert can arrive
// where the server can't be reached. (iPhones ignore this and always show the Home Screen icon.)
async function savePhotoIcon() {
  const v = S.settings.photo;
  if (!v || !("caches" in window)) return;
  const cache = await caches.open("burpbook-photo");
  if ((await cache.match("/notify-icon"))?.headers.get("X-Photo") === v) return;
  const r = await fetch("/api/photo/avatar?v=" + v);
  if (!r.ok) return;
  const bmp = await createImageBitmap(await r.blob());
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  c.getContext("2d").drawImage(bmp, 0, 0, 256, 256);
  const jpeg = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.85));
  await cache.put("/notify-icon", new Response(jpeg, { headers: { "Content-Type": "image/jpeg", "X-Photo": v } }));
}

async function registerAlerts(hello, fresh) {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  const key = sub?.options?.applicationServerKey;
  if (sub && (fresh || (key && b64url(key) !== S.pushKey))) { await sub.unsubscribe(); sub = null; } // expired, or the server has a new key
  sub = sub || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: S.pushKey });
  const { endpoint, keys } = sub.toJSON();
  await api("POST", "push", { endpoint, p256dh: keys.p256dh, auth: keys.auth, by: who() || null, hello: !!hello });
}

// Switching on sends a test. A push service can call a registration expired even when it was only just made
// (seen on Android, 2026-12-15), so give it a moment, then start over with a new one.
async function turnOnAlerts() {
  for (const [wait, fresh] of [[0, false], [3000, false], [0, true], [5000, false]]) {
    if (wait) await new Promise((done) => setTimeout(done, wait));
    try { return await registerAlerts(true, fresh); }
    catch (err) { if (err.status !== 410) throw err; }
  }
  const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  await sub?.unsubscribe(); // so the next try starts clean
  throw new Error("the phone's notification service didn't accept it. Try again in a minute.");
}

// On time needs one more permission on Android; say so wherever alerts are on without it.
function renderAlertNotice() {
  const late = Local.on && alertsOn() && !Local.alerts.exact();
  $("#alert-banner").hidden = !late;
  $("#alert-exact").hidden = !late;
}
async function fixAlertTiming() {
  try {
    await Local.alerts.askExact(); // opens the phone's "Alarms & reminders" page; comes back when they do
    await Local.alerts.plan(alertsOn(), S.events, S.settings.name || "Baby", S.alertHours); // set the alert again, on time now
  } catch (err) { toast(err.message); }
  renderAlertSwitch();
}

const ALERT_HOUR_CHOICES = [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 6, 8];
const hoursText = (h) => (+h === 1 ? "1 hour" : `${+h} hours`);
// What the alert text should say: the choice being made in Settings while it is open, else the saved one.
const alertHoursShown = () => ($("#sheet-settings").open && +$("#set-alert-hours").value) || S.alertHours || 4;

function renderAlertSwitch(busy, problem) {
  renderAlertNotice();
  const on = alertsOn();
  $$("#alert-row [data-alert]").forEach((b) => {
    b.setAttribute("aria-pressed", String((b.dataset.alert === "on") === on));
    b.disabled = !!busy || !canPush();
  });
  const iPhone = /iPhone|iPad/.test(navigator.userAgent);
  $("#alert-hint").textContent = busy ? "Setting up… this can take a few seconds."
    : problem ? "That didn't work: " + problem
    : !canPush() ? (Local.on ? "Notifications aren't available here." : iPhone ? `On iPhone this works from the Home Screen app: tap Share → Add to Home Screen, then open ${appName()} from there.` : "This browser can't show notifications.")
    : (Local.on ? localStorage.getItem("burpbook.alerts-asked") && !alertsAllowed() : Notification.permission === "denied") ? `Notifications are blocked for ${appName()}. Allow them in the phone's settings, then try again.`
    : `Notifies this phone once when it's been ${hoursText(alertHoursShown())} since the last feed ended.`;
}

async function setAlerts(on) {
  if (on === alertsOn()) return;
  let problem = ""; // shown under the switch: a toast would be hidden behind the Settings sheet
  try {
    if (on && Local.on) {
      localStorage.setItem("burpbook.alerts-asked", "1");
      if (!(await Local.alerts.request())) return;
      await Local.alerts.check();
      localStorage.setItem("burpbook.alerts", "on");
      await Local.alerts.test(S.alertHours);
      await Local.alerts.plan(true, S.events, S.settings.name || "Baby", S.alertHours);
    } else if (Local.on) {
      localStorage.removeItem("burpbook.alerts");
      await Local.alerts.plan(false, S.events, "");
    } else if (on) {
      const ok = await Notification.requestPermission(); // must come first: iOS wants it straight from the tap
      if (ok !== "granted") return;
      renderAlertSwitch(true);
      const w = $("#who-other").value.trim() || $("#who-row [aria-pressed=true]")?.dataset.who;
      if (w) localStorage.setItem("burpbook.who", w);
      await turnOnAlerts();
      localStorage.setItem("burpbook.alerts", "on");
    } else {
      renderAlertSwitch(true);
      const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if (sub) { await api("DELETE", "push", { endpoint: sub.endpoint }); await sub.unsubscribe(); }
      localStorage.removeItem("burpbook.alerts");
    }
  } catch (err) { problem = err.message; }
  finally { renderAlertSwitch(false, problem); }
}

/* ---------- sharing the log with another phone (phone apps only) ---------- */
const clockTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function renderShare() {
  $("#share-box").hidden = !Sync.on;
  if (!Sync.on) return;
  const st = Sync.status();
  $("#share-status").textContent = !st.paired ? "Pair a second phone and both keep the same log: feeds, diapers, vaccines and milestones. It is encrypted on the phones; the service that passes it along can't read it."
    : st.problem ? `Sharing is on, but this phone can't sync right now (${st.problem}). Changes are kept and sent when it can.`
    : st.last ? `Sharing is on. In step as of ${clockTime(st.last)}.` : "Sharing is on. Syncing…";
  $("#share-show").textContent = st.paired ? "Add another phone" : "Show a pairing code";
  $("#share-scan").hidden = st.paired;
  const stop = $("#share-stop");
  stop.hidden = !st.paired;
  stop.textContent = "Stop sharing";
  delete stop.dataset.sure;
}
let pairScan = null;
function pairMode(mode, error) {
  for (const m of ["relay", "show", "scan"]) $("#pair-" + m).hidden = m !== mode;
  $("#pair-error").textContent = error || "";
  $("#pair-error").hidden = !error;
}
async function showPairCode(relay) {
  openSheet("#sheet-pair");
  const paired = Sync.status().paired;
  relay = relay || Sync.defaultRelay();
  if (!paired && !relay) return pairMode("relay");
  try {
    const code = paired ? Sync.code() : await Sync.host(relay);
    $("#pair-qr").innerHTML = await Sync.qr(code);
    $("#pair-code-out").value = code;
    $("#pair-code-out").hidden = true;
    pairMode("show");
  } catch (err) {
    $("#pair-relay-url").value = relay;
    pairMode(paired ? "show" : "relay", err.message);
  }
  renderShare();
}
async function scanPairCode() {
  openSheet("#sheet-pair");
  pairMode("scan");
  $("#pair-code").value = "";
  $("#pair-video").hidden = false;
  const ctl = pairScan = new AbortController();
  try {
    const code = await Sync.scan($("#pair-video"), ctl.signal);
    if (code) await joinPair(code);
  } catch (err) {
    $("#pair-video").hidden = true;
    if (!ctl.signal.aborted) pairMode("scan", err.message);
  }
}
async function joinPair(code) {
  pairScan?.abort();
  $("#pair-join").disabled = true;
  try {
    await Sync.join(code);
    closeSheet("#sheet-pair");
    await load();
    if ($("#sheet-welcome").open) welcomeAlerts(); // first run: paired, on to the last step
    if ($("#sheet-settings").open) openSettings(); // the other phone's settings have arrived: show them in the form
  } catch (err) { pairMode("scan", err.message); }
  finally { $("#pair-join").disabled = false; renderShare(); }
}
async function stopSharing(e) {
  const b = e.currentTarget;
  if (!b.dataset.sure) { b.dataset.sure = "1"; b.textContent = "Tap again to stop"; return; }
  await Sync.leave().catch((err) => toast(err.message));
  renderShare();
}

/* ---------- first run in the phone apps ---------- */
// A phone with nothing on it gets three ways in: start a log, join a partner's by scanning their code,
// or restore a backup from an old phone. Each asks who is using this phone, then offers feeding alerts.
let welcomePath = "new";
function welcomeStep(step, error) {
  $$("#sheet-welcome [data-step]").forEach((d) => { d.hidden = d.dataset.step !== step; });
  $("#welcome-error").textContent = error || "";
  $("#welcome-error").hidden = !error;
}
function openWelcome() {
  $("#welcome-title").textContent = "Welcome to " + appName();
  $("#welcome-who").innerHTML = caregivers().map((c) => `<button type="button" class="toggle" data-who="${esc(c)}" aria-pressed="false">${esc(c)}</button>`).join("");
  $("#welcome-who").hidden = !caregivers().length;
  $("#welcome-alert-lead").textContent = `${appName()} can notify this phone when it's been ${hoursText(S.alertHours || 4)} since the last feed ended, so nobody has to watch the clock.`;
  welcomeStep("start");
  openSheet("#sheet-welcome");
}
function welcomeChoose(path) {
  welcomePath = path;
  $("#welcome-baby").hidden = path !== "new";
  $("#welcome-you-title").textContent = path === "new" ? "About the baby" : "Who's using this phone?";
  $("#welcome-you-lead").textContent = path === "new" ? "Both can be added or changed later in Settings."
    : path === "join" ? "Next, on the phone that's already set up, open Settings and tap “Show a pairing code”. This phone will scan it and get the whole log."
    : "Next, pick the backup file saved from the old phone.";
  $("#welcome-next").textContent = path === "new" ? "Continue" : path === "join" ? "Scan the code" : "Choose the backup";
  welcomeStep("you");
}
function welcomeNext() { // no waiting before the file picker opens: phones only allow that straight from a tap
  const w = $("#welcome-other").value.trim() || $("#welcome-who [aria-pressed=true]")?.dataset.who || "";
  if (!w) return welcomeStep("you", "Pick who's using this phone.");
  localStorage.setItem("burpbook.who", w);
  welcomeStep("you");
  if (welcomePath === "join") return scanPairCode(); // joinPair() moves this on when the phones are paired
  if (welcomePath === "restore") return $("#welcome-file").click();
  const first = {};
  if ($("#welcome-name").value.trim()) first.name = $("#welcome-name").value.trim();
  if ($("#welcome-dob").value) first.dob = $("#welcome-dob").value;
  (Object.keys(first).length ? api("PUT", "settings", first) : Promise.resolve()).then(load).then(welcomeAlerts, (err) => welcomeStep("you", err.message));
}
async function welcomeRestore(e) {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  $("#welcome-next").disabled = true;
  welcomeStep("you", "Restoring… keep the app open.");
  try {
    await Backup.restore(file);
    await load();
    welcomeAlerts();
  } catch (err) { welcomeStep("you", err.message); }
  finally { $("#welcome-next").disabled = false; }
}
function welcomeAlerts() { // last step, skipped where this device can't notify
  if (!canPush() || alertsOn()) return closeSheet("#sheet-welcome");
  welcomeStep("alerts");
}
async function welcomeAlertsOn() {
  await setAlerts(true);
  if (alertsOn()) return closeSheet("#sheet-welcome"); // if exact timing still needs allowing, the main screen says so
  welcomeStep("alerts", $("#alert-hint").textContent);
}

/* ---------- backup and restore (phone apps only) ---------- */
const BACKUP_HINT = "A backup is one file with the whole log. Save it somewhere safe before changing phones, then restore it on the new one.";
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const backupSummary = (r) => [count(r.entries, "feed or diaper entry", "feed and diaper entries"), count(r.doses, "vaccine dose", "vaccine doses"),
  count(r.milestones, "milestone", "milestones"), count(r.photos, "photo", "photos")].join(", ");
async function saveBackup(e) {
  const b = e.currentTarget, hint = $("#backup-hint");
  b.disabled = true;
  hint.textContent = "Putting the backup together…";
  try {
    const r = await Backup.save();
    hint.textContent = `Backup made (${r.name}): ${backupSummary(r)}.`;
  } catch (err) { hint.textContent = "That didn't work: " + err.message; }
  finally { b.disabled = false; }
}
async function restoreBackup(e) {
  const file = e.target.files[0];
  e.target.value = ""; // so picking the same file again still counts as a change
  if (!file) return;
  $("#backup-hint").textContent = "Restoring… keep the app open.";
  try {
    const r = await Backup.restore(file);
    await load();
    openSettings(); // the restored name and birth details go into the form
    $("#backup-hint").textContent = `Restored: ${backupSummary(r)}.`;
  } catch (err) { $("#backup-hint").textContent = "That didn't work: " + err.message; }
}

/* settings */
function openSettings() {
  const hours = S.alertHours || 4;
  $("#set-alert-hours").innerHTML = [...new Set([...ALERT_HOUR_CHOICES, hours])].sort((a, b) => a - b)
    .map((h) => `<option value="${h}"${h === hours ? " selected" : ""}>${hoursText(h)}</option>`).join("");
  renderAlertSwitch();
  renderShare();
  $("#backup-box").hidden = !Backup.on;
  $("#backup-hint").textContent = BACKUP_HINT;
  const w = who();
  $("#who-row").innerHTML = caregivers().map((c) => `<button type="button" class="toggle" data-who="${esc(c)}" aria-pressed="${c === w}">${esc(c)}</button>`).join("");
  $("#who-row").hidden = !caregivers().length;
  $("#who-other").value = caregivers().includes(w) ? "" : w;
  $("#set-name").value = S.settings.name || "";
  $("#set-dob").value = S.settings.dob || "";
  $("#set-full").value = S.settings.full_name || "";
  $("#set-btime").value = S.settings.birth_time || "";
  $("#set-bweight").value = S.settings.birth_weight || "";
  $("#set-blength").value = S.settings.birth_length || "";
  $$("#unit-row [data-unit]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.unit === unit())));
  const tzo = new Date().getTimezoneOffset();
  $("#export-feeds").href = "/api/export/feeds.csv?tzo=" + tzo;
  $("#export-vax").href = "/api/export/vaccines.csv?tzo=" + tzo;
  openSheet("#sheet-settings");
}
async function saveSettings(e) {
  e.preventDefault();
  const picked = $("#who-row [aria-pressed=true]")?.dataset.who;
  const w = $("#who-other").value.trim() || picked || "";
  if (w) localStorage.setItem("burpbook.who", w);
  const next = {
    name: $("#set-name").value.trim() || "Baby",
    dob: $("#set-dob").value || null,
    full_name: $("#set-full").value.trim() || null,
    birth_time: $("#set-btime").value || null,
    birth_weight: $("#set-bweight").value.trim() || null,
    birth_length: $("#set-blength").value.trim() || null,
    unit: $("#unit-row [aria-pressed=true]")?.dataset.unit || "oz",
  };
  // Only what was really changed is saved: a phone that never set a name must not overwrite a paired phone's with "Baby".
  const untouched = { name: "Baby", unit: "oz" };
  const changed = Object.fromEntries(Object.entries(next).filter(([k, v]) => (S.settings[k] || untouched[k] || null) !== v));
  const hours = $("#set-alert-hours").value;
  if (hours && +hours !== (S.alertHours || 4)) changed.alert_hours = hours;
  try {
    if (Object.keys(changed).length) await api("PUT", "settings", changed);
    closeSheet("#sheet-settings");
    await load();
  } catch (err) { toast(err.message); }
}

/* toast */
let toastTimer = null;
function toast(msg, undo) {
  $("#toast-msg").textContent = msg;
  const btn = $("#toast-undo");
  btn.hidden = !undo;
  btn.onclick = undo ? async () => { $("#toast").hidden = true; try { await undo(); } catch (e) { toast(e.message); } } : null;
  $("#toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("#toast").hidden = true; }, undo ? 6000 : 2500);
}

/* ---------- wiring ---------- */
const VIEWS = ["feeds", "vax", "ms"];
function showView(v) {
  S.view = v;
  for (const x of VIEWS) $("#view-" + x).hidden = v !== x;
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === v));
  localStorage.setItem("burpbook.view", v);
  window.scrollTo(0, 0);
}

function wire() {
  $$(".tab").forEach((t) => t.addEventListener("click", () => showView(t.dataset.view)));
  $("#btn-settings").addEventListener("click", openSettings);
  $("#btn-photo").addEventListener("click", openAbout);
  $("#set-photo").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    toast("Uploading photo…");
    try { await uploadPhoto(file); toast("Photo updated"); await load(); } catch (err) { toast(err.message); }
  });
  $("#btn-log-feed").addEventListener("click", () => openFeed());
  $$("[data-diaper]").forEach((b) => b.addEventListener("click", () => quickDiaper(b.dataset.diaper)));
  $("#btn-more").addEventListener("click", async () => { S.days += 14; await load(); });

  $("#log").addEventListener("click", (e) => {
    const row = e.target.closest(".entry");
    if (!row) return;
    const ev = S.events.find((x) => x.id === +row.dataset.id);
    if (ev) (ev.kind === "feed" ? openFeed : openDiaper)(ev);
  });

  // dialogs: ✕ buttons and backdrop taps close
  $$("dialog.sheet").forEach((d) => {
    d.addEventListener("click", (e) => { if (e.target === d && d.id !== "sheet-welcome") d.close(); }); // the welcome has no way round it
    $$("[data-close]", d).forEach((b) => b.addEventListener("click", () => d.close()));
  });

  // feed form
  $("#form-feed").addEventListener("submit", saveFeed);
  $$("#form-feed [data-type]").forEach((b) => b.addEventListener("click", () => {
    b.setAttribute("aria-pressed", String(b.getAttribute("aria-pressed") !== "true"));
    setTypes(selectedTypes());
  }));
  $("#feed-time-chips").addEventListener("click", (e) => {
    const c = e.target.closest("[data-ago]");
    if (!c) return;
    $("#feed-time").value = toLocalInput(Date.now() - +c.dataset.ago * 60000);
    $$("#feed-time-chips .chip").forEach((x) => x.classList.toggle("on", x === c));
  });
  $("#feed-time").addEventListener("input", () => $$("#feed-time-chips .chip").forEach((x) => x.classList.remove("on")));
  $("#form-feed").addEventListener("click", (e) => {
    const step = e.target.closest("[data-step]");
    if (step) {
      const input = $("input", step.parentElement);
      const v = Math.max(0, (+input.value || 0) + +step.dataset.step * stepSize());
      input.value = v ? Math.round(v * 10) / 10 : "";
      return markChips();
    }
    const ms = e.target.closest("[data-mstep]");
    if (ms) {
      const input = $("#feed-minutes");
      const v = Math.max(0, (+input.value || 0) + +ms.dataset.mstep);
      input.value = v || "";
      return markChips();
    }
    const q = e.target.closest("[data-quick] .chip");
    if (q) { $(`[data-amount="${q.parentElement.dataset.quick}"]`).value = q.dataset.val; return markChips(); }
    const sd = e.target.closest("[data-side]");
    if (sd) { feedSide = feedSide === sd.dataset.side ? null : sd.dataset.side; return markChips(); }
    const m = e.target.closest("[data-min]");
    if (m) { $("#feed-minutes").value = m.dataset.min; return markChips(); }
  });
  $("#form-feed").addEventListener("input", markChips);
  $("#feed-delete").addEventListener("click", async () => {
    closeSheet("#sheet-feed");
    try { await deleteEvent(editingFeed.id, "Feed"); } catch (err) { toast(err.message); }
  });

  // diaper form
  $("#form-diaper").addEventListener("submit", saveDiaper);
  $$("#form-diaper [data-dtype]").forEach((b) => b.addEventListener("click", () => b.setAttribute("aria-pressed", String(b.getAttribute("aria-pressed") !== "true"))));
  $("#diaper-delete").addEventListener("click", async () => {
    closeSheet("#sheet-diaper");
    try { await deleteEvent(editingDiaper.id, "Diaper"); } catch (err) { toast(err.message); }
  });

  // vaccines
  $("#vax-visits").addEventListener("click", (e) => {
    const b = e.target.closest("[data-visit]");
    if (b) return openVisit(b.dataset.visit);
    if (e.target.closest("#btn-later")) { showLaterVisits = !showLaterVisits; renderVax(); }
  });
  $("#vax-record").addEventListener("click", (e) => {
    const r = e.target.closest("[data-dose]");
    const d = r && S.doses.find((x) => x.id === +r.dataset.dose);
    if (d) openDoseEdit(d);
  });
  $("#dose-pick").addEventListener("change", syncDetailBlocks);
  $("#form-dose").addEventListener("submit", saveDose);
  $("#dose-status").addEventListener("click", (e) => { const b = e.target.closest("[data-status]"); if (b) setStatus(b.dataset.status === "declined"); });
  $("#dose-delete").addEventListener("click", async () => {
    const d = doseMode.dose;
    if (!confirm(`Delete ${doseLabel(d)} (${fmtDate(d.given)})?`)) return;
    closeSheet("#sheet-dose");
    try { await api("DELETE", "doses/" + d.id); toast("Vaccine deleted"); await load(); } catch (err) { toast(err.message); }
  });
  $("#btn-add-other").addEventListener("click", openOther);
  $("#btn-dob").addEventListener("click", openSettings);

  // milestones
  $("#btn-add-ms").addEventListener("click", () => openMsForm());
  $("#ms-list").addEventListener("click", (e) => {
    const r = e.target.closest("[data-ms]");
    const m = r && S.milestones.find((x) => x.id === +r.dataset.ms);
    if (m) openMsView(m);
  });
  $("#msv-photos").addEventListener("click", (e) => {
    const b = e.target.closest("[data-photo]");
    if (b) openViewer(viewingMs.photos, +b.dataset.photo);
  });
  $("#msv-edit").addEventListener("click", () => { closeSheet("#sheet-ms-view"); openMsForm(viewingMs); });
  $("#form-ms").addEventListener("submit", saveMs);
  $("#sheet-ms").addEventListener("close", dropPickedPhotos);
  $("#ms-photo-input").addEventListener("change", (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    addMsPhotos(files);
  });
  $("#ms-photo-grid").addEventListener("click", (e) => {
    const b = e.target.closest("[data-remove]");
    if (!b) return;
    const [p] = msPhotos.splice(+b.dataset.remove, 1);
    if (p.url) URL.revokeObjectURL(p.url);
    renderMsPhotos();
  });
  $("#ms-delete").addEventListener("click", async () => {
    const m = editingMs;
    if (!confirm(`Delete "${m.title}" (${usDate(m.date)})?`)) return;
    closeSheet("#sheet-ms");
    try {
      await api("DELETE", "milestones/" + m.id);
      toast("Milestone deleted", async () => { await api("POST", `milestones/${m.id}/restore`); await load(); });
      await load();
    } catch (err) { toast(err.message); }
  });

  // photo viewer: arrows, swipe, tap outside the photo or ✕ to close
  const vw = $("#viewer");
  $("#viewer-prev").addEventListener("click", () => showPhoto(viewer.i - 1));
  $("#viewer-next").addEventListener("click", () => showPhoto(viewer.i + 1));
  $("[data-close]", vw).addEventListener("click", () => vw.close());
  vw.addEventListener("click", (e) => { if (e.target === vw) vw.close(); });
  vw.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft") showPhoto(viewer.i - 1);
    if (e.key === "ArrowRight") showPhoto(viewer.i + 1);
  });
  let touchX = null;
  vw.addEventListener("touchstart", (e) => { touchX = e.touches[0].clientX; }, { passive: true });
  vw.addEventListener("touchend", (e) => {
    if (touchX == null || viewer.photos.length < 2) return;
    const dx = e.changedTouches[0].clientX - touchX;
    touchX = null;
    if (Math.abs(dx) > 50) showPhoto(viewer.i + (dx < 0 ? 1 : -1));
  });

  // settings
  $("#form-settings").addEventListener("submit", saveSettings);
  for (const [sel, which] of [["#export-feeds", "feeds"], ["#export-vax", "vaccines"]]) {
    $(sel).addEventListener("click", (e) => {
      if (!Local.on) return; // with a server the link itself downloads the file
      e.preventDefault();
      Local.exportCsv(which).catch((err) => toast(err.message));
    });
  }
  $("#who-row").addEventListener("click", (e) => {
    const b = e.target.closest("[data-who]");
    if (!b) return;
    $$("#who-row [data-who]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    $("#who-other").value = "";
  });
  $$("#alert-row [data-alert]").forEach((b) => b.addEventListener("click", () => setAlerts(b.dataset.alert === "on")));
  $("#alert-exact-go").addEventListener("click", fixAlertTiming);
  $("#alert-banner").addEventListener("click", fixAlertTiming);

  // first run
  $$("#sheet-welcome [data-go]").forEach((b) => b.addEventListener("click", () => welcomeChoose(b.dataset.go)));
  $("#welcome-back").addEventListener("click", () => welcomeStep("start"));
  $("#welcome-file").addEventListener("change", welcomeRestore);
  $("#welcome-alerts-on").addEventListener("click", welcomeAlertsOn);
  $("#welcome-alerts-skip").addEventListener("click", () => closeSheet("#sheet-welcome"));
  $("#form-welcome").addEventListener("submit", (e) => { e.preventDefault(); if (!$("#sheet-welcome [data-step=you]").hidden) welcomeNext(); }); // Continue, or Enter in a field
  $("#sheet-welcome").addEventListener("cancel", (e) => e.preventDefault());
  $("#welcome-who").addEventListener("click", (e) => {
    const b = e.target.closest("[data-who]");
    if (!b) return;
    $$("#welcome-who [data-who]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    $("#welcome-other").value = "";
  });

  $("#backup-save").addEventListener("click", saveBackup);
  $("#backup-file").addEventListener("change", restoreBackup);

  // sharing with another phone
  $("#share-show").addEventListener("click", () => showPairCode());
  $("#share-scan").addEventListener("click", scanPairCode);
  $("#share-stop").addEventListener("click", stopSharing);
  $("#pair-relay-go").addEventListener("click", () => showPairCode($("#pair-relay-url").value));
  $("#pair-join").addEventListener("click", () => joinPair($("#pair-code").value));
  $("#form-pair").addEventListener("submit", (e) => { // Enter in a field: carry on, don't close the sheet
    e.preventDefault();
    if (!$("#pair-relay").hidden) showPairCode($("#pair-relay-url").value);
    else if (!$("#pair-scan").hidden) joinPair($("#pair-code").value);
  });
  $("#pair-copy").addEventListener("click", async () => {
    const out = $("#pair-code-out");
    try { await navigator.clipboard.writeText(out.value); $("#pair-copy").textContent = "Copied"; }
    catch (_) { out.hidden = false; out.select(); } // no clipboard access: show it to copy by hand
  });
  $("#sheet-pair").addEventListener("close", () => { pairScan?.abort(); $("#pair-qr").innerHTML = ""; $("#pair-copy").textContent = "Copy the code instead"; });
  Sync.onData(() => load().catch(() => {}));
  Sync.onStatus(() => { if ($("#sheet-settings").open) renderShare(); });
  $("#set-alert-hours").addEventListener("change", () => renderAlertSwitch());
  $$("#unit-row [data-unit]").forEach((b) => b.addEventListener("click", () => {
    $$("#unit-row [data-unit]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  }));

  document.addEventListener("visibilitychange", poll);
  setInterval(poll, 20000);
  setInterval(renderClock, 30000);
}

async function start() {
  wire();
  const lastView = localStorage.getItem("burpbook.view");
  showView(VIEWS.includes(lastView) ? lastView : "feeds");
  if (Local.on) await Local.alerts.check().catch(() => {});
  try {
    await load();
    await Sync.init(); // after the first load, so the screen never waits on the network
  } catch (err) {
    toast((Local.on ? "Couldn't open the log — " : "Can't reach the server — ") + err.message);
  }
  // Nobody named for this phone yet. A phone app with an empty log gets the welcome; otherwise just ask in Settings.
  const empty = !S.events.length && !S.more && !S.doses.length && !S.milestones.length && !S.settings.name && !S.settings.dob;
  if (!who()) (Local.on && empty && !Sync.status().paired ? openWelcome : openSettings)();
  if (!Local.native && "serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  if (alertsOn() && S.pushKey) registerAlerts().catch(() => {}); // keeps the server's copy current (subscriptions can change)
}
start();
