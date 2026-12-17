'use strict';

// Minimal Service Worker enabling native Edge/Chrome Desktop App installation
// while always serving live local data from 127.0.0.1:3847.
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  event.respondWith(fetch(event.request));
});
