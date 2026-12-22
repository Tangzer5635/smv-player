import {$, html, render, toast} from './dom.js';
import {icon} from './icons.js';
import {api} from './api.js';
import {prefs, savePrefs} from './store.js';
import {IS_IOS} from './player.js';

/*
 * Mosaïque multi-chaînes : plusieurs flux en direct affichés en même temps.
 *
 * Chaque tuile ouvre sa propre session de lecture, donc sa propre connexion au
 * portail. Beaucoup de fournisseurs limitent le nombre de connexions
 * simultanées par abonnement : les tuiles démarrent donc en décalé et, si l'une
 * ne parvient pas à se connecter, elle affiche « indisponible » sans casser les
 * autres. Toutes les tuiles sont muettes ; toucher une tuile l'ouvre en grand
 * (avec le son) et ferme la mosaïque, ce qui libère les connexions.
 */

const TILE_COUNTS = [2, 4, 6];
const START_STAGGER_MS = 500; // décalage entre démarrages de tuiles
const TILE_TIMEOUT_MS = 15000; // sans image passé ce délai → indisponible

function columnsFor(count) {
    return count <= 2 ? 2 : count <= 6 ? 2 : 3;
}

function nativeHls(v) {
    return !!v.canPlayType('application/vnd.apple.mpegurl');
}

// Choix du moteur par tuile, version condensée de player.choosePlan.
function chooseTile(pb, v) {
    const hlsEngine = () => (IS_IOS && nativeHls(v)) ? 'native' : (window.Hls?.isSupported() ? 'hlsjs' : 'native');
    const canMpegts = !!window.mpegts?.isSupported();
    if (pb.transcodeRequired && pb.hlsUrl) return {url: pb.hlsUrl, engine: hlsEngine()};
    switch (pb.kind) {
        case 'hls':
            return {url: pb.streamUrl, engine: hlsEngine()};
        case 'mp4':
            return {url: pb.streamUrl, engine: 'native'};
        case 'mpegts':
            if (IS_IOS && pb.hlsUrl) return {url: pb.hlsUrl, engine: hlsEngine()};
            if (canMpegts) return {url: pb.streamUrl, engine: 'mpegts'};
            return pb.hlsUrl ? {url: pb.hlsUrl, engine: hlsEngine()} : {url: pb.streamUrl, engine: 'native'};
        default:
            if (IS_IOS && pb.hlsUrl) return {url: pb.hlsUrl, engine: hlsEngine()};
            return {url: pb.streamUrl, engine: 'native'};
    }
}

// Une tuile : résolution → moteur → vidéo muette. Autonome et nettoyable.
class Tile {
    constructor(ch, sourceId) {
        this.ch = ch;
        this.sourceId = sourceId;
        this.engine = null; // {destroy()}
        this.sessionId = null;
        this.killed = false;
        this.started = false;
        this.triedHls = false;
        this.pb = null;
        this.timeout = null;
        this.el = document.createElement('button');
        this.el.className = 'mo-tile loading';
        this.el.type = 'button';
        this.el.dataset.key = ch.key;
        this.el.innerHTML = '';
        render(this.el, html`
            <video muted playsinline webkit-playsinline preload="none"></video>
            <span class="mo-spin"><span class="spinner spinner-sm"></span></span>
            <span class="mo-fail" hidden>${icon('alert')}<span>Indisponible</span></span>
            <span class="mo-label">${ch.name}</span>`);
        this.video = $('video', this.el);
    }

    _fail() {
        if (this.killed) return;
        clearTimeout(this.timeout);
        this.el.classList.remove('loading');
        this.el.classList.add('failed');
        $('.mo-spin', this.el).hidden = true;
        $('.mo-fail', this.el).hidden = false;
        this._teardownEngine();
    }

    _ready() {
        if (this.killed) return;
        this.started = true;
        clearTimeout(this.timeout);
        this.el.classList.remove('loading');
        $('.mo-spin', this.el).hidden = true;
    }

    // Erreur d'un moteur : une fois l'image affichée, on ignore les ratés
    // transitoires (mpegts.js en émet souvent). Avant lecture, on tente une fois
    // le transcodage HLS du serveur (comme le lecteur principal), puis on abandonne.
    _engineError() {
        if (this.killed || this.started) return;
        if (this.pb?.hlsUrl && !this.triedHls) {
            this.triedHls = true;
            this._teardownEngine();
            this._attach({url: this.pb.hlsUrl, engine: (IS_IOS && nativeHls(this.video)) ? 'native' : (window.Hls?.isSupported() ? 'hlsjs' : 'native')});
            return;
        }
        this._fail();
    }

