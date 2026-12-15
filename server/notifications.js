const path = require('path');
const {readJsonFile, writeJsonFileSync, randomId} = require('./utils');

/*
 * Notifications par compte (bibliothèque surveillée) + envoi Web Push.
 *
 * Tout est propre à chaque utilisateur (clé = identifiant en minuscules) :
 *   - items : notifications affichées dans l'application (cloche + badge)
 *   - push  : abonnements Web Push de ses appareils (iPhone, PC…)
 *
 * Web Push est optionnel : si le module « web-push » n'est pas installé, ou si
 * aucun appareil n'est abonné, seules les notifications dans l'application sont
 * conservées. L'application reste pleinement fonctionnelle sans push.
 */

const MAX_ITEMS = 50;

let webpush = null;
try {
    webpush = require('web-push');
} catch (_) {
    // web-push absent : notifications uniquement dans l'application
}

class NotificationStore {
    constructor(dataDir, {publicUrl = ''} = {}) {
        this.filePath = path.join(dataDir, 'notifications.json');
        this.publicUrl = publicUrl;
        const stored = readJsonFile(this.filePath, {});
        this.items = stored.items && typeof stored.items === 'object' ? stored.items : {};
        this.push = stored.push && typeof stored.push === 'object' ? stored.push : {};
        this.vapid = stored.vapid || null;
        this.saveTimer = null;
        this.ensureVapid();
    }

    // Génère une paire de clés VAPID au premier démarrage, puis la réutilise
    ensureVapid() {
        if (!webpush || this.vapid?.publicKey) return;
        try {
            this.vapid = webpush.generateVAPIDKeys();
            this.save();
        } catch (err) {
            console.warn('Web Push indisponible (VAPID) :', err.message);
            this.vapid = null;
        }
    }

    pushEnabled() {
        return !!(webpush && this.vapid?.publicKey);
    }

    vapidPublicKey() {
        return this.pushEnabled() ? this.vapid.publicKey : null;
    }

    scheduleSave() {
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => this.save(), 400);
    }

    save() {
        clearTimeout(this.saveTimer);
        try {
            writeJsonFileSync(this.filePath, {items: this.items, push: this.push, vapid: this.vapid});
        } catch (err) {
            console.error('Erreur sauvegarde des notifications :', err.message);
        }
    }

    // ── Notifications dans l'application ────────────────────────────────────
    list(owner) {
        return (this.items[owner] || []).slice();
    }

    unreadCount(owner) {
        return (this.items[owner] || []).filter((n) => !n.read).length;
    }

    add(owner, {title, body, data = {}} = {}) {
        if (!owner) return null;
        const entry = {id: randomId(6), at: Date.now(), read: false, title: String(title || ''), body: String(body || ''), data};
        const list = [entry, ...(this.items[owner] || [])].slice(0, MAX_ITEMS);
        this.items[owner] = list;
        this.scheduleSave();
        return entry;
    }

    markRead(owner, ids) {
        const list = this.items[owner] || [];
        const wanted = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
        list.forEach((n) => {
            if (!wanted || wanted.has(n.id)) n.read = true;
        });
        this.scheduleSave();
        return this.unreadCount(owner);
    }

    clear(owner) {
        this.items[owner] = [];
        this.scheduleSave();
    }

    // ── Abonnements Web Push ─────────────────────────────────────────────────
    subscribe(owner, subscription) {
        if (!this.pushEnabled() || !subscription?.endpoint) return false;
        const list = this.push[owner] || [];
        if (!list.some((s) => s.endpoint === subscription.endpoint)) list.push(subscription);
        this.push[owner] = list;
        this.scheduleSave();
        return true;
    }

    unsubscribe(owner, endpoint) {
        const list = this.push[owner] || [];
        this.push[owner] = list.filter((s) => s.endpoint !== endpoint);
        this.scheduleSave();
    }

    // Envoi best-effort ; un abonnement périmé (404/410) est retiré automatiquement
    async sendPush(owner, payload) {
        if (!this.pushEnabled()) return 0;
        const list = this.push[owner] || [];
        if (!list.length) return 0;
        const contact = this.publicUrl && /^https?:/i.test(this.publicUrl) ? this.publicUrl : 'https://smv.local';
        webpush.setVapidDetails(`mailto:admin@${(() => {
            try {
                return new URL(contact).hostname;
            } catch (_) {
                return 'smv.local';
            }
        })()}`, this.vapid.publicKey, this.vapid.privateKey);
        const body = JSON.stringify(payload);
        let sent = 0;
        const dead = [];
        await Promise.all(list.map(async (sub) => {
            try {
                await webpush.sendNotification(sub, body);
                sent++;
            } catch (err) {
                if (err.statusCode === 404 || err.statusCode === 410) dead.push(sub.endpoint);
            }
        }));
        if (dead.length) {
            this.push[owner] = list.filter((s) => !dead.includes(s.endpoint));
            this.scheduleSave();
        }
        return sent;
    }

    // Notification dans l'application + push, d'un coup
    async notify(owner, {title, body, data = {}} = {}) {
        const entry = this.add(owner, {title, body, data});
        await this.sendPush(owner, {title, body, data}).catch(() => 0);
        return entry;
    }
}

module.exports = {NotificationStore};
