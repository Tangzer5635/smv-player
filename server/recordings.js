const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const {randomUUID} = require('crypto');

/*
 * Enregistrement du direct (DVR).
 *
 * Chaque enregistrement capture une chaîne en direct dans un fichier MP4
 * fragmenté sur le serveur :
 *   - la vidéo est copiée telle quelle (généralement H.264, pas de transcodage) ;
 *   - l'audio est réencodé en AAC (le direct utilise souvent MP2/AC-3, que les
 *     navigateurs ne savent pas lire dans un MP4).
 * Le MP4 fragmenté (frag_keyframe+empty_moov) reste lisible même si ffmpeg est
 * tué brutalement : chaque fragment est autonome, il n'y a pas d'en-tête final à
 * écrire. Une fois terminé, le fichier se lit et se télécharge nativement
 * (Content-Length + requêtes Range), iPhone compris.
 *
 * La capture lit le flux auto-réparable interne (/s/<id>/stream?ffmpeg=1), donc
 * elle survit aux coupures amont du fournisseur comme la lecture en direct.
 */

const MAX_PER_OWNER = 2; // chaque capture = 1 connexion portail
const MAX_DURATION_MS = 6 * 60 * 60 * 1000; // garde-fou anti-remplissage disque
const MIN_VALID_BYTES = 64 * 1024;

class RecordingStore {
    constructor({dir, playback, getFfmpegPath}) {
        this.dir = dir;
        this.playback = playback;
        this.getFfmpegPath = getFfmpegPath;
        this.indexPath = path.join(dir, 'index.json');
        this.items = new Map(); // id → meta (contient le chemin disque, jamais exposé)
        this.active = new Map(); // id → {proc, sessionId, timer}
        fs.mkdirSync(dir, {recursive: true});
        this._load();
    }

    _load() {
        let raw = [];
        try {
            raw = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
        } catch (_) {
            raw = [];
        }
        for (const r of Array.isArray(raw) ? raw : []) {
            // Au démarrage, aucune capture n'est en cours : les « recording »
            // restés dans l'index ont été interrompus par un arrêt du serveur.
            if (r.status === 'recording') {
                r.status = 'interrupted';
                r.endedAt = r.endedAt || Date.now();
                try {
                    r.bytes = fs.statSync(r.file).size;
                } catch (_) {
                    r.status = 'error';
                }
            }
            this.items.set(r.id, r);
        }
    }

    _save() {
        try {
            fs.writeFileSync(this.indexPath, JSON.stringify([...this.items.values()], null, 2));
        } catch (err) {
            console.error('⚠️ Enregistrements : sauvegarde impossible :', err.message);
        }
    }

    _size(r) {
        try {
            return fs.statSync(r.file).size;
        } catch (_) {
            return r.bytes || 0;
        }
    }

    // Vue publique : sans le chemin disque, avec l'état en direct.
    _public(r) {
        const live = this.active.has(r.id);
        const bytes = live ? this._size(r) : r.bytes;
        return {
            id: r.id,
            title: r.title,
            channel: r.channel,
            sourceId: r.sourceId,
            key: r.key,
            startedAt: r.startedAt,
            endedAt: r.endedAt,
            durationMs: live ? Date.now() - r.startedAt : r.durationMs,
            plannedMs: r.plannedMs,
            bytes,
            status: r.status,
            error: r.error || null,
            playable: r.status !== 'recording' && bytes >= MIN_VALID_BYTES,
        };
    }

    list(owner) {
        return [...this.items.values()]
            .filter((r) => r.owner === owner)
            .sort((a, b) => b.startedAt - a.startedAt)
            .map((r) => this._public(r));
    }

    get(id, owner) {
        const r = this.items.get(id);
        if (!r || r.owner !== owner) return null;
        return r;
    }

    countActive(owner) {
        let n = 0;
        for (const id of this.active.keys()) {
            const r = this.items.get(id);
            if (r && r.owner === owner) n++;
        }
        return n;
    }

    // Enregistrement déjà actif pour une même chaîne (évite les doublons).
    activeForKey(owner, key) {
        for (const id of this.active.keys()) {
            const r = this.items.get(id);
            if (r && r.owner === owner && r.key === key) return this._public(r);
        }
        return null;
    }

