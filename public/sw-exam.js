const CACHE_NAME = 'lms-exam-assets-v1';

self.addEventListener('install', (event) => {
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(
                keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
            )
        ).then(() => self.clients.claim())
    );
});

self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'CACHE_ASSETS' && Array.isArray(event.data.urls)) {
        const urls = event.data.urls.filter((u) => typeof u === 'string' && u.length > 0);
        event.waitUntil(
            caches.open(CACHE_NAME).then(async (cache) => {
                await Promise.allSettled(
                    urls.map(async (url) => {
                        const existing = await cache.match(url);
                        if (!existing) {
                            await cache.add(url);
                        }
                    })
                );
            })
        );
    }
});

self.addEventListener('fetch', (event) => {
    const { request } = event;
    if (request.method !== 'GET') {
        return;
    }

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) {
        return;
    }

    const isExamAsset =
        url.pathname.startsWith('/storage/exam-questions/') ||
        url.pathname.startsWith('/storage/exam-options/') ||
        url.pathname.startsWith('/build/');

    if (isExamAsset) {
        event.respondWith(
            caches.open(CACHE_NAME).then(async (cache) => {
                const cached = await cache.match(request);
                if (cached) {
                    return cached;
                }
                const response = await fetch(request);
                if (response && response.ok) {
                    cache.put(request, response.clone());
                }
                return response;
            })
        );
    }
});
