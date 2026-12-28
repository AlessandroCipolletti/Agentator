const BASE = new URL("./", self.location.href).pathname;
const SHELL_CACHE = "agentator-shell-v1";
const SHELL = [BASE, `${BASE}index.html`, `${BASE}workspace`, `${BASE}manifest.webmanifest`, `${BASE}icons/icon-192.png`, `${BASE}icons/icon-512.png`];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== SHELL_CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") {
    return;
  }
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }
  if (url.pathname.includes("/api/")) {
    return;
  }
  if (SHELL.includes(url.pathname) || url.pathname.startsWith(`${BASE}icons/`)) {
    event.respondWith(
      caches.match(request).then((cached) => cached || fetch(request)),
    );
  }
});

self.addEventListener("message", (event) => {
  if (event.data === "CLEAR_PRIVATE") {
    event.waitUntil(caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key)))));
  }
});

self.addEventListener("push", (event) => {
  let payload = { title: "Agentator", body: "A request is waiting", href: `${BASE}inbox` };
  try {
    const parsed = event.data ? event.data.json() : null;
    if (parsed && typeof parsed === "object") {
      payload = {
        title: typeof parsed.title === "string" ? parsed.title : "Agentator",
        body: typeof parsed.body === "string" ? parsed.body : "A request is waiting",
        href: safeHref(parsed.href),
      };
    }
  } catch {
    payload = { title: "Agentator", body: "A request is waiting", href: `${BASE}inbox` };
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      data: { href: payload.href },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const href = safeHref(event.notification.data && event.notification.data.href);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (typeof client.navigate === "function") {
          return client.navigate(href).then(() => client.focus());
        }
      }
      return self.clients.openWindow(href);
    }),
  );
});

function safeHref(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("://")) {
    return `${BASE}inbox`;
  }
  if (value.startsWith(BASE)) {
    return value;
  }
  return `${BASE.replace(/\/$/, "")}${value}`;
}
