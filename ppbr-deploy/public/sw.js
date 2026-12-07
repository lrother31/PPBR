'use strict';
/* PPBR service worker — pass-through only.
   Its job is to make PPBR installable (Add to Home Screen) without ever
   serving stale pages: every request goes straight to the network. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  event.respondWith(fetch(event.request));
});