    _attach({url: path, engine}) {
        if (this.killed) return;
        const v = this.video;
        const url = new URL(path, location.href).href;
        try {
            if (engine === 'mpegts') {
                const p = window.mpegts.createPlayer({type: 'mpegts', url, isLive: true}, {
                    enableWorker: true,
                    liveBufferLatencyChasing: true,
                    autoCleanupSourceBuffer: true,
                });
                p.attachMediaElement(v);
                p.load();
                p.on(window.mpegts.Events.ERROR, () => this._engineError());
                p.play()?.catch?.(() => {});
                this.engine = {destroy: () => {
                    try {
                        p.pause();
                        p.unload();
                        p.detachMediaElement();
                        p.destroy();
                    } catch (_) {
                    }
                }};
            } else if (engine === 'hlsjs') {
                const h = new window.Hls({enableWorker: true, lowLatencyMode: false, backBufferLength: 10});
                h.loadSource(url);
                h.attachMedia(v);
                h.on(window.Hls.Events.MANIFEST_PARSED, () => v.play().catch(() => {}));
                h.on(window.Hls.Events.ERROR, (_, d) => {
                    if (d?.fatal) this._engineError();
                });
                this.engine = {destroy: () => {
                    try {
                        h.destroy();
                    } catch (_) {
                    }
                }};
            } else {
                v.src = url;
                v.addEventListener('error', () => this._engineError(), {once: true});
                v.play().catch(() => {});
                this.engine = {destroy: () => {
                    v.removeAttribute('src');
                    try {
                        v.load();
                    } catch (_) {
                    }
                }};
            }
        } catch (_) {
            this._fail();
        }
    }

    async start() {
        let pb;
        try {
            pb = await api.play(this.sourceId, {key: this.ch.key, quality: prefs.quality});
        } catch (_) {
            this._fail();
            return;
        }
        if (this.killed) {
            if (pb?.id) api.stopPlay(pb.id);
            return;
        }
        this.pb = pb;
        this.sessionId = pb.id;
        this.video.addEventListener('playing', () => this._ready());
        this.timeout = setTimeout(() => this._fail(), TILE_TIMEOUT_MS);
        this._attach(chooseTile(pb, this.video));
    }

    _teardownEngine() {
        if (this.engine) {
            this.engine.destroy();
            this.engine = null;
        }
    }

    stop() {
        this.killed = true;
        clearTimeout(this.timeout);
        this._teardownEngine();
        if (this.sessionId) {
            api.stopPlay(this.sessionId);
            this.sessionId = null;
        }
    }
}

/**
 * Ouvre la mosaïque en plein écran.
 *   channels : liste [{key,name,logo}] à afficher (les premières selon le nombre
 *              de tuiles choisi) ;
 *   onPick(key) : appelé quand l'utilisateur touche une tuile ;
 *   onClose() : appelé à la fermeture.
 * Renvoie une fonction de fermeture.
 */
export function openMosaic({channels, sourceId, onPick, onClose}) {
    if (!channels?.length) {
        toast('Aucune chaîne à afficher');
        return () => {};
    }
    let count = TILE_COUNTS.includes(prefs.mosaicTiles) ? prefs.mosaicTiles : 4;
    let tiles = [];
    let staggerTimers = [];
    let closed = false;

    const overlay = document.createElement('div');
    overlay.className = 'mosaic';
    document.body.appendChild(overlay);
    document.body.classList.add('mosaic-open');

    function teardownTiles() {
        staggerTimers.forEach(clearTimeout);
        staggerTimers = [];
        tiles.forEach((t) => t.stop());
        tiles = [];
    }

    function close() {
        if (closed) return;
        closed = true;
        teardownTiles();
        overlay.remove();
        document.body.classList.remove('mosaic-open');
        document.removeEventListener('keydown', onKey);
        onClose?.();
    }

    function pick(key) {
        close();
        onPick?.(key);
    }

    function build() {
        teardownTiles();
        const picked = channels.slice(0, count);
        const grid = $('.mo-grid', overlay);
        grid.style.setProperty('--mo-cols', columnsFor(count));
        grid.innerHTML = '';
        tiles = picked.map((ch) => new Tile(ch, sourceId));
        tiles.forEach((t) => grid.appendChild(t.el));
        // Démarrage décalé pour ménager le portail.
        tiles.forEach((t, i) => {
            staggerTimers.push(setTimeout(() => {
                if (!closed) t.start();
            }, i * START_STAGGER_MS));
        });
        overlay.querySelectorAll('[data-count]').forEach((b) => {
            b.classList.toggle('active', Number(b.dataset.count) === count);
        });
    }

    render(overlay, html`
        <div class="mo-head">
            <strong>${icon('grid')} Mosaïque</strong>
            <div class="mo-counts">
                ${TILE_COUNTS.map((n) => html`<button class="btn btn-sm" data-count="${n}">${n}</button>`)}
            </div>
            <button class="icon-btn" data-mo-close aria-label="Fermer">${icon('x')}</button>
        </div>
        <div class="mo-grid"></div>
        <p class="mo-hint">Touche une chaîne pour l'ouvrir en grand. Chaque vignette ouvre une connexion : si ton fournisseur les limite, certaines afficheront « indisponible ».</p>`);

    overlay.addEventListener('click', (e) => {
        if (e.target.closest('[data-mo-close]')) {
            close();
            return;
        }
        const countBtn = e.target.closest('[data-count]');
        if (countBtn) {
            count = Number(countBtn.dataset.count);
            savePrefs({mosaicTiles: count});
            build();
            return;
        }
        const tile = e.target.closest('.mo-tile');
        if (tile && !tile.classList.contains('failed')) {
            pick(tile.dataset.key);
        }
    });

    const onKey = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            close();
        }
    };
    document.addEventListener('keydown', onKey);

    build();
    return close;
}
