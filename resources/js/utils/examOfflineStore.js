/**
 * Offline-First Exam Storage (IndexedDB with localStorage fallback)
 * Scoped by userId + attemptId so shared devices never collide.
 */

const DB_NAME = 'lms_exam_offline_v1';
const DB_VERSION = 1;
const STORE_NAME = 'attempts';

function buildKey(userId, attemptId) {
    return `attempt_${userId || 'anon'}_${attemptId}`;
}

function openDb() {
    return new Promise((resolve, reject) => {
        if (typeof window === 'undefined' || !window.indexedDB) {
            reject(new Error('IndexedDB unavailable'));
            return;
        }
        const request = window.indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME, { keyPath: 'key' });
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('IndexedDB open error'));
    });
}

function readLocalStorageFallback(key) {
    try {
        const raw = window.localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

function writeLocalStorageFallback(key, payload) {
    try {
        window.localStorage.setItem(key, JSON.stringify(payload));
    } catch {
        // Ignore quota errors on fallback
    }
}

function removeLocalStorageFallback(key) {
    try {
        window.localStorage.removeItem(key);
    } catch {
        // Ignore
    }
}

export async function loadAttemptState(userId, attemptId) {
    const key = buildKey(userId, attemptId);
    try {
        const db = await openDb();
        return await new Promise((resolve) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const store = tx.objectStore(STORE_NAME);
            const req = store.get(key);
            req.onsuccess = () => resolve(req.result || readLocalStorageFallback(key));
            req.onerror = () => resolve(readLocalStorageFallback(key));
        });
    } catch {
        return readLocalStorageFallback(key);
    }
}

export async function saveAttemptState(userId, attemptId, state) {
    const key = buildKey(userId, attemptId);
    const payload = {
        key,
        userId,
        attemptId,
        answersMap: state.answersMap || {},
        dirtyIds: Array.isArray(state.dirtyIds) ? state.dirtyIds : [],
        syncedIds: Array.isArray(state.syncedIds) ? state.syncedIds : [],
        isFinalizedOffline: Boolean(state.isFinalizedOffline),
        clientFinishedAt: state.clientFinishedAt || null,
        isAutoSubmit: Boolean(state.isAutoSubmit),
        updatedAt: Date.now(),
    };

    writeLocalStorageFallback(key, payload);

    try {
        const db = await openDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const req = store.put(payload);
            req.onsuccess = () => resolve(true);
            req.onerror = () => reject(req.error);
        });
    } catch {
        // Fallback already written to localStorage
    }
}

export async function clearAttemptState(userId, attemptId) {
    const key = buildKey(userId, attemptId);
    removeLocalStorageFallback(key);

    try {
        const db = await openDb();
        await new Promise((resolve) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const req = store.delete(key);
            req.onsuccess = () => resolve(true);
            req.onerror = () => resolve(false);
        });
    } catch {
        // Ignore
    }
}

export async function registerExamServiceWorker(assetUrls = []) {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
        return { supported: false, cached: 0 };
    }

    try {
        const reg = await navigator.serviceWorker.register('/sw-exam.js', { scope: '/' });
        const sw = reg.active || reg.waiting || reg.installing;
        const urls = Array.isArray(assetUrls) ? assetUrls.filter(Boolean) : [];

        if (sw && urls.length > 0) {
            sw.postMessage({ type: 'CACHE_ASSETS', urls });
        } else if (navigator.serviceWorker.controller && urls.length > 0) {
            navigator.serviceWorker.controller.postMessage({ type: 'CACHE_ASSETS', urls });
        }

        return { supported: true, cached: urls.length };
    } catch {
        return { supported: false, cached: 0 };
    }
}
