/*
 * Rappels de programmes (guide TV). Stockés localement sur l'appareil.
 *
 * Quand un programme va commencer, on affiche une notification système (si
 * autorisée) et un message dans l'app. Fonctionne tant que l'app reste ouverte
 * (onglet au premier plan ou en arrière-plan) ; un rappel « application fermée »
 * demanderait le push serveur, non couvert ici.
 */
import {toast} from './dom.js';

const KEY = 'smv-reminders';
const listeners = new Set();
let timer = null;

function load() {
    try {
        return JSON.parse(localStorage.getItem(KEY) || '[]');
    } catch (_) {
        return [];
    }
}

function store(list) {
    localStorage.setItem(KEY, JSON.stringify(list));
    listeners.forEach((fn) => {
        try {
            fn();
        } catch (_) {
        }
    });
}

export function onReminders(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

export function reminderId(sourceId, key, start) {
    return `${sourceId}|${key}|${start}`;
}

export function hasReminder(id) {
    return load().some((r) => r.id === id);
}

export function listReminders() {
    return load().slice().sort((a, b) => a.start - b.start);
}

// r : {id, sourceId, key, channel, title, start, logo}
export function addReminder(r) {
    const list = load();
    if (list.some((x) => x.id === r.id)) return;
    list.push({...r, fired: false});
    store(list);
    requestNotifyPermission();
    schedule();
}

export function removeReminder(id) {
    store(load().filter((r) => r.id !== id));
    schedule();
}

export function toggleReminder(r) {
    if (hasReminder(r.id)) {
        removeReminder(r.id);
        return false;
    }
    addReminder(r);
    return true;
}

async function requestNotifyPermission() {
    try {
        if ('Notification' in window && Notification.permission === 'default') {
            await Notification.requestPermission();
        }
    } catch (_) {
    }
}

function fire(r) {
    try {
        if ('Notification' in window && Notification.permission === 'granted') {
            new Notification(r.title, {body: `${r.channel} · ça commence`, icon: '/icons/icon-192.png', tag: r.id});
        }
    } catch (_) {
    }
    toast(`▶ ${r.title} — ${r.channel}`, {type: 'ok'});
}

// Vérifie les rappels dus, purge les anciens, replanifie le prochain réveil.
export function schedule() {
    clearTimeout(timer);
    const now = Date.now();
    let list = load();
    let changed = false;
    for (const r of list) {
        if (!r.fired && r.start <= now + 1000) {
            fire(r);
            r.fired = true;
            changed = true;
        }
    }
    // Oublie les rappels passés depuis plus de 2 h
    const kept = list.filter((r) => r.start > now - 2 * 3600 * 1000);
    if (changed || kept.length !== list.length) store(kept);

    const waits = kept.filter((r) => !r.fired).map((r) => r.start - now).filter((d) => d > 0);
    const delay = waits.length ? Math.max(1000, Math.min(60000, ...waits)) : 60000;
    timer = setTimeout(schedule, delay);
}

export function initReminders() {
    schedule();
}
