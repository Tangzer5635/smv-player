const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {spawn} = require('child_process');
const {pipeline, Transform} = require('stream');
const {randomId, parseHeaderFields} = require('./utils');
const {agentFor, describeNetworkError, maskProxy} = require('./net');

/*
 * Lecture : sessions de proxy + transcodage HLS
 *
 *   /s/<id>/stream           flux amont proxifié (en-têtes Stalker, redirections, Range)
 *   /s/<id>/r?u=…&s=…         ressource référencée par une playlist HLS (URL signée HMAC)
 *   /s/<id>/hls/index.m3u8    remux/transcodage ffmpeg → HLS natif iPhone/Safari
 *
 * L'identifiant de session (128 bits aléatoires) sert de jeton : ces URL peuvent
 * être ouvertes par le lecteur natif iOS, VLC ou ffmpeg sans clé d'accès.
 */

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LIVE_JOB_IDLE_MS = 45 * 1000;
const VOD_JOB_IDLE_MS = 30 * 60 * 1000;
const MAX_HLS_JOBS = Math.max(1, Number.parseInt(process.env.SMV_MAX_TRANSCODES, 10) || 3);

// Qualités réduites pour regarder à distance (débit montant limité, 4G…)
const QUALITY_PROFILES = {
    '1080p': {height: 1080, maxrate: '5000k', bufsize: '10000k', audio: '160k'},
    '720p': {height: 720, maxrate: '2500k', bufsize: '5000k', audio: '128k'},
    '480p': {height: 480, maxrate: '1200k', bufsize: '2400k', audio: '96k'},
    '360p': {height: 360, maxrate: '700k', bufsize: '1400k', audio: '96k'},
};
const QUALITIES = ['source', ...Object.keys(QUALITY_PROFILES)];

// Encodeur H.264 : x264 logiciel par défaut ; preset plus léger sur ARM (Raspberry Pi)
const H264_ENCODER = process.env.SMV_H264_ENCODER || 'libx264';
const X264_PRESET = process.env.SMV_X264_PRESET || (/^arm/.test(process.arch) ? 'ultrafast' : 'veryfast');
const HLS_READY_TIMEOUT_MS = 45 * 1000;
const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;
const TS_PACKET = 188;
// Direct : le fournisseur coupe souvent la connexion amont au bout de quelques
// dizaines de secondes. On rouvre le flux en boucle pour que l'entrée de ffmpeg
// (et donc la playlist HLS) ne s'arrête jamais → la chaîne ne se coupe plus.
const LIVE_REFETCH_DELAY_MS = 250;
const MAX_LIVE_REFETCH_FAILS = 20;

const EXT_CONTENT_TYPES = {
    ts: 'video/mp2t',
    m2ts: 'video/mp2t',
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    webm: 'video/webm',
    avi: 'video/x-msvideo',
    m4s: 'video/iso.segment',
    aac: 'audio/aac',
    mp3: 'audio/mpeg',
};

function urlExtension(url) {
    try {
        const u = new URL(url);
        const ext = path.extname(u.pathname).slice(1).toLowerCase();
        if (ext) return ext;
        const qsExt = u.searchParams.get('extension') || u.searchParams.get('output');
        return (qsExt || '').toLowerCase();
    } catch (_) {
        return '';
    }
}

/**
 * Devine la nature du flux pour que le client choisisse le bon moteur :
 *   hls    → playlist .m3u8 (hls.js ou lecteur natif)
 *   mpegts → flux TS continu (mpegts.js sur PC, transcodage HLS sur iPhone)
 *   mp4    → fichier lisible nativement partout (Range)
 *   file   → autre conteneur (mkv, avi…) : direct sur PC, HLS sur iPhone
 */
function guessKind(url, contentType) {
    const ext = urlExtension(url);
    if (ext === 'm3u8' || ext === 'm3u') return 'hls';
    if (ext === 'ts' || ext === 'm2ts') return 'mpegts';
    if (['mp4', 'm4v', 'mov'].includes(ext)) return 'mp4';
    if (ext) return contentType === 'live' ? 'mpegts' : 'file';
    if (/\/live\.php|\/live\//i.test(url)) return 'mpegts';
    return contentType === 'live' ? 'mpegts' : 'file';
}

function isPlaylistResponse(contentType, finalUrl) {
    if (/mpegurl/i.test(contentType || '')) return true;
    const ext = urlExtension(finalUrl);
    return (ext === 'm3u8' || ext === 'm3u') && !/video|audio|octet/i.test(contentType || '');
}

function sanitizeHeaders(headers) {
    const clean = {};
    for (const [key, value] of Object.entries(headers || {})) {
        if (value === undefined || value === null || value === '') continue;
        try {
            http.validateHeaderName(key);
            http.validateHeaderValue(key, String(value));
            clean[key] = String(value);
        } catch (_) {
            // en-tête invalide (caractères non ASCII…) : ignoré plutôt que de faire échouer la requête
        }
    }
    return clean;
}

async function fetchUpstream(targetUrl, headers, {method = 'GET', redirects = 0, timeoutMs = 30000} = {}) {
    let parsed;
    try {
        parsed = new URL(targetUrl);
    } catch (_) {
        throw new Error('URL invalide');
    }
    if (!/^https?:$/.test(parsed.protocol)) {
        throw new Error(`Protocole non supporté: ${parsed.protocol}`);
    }
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    // Même proxy que le portail (sinon : portail OK mais flux en ETIMEDOUT sur un réseau filtré)
    const {agent, proxy} = await agentFor(targetUrl);

    return new Promise((resolve, reject) => {
        const fail = (err) => {
            err.proxy = proxy;
            reject(err);
        };

        let remoteReq;
        try {
            remoteReq = transport.request(parsed, {
                method,
                headers,
                agent,
                timeout: timeoutMs,
                ...(isHttps ? {rejectUnauthorized: false} : {}),
            }, (remoteRes) => {
                if ([301, 302, 303, 307, 308].includes(remoteRes.statusCode) && remoteRes.headers.location) {
                    remoteRes.resume();
                    if (redirects >= 5) {
                        reject(new Error('Trop de redirections'));
                        return;
                    }
                    const redirectUrl = new URL(remoteRes.headers.location, targetUrl).toString();
                    resolve(fetchUpstream(redirectUrl, headers, {method, redirects: redirects + 1, timeoutMs}));
                    return;
                }
                resolve({remoteRes, remoteReq, finalUrl: targetUrl, proxy});
            });
        } catch (err) {
            fail(err);
            return;
        }

        remoteReq.on('error', fail);
        remoteReq.on('timeout', () => remoteReq.destroy(Object.assign(new Error('Délai dépassé'), {code: 'ETIMEDOUT'})));
        remoteReq.end();
    });
}

function readBody(stream, limit) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        stream.on('data', (chunk) => {
            size += chunk.length;
            if (size > limit) {
                stream.destroy();
                reject(new Error('Playlist trop volumineuse'));
                return;
            }
            chunks.push(chunk);
        });
        stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
        stream.on('error', reject);
    });
}

