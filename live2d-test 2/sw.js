"use strict";
/* Live2D取り込み試作 Service Worker。
   アプリ本体を先読みキャッシュし、Live2Dエンジン(CDN)も初回読み込み後に
   キャッシュして、2回目以降オフラインで開けるか試せるようにする。
   モデルデータはIndexedDB側にあり、ここでは扱わない。
   更新時は CACHE_VERSION を上げること。 */
const CACHE_VERSION = "proto-v2";
const CACHE_NAME = "live2d-test-" + CACHE_VERSION;
const APP_SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
];
const ENGINE_HOSTS = new Set(["cubism.live2d.com", "cdn.jsdelivr.net"]);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((k) => k.startsWith("live2d-test-") && k !== CACHE_NAME)
          .map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  const isShell = url.origin === self.location.origin;
  const isEngine = ENGINE_HOSTS.has(url.hostname);
  if (!isShell && !isEngine) return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((hit) => {
      if (hit) return hit;
      return fetch(event.request).then((response) => {
        if (response && (response.ok || response.type === "opaque")) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      });
    }),
  );
});