    start({sessionId, title, channel, sourceId, key, owner, user, durationMinutes}) {
        const ffmpegPath = this.getFfmpegPath();
        if (!ffmpegPath) throw new Error('ffmpeg indisponible');
        if (this.countActive(owner) >= MAX_PER_OWNER) {
            throw new Error(`Maximum ${MAX_PER_OWNER} enregistrements simultanés`);
        }

        const id = randomUUID();
        const file = path.join(this.dir, `${id}.mp4`);
        const plannedMs = durationMinutes
            ? Math.min(Math.round(durationMinutes) * 60000, MAX_DURATION_MS)
            : null;
        const meta = {
            id, owner, user, sourceId, key, file,
            title: title || channel || 'Enregistrement',
            channel: channel || '',
            startedAt: Date.now(),
            endedAt: null,
            plannedMs,
            durationMs: 0,
            bytes: 0,
            status: 'recording',
            error: null,
        };
        this.items.set(id, meta);
        this._save();

        const input = `${this.playback.getInternalBase()}/s/${sessionId}/stream?ffmpeg=1`;
        const args = [
            '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'error',
            '-fflags', '+genpts+discardcorrupt',
            '-rw_timeout', '20000000',
            '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4',
            '-i', input,
        ];
        if (plannedMs) args.push('-t', String(Math.round(plannedMs / 1000)));
        args.push(
            '-map', '0:v:0?', '-map', '0:a:0?', '-sn', '-dn',
            '-c:v', 'copy', '-c:a', 'aac', '-ac', '2', '-b:a', '160k',
            '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
            '-f', 'mp4', file,
        );

        const proc = spawn(ffmpegPath, args, {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true});
        let stderr = '';
        proc.stderr.setEncoding('utf8');
        proc.stderr.on('data', (c) => {
            stderr = (stderr + c).slice(-4000);
        });

        let settled = false;
        const finalize = (error) => {
            if (settled) return;
            settled = true;
            const entry = this.active.get(id);
            this.active.delete(id);
            if (entry) clearTimeout(entry.timer);
            try {
                this.playback.stop(sessionId); // libère la connexion portail
            } catch (_) {
            }
            const r = this.items.get(id);
            if (r) {
                r.endedAt = Date.now();
                r.durationMs = r.endedAt - r.startedAt;
                r.bytes = this._size(r);
                if (r.bytes >= MIN_VALID_BYTES) {
                    r.status = 'done';
                    r.error = null;
                } else {
                    r.status = 'error';
                    r.error = error || stderr.trim().slice(-200) || 'Aucune donnée reçue';
                }
                this._save();
                console.log(`⏹️ Enregistrement [${id.slice(0, 6)}] ${r.status} — ${(r.bytes / 1e6).toFixed(1)} Mo`);
            }
        };

        proc.on('error', (err) => finalize(`ffmpeg : ${err.message}`));
        proc.on('exit', () => finalize(null));

        // Durée planifiée ou garde-fou : arrêt propre.
        const timer = setTimeout(() => this.stop(id, owner), plannedMs || MAX_DURATION_MS);
        this.active.set(id, {proc, sessionId, timer});
        console.log(`⏺️ Enregistrement [${id.slice(0, 6)}] « ${meta.title} »${plannedMs ? ` (${Math.round(plannedMs / 60000)} min)` : ' (jusqu\'à l\'arrêt)'}`);
        return this._public(meta);
    }

    stop(id, owner) {
        const r = this.items.get(id);
        if (!r || (owner && r.owner !== owner)) return false;
        const entry = this.active.get(id);
        if (!entry) return false;
        // SIGTERM laisse ffmpeg clôturer proprement ; SIGKILL de secours. Le MP4
        // fragmenté reste lisible même en cas d'arrêt brutal.
        try {
            entry.proc.kill('SIGTERM');
        } catch (_) {
        }
        setTimeout(() => {
            try {
                entry.proc.kill('SIGKILL');
            } catch (_) {
            }
        }, 4000);
        return true;
    }

    remove(id, owner) {
        const r = this.items.get(id);
        if (!r || r.owner !== owner) return false;
        this.stop(id, owner);
        const file = r.file;
        this.items.delete(id);
        this._save();
        setTimeout(() => {
            try {
                fs.unlinkSync(file);
            } catch (_) {
            }
        }, 500);
        return true;
    }

    // Lecture / téléchargement d'un enregistrement terminé (fichier statique, Range).
    serve(id, owner, req, res, {download = false} = {}) {
        const r = this.get(id, owner);
        if (!r) {
            res.writeHead(404).end('Enregistrement introuvable');
            return;
        }
        if (this.active.has(id)) {
            res.writeHead(409).end('Enregistrement en cours');
            return;
        }
        let stat;
        try {
            stat = fs.statSync(r.file);
        } catch (_) {
            res.writeHead(404).end('Fichier introuvable');
            return;
        }
        const total = stat.size;
        const headers = {
            'Content-Type': 'video/mp4',
            'Cache-Control': 'private, max-age=3600',
        };
        if (download) {
            // Téléchargement : fichier complet d'un seul tenant, sans Range.
            // Annoncer Accept-Ranges sur un video/mp4 en pièce jointe pousse iOS à
            // ouvrir une 2ᵉ requête (étagée) en plus du téléchargement, d'où un
            // « téléchargement en double ». La lecture (serve sans download) garde
            // le Range pour permettre le défilement.
            const safe = (r.title || 'enregistrement').replace(/[^\w\-. ]+/g, '_').slice(0, 80);
            headers['Content-Disposition'] = `attachment; filename="${safe}.mp4"`;
            headers['Content-Length'] = total;
            res.writeHead(200, headers);
            if (req.method === 'HEAD') {
                res.end();
                return;
            }
            fs.createReadStream(r.file).pipe(res);
            return;
        }
        headers['Accept-Ranges'] = 'bytes';
        const range = req.headers.range;
        const m = range && /bytes=(\d*)-(\d*)/.exec(range);
        if (m && (m[1] || m[2])) {
            let start = m[1] ? parseInt(m[1], 10) : 0;
            let end = m[2] ? parseInt(m[2], 10) : total - 1;
            if (Number.isNaN(start) || Number.isNaN(end) || start > end || end >= total) {
                res.writeHead(416, {'Content-Range': `bytes */${total}`}).end();
                return;
            }
            headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
            headers['Content-Length'] = end - start + 1;
            res.writeHead(206, headers);
            if (req.method === 'HEAD') {
                res.end();
                return;
            }
            fs.createReadStream(r.file, {start, end}).pipe(res);
            return;
        }
        headers['Content-Length'] = total;
        res.writeHead(200, headers);
        if (req.method === 'HEAD') {
            res.end();
            return;
        }
        fs.createReadStream(r.file).pipe(res);
    }

    stopAll() {
        for (const entry of this.active.values()) {
            try {
                entry.proc.kill('SIGKILL');
            } catch (_) {
            }
        }
    }
}

module.exports = {RecordingStore, MAX_PER_OWNER, MAX_DURATION_MS};