// Type réel d'un flux servi en application/octet-stream (Safari en a besoin pour le MP4)
function sniffContentType(chunk) {
    if (!chunk || chunk.length < 12) return null;
    if (chunk[0] === 0x47 && (chunk.length <= TS_PACKET || chunk[TS_PACKET] === 0x47)) return 'video/mp2t';
    if (chunk.toString('latin1', 4, 8) === 'ftyp') return 'video/mp4';
    if (chunk[0] === 0x1a && chunk[1] === 0x45 && chunk[2] === 0xdf && chunk[3] === 0xa3) return 'video/x-matroska';
    return null;
}

function readFirstChunk(stream, timeoutMs = 15000) {
    return new Promise((resolve) => {
        const finish = (chunk) => {
            clearTimeout(timer);
            stream.off('readable', onReadable);
            stream.off('end', onEnd);
            stream.off('error', onEnd);
            resolve(chunk || null);
        };
        const onReadable = () => {
            const chunk = stream.read();
            if (chunk !== null) finish(chunk);
        };
        const onEnd = () => finish(null);
        const timer = setTimeout(onEnd, timeoutMs);
        stream.on('readable', onReadable);
        stream.once('end', onEnd);
        stream.once('error', onEnd);
    });
}

// Début d'une réponse (les pages de blocage embarquent parfois des images volumineuses)
function readBodyPrefix(stream, maxBytes) {
    return new Promise((resolve) => {
        const chunks = [];
        let size = 0;
        const done = () => {
            stream.destroy();
            resolve(Buffer.concat(chunks).subarray(0, maxBytes).toString('utf-8'));
        };
        stream.on('data', (chunk) => {
            chunks.push(chunk);
            size += chunk.length;
            if (size >= maxBytes) done();
        });
        stream.on('end', done);
        stream.on('error', done);
        setTimeout(done, 5000).unref();
    });
}

