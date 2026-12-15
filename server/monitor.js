const {probeStream} = require('./playback');
const {ownerKey} = require('./auth');

/*
 * Surveillance automatique des sources.
 *
 * Deux fois par jour (par défaut 12h et 20h, heure du serveur), chaque source
 * est testée : on résout quelques chaînes comme à la lecture, puis on vérifie
 * qu'une d'elles démarre sans erreur HTTP. Le propriétaire reçoit une
 * notification « X sources OK, Y en panne ».
 *
 * Tout se fait sur les sources de l'utilisateur : rien n'est ajouté ni récupéré
 * depuis l'extérieur.
 */

const SAMPLE_PER_SOURCE = Math.max(1, Number.parseInt(process.env.SMV_MONITOR_SAMPLE, 10) || 4);
const SOURCE_CONCURRENCY = Math.max(1, Number.parseInt(process.env.SMV_MONITOR_CONCURRENCY, 10) || 2);
const PROBE_TIMEOUT_MS = Math.max(3000, (Number.parseInt(process.env.SMV_MONITOR_TIMEOUT, 10) || 15) * 1000);

function parseTimes(value) {
    const times = String(value || '')
        .split(/[,\s]+/)
        .map((t) => t.trim())
        .filter(Boolean)
        .map((t) => {
            const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(t);
            if (!m) return null;
            const h = Number(m[1]);
            const min = Number(m[2] || 0);
            return h >= 0 && h < 24 && min >= 0 && min < 60 ? {h, min} : null;
        })
        .filter(Boolean);
    return times.length ? times : [{h: 12, min: 0}, {h: 20, min: 0}];
}

// Prochaine occurrence (timestamp) parmi les horaires, en heure locale du serveur
function nextRunAt(times, from = new Date()) {
    let best = Infinity;
    for (const {h, min} of times) {
        const next = new Date(from);
        next.setHours(h, min, 0, 0);
        if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 1);
        best = Math.min(best, next.getTime());
    }
    return best;
}

// Raison d'échec courte et sans URL (affichée au propriétaire)
function shortReason(text) {
    return String(text || 'échec')
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80) || 'échec';
}

// Échantillon d'éléments représentatif (chaînes en priorité, sinon films)
function sampleItems(source, n) {
    const live = source.items.filter((i) => i.contentType === 'live');
    const pool = live.length ? live : source.items.filter((i) => i.contentType === 'vod');
    if (pool.length <= n) return pool.slice();
    const step = pool.length / n;
    return Array.from({length: n}, (_, i) => pool[Math.floor(i * step)]);
}

class SourceMonitor {
    constructor({sources, auth, settings, notifications, logger = console}) {
        this.sources = sources;
        this.auth = auth;
        this.settings = settings;
        this.notifications = notifications;
        this.logger = logger;
        this.timer = null;
        this.running = null;
        this.lastReport = null;
        this.nextAt = null;
    }

    times() {
        return parseTimes(this.settings.get().monitorTimes);
    }

    enabled() {
        return this.settings.get().monitorEnabled !== false;
    }

    start() {
        this.schedule();
    }

    stop() {
        clearTimeout(this.timer);
        this.timer = null;
        this.nextAt = null;
    }

    // (Re)programme le prochain passage ; à appeler après un changement de réglages
    schedule() {
        clearTimeout(this.timer);
        this.timer = null;
        this.nextAt = null;
        if (!this.enabled()) {
            this.logger.log('Surveillance des sources : désactivée');
            return;
        }
        const at = nextRunAt(this.times());
        this.nextAt = at;
        const delay = Math.max(1000, at - Date.now());
        this.timer = setTimeout(() => {
            this.run({trigger: 'schedule'})
                .catch((err) => this.logger.error('Surveillance :', err.message))
                .finally(() => this.schedule());
        }, delay);
        this.timer.unref?.();
        this.logger.log(`Surveillance des sources : prochain passage ${new Date(at).toLocaleString('fr-FR')}`);
    }

    // ── Test d'une source ────────────────────────────────────────────────────
    // On teste toutes les chaînes de l'échantillon (pas d'arrêt au premier succès)
    // pour pouvoir dresser un rapport détaillé : lesquelles démarrent, lesquelles
    // sont en panne. La source est « OK » dès qu'une chaîne démarre.
    async checkSource(source) {
        const result = {
            id: source.id, name: source.name, owner: source.owner, type: source.type,
            tested: 0, okCount: 0, ok: false, error: null, dead: [], samples: [],
        };
        if (!source.items || !source.items.length) {
            result.error = 'bibliothèque vide';
            return result;
        }
        const samples = sampleItems(source, SAMPLE_PER_SOURCE);
        for (const item of samples) {
            result.tested++;
            let probe;
            try {
                const {url, fallbackUrls = [], headers} = await this.sources.resolveStream(source, item.key);
                probe = await probeStream(url, headers, {timeoutMs: PROBE_TIMEOUT_MS});
                for (const alt of fallbackUrls) {
                    if (probe.ok) break;
                    probe = await probeStream(alt, headers, {timeoutMs: PROBE_TIMEOUT_MS});
                }
            } catch (err) {
                probe = {ok: false, reason: err.message};
            }
            result.samples.push({name: item.name, ok: !!probe.ok, reason: probe.ok ? null : shortReason(probe.reason)});
            if (probe.ok) {
                result.okCount++;
                result.ok = true;
            } else {
                result.dead.push(item.name);
                if (!result.error) result.error = shortReason(probe.reason);
            }
        }
        return result;
    }

