import {api} from './api.js';
import {confirmDialog, html, modal, render, timeAgo, toast} from './dom.js';
import {icon} from './icons.js';

/*
 * Centre de notifications (cloche + badge) et abonnement Web Push.
 *
 * La surveillance des sources tourne côté serveur : ici on affiche les messages
 * (« X sources OK, Y en panne »), on permet de relancer une vérification, et on
 * propose d'activer les notifications push sur l'appareil.
 */

const state = {items: [], unread: 0, push: {enabled: false, vapidPublicKey: null}, monitor: null, loaded: false};
const listeners = new Set();

export function onNotifications(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function emit() {
    listeners.forEach((fn) => fn(state));
}

export function notifState() {
    return state;
}

export async function loadNotifications() {
    try {
        const data = await api.notifications();
        state.items = data.items || [];
        state.unread = data.unread || 0;
        state.push = data.push || state.push;
        state.monitor = data.monitor || null;
        state.loaded = true;
        emit();
    } catch (_) {
        // hors ligne : on garde l'état précédent
    }
    return state;
}

async function markAllRead() {
    if (!state.unread) return;
    state.unread = 0;
    state.items = state.items.map((n) => ({...n, read: true}));
    emit();
    await api.markNotificationsRead(null).catch(() => null);
}

// ── Web Push ─────────────────────────────────────────────────────────────────
function urlBase64ToUint8Array(base64) {
    const padding = '='.repeat((4 - (base64.length % 4)) % 4);
    const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

export function pushSupported() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

export async function pushStatus() {
    if (!pushSupported() || !state.push.enabled) return 'unsupported';
    try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (!sub) return Notification.permission === 'denied' ? 'denied' : 'off';
        return 'on';
    } catch (_) {
        return 'off';
    }
}

export async function enablePush() {
    if (!pushSupported()) throw new Error('Notifications non prises en charge par ce navigateur');
    if (!state.push.enabled || !state.push.vapidPublicKey) throw new Error('Notifications push non configurées sur le serveur');
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') throw new Error('Autorisation refusée');
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
        sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(state.push.vapidPublicKey),
        });
    }
    await api.subscribePush(sub.toJSON());
}

export async function disablePush() {
    try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
            await api.unsubscribePush(sub.endpoint).catch(() => null);
            await sub.unsubscribe().catch(() => null);
        }
    } catch (_) {
    }
}

// ── Vérification manuelle ───────────────────────────────────────────────────
export async function runCheckNow() {
    const {jobId} = await api.runMonitor();
    const result = await api.waitJob(jobId);
    await loadNotifications();
    return result;
}

// ── Panneau (cloche) ─────────────────────────────────────────────────────────
function pushRow() {
    const supported = pushSupported();
    return html`<div class="notif-push" data-push-row>
        ${supported && state.push.enabled
            ? html`<button class="btn btn-ghost btn-sm" data-push-toggle>${icon('bell')} <span data-push-label>Notifications push…</span></button>`
            : html`<span class="muted sub">${supported ? 'Push non configuré sur le serveur' : 'Push non pris en charge ici'}</span>`}
    </div>`;
}

function panelBody() {
    const m = state.monitor;
    const times = m?.times?.join(' et ') || '12:00 et 20:00';
    return html`<div class="notif-panel">
        <div class="notif-head">
            <span class="sub">${m?.enabled === false ? 'Surveillance désactivée' : `Vérification automatique à ${times}`}</span>
            <button class="btn btn-sm" data-run>${icon('refresh')} Tester mes sources</button>
        </div>
        ${pushRow()}
        <div class="notif-list" data-list>${notifList()}</div>
        ${state.items.length ? html`<div class="notif-foot"><button class="btn btn-ghost btn-sm" data-clear>${icon('trash')} Effacer</button></div>` : ''}
    </div>`;
}

function notifList() {
    if (!state.items.length) {
        return html`<div class="empty-state" style="min-height:120px">${icon('bell')}<p>Aucune notification</p></div>`;
    }
    return html`${state.items.map((n) => html`<div class="notif-item${n.read ? '' : ' unread'}">
        <div class="notif-title">${n.title}</div>
        <div class="notif-body">${n.body}</div>
        <div class="notif-time">${timeAgo(n.at)}</div>
    </div>`)}`;
}

async function refreshPushLabel(root) {
    const btn = root.querySelector('[data-push-toggle]');
    if (!btn) return;
    const label = btn.querySelector('[data-push-label]');
    const status = await pushStatus();
    btn.dataset.state = status;
    label.textContent = status === 'on' ? 'Push activé sur cet appareil ✓'
        : status === 'denied' ? 'Push bloqué (réglages du navigateur)'
        : 'Activer le push sur cet appareil';
}

export function openNotifications() {
    const m = modal({title: 'Notifications', body: panelBody()});
    const rerender = () => {
        render(m.el.querySelector('[data-list]'), notifList());
    };
    const unsub = onNotifications(() => {
        if (m.el.isConnected) rerender();
    });
    m.closed.then(unsub);
    refreshPushLabel(m.el);

    m.el.addEventListener('click', async (e) => {
        if (e.target.closest('[data-run]')) {
            const btn = e.target.closest('[data-run]');
            btn.disabled = true;
            btn.innerHTML = `<span class="spinner spinner-sm"></span> Test…`;
            try {
                const r = await runCheckNow();
                toast(`${r.ok} source${r.ok > 1 ? 's' : ''} OK${r.down ? `, ${r.down} en panne` : ''}`, {type: r.down ? 'error' : ''});
            } catch (err) {
                toast(err.message, {type: 'error'});
            }
            rerender();
            btn.disabled = false;
            btn.innerHTML = `${icon('refresh')} Tester mes sources`;
            return;
        }
        if (e.target.closest('[data-push-toggle]')) {
            const btn = e.target.closest('[data-push-toggle]');
            const on = btn.dataset.state === 'on';
            try {
                if (on) {
                    await disablePush();
                    toast('Notifications push désactivées');
                } else {
                    await enablePush();
                    toast('Notifications push activées sur cet appareil');
                }
            } catch (err) {
                toast(err.message, {type: 'error'});
            }
            refreshPushLabel(m.el);
            return;
        }
        if (e.target.closest('[data-clear]')) {
            if (!(await confirmDialog('Effacer toutes les notifications ?', {confirmLabel: 'Effacer', danger: true}))) return;
            await api.clearNotifications().catch(() => null);
            state.items = [];
            state.unread = 0;
            emit();
        }
    });

    // Lu dès l'ouverture
    markAllRead();
    return m;
}
