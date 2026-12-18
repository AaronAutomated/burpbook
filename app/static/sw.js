// Network-first service worker: makes the app installable and lets the shell open with no signal.
// API calls are never cached — a stale feed log would be worse than an error.
const CACHE = "burpbook-v14";
const SHELL = ["/", "/index.html", "/style.css", "/app.js", "/local.js", "/sync.js", "/backup.js", "/manifest.webmanifest", "/icon.svg", "/icon-192.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== "burpbook-photo").map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  e.respondWith(
    fetch(e.request)
      .then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; })
      .catch(() => caches.match(e.request).then((r) => r || caches.match("/")))
  );
});

// Feeding alert (and the "alerts are on" test). iOS requires every push to show something.
// Picture: the baby's photo, saved on the phone by app.js; inlined so it shows with no route to the server.
async function notifyIcon() {
  try {
    const r = (await caches.match("/notify-icon")) || (await caches.match("/icon-192.png"));
    const bytes = new Uint8Array(await r.arrayBuffer());
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return `data:${r.headers.get("Content-Type")};base64,${btoa(s)}`;
  } catch (_) { return "/icon-192.png"; }
}
self.addEventListener("push", (e) => {
  let m = {};
  try { m = e.data.json(); } catch (_) { /* fall through to the generic text */ }
  e.waitUntil(notifyIcon().then((icon) => self.registration.showNotification(m.title || "BurpBook", {
    body: m.body || "Open the app to check the last feed.", tag: m.tag || "feed-alert", renotify: true, icon,
  })));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true })
    .then((open) => (open.length ? open[0].focus() : self.clients.openWindow("/"))));
});
