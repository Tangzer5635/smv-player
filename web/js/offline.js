/*
 * Téléchargement et visionnage hors-ligne (films & épisodes).
 *
 * Le fichier est récupéré via le serveur puis stocké en IndexedDB (Blob). La
 * lecture hors-ligne se fait depuis une URL blob locale — aucune connexion
 * requise. Le direct et les playlists ne sont pas téléchargeables (voir serveur).
 */
import {api} from './api.js';

const DB_NAME = 'smv-offline';
const STORE = 'downloads';
const listeners = new Set();
const active = new Map(); // id → {received, total, controller}
let ready = new Set();    // ids disponibles hors-ligne (cache mémoire)

export function offlineId(sourceId, key) {
    return `${sourceId}::${key}`;
}

function openDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, {keyPath: 'id'});
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('IndexedDB indisponible'));
    });
}

async function withStore(mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const store = tx.objectStore(STORE);
        let result;
        Promise.resolve(fn(store)).then((r) => {
            result = r;
        }, reject);
        tx.oncomplete = () => {
            resolve(result);
            db.close();
        };
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaction annulée'));
    });
}

function reqToPromise(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

function emit() {
    for (const fn of listeners) {
        try {
            fn();
        } catch (_) {
        }
    }
}

export function onOffline(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

// Métadonnées (sans le blob) de tous les téléchargements, plus récents d'abord
export async function listDownloads() {
    const records = await withStore('readonly', (store) => reqToPromise(store.getAll()));
    return records
        .map(({blob, ...meta}) => meta)
        .sort((a, b) => b.at - a.at);
}

async function refreshReady() {
    const records = await withStore('readonly', (store) => reqToPromise(store.getAllKeys()));
    ready = new Set(records);
    return ready;
}

export function isDownloaded(sourceId, key) {
    return ready.has(offlineId(sourceId, key));
}

export function downloadState(id) {
    if (active.has(id)) {
        const {received, total} = active.get(id);
        return {status: 'downloading', received, total, ratio: total ? received / total : 0};
    }
    return {status: ready.has(id) ? 'done' : 'none'};
}

// Téléchargements en cours (pour l'onglet Téléchargements)
export function activeDownloads() {
    return [...active.entries()].map(([id, a]) => ({
        id, received: a.received, total: a.total, meta: a.meta || {},
    }));
}

// Récupère le blob d'un élément et renvoie une URL locale (à révoquer après usage)
export async function offlineUrl(id) {
    const rec = await withStore('readonly', (store) => reqToPromise(store.get(id)));
    if (!rec || !rec.blob) return null;
    return URL.createObjectURL(rec.blob);
}

export async function removeDownload(id) {
    await withStore('readwrite', (store) => reqToPromise(store.delete(id)));
    active.get(id)?.controller.abort();
    active.delete(id);
    await refreshReady();
    emit();
}

export function cancelDownload(id) {
    active.get(id)?.controller.abort();
}

/**
 * Télécharge un film ou un épisode et l'enregistre hors-ligne.
 * meta : {sourceId, key, name, logo, series?, duration?}
 */
export async function downloadItem(meta) {
    const id = offlineId(meta.sourceId, meta.key);
    if (active.has(id) || ready.has(id)) return;
    const controller = new AbortController();
    active.set(id, {received: 0, total: 0, controller, meta});
    emit();
    try {
        const info = await api.downloadInfo(meta.sourceId, meta.key);
        const res = await fetch(info.streamUrl, {signal: controller.signal, credentials: 'same-origin', cache: 'no-store'});
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const total = Number(res.headers.get('content-length')) || 0;
        active.set(id, {received: 0, total, controller, meta});
        emit();

        const chunks = [];
        let received = 0;
        let lastEmit = 0;
        const reader = res.body.getReader();
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.length;
            const a = active.get(id);
            if (a) {
                a.received = received;
                a.total = total || received;
            }
            // Progression limitée à ~3 fois/s pour ne pas saturer l'interface
            const now = Date.now();
            if (now - lastEmit > 300) {
                lastEmit = now;
                emit();
            }
        }
        const blob = new Blob(chunks, {type: info.mime || 'video/mp4'});
        const record = {
            id,
            sourceId: meta.sourceId,
            key: meta.key,
            name: meta.name || info.title || 'Sans titre',
            logo: meta.logo || '',
            series: meta.series || '',
            mime: blob.type,
            kind: info.kind,
            playsEverywhere: info.playsEverywhere !== false,
            size: received,
            duration: meta.duration || 0,
            at: Date.now(),
            blob,
        };
        await withStore('readwrite', (store) => reqToPromise(store.put(record)));
        await refreshReady();
        return record;
    } catch (err) {
        if (err?.name === 'AbortError') return null; // annulation volontaire
        throw err;
    } finally {
        active.delete(id);
        emit();
    }
}

// Espace disque (estimation navigateur) + stockage persistant
export async function storageInfo() {
    if (!navigator.storage?.estimate) return null;
    try {
        const {usage, quota} = await navigator.storage.estimate();
        return {usage: usage || 0, quota: quota || 0};
    } catch (_) {
        return null;
    }
}

export async function requestPersistentStorage() {
    try {
        if (navigator.storage?.persist && !(await navigator.storage.persisted())) {
            return await navigator.storage.persist();
        }
        return navigator.storage?.persisted ? navigator.storage.persisted() : false;
    } catch (_) {
        return false;
    }
}

export function offlineSupported() {
    return typeof indexedDB !== 'undefined';
}

// À appeler au démarrage : renseigne le cache des éléments disponibles
export async function initOffline() {
    if (!offlineSupported()) return new Set();
    try {
        await refreshReady();
    } catch (_) {
    }
    return ready;
}
