import {api, pins} from './api.js';
import {askPin, toast} from './dom.js';

/*
 * État de l'application : utilisateur, sources, bibliothèque de la source active,
 * favoris et préférences propres à cet appareil (localStorage).
 */

const PREFS_KEY = 'smv_prefs';
const DEFAULT_PREFS = {quality: 'source', mode: 'auto', sourceId: null, volume: 1, muted: false, liveGroup: '__all'};

function loadPrefs() {
    try {
        return {...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')};
    } catch (_) {
        return {...DEFAULT_PREFS};
    }
}

export const prefs = loadPrefs();

export function savePrefs(patch) {
    Object.assign(prefs, patch);
    try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch (_) {
    }
}

export const state = {
    user: null,
    version: '',
    sources: [],
    source: null,
    library: null,
    index: new Map(),
    favorites: new Set(),
    history: [],
    resume: [],
    progress: new Map(),
};

const listeners = new Set();

export function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

export function emit(type) {
    listeners.forEach((fn) => fn(type));
}

export function applyAccent(color) {
    const hex = /^#[0-9a-f]{6}$/i.test(color || '') ? color : '#7c5cff';
    const n = Number.parseInt(hex.slice(1), 16);
    document.documentElement.style.setProperty('--accent', hex);
    document.documentElement.style.setProperty('--accent-rgb', `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#0a0b10');
}

export async function loadSources() {
    state.sources = await api.sources();
    if (state.source) state.source = state.sources.find((s) => s.id === state.source.id) || null;
    emit('sources');
    return state.sources;
}

// ── Cache local de la bibliothèque (IndexedDB) ──────────────────────────────
// Une grosse source pèse plusieurs Mo : elle n'est retéléchargée que si elle a été
// rechargée sur le serveur, sinon seuls favoris et historique sont demandés.
const DB_NAME = 'smv';
const DB_STORE = 'libraries';
let dbPromise = null;

function openDb() {
    if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
            if (!('indexedDB' in window)) return reject(new Error('IndexedDB indisponible'));
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        }).catch((err) => {
            dbPromise = null;
            throw err;
        });
    }
    return dbPromise;
}

async function dbRun(mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE, mode);
        const req = fn(tx.objectStore(DB_STORE));
        tx.oncomplete = () => resolve(req?.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

const cacheKey = (sourceId) => `${state.user?.username || ''}|${sourceId}`;

function readCachedLibrary(sourceId) {
    return dbRun('readonly', (store) => store.get(cacheKey(sourceId))).catch(() => null);
}

function writeCachedLibrary(library) {
    if (!library?.libraryUpdatedAt) return;
    const {live, vod, series, libraryUpdatedAt, sourceId} = library;
    dbRun('readwrite', (store) => store.put({sourceId, libraryUpdatedAt, live, vod, series}, cacheKey(sourceId))).catch(() => null);
}

export function clearLibraryCache() {
    return dbRun('readwrite', (store) => store.clear()).catch(() => null);
}

// Bibliothèque protégée par PIN : demande le code tant qu'il est faux (3 essais)
async function fetchLibrary(source) {
    const cached = source.libraryUpdatedAt ? await readCachedLibrary(source.id) : null;
    const since = cached && cached.libraryUpdatedAt === source.libraryUpdatedAt ? cached.libraryUpdatedAt : null;
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            const library = await api.library(source.id, since);
            if (library?.unchanged && cached) {
                return {...cached, favorites: library.favorites, history: library.history};
            }
            if (library?.unchanged) return await api.library(source.id);
            writeCachedLibrary(library);
            return library;
        } catch (err) {
            if (err.status !== 403 || !err.data.pinRequired) throw err;
            if (pins.get(source.id)) {
                pins.clear(source.id);
                toast('PIN incorrect', {type: 'error'});
            }
            if (attempt === 3) throw err;
            const pin = await askPin(source.name);
            if (!pin) throw Object.assign(new Error('PIN requis'), {cancelled: true});
            pins.set(source.id, pin);
        }
    }
    return null;
}

function indexLibrary(library) {
    const index = new Map();
    for (const list of [library.live, library.vod, library.series]) {
        for (const item of list) index.set(item.key, item);
    }
    return index;
}

export async function selectSource(id) {
    const source = state.sources.find((s) => s.id === id);
    if (!source) return false;
    const library = await fetchLibrary(source);
    state.source = source;
    state.library = library;
    state.index = indexLibrary(library);
    state.favorites = new Set(library.favorites || []);
    state.history = library.history || [];
    setResume(library.resume || []);
    savePrefs({sourceId: source.id});
    applyAccent(source.color);
    emit('library');
    return true;
}

// Source à ouvrir au démarrage : la dernière utilisée, sinon une source libre,
// sinon une source protégée (le PIN est alors demandé)
export async function selectInitialSource() {
    const others = state.sources.filter((s) => s.id !== prefs.sourceId);
    const candidates = [
        state.sources.find((s) => s.id === prefs.sourceId),
        ...others.filter((s) => !s.locked),
        ...others.filter((s) => s.locked).slice(0, 1),
    ].filter(Boolean);
    for (const source of candidates) {
        try {
            if (await selectSource(source.id)) return true;
        } catch (err) {
            if (!err.cancelled) console.warn(err);
        }
    }
    state.source = null;
    state.library = null;
    emit('library');
    return false;
}

export function isFavorite(key) {
    return state.favorites.has(key);
}

export async function toggleFavorite(key) {
    if (!state.source) return;
    const had = state.favorites.has(key);
    had ? state.favorites.delete(key) : state.favorites.add(key);
    emit('favorites');
    try {
        const res = await api.setFavorites(state.source.id, [...state.favorites]);
        state.favorites = new Set(res.favorites);
    } catch (err) {
        had ? state.favorites.add(key) : state.favorites.delete(key);
        toast(`Favoris non enregistrés : ${err.message}`, {type: 'error'});
    }
    emit('favorites');
}

export function noteHistory(key) {
    state.history = [{key, at: Date.now()}, ...state.history.filter((h) => h.key !== key)].slice(0, 30);
    emit('history');
}

// ── Reprendre la lecture ─────────────────────────────────────────────────────
function setResume(list) {
    state.resume = list;
    state.progress = new Map(list.map((e) => [e.key, e]));
}

export function progressOf(key) {
    return state.progress.get(key) || null;
}

// Position de reprise en secondes (null si rien ou quasiment terminé)
export function resumeAt(key) {
    const p = state.progress.get(key);
    if (!p || p.position < 15) return null;
    if (p.duration && p.position / p.duration >= 0.92) return null;
    return p.position;
}

// Enregistre la progression (local + serveur). keepalive pour la fermeture d'onglet.
export function saveProgress({key, name, logo, series}, position, duration, {keepalive = false} = {}) {
    if (!state.source || !key) return;
    const pos = Number(position) || 0;
    const dur = Number(duration) || 0;
    const finished = dur > 0 && pos / dur >= 0.92;
    if (finished || pos < 15) {
        if (state.progress.has(key)) {
            state.progress.delete(key);
            state.resume = state.resume.filter((e) => e.key !== key);
            emit('resume');
        }
    } else {
        const entry = {key, position: pos, duration: dur, at: Date.now(), name, logo, series};
        state.progress.set(key, entry);
        state.resume = [entry, ...state.resume.filter((e) => e.key !== key)].slice(0, 24);
        emit('resume');
    }
    api.saveProgress(state.source.id, {key, position: pos, duration: dur, name, logo, series}, {keepalive}).catch(() => null);
}

export function item(key) {
    return state.index.get(key) || null;
}
