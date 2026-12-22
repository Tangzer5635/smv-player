/*
 * Service worker : garde une copie de l'interface pour démarrer hors connexion
 * ou sur un réseau lent. Toujours « réseau d'abord » : une mise à jour du serveur
 * est prise en compte immédiatement. L'API et les flux ne sont jamais mis en cache.
 */
const CACHE = 'smv-shell-v18';
const SHELL = [
    '/',
    '/css/app.css',
    '/js/main.js',
    '/js/api.js',
    '/js/dom.js',
    '/js/icons.js',
    '/js/player.js',
    '/js/store.js',
    '/js/notifications.js',
    '/js/offline.js',
    '/js/reminders.js',
    '/js/cast.js',
    '/js/mosaic.js',
    '/js/views/auth.js',
    '/js/views/downloads.js',
    '/js/views/recordings.js',
    '/js/views/catalog.js',
    '/js/views/favorites.js',
    '/js/views/live.js',
    '/js/views/search.js',
    '/js/views/settings.js',
    '/js/views/source-form.js',
    '/vendor/hls.min.js',
    '/vendor/mpegts.js',
    '/icons/icon-192.png',
    '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
    event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).catch(() => null));
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
    self.clients.claim();
});

self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);
    if (event.request.method !== 'GET' || url.origin !== location.origin) return;
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/s/')) return;

    const isPage = event.request.mode === 'navigate';
    event.respondWith(
        fetch(event.request)
            .then((response) => {
                if (response.ok && (isPage || SHELL.includes(url.pathname))) {
                    const copy = response.clone();
                    caches.open(CACHE).then((cache) => cache.put(isPage ? '/' : event.request, copy));
                }
                return response;
            })
            .catch(() => caches.match(isPage ? '/' : event.request).then((r) => r || Response.error()))
    );
});

// ── Notifications push ───────────────────────────────────────────────────────
// Le serveur envoie {title, body, data} ; on affiche la notification système et
// on prévient l'onglet ouvert pour qu'il rafraîchisse la cloche.
self.addEventListener('push', (event) => {
    let payload = {};
    try {
        payload = event.data ? event.data.json() : {};
    } catch (_) {
        payload = {body: event.data ? event.data.text() : ''};
    }
    const title = payload.title || 'SMV Player';
    const options = {
        body: payload.body || '',
        icon: '/icons/icon-192.png',
        badge: '/icons/icon-192.png',
        tag: payload.data?.type || 'smv',
        data: payload.data || {},
    };
    event.waitUntil((async () => {
        await self.registration.showNotification(title, options);
        const clientList = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
        clientList.forEach((client) => client.postMessage({type: 'smv:notification', data: payload.data || {}}));
    })());
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil((async () => {
        const clientList = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
        const existing = clientList.find((c) => 'focus' in c);
        if (existing) return existing.focus();
        return self.clients.openWindow('/');
    })());
});