// Extrait lisible d'une page d'erreur : titre HTML + début du texte visible
function summarizeBody(body) {
    const title = (body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').trim();
    const text = body
        .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const visible = title && text.startsWith(title) ? text.slice(title.length).trim() : text;
    return [title, visible.slice(0, 240)].filter(Boolean).join(' — ');
}

function sendText(res, status, text) {
    if (res.headersSent) {
        res.destroy();
        return;
    }
    res.writeHead(status, {'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*'});
    res.end(text);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retire les tables SDT/BAT (PID 0x11) et EIT (PID 0x12) d'un flux MPEG-TS.
 * Inutiles à la lecture, elles font planter les ffmpeg statiques Linux
 * (décodage des noms de service via iconv). Tout flux non TS passe tel quel.
 */
class TsTableFilter extends Transform {
    constructor() {
        super();
        this.pending = Buffer.alloc(0);
        this.checked = false;
        this.passthrough = false;
    }

    _transform(chunk, encoding, callback) {
        if (this.passthrough) {
            callback(null, chunk);
            return;
        }
        const data = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
        if (!this.checked) {
            if (data.length < TS_PACKET * 2) {
                this.pending = data;
                callback();
                return;
            }
            this.checked = true;
            if (data[0] !== 0x47 || data[TS_PACKET] !== 0x47) {
                this.passthrough = true;
                this.pending = Buffer.alloc(0);
                callback(null, data);
                return;
            }
        }

        const kept = [];
        let i = 0;
        while (i + TS_PACKET <= data.length) {
            if (data[i] !== 0x47) {
                const next = data.indexOf(0x47, i + 1);
                if (next === -1) {
                    i = data.length;
                    break;
                }
                i = next;
                continue;
            }
            const pid = ((data[i + 1] & 0x1f) << 8) | data[i + 2];
            if (pid !== 0x11 && pid !== 0x12) kept.push(data.subarray(i, i + TS_PACKET));
            i += TS_PACKET;
        }
        this.pending = Buffer.from(data.subarray(i));
        callback(null, kept.length ? Buffer.concat(kept) : undefined);
    }

    _flush(callback) {
        callback(null, this.pending.length ? this.pending : undefined);
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// TRANSCODAGE HLS (ffmpeg)
// ═══════════════════════════════════════════════════════════════════════════════

class HlsJob {
    constructor({session, ffmpegPath, dir, input, videoMode, isLive, quality, audioTrack = 0}) {
        this.session = session;
        this.ffmpegPath = ffmpegPath;
        this.dir = dir;
        this.input = input;
        this.isLive = isLive;
        this.audioTrack = Number.isInteger(audioTrack) && audioTrack > 0 ? audioTrack : 0;
        this.profile = QUALITY_PROFILES[quality] || null;
        // Qualité réduite : réencodage obligatoire ; sinon copie (sauf codec incompatible)
        this.videoMode = this.profile || videoMode === 'h264' ? 'h264' : 'copy';
        this.startedAt = Date.now();
        this.segmentType = 'mpegts';
        this.hevcTag = false;
        this.restarts = 0;
        this.continueFrom = 0;   // numéro du prochain segment après un redémarrage live
        this.liveRestarts = [];  // horodatage des redémarrages (anti-boucle)
        this.restarting = false;
        this.proc = null;
        this.stderr = '';
        this.inputInfo = null;
        this.exited = false;
        this.exitCode = null;
        this.killed = false;
        this.lastAccess = Date.now();
    }

    touch() {
        this.lastAccess = Date.now();
    }

    get playlistPath() {
        return path.join(this.dir, 'index.m3u8');
    }

    buildArgs() {
        const segExt = this.segmentType === 'fmp4' ? 'm4s' : 'ts';
        const args = [
            '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info',
            '-fflags', '+genpts+discardcorrupt',
            '-probesize', this.isLive ? '3000000' : '10000000',
            '-analyzeduration', this.isLive ? '3000000' : '10000000',
            '-rw_timeout', '20000000',
            '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4',
            '-i', this.input,
            '-map', '0:v:0?', '-map', `0:a:${this.audioTrack}?`, '-sn', '-dn',
        ];

        const profile = this.profile;
        if (this.videoMode === 'h264') {
            const maxrate = profile ? profile.maxrate : '8000k';
            const bufsize = profile ? profile.bufsize : '16000k';
            if (H264_ENCODER === 'libx264') {
                args.push('-c:v', 'libx264', '-preset', X264_PRESET, '-crf', profile ? '24' : '23',
                    '-maxrate', maxrate, '-bufsize', bufsize, '-profile:v', 'high', '-level', '4.1');
            } else {
                // Encodeur matériel (ex. h264_v4l2m2m sur Raspberry Pi 4) : débit fixe
                args.push('-c:v', H264_ENCODER, '-b:v', maxrate);
            }
            args.push(
                '-vf', profile ? `scale=-2:'min(${profile.height},ih)'` : 'scale=\'min(1920,iw)\':-2',
                '-pix_fmt', 'yuv420p',
                '-force_key_frames', 'expr:gte(t,n_forced*2)',
            );
        } else {
            args.push('-c:v', 'copy');
            if (this.hevcTag) args.push('-tag:v', 'hvc1');
        }

        args.push('-c:a', 'aac', '-b:a', profile ? profile.audio : '160k', '-ac', '2');

        args.push('-f', 'hls', '-hls_time', this.isLive ? '2' : '4');
        if (this.isLive) {
            // Après un redémarrage : on reprend la numérotation et on ajoute une
            // discontinuité pour que le lecteur enchaîne sans couper la chaîne.
            const liveFlags = ['delete_segments', 'temp_file', 'independent_segments'];
            if (this.continueFrom > 0) {
                liveFlags.push('append_list', 'discont_start');
                args.push('-start_number', String(this.continueFrom));
            }
            args.push(
                '-hls_list_size', '10',
                '-hls_delete_threshold', '4',
                '-hls_flags', liveFlags.join('+'),
            );
        } else {
            args.push('-hls_playlist_type', 'event', '-hls_flags', 'temp_file+independent_segments');
        }
        if (this.segmentType === 'fmp4') {
            args.push('-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4');
        }
        args.push('-hls_segment_filename', path.join(this.dir, `seg_%05d.${segExt}`));
        args.push(this.playlistPath);
        return args;
    }

    start() {
        if (this.killed) return;
        // Redémarrage live « sans couture » : on garde les segments déjà produits
        // (le lecteur continue de les lire pendant que ffmpeg repart).
        if (!(this.continueFrom > 0)) {
            fs.rmSync(this.dir, {recursive: true, force: true});
            fs.mkdirSync(this.dir, {recursive: true});
        }
        this.exited = false;
        this.exitCode = null;
        this.stderr = '';
        this.inputInfo = null;

        const args = this.buildArgs();
        console.log(`🎞️ ffmpeg HLS [${this.session.id.slice(0, 6)}] ${this.videoMode}/${this.segmentType}${this.isLive ? ' live' : ' vod'}`);
        const proc = spawn(this.ffmpegPath, args, {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true});
        this.proc = proc;

        proc.stderr.setEncoding('utf8');
        proc.stderr.on('data', (chunk) => {
            this.stderr = (this.stderr + chunk).slice(-16000);
            if (!this.inputInfo) this.detectInput();
        });
        proc.on('error', (err) => {
            this.stderr += `\n${err.message}`;
        });
        proc.on('exit', (code) => {
            if (this.proc !== proc) return;
            this.exited = true;
            this.exitCode = code;
            if (code && !this.killed) {
                console.warn(`⚠️ ffmpeg terminé (code ${code}): ${this.lastError()}`);
            }
            // Direct : ffmpeg s'est arrêté tout seul → on le relance pour que la
            // chaîne reparte, sauf si on l'a tué volontairement.
            if (this.isLive && !this.killed) this.scheduleLiveRestart();
        });
    }

    // Prochain numéro de segment (pour reprendre la numérotation après une relance)
    nextSegmentNumber() {
        try {
            let max = -1;
            for (const name of fs.readdirSync(this.dir)) {
                const m = /^seg_(\d+)\./.exec(name);
                if (m) max = Math.max(max, Number(m[1]));
            }
            return max + 1;
        } catch (_) {
            return 0;
        }
    }

    // Relance « sans couture » du direct, avec garde anti-boucle
    scheduleLiveRestart() {
        if (this.killed || this.restarting) return;
        const now = Date.now();
        this.liveRestarts = this.liveRestarts.filter((t) => now - t < 60000);
        if (this.liveRestarts.length >= 10) {
            console.error('❌ Direct : trop de redémarrages ffmpeg, abandon');
            return; // waitReady/serveHls remonteront l'erreur
        }
        this.liveRestarts.push(now);
        this.restarting = true;
        const next = this.nextSegmentNumber();
        this.continueFrom = next > 0 ? next : 0;
        // Retire un éventuel #EXT-X-ENDLIST pour que le lecteur continue de recharger
        if (this.continueFrom > 0) {
            try {
                const pl = fs.readFileSync(this.playlistPath, 'utf-8');
                if (pl.includes('#EXT-X-ENDLIST')) {
                    fs.writeFileSync(this.playlistPath, pl.replace(/#EXT-X-ENDLIST\s*/g, ''));
                }
            } catch (_) {
            }
        }
        setTimeout(() => {
            this.restarting = false;
            if (!this.killed) {
                console.log(`🔁 Direct relancé (segment ${this.continueFrom})`);
                this.start();
            }
        }, 500).unref?.();
    }

    // Analyse "Input #0 … Stream #0:0: Video: hevc" pour adapter le conteneur ou transcoder
    detectInput() {
        const mappingIdx = this.stderr.indexOf('Stream mapping:');
        const outputIdx = this.stderr.indexOf('Output #0');
        const end = [mappingIdx, outputIdx].filter((i) => i >= 0).sort((a, b) => a - b)[0];
        if (end === undefined) return;
        const inputPart = this.stderr.slice(0, end);
        const video = inputPart.match(/Stream #0:\d+[^:]*: Video: (\w+)/);
        const audio = inputPart.match(/Stream #0:\d+[^:]*: Audio: (\w+)/);
        this.inputInfo = {video: video?.[1] || null, audio: audio?.[1] || null};

        if (this.videoMode !== 'copy' || !this.inputInfo.video || this.restarts >= 2) return;
        const codec = this.inputInfo.video;
        if (codec === 'h264') return;
        if (codec === 'hevc') {
            if (this.segmentType === 'fmp4') return;
            // HEVC : Apple exige du fMP4 avec le tag hvc1
            this.segmentType = 'fmp4';
            this.hevcTag = true;
        } else {
            // MPEG-2, MPEG-4 Part 2, VC-1… non lisibles sur iPhone → réencodage H.264
            this.videoMode = 'h264';
        }
        this.restart(`codec vidéo ${codec}`);
    }

    restart(reason) {
        console.log(`🔁 ffmpeg relancé (${reason})`);
        this.restarts++;
        const old = this.proc;
        this.proc = null;
        if (old) {
            old.once('exit', () => this.start());
            old.kill('SIGKILL');
        } else {
            this.start();
        }
    }

    lastError() {
        const lines = this.stderr
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && !/^(Opening|\[hls @|Stream #|Input #|Output #|Metadata|Duration|Stream mapping|Press \[q\]|  )/.test(l));
        return lines.slice(-2).join(' | ') || `code ${this.exitCode}`;
    }

    countSegments() {
        try {
            const content = fs.readFileSync(this.playlistPath, 'utf-8');
            return {
                segments: (content.match(/#EXTINF/g) || []).length,
                ended: content.includes('#EXT-X-ENDLIST'),
            };
        } catch (_) {
            return {segments: 0, ended: false};
        }
    }

    async waitReady(timeoutMs = HLS_READY_TIMEOUT_MS) {
        const minSegments = this.isLive ? 2 : 1;
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (this.killed) throw new Error('Transcodage arrêté');
            const {segments, ended} = this.countSegments();
            if (segments >= minSegments || (ended && segments > 0)) return;
            if (this.exited && this.proc) {
                throw new Error(`ffmpeg: ${this.lastError()}`);
            }
            await sleep(250);
        }
        throw new Error('Délai dépassé en attendant le flux');
    }

    async waitForFile(filePath, timeoutMs = 15000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (fs.existsSync(filePath)) return true;
            if (this.exited || this.killed) return fs.existsSync(filePath);
            await sleep(200);
        }
        return false;
    }

    kill() {
        this.killed = true;
        const proc = this.proc;
        const cleanup = () => fs.rm(this.dir, {recursive: true, force: true}, () => {});
        if (proc && !this.exited) {
            proc.once('exit', cleanup);
            proc.kill('SIGTERM');
            setTimeout(() => {
                if (!this.exited) proc.kill('SIGKILL');
            }, 3000).unref();
        } else {
            cleanup();
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// GESTIONNAIRE DE SESSIONS
// ═══════════════════════════════════════════════════════════════════════════════

class PlaybackManager {
    constructor({getConfig, getFfmpegPath, getInternalBase, tmpRoot}) {
        this.getConfig = getConfig;
        this.getFfmpegPath = getFfmpegPath;
        this.getInternalBase = getInternalBase;
        this.tmpRoot = tmpRoot;
        this.sessions = new Map();

        fs.rmSync(this.tmpRoot, {recursive: true, force: true});
        fs.mkdirSync(this.tmpRoot, {recursive: true});
        this.cleanupStaleDirs();

        this.reaper = setInterval(() => this.reap(), 10000);
        this.reaper.unref();
    }

    // Dossiers laissés par une instance précédente arrêtée brutalement (nommés par PID)
    cleanupStaleDirs() {
        const parent = path.dirname(this.tmpRoot);
        for (const name of fs.readdirSync(parent)) {
            const pid = Number(name);
            if (!pid || pid === process.pid) continue;
            try {
                process.kill(pid, 0);
            } catch (err) {
                if (err.code === 'ESRCH') fs.rmSync(path.join(parent, name), {recursive: true, force: true});
            }
        }
    }

    /**
     * meta : informations d'affichage (titre, source, appareil) pour la liste
     * des lectures en cours dans les réglages.
     */
    create({url, fallbackUrls = [], headers, contentType, quality, audioTrack = 0, meta = {}}) {
        if (!/^https?:\/\//i.test(String(url || ''))) {
            throw new Error('URL de flux invalide');
        }
        const session = {
            id: randomId(16),
            secret: crypto.randomBytes(16),
            url,
            audioTrack: Number.isInteger(audioTrack) && audioTrack > 0 ? audioTrack : 0,
            tracks: null, // énumérées à la demande (ffprobe)
            // Liens de secours essayés si le fournisseur refuse le précédent
            fallbackUrls: (Array.isArray(fallbackUrls) ? fallbackUrls : []).filter((u) => /^https?:\/\//i.test(String(u))),
            headers: headers && typeof headers === 'object' ? headers : {},
            contentType: contentType || 'live',
            kind: guessKind(url, contentType),
            quality: QUALITIES.includes(quality) ? quality : 'source',
            meta,
            bytes: 0,
            createdAt: Date.now(),
            lastAccess: Date.now(),
            hls: null,
        };
        this.sessions.set(session.id, session);
        return this.describe(session);
    }

    describe(session) {
        const ffmpeg = !!this.getFfmpegPath();
        return {
            id: session.id,
            kind: session.kind,
            quality: session.quality,
            // Qualité réduite : seul le flux HLS transcodé convient
            transcodeRequired: session.quality !== 'source',
            streamUrl: `/s/${session.id}/stream`,
            hlsUrl: ffmpeg ? `/s/${session.id}/hls/index.m3u8` : null,
            // Pistes audio/sous-titres énumérables uniquement pour la VOD (ffprobe).
            tracksUrl: ffmpeg && session.contentType !== 'live' ? `/s/${session.id}/tracks` : null,
            audioTrack: session.audioTrack || 0,
            ffmpeg,
        };
    }

    // Lectures en cours (réglages › système)
    list() {
        return [...this.sessions.values()]
            .filter((s) => Date.now() - s.lastAccess < 2 * 60 * 1000)
            .map((s) => ({
                id: s.id,
                title: s.meta.title || '',
                source: s.meta.source || '',
                client: s.meta.client || '',
                device: s.meta.device || '',
                owner: s.meta.owner || '',
                user: s.meta.user || '',
                contentType: s.contentType,
                quality: s.quality,
                transcoding: !!(s.hls && !s.hls.killed),
                videoMode: s.hls && !s.hls.killed ? s.hls.videoMode : null,
                bytes: s.bytes,
                startedAt: s.createdAt,
                lastAccess: s.lastAccess,
            }))
            .sort((a, b) => b.startedAt - a.startedAt);
    }

    stop(id) {
        const session = this.sessions.get(id);
        if (!session) return false;
        session.hls?.kill();
        this.sessions.delete(id);
        return true;
    }

    stopAll() {
        for (const id of [...this.sessions.keys()]) this.stop(id);
        clearInterval(this.reaper);
    }

    reap() {
        const now = Date.now();
        for (const session of this.sessions.values()) {
            const job = session.hls;
            if (job) {
                const idleLimit = job.isLive ? LIVE_JOB_IDLE_MS : VOD_JOB_IDLE_MS;
                if (now - job.lastAccess > idleLimit) {
                    console.log(`🧹 Transcodage inactif arrêté [${session.id.slice(0, 6)}]`);
                    job.kill();
                    session.hls = null;
                }
            }
            if (now - session.lastAccess > SESSION_TTL_MS) this.stop(session.id);
        }
    }

    sign(session, target) {
        return crypto.createHmac('sha256', session.secret).update(target).digest('base64url').slice(0, 22);
    }

    signedUrl(session, target, forFfmpeg = false) {
        const url = `/s/${session.id}/r?u=${encodeURIComponent(target)}&s=${this.sign(session, target)}`;
        return forFfmpeg ? `${url}&ffmpeg=1` : url;
    }

    rewritePlaylist(session, content, baseUrl, forFfmpeg) {
        const proxify = (uri) => {
            try {
                const absolute = new URL(uri, baseUrl);
                if (!/^https?:$/.test(absolute.protocol)) return uri;
                return this.signedUrl(session, absolute.toString(), forFfmpeg);
            } catch (_) {
                return uri;
            }
        };
        return content
            .split(/\r?\n/)
            .map((line) => {
                const trimmed = line.trim();
                if (!trimmed) return line;
                if (!trimmed.startsWith('#')) return proxify(trimmed);
                return line.replace(/URI="([^"]+)"/g, (match, uri) => `URI="${proxify(uri)}"`);
            })
            .join('\n');
    }

    buildUpstreamHeaders(session, req, forFfmpeg) {
        const cfg = this.getConfig();
        const headers = {'User-Agent': cfg.userAgent || 'Lavf/57.83.100'};
        if (cfg.referrer) headers.Referer = cfg.referrer;
        Object.assign(headers, parseHeaderFields(cfg.headerFields), session.headers);
        // Nettoyage des en-têtes propres au client
        delete headers.Host;
        delete headers.host;
        delete headers.Range;
        delete headers.range;
        if (req.headers.range && !forFfmpeg) headers.Range = req.headers.range;
        if (req.headers['if-range'] && !forFfmpeg) headers['If-Range'] = req.headers['if-range'];
        return sanitizeHeaders(headers);
    }

    /**
     * forFfmpeg : requête interne de ffmpeg → tables TS filtrées, pas de Range
     * (le flux est lu séquentiellement).
     */
    async proxy(session, req, res, targetUrl, {forFfmpeg = false} = {}) {
        // Lien déjà refusé par le fournisseur : inutile de le redemander (ffmpeg, relances)
        if (targetUrl === session.url && session.refused) {
            sendText(res, session.refused.status, session.refused.message);
            return;
        }
        // Direct : flux amont continu (reconnexion automatique) — pour ffmpeg
        // comme pour la lecture TS directe (mpegts.js), afin que la chaîne ne se
        // coupe pas quand le fournisseur ferme la connexion.
        if (session.contentType === 'live' && targetUrl === session.url && !req.headers.range) {
            return this.proxyLiveFeed(session, req, res, {filterTables: forFfmpeg});
        }
        let upstream;
        try {
            upstream = await fetchUpstream(targetUrl, this.buildUpstreamHeaders(session, req, forFfmpeg));
        } catch (err) {
            const message = describeNetworkError(err, err.proxy);
            console.error('❌ Proxy error:', message);
            sendText(res, 502, `Proxy error: ${message}`);
            return;
        }

        const {remoteRes, finalUrl, proxy} = upstream;
        if (res.destroyed) {
            remoteRes.destroy();
            return;
        }

        const status = remoteRes.statusCode || 200;
        const contentType = remoteRes.headers['content-type'] || '';

        // Diagnostic du flux principal (pas des segments HLS) : code HTTP, type, chemin réseau
        if (targetUrl === session.url) {
            const via = proxy ? `via le proxy ${maskProxy(proxy)}` : 'connexion directe';
            if (status >= 400 && session.fallbackUrls.length) {
                remoteRes.destroy();
                console.warn(`⚠️ Flux refusé : HTTP ${status} — essai du lien de secours`);
                session.url = session.fallbackUrls.shift();
                return this.proxy(session, req, res, session.url, {forFfmpeg});
            }
            if (status >= 400 || /text\/html/i.test(contentType)) {
                const detail = summarizeBody(await readBodyPrefix(remoteRes, 256 * 1024));
                const server = remoteRes.headers.server || remoteRes.headers['x-powered-by'] || '';
                console.warn(`⚠️ Flux refusé : HTTP ${status} ${contentType || '(sans type)'} — ${via}${server ? ` — serveur « ${server} »` : ''}${detail ? ` — « ${detail} »` : ' — page vide'}`);
                const refusal = {status: status >= 400 ? status : 502, message: `Flux refusé (HTTP ${status})${detail ? ` : ${detail}` : ''}`};
                // Refus du fournisseur (4xx) : définitif pour ce lien, une nouvelle lecture en redemande un
                if (status >= 400 && status < 500) session.refused = refusal;
                sendText(res, refusal.status, refusal.message);
                return;
            }
            if (!session.loggedStart) {
                session.loggedStart = true;
                console.log(`▶ Flux : HTTP ${status} ${contentType || '(sans type)'} — ${via}`);
            }
        }

        if (status < 400 && isPlaylistResponse(contentType, finalUrl)) {
            try {
                const body = await readBody(remoteRes, MAX_PLAYLIST_BYTES);
                const rewritten = this.rewritePlaylist(session, body, finalUrl, forFfmpeg);
                res.writeHead(200, {
                    'Content-Type': 'application/vnd.apple.mpegurl',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-cache',
                });
                res.end(rewritten);
            } catch (err) {
                console.error('❌ Proxy playlist error:', err.message);
                sendText(res, 502, 'Proxy playlist error');
            }
            return;
        }

        let outType = contentType;
        if (!outType || /octet-stream|text\/plain|binary/i.test(outType)) {
            const ext = urlExtension(finalUrl) || urlExtension(targetUrl);
            outType = EXT_CONTENT_TYPES[ext] || (session.kind === 'mpegts' ? 'video/mp2t' : outType || 'application/octet-stream');
        }

        if (!forFfmpeg && status < 400 && outType === 'application/octet-stream' && req.method !== 'HEAD') {
            const first = await readFirstChunk(remoteRes);
            if (first) {
                outType = sniffContentType(first) || outType;
                remoteRes.unshift(first);
            }
        }

        const responseHeaders = {
            'Content-Type': outType,
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': remoteRes.headers['cache-control'] || 'no-cache',
        };
        if (!forFfmpeg) {
            for (const name of ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
                if (remoteRes.headers[name]) responseHeaders[name] = remoteRes.headers[name];
            }
        }

        res.writeHead(forFfmpeg && status === 206 ? 200 : status, responseHeaders);
        if (req.method === 'HEAD') {
            remoteRes.destroy();
            res.end();
            return;
        }
        // pipeline détruit la connexion amont si le lecteur se déconnecte
        // (évite de garder une connexion IPTV ouverte pour rien)
        if (forFfmpeg && status < 400) {
            pipeline(remoteRes, new TsTableFilter(), res, () => {});
        } else {
            remoteRes.on('data', (chunk) => {
                session.bytes += chunk.length;
            });
            pipeline(remoteRes, res, () => {});
        }
    }

    /**
     * Flux direct continu pour ffmpeg : tant que ffmpeg lit (res ouvert), on
     * garde un flux TS amont ouvert, et on en rouvre un dès qu'il se termine ou
     * échoue. L'entrée de ffmpeg ne voit donc jamais de fin de fichier : la
     * playlist HLS reste « live » (sans #EXT-X-ENDLIST) et la chaîne ne se coupe
     * plus, même quand le fournisseur ferme la connexion toutes les 30 s.
     */
    async proxyLiveFeed(session, req, res, {filterTables = true} = {}) {
        let stop = false;
        let headersSent = false;
        let fails = 0;
        let activeRemote = null;
        let activeFinish = null;
        const end = () => {
            stop = true;
            try {
                activeRemote?.destroy();
            } catch (_) {
            }
            activeFinish?.();
        };
        req.on('close', end);
        res.on('close', end);

        while (!stop && !res.destroyed) {
            if (session.refused) {
                if (!headersSent) sendText(res, session.refused.status, session.refused.message);
                break;
            }
            let upstream;
            try {
                upstream = await fetchUpstream(session.url, this.buildUpstreamHeaders(session, req, true));
            } catch (err) {
                if (!headersSent) {
                    sendText(res, 502, `Proxy error: ${describeNetworkError(err, err.proxy)}`);
                    break;
                }
                if (++fails > MAX_LIVE_REFETCH_FAILS) break;
                await sleep(LIVE_REFETCH_DELAY_MS);
                continue;
            }

            const {remoteRes, finalUrl, proxy} = upstream;
            if (stop || res.destroyed) {
                remoteRes.destroy();
                break;
            }
            const status = remoteRes.statusCode || 200;
            const contentType = remoteRes.headers['content-type'] || '';

            // Refus du fournisseur (4xx / page HTML) : géré avant diffusion
            if (status >= 400 || /text\/html/i.test(contentType)) {
                if (status >= 400 && session.fallbackUrls.length) {
                    remoteRes.destroy();
                    console.warn(`⚠️ Direct refusé : HTTP ${status} — essai du lien de secours`);
                    session.url = session.fallbackUrls.shift();
                    continue;
                }
                const detail = summarizeBody(await readBodyPrefix(remoteRes, 256 * 1024));
                const refusal = {status: status >= 400 ? status : 502, message: `Flux refusé (HTTP ${status})${detail ? ` : ${detail}` : ''}`};
                if (status >= 400 && status < 500) session.refused = refusal;
                if (!headersSent) sendText(res, refusal.status, refusal.message);
                else break;
                break;
            }

            if (!headersSent) {
                headersSent = true;
                if (!session.loggedStart) {
                    session.loggedStart = true;
                    const via = proxy ? `via le proxy ${maskProxy(proxy)}` : 'connexion directe';
                    console.log(`▶ Direct : HTTP ${status} ${contentType || '(sans type)'} — ${via} — flux continu`);
                }
                res.writeHead(200, {
                    'Content-Type': 'video/mp2t',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-cache',
                });
            }
            fails = 0;

            // Diffuse cette connexion jusqu'à sa fin, puis on en rouvre une autre.
            await new Promise((resolve) => {
                // ffmpeg : on filtre les tables DVB (SDT/EIT) ; lecture directe
                // (mpegts.js) : octets amont intacts.
                const filter = filterTables ? new TsTableFilter() : null;
                let settled = false;
                const finish = () => {
                    if (settled) return;
                    settled = true;
                    activeRemote = null;
                    activeFinish = null;
                    remoteRes.removeAllListeners('data');
                    try {
                        if (filter) {
                            filter.unpipe(res);
                            filter.destroy();
                        } else {
                            remoteRes.unpipe(res);
                        }
                    } catch (_) {
                    }
                    resolve();
                };
                activeRemote = remoteRes;
                activeFinish = finish;
                remoteRes.on('data', (chunk) => {
                    session.bytes += chunk.length;
                });
                remoteRes.once('end', finish);
                remoteRes.once('error', finish);
                filter?.once('error', finish);
                if (filter) {
                    filter.pipe(res, {end: false});
                    remoteRes.pipe(filter, {end: false});
                } else {
                    remoteRes.pipe(res, {end: false});
                }
            });

            if (!stop && !res.destroyed) await sleep(LIVE_REFETCH_DELAY_MS);
        }

        req.removeListener('close', end);
        res.removeListener('close', end);
        if (!res.destroyed && !res.writableEnded) res.end();
    }

    async ensureHlsJob(session) {
        if (session.hls && !session.hls.killed) return session.hls;

        const ffmpegPath = this.getFfmpegPath();
        if (!ffmpegPath) throw new Error('ffmpeg indisponible');

        const running = [...this.sessions.values()].filter((s) => s.hls && !s.hls.killed);
        if (running.length >= MAX_HLS_JOBS) {
            const oldest = running.sort((a, b) => a.hls.lastAccess - b.hls.lastAccess)[0];
            oldest.hls.kill();
            oldest.hls = null;
        }

        const job = new HlsJob({
            session,
            ffmpegPath,
            dir: path.join(this.tmpRoot, session.id),
            input: `${this.getInternalBase()}/s/${session.id}/stream?ffmpeg=1`,
            videoMode: this.getConfig().hlsVideoMode,
            isLive: session.contentType === 'live',
            quality: session.quality,
            audioTrack: session.audioTrack || 0,
        });
        session.hls = job;
        job.start();
        return job;
    }

    async serveHls(session, req, res, file) {
        if (!/^[\w.-]+\.(m3u8|ts|m4s|mp4)$/.test(file)) {
            sendText(res, 400, 'Fichier invalide');
            return;
        }

        if (session.refused) {
            sendText(res, session.refused.status, session.refused.message);
            return;
        }

        let job;
        try {
            job = await this.ensureHlsJob(session);
        } catch (err) {
            sendText(res, 501, err.message);
            return;
        }
        job.touch();

        if (file === 'index.m3u8') {
            try {
                await job.waitReady();
            } catch (err) {
                job.kill();
                if (session.hls === job) session.hls = null;
                if (session.refused) {
                    sendText(res, session.refused.status, session.refused.message);
                    return;
                }
                console.error('❌ HLS:', err.message);
                sendText(res, 502, err.message);
                return;
            }
            fs.readFile(job.playlistPath, 'utf-8', (err, content) => {
                if (err) {
                    sendText(res, 404, 'Playlist indisponible');
                    return;
                }
                res.writeHead(200, {
                    'Content-Type': 'application/vnd.apple.mpegurl',
                    'Cache-Control': 'no-cache',
                    'Access-Control-Allow-Origin': '*',
                });
                res.end(content);
            });
            return;
        }

        const filePath = path.join(job.dir, file);
        if (!(await job.waitForFile(filePath))) {
            sendText(res, 404, 'Segment introuvable');
            return;
        }
        const ext = path.extname(file).slice(1);
        const type = ext === 'ts' ? 'video/mp2t' : ext === 'm4s' ? 'video/iso.segment' : 'video/mp4';
        fs.stat(filePath, (err, stat) => {
            if (err) {
                sendText(res, 404, 'Segment introuvable');
                return;
            }
            session.bytes += stat.size;
            res.writeHead(200, {
                'Content-Type': type,
                'Content-Length': stat.size,
                'Cache-Control': 'max-age=3600',
                'Access-Control-Allow-Origin': '*',
            });
            pipeline(fs.createReadStream(filePath), res, () => {});
        });
    }

    /**
     * Transcode à la volée un fichier incompatible (MKV/HEVC/AVI…) en MP4
     * (H.264 + AAC) et le renvoie directement en téléchargement. Permet de
     * garder hors-ligne un film lisible partout, y compris sur iPhone.
     *
     * Le MP4 est « fragmenté » (frag_keyframe+empty_moov) pour pouvoir être
     * diffusé sans connaître la taille finale à l'avance : pas d'en-tête
     * Content-Length, donc la progression côté client se mesure en octets reçus.
     */
    async serveDownload(session, req, res) {
        const ffmpegPath = this.getFfmpegPath();
        if (!ffmpegPath) {
            sendText(res, 503, 'ffmpeg indisponible');
            return;
        }

        const input = `${this.getInternalBase()}/s/${session.id}/stream?ffmpeg=1`;
        const args = [
            '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'error',
            '-fflags', '+genpts+discardcorrupt',
            '-probesize', '10000000', '-analyzeduration', '10000000',
            '-rw_timeout', '20000000',
            '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4',
            '-i', input,
            '-map', '0:v:0?', '-map', `0:a:${session.audioTrack || 0}?`, '-sn', '-dn',
        ];
        if (H264_ENCODER === 'libx264') {
            args.push('-c:v', 'libx264', '-preset', X264_PRESET, '-crf', '23',
                '-maxrate', '8000k', '-bufsize', '16000k', '-profile:v', 'high', '-level', '4.1');
        } else {
            args.push('-c:v', H264_ENCODER, '-b:v', '8000k');
        }
        args.push(
            '-vf', 'scale=\'min(1920,iw)\':-2', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
            '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
            '-f', 'mp4', 'pipe:1',
        );

        console.log(`⬇️🎞️ ffmpeg download [${session.id.slice(0, 6)}] ${H264_ENCODER} → mp4`);
        const proc = spawn(ffmpegPath, args, {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
        let stderr = '';
        let headersSent = false;
        let done = false;

        const cleanup = () => {
            if (done) return;
            done = true;
            try { proc.kill('SIGKILL'); } catch (_) {}
        };

        proc.stderr.setEncoding('utf8');
        proc.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });

        proc.stdout.on('data', (chunk) => {
            if (!headersSent) {
                headersSent = true;
                res.writeHead(200, {
                    'Content-Type': 'video/mp4',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-cache',
                });
            }
            session.bytes += chunk.length;
            if (!res.write(chunk)) proc.stdout.pause();
        });
        res.on('drain', () => proc.stdout.resume());

        proc.stdout.on('end', () => {
            if (!done) { done = true; }
            if (!headersSent) {
                sendText(res, 502, `Transcodage impossible${stderr ? ` : ${stderr.trim().slice(-300)}` : ''}`);
            } else {
                res.end();
            }
        });

        proc.on('error', (err) => {
            stderr += `\n${err.message}`;
            if (!headersSent) sendText(res, 502, `ffmpeg : ${err.message}`);
            else { try { res.end(); } catch (_) {} }
            cleanup();
        });
        proc.on('exit', (code) => {
            if (code && !done) console.warn(`⚠️ ffmpeg download terminé (code ${code}): ${stderr.trim().slice(-300)}`);
        });

        // Le client a fermé l'onglet / annulé : on tue ffmpeg pour ne pas
        // transcoder dans le vide (coûteux en CPU).
        const onClose = () => cleanup();
        req.on('close', onClose);
        res.on('close', onClose);
    }

    // Énumère (et met en cache) les pistes audio/sous-titres d'une session VOD.
    async probeSessionTracks(session) {
        if (session.tracks) return session.tracks;
        if (session.contentType === 'live') return {audio: [], subs: []};
        const probe = ffprobePathFor(this.getFfmpegPath());
        try {
            session.tracks = await probeTracks(probe, session.url, session.headers);
        } catch (_) {
            session.tracks = {audio: [], subs: []};
        }
        return session.tracks;
    }

    /**
     * Convertit une piste de sous-titres « texte » en WebVTT, à la volée, pour
     * l'afficher dans le lecteur via <track>. Les sous-titres image ne sont pas
     * convertibles (il faudrait les incruster) → 415.
     */
    async serveSubtitle(session, req, res, n) {
        const ffmpegPath = this.getFfmpegPath();
        if (!ffmpegPath) { sendText(res, 503, 'ffmpeg indisponible'); return; }
        const tracks = await this.probeSessionTracks(session);
        const sub = tracks.subs[n];
        if (!sub) { sendText(res, 404, 'Sous-titre introuvable'); return; }
        if (!sub.text) { sendText(res, 415, 'Sous-titres image non convertibles'); return; }

        const input = `${this.getInternalBase()}/s/${session.id}/stream?ffmpeg=1`;
        const args = [
            '-hide_banner', '-nostdin', '-loglevel', 'error',
            '-rw_timeout', '20000000', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4',
            '-i', input, '-map', `0:s:${n}`, '-f', 'webvtt', 'pipe:1',
        ];
        const proc = spawn(ffmpegPath, args, {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
        let stderr = '';
        let headersSent = false;
        let done = false;
        const cleanup = () => { if (!done) { done = true; try { proc.kill('SIGKILL'); } catch (_) {} } };

        proc.stderr.setEncoding('utf8');
        proc.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000); });
        proc.stdout.on('data', (chunk) => {
            if (!headersSent) {
                headersSent = true;
                res.writeHead(200, {
                    'Content-Type': 'text/vtt; charset=utf-8',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-cache',
                });
            }
            if (!res.write(chunk)) proc.stdout.pause();
        });
        res.on('drain', () => proc.stdout.resume());
        proc.stdout.on('end', () => {
            if (!headersSent) sendText(res, 502, `Extraction impossible${stderr ? ` : ${stderr.trim().slice(-200)}` : ''}`);
            else res.end();
        });
        proc.on('error', (err) => {
            if (!headersSent) sendText(res, 502, `ffmpeg : ${err.message}`);
            else { try { res.end(); } catch (_) {} }
            cleanup();
        });
        req.on('close', cleanup);
        res.on('close', cleanup);
    }

    async handle(req, res, id, rest, query) {
        const session = this.sessions.get(id);
        if (!session) {
            sendText(res, 404, 'Session de lecture expirée');
            return;
        }
        session.lastAccess = Date.now();

        if (req.method === 'OPTIONS') {
            res.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Headers': 'Range',
            });
            res.end();
            return;
        }

        const forFfmpeg = query.get('ffmpeg') === '1';

        if (rest === 'stream') {
            await this.proxy(session, req, res, session.url, {forFfmpeg});
            return;
        }

        if (rest === 'r') {
            const target = query.get('u') || '';
            const sig = query.get('s') || '';
            if (!target || sig !== this.sign(session, target)) {
                sendText(res, 403, 'Signature invalide');
                return;
            }
            await this.proxy(session, req, res, target, {forFfmpeg});
            return;
        }

        if (rest.startsWith('hls/')) {
            await this.serveHls(session, req, res, rest.slice(4));
            return;
        }

        if (rest === 'download.mp4') {
            await this.serveDownload(session, req, res);
            return;
        }

        if (rest === 'tracks') {
            const tracks = await this.probeSessionTracks(session);
            res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-cache'});
            res.end(JSON.stringify(tracks));
            return;
        }

        const subMatch = /^sub\/(\d+)\.vtt$/.exec(rest);
        if (subMatch) {
            await this.serveSubtitle(session, req, res, Number(subMatch[1]));
            return;
        }

        sendText(res, 404, 'Not found');
    }
}

/**
 * Teste qu'un flux démarre réellement (surveillance des sources) : une requête
 * GET sur l'URL amont, puis on vérifie le code HTTP et qu'on reçoit bien des
 * données vidéo (et non une page de blocage HTML).
 * Retourne {ok, status, reason, kind}. Ne relaie rien : la connexion est coupée
 * dès qu'on a de quoi décider.
 */
async function probeStream(url, headers, {timeoutMs = 15000} = {}) {
    let upstream;
    try {
        upstream = await fetchUpstream(url, sanitizeHeaders(headers || {}), {timeoutMs});
    } catch (err) {
        return {ok: false, status: 0, reason: describeNetworkError(err, err.proxy)};
    }
    const {remoteRes, finalUrl} = upstream;
    const status = remoteRes.statusCode || 0;
    const contentType = remoteRes.headers['content-type'] || '';

    if (status >= 400) {
        remoteRes.destroy();
        return {ok: false, status, reason: `HTTP ${status}`};
    }
    if (/text\/html/i.test(contentType)) {
        const detail = summarizeBody(await readBodyPrefix(remoteRes, 64 * 1024));
        return {ok: false, status, reason: `page de blocage${detail ? ` : ${detail}` : ''}`};
    }
    if (isPlaylistResponse(contentType, finalUrl)) {
        remoteRes.destroy();
        return {ok: true, status, kind: 'hls'};
    }
    const chunk = await readFirstChunk(remoteRes, Math.min(timeoutMs, 12000));
    remoteRes.destroy();
    if (!chunk || !chunk.length) return {ok: false, status, reason: 'flux vide'};
    if (chunk[0] === 0x3c) return {ok: false, status, reason: 'réponse HTML'}; // '<' : page d'erreur sans type
    return {ok: true, status, kind: guessKind(finalUrl, 'live'), contentType: sniffContentType(chunk) || contentType};
}

// Codecs de sous-titres « texte » (convertibles en WebVTT). Les autres
// (image : PGS, VOBSUB, DVB) ne sont pas sélectionnables sans incrustation.
const TEXT_SUBTITLE_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'stl']);

function ffprobePathFor(ffmpegPath) {
    if (!ffmpegPath) return 'ffprobe';
    // ffprobe est livré à côté de ffmpeg : on dérive son chemin.
    const probe = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace(/ffmpeg/i, 'ffprobe'));
    return probe !== ffmpegPath ? probe : 'ffprobe';
}

function trackLabel(lang, title, index, prefix) {
    const parts = [];
    if (title) parts.push(title);
    if (lang && lang !== 'und' && !title) parts.push(lang.toUpperCase());
    return parts.length ? parts.join(' · ') : `${prefix} ${index + 1}`;
}

/**
 * Énumère les pistes audio et sous-titres d'un flux VOD via ffprobe.
 * Renvoie {audio:[{n,lang,title,codec,label,default}], subs:[{…,text}]}.
 * `n` est l'index relatif au type (pour -map 0:a:n / 0:s:n).
 */
async function probeTracks(ffprobePath, url, headers, {timeoutMs = 15000} = {}) {
    const args = ['-v', 'error', '-print_format', 'json',
        '-show_entries', 'stream=index,codec_type,codec_name,disposition:stream_tags=language,title'];
    const clean = sanitizeHeaders(headers || {});
    const headerLines = Object.entries(clean)
        .filter(([k]) => !/^user-agent$/i.test(k))
        .map(([k, v]) => `${k}: ${v}`).join('\r\n');
    if (clean['User-Agent'] || clean['user-agent']) {
        args.push('-user_agent', clean['User-Agent'] || clean['user-agent']);
    }
    if (headerLines) args.push('-headers', headerLines + '\r\n');
    args.push('-i', url);

    const out = await new Promise((resolve) => {
        let stdout = '';
        let settled = false;
        const proc = spawn(ffprobePath, args, {stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true});
        const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} }, timeoutMs);
        const done = (val) => { if (!settled) { settled = true; clearTimeout(timer); resolve(val); } };
        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', (c) => { stdout += c; });
        proc.on('error', () => done(null));
        proc.on('exit', () => done(stdout));
    });

    const tracks = {audio: [], subs: []};
    if (!out) return tracks;
    let streams;
    try {
        streams = JSON.parse(out).streams || [];
    } catch (_) {
        return tracks;
    }
    for (const s of streams) {
        const lang = s.tags?.language || '';
        const title = s.tags?.title || '';
        const def = !!s.disposition?.default;
        if (s.codec_type === 'audio') {
            const n = tracks.audio.length;
            tracks.audio.push({n, lang, title, codec: s.codec_name || '', label: trackLabel(lang, title, n, 'Piste'), default: def});
        } else if (s.codec_type === 'subtitle') {
            const n = tracks.subs.length;
            tracks.subs.push({n, lang, title, codec: s.codec_name || '',
                label: trackLabel(lang, title, n, 'Sous-titre'),
                text: TEXT_SUBTITLE_CODECS.has(s.codec_name || ''), default: def});
        }
    }
    return tracks;
}

module.exports = {PlaybackManager, guessKind, QUALITIES, probeStream, probeTracks};
