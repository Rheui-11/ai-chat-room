"use strict";
/* AIチャットルーム PWA service worker.
   App shell is precached; AI API calls are never cached.
   Live2D engine scripts (CDN) are runtime-cached so Live2D mode also
   starts offline after the first online load. Model data itself lives
   in IndexedDB on the device and is never fetched or sent anywhere.
   When shipping an update, bump CACHE_VERSION. */
const CACHE_VERSION = "v4.1";
const CACHE_NAME = "ai-chat-room-" + CACHE_VERSION;
const ENGINE_CACHE = "ai-chat-room-engine-v1";
const APP_SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
];
const ENGINE_URLS = [
  "https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js",
  "https://cdn.jsdelivr.net/npm/pixi.js@6.5.10/dist/browser/pixi.min.js",
  "https://cdn.jsdelivr.net/npm/pixi-live2d-display@0.4.0/dist/cubism4.min.js",
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k !== CACHE_NAME && k !== ENGINE_CACHE).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  // AI provider APIs: always go to the network, never cache.
  if (url.hostname === "openrouter.ai" || url.hostname === "generativelanguage.googleapis.com") {
    return;
  }
  if (event.request.method !== "GET") return;
  // Live2D engine scripts: cache-first, fill the cache on first load.
  if (ENGINE_URLS.includes(event.request.url)) {
    event.respondWith(
      caches.open(ENGINE_CACHE).then(async cache => {
        const hit = await cache.match(event.request);
        if (hit) return hit;
        const res = await fetch(event.request);
        if (res && (res.ok || res.type === "opaque")) cache.put(event.request, res.clone());
        return res;
      })
    );
    return;
  }
  // Same-origin app files: cache-first (the shell is versioned by CACHE_VERSION).
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(event.request, { ignoreSearch: true }).then(hit => hit || fetch(event.request))
    );
  }
});
