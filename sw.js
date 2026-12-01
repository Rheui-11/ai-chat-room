"use strict";
/* AIチャットルーム PWA service worker.
   App shell is precached; AI API calls are never cached.
   When shipping an update, bump CACHE_VERSION. */
const CACHE_VERSION = "v3";
const CACHE_NAME = "ai-chat-room-" + CACHE_VERSION;
const APP_SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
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
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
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
  // Same-origin app files: cache-first (the shell is versioned by CACHE_VERSION).
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(event.request, { ignoreSearch: true }).then(hit => hit || fetch(event.request))
    );
  }
});