    // ── Passage complet ────────────────────────────────────────────────────
    // ownerFilter : ne tester que les sources de ce compte (déclenchement manuel)
    run({trigger = 'manual', ownerFilter = null} = {}) {
        if (this.running) return this.running;
        this.running = this._run({trigger, ownerFilter}).finally(() => {
            this.running = null;
        });
        return this.running;
    }

    async _run({trigger, ownerFilter}) {
        const startedAt = Date.now();
        const all = this.sources.sources.filter((s) => !ownerFilter || s.owner === ownerFilter);
        this.logger.log(`Surveillance des sources (${trigger}) : ${all.length} source(s) à tester`);

        // Test en parallèle limité
        const results = [];
        const queue = all.slice();
        const worker = async () => {
            while (queue.length) {
                const source = queue.shift();
                try {
                    results.push(await this.checkSource(source));
                } catch (err) {
                    results.push({id: source.id, name: source.name, owner: source.owner, ok: false, error: err.message});
                }
            }
        };
        await Promise.all(Array.from({length: SOURCE_CONCURRENCY}, worker));

        // Transitions : on compare l'état de chaque source à sa dernière vérification
        let healthChanged = false;
        for (const r of results) {
            const source = this.sources.get(r.id);
            if (!source) continue;
            const prev = source.health?.status || null;
            const now = r.ok ? 'ok' : 'down';
            r.wasOk = prev === 'ok';
            r.transition = prev && prev !== now ? (now === 'ok' ? 'up' : 'down') : null;
            source.health = {
                status: now,
                since: prev === now && source.health?.since ? source.health.since : Date.now(),
                checkedAt: Date.now(),
                tested: r.tested,
                okCount: r.okCount,
                deadCount: r.dead.length,
                reason: r.ok ? null : r.error,
            };
            healthChanged = true;
        }
        if (healthChanged) this.sources.scheduleSave();

        // Regroupe par propriétaire et notifie chacun
        const byOwner = new Map();
        for (const r of results) {
            const key = r.owner || '';
            if (!byOwner.has(key)) byOwner.set(key, []);
            byOwner.get(key).push(r);
        }

        const owners = ownerFilter ? [ownerFilter] : this.auth.allUsers().map((u) => ownerKey(u));
        const summaries = [];
        for (const owner of new Set(owners)) {
            const list = byOwner.get(owner) || [];
            if (!list.length) continue;
            const ok = list.filter((r) => r.ok);
            const down = list.filter((r) => !r.ok);
            const broke = list.filter((r) => r.transition === 'down');
            const recovered = list.filter((r) => r.transition === 'up');
            const downNames = down.map((r) => r.name).slice(0, 6).join(', ');

            let title;
            let body;
            if (broke.length) {
                title = broke.length === 1 ? `⚠️ ${broke[0].name} ne répond plus` : `⚠️ ${broke.length} sources tombées en panne`;
                body = `${down.length}/${list.length} hors service : ${downNames}${down.length > 6 ? '…' : ''}`;
            } else if (recovered.length) {
                title = recovered.length === 1 ? `✅ ${recovered[0].name} de nouveau en ligne` : `✅ ${recovered.length} sources rétablies`;
                body = down.length
                    ? `${ok.length}/${list.length} OK · encore en panne : ${downNames}${down.length > 6 ? '…' : ''}`
                    : `Toutes tes sources répondent (${ok.length}).`;
            } else {
                title = down.length ? `⚠️ ${ok.length}/${list.length} sources OK` : `✅ ${ok.length} source${ok.length > 1 ? 's' : ''} OK`;
                body = down.length
                    ? `${ok.length} OK · ${down.length} en panne : ${downNames}${down.length > 6 ? '…' : ''}`
                    : `Toutes tes sources répondent (${ok.length}).`;
            }
            summaries.push({owner, ok: ok.length, down: down.length, total: list.length, broke: broke.length, recovered: recovered.length, sources: list});
            await this.notifications.notify(owner, {title, body, data: {type: 'monitor', ok: ok.length, down: down.length}}).catch(() => null);
        }

        this.lastReport = {at: Date.now(), trigger, durationMs: Date.now() - startedAt, owners: summaries};
        this.logger.log(`Surveillance terminée en ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
        return ownerFilter ? (summaries[0] || {owner: ownerFilter, ok: 0, down: 0, total: 0, sources: []}) : this.lastReport;
    }

    info(owner) {
        const report = this.lastReport
            && (owner
                ? this.lastReport.owners.find((o) => o.owner === owner)
                : this.lastReport);
        return {
            enabled: this.enabled(),
            times: this.times().map(({h, min}) => `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`),
            nextAt: this.nextAt,
            running: !!this.running,
            lastReport: report || null,
            lastRunAt: this.lastReport?.at || null,
        };
    }
}

module.exports = {SourceMonitor, parseTimes, nextRunAt, sampleItems};
