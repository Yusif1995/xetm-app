const CACHE_NAME = 'xetm-cache-v2';
const ASSETS_TO_CACHE = [
  '/',
  '/manifest.webmanifest',
  '/favicon.ico',
  '/icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cache) => {
          if (cache !== CACHE_NAME) {
            return caches.delete(cache);
          }
        })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Avoid caching Firebase/Firestore requests, chrome-extension, or non-GET requests
  if (
    url.origin !== self.location.origin ||
    event.request.method !== 'GET' ||
    url.pathname.includes('/api/') ||
    url.pathname.startsWith('/__/auth/')
  ) {
    return;
  }

  // Mushaf pages, meal and Next.js build files never change under the same URL and the server
  // sends them with a one-year immutable cache header, so the browser's own cache keeps them.
  // Copying them here as well only grew the storage (and in `next dev` the chunk names are not
  // hashed, so a copy here would serve stale code).
  if (
    url.pathname.startsWith('/mushaf/') ||
    url.pathname.startsWith('/meal/') ||
    url.pathname.startsWith('/_next/')
  ) {
    return;
  }

  // Pages: the network first, the saved copy only when the network fails. No timer: an old saved
  // page after a deploy would point at build files the server no longer has.
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.status === 200 && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(async (err) => {
        const cached = await caches.match(event.request);
        if (cached) return cached;
        if (event.request.mode === 'navigate') {
          const home = await caches.match('/');
          if (home) return home;
        }
        throw err;
      })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const urlToOpen = event.notification.data?.url || '/';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      // Check if there is already a window open with this URL and focus it
      for (let i = 0; i < windowClients.length; i++) {
        const client = windowClients[i];
        if (client.url.includes(urlToOpen) && 'focus' in client) {
          return client.focus();
        }
      }
      // If not, open a new window
      if (clients.openWindow) {
        return clients.openWindow(urlToOpen);
      }
    })
  );
});

self.addEventListener('push', (event) => {
  if (!event.data) {
    return;
  }

  try {
    const data = event.data.json();
    const title = data.title || "Quran Xətm";
    const options = {
      body: data.body || "",
      icon: data.icon || "/icon.png",
      badge: data.badge || "/favicon.ico",
      vibrate: data.vibrate || [200, 100, 200],
      requireInteraction: !!data.requireInteraction,
      data: data.data || { url: "/" }
    };

    event.waitUntil(
      self.registration.showNotification(title, options)
    );
  } catch (err) {
    console.error("Error processing push event:", err);
    // Fallback to text payload if not JSON
    const text = event.data.text();
    event.waitUntil(
      self.registration.showNotification("Quran Xətm", {
        body: text,
        icon: "/icon.png",
        badge: "/favicon.ico"
      })
    );
  }
});
