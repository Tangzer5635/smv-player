import {$, html, imgUrl, modal, normalize, render, toast} from './dom.js';
import {icon} from './icons.js';
import {api} from './api.js';
import {prefs, savePrefs} from './store.js';
import {IS_IOS} from './player.js';

/*
 * Mosaïque multi-chaînes : plusieurs flux en direct affichés en même temps.
 *
 * L'utilisateur choisit lui-même les chaînes de chaque case (mémorisées d'une
 * fois sur l'autre). Chaque case ouvre sa propre session de lecture, donc sa
 * propre connexion au portail : beaucoup de fournisseurs limitent le nombre de
 * connexions simultanées. Les cases démarrent donc en décalé et, si l'une ne
 * parvient pas à se connecter, elle affiche « indisponible » sans casser les
 * autres (repli automatique sur le transcodage HLS du serveur si besoin).
 * Toutes les cases sont muettes ; toucher une case l'ouvre en grand (avec le
 * son) et ferme la mosaïque, ce qui libère les connexions.
 */

const TILE_COUNTS = [2, 4, 6];
const START_STAGGER_MS = 500;
const TILE_TIMEOUT_MS = 15000;

function columnsFor(count) {
    return count <= 2 ? 2 : 3 <= count && count <= 6 ? 2 : 3;
}

function nativeHls(v) {
    return !!v.canPlayType('application/vnd.apple.mpegurl');
}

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

// Une case remplie : résolution → moteur → vidéo muette. Autonome et nettoyable.
class Tile {
    constructor(ch, sourceId, index) {
        this.ch = ch;
        this.sourceId = sourceId;
        this.index = index;
        this.engine = null;
        this.sessionId = null;
        this.killed = false;
        this.started = false;
        this.triedHls = false;
        this.pb = null;
        this.timeout = null;
        this.el = document.createElement('div');
        this.el.className = 'mo-tile loading';
        this.el.dataset.key = ch.key;
        this.el.dataset.index = index;
        this.el.setAttribute('role', 'button');
        this.el.tabIndex = 0;
        render(this.el, html`
            <video muted playsinline webkit-playsinline preload="none"></video>
            <span class="mo-spin"><span class="spinner spinner-sm"></span></span>
            <span class="mo-fail" hidden>${icon('alert')}<span>Indisponible</span></span>
            <span class="mo-label">${ch.name}</span>
            <button class="mo-edit" data-edit="${index}" aria-label="Changer de chaîne" title="Changer de chaîne">${icon('edit')}</button>`);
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
 *   allChannels : toutes les chaînes sélectionnables [{key,name,logo,group}] ;
 *   onPick(key) : appelé quand l'utilisateur ouvre une case en grand ;
 *   onClose() : à la fermeture.
 * Renvoie une fonction de fermeture.
 */
export function openMosaic({allChannels, sourceId, defaultKeys, onPick, onClose}) {
    const list = allChannels || [];
    if (!list.length) {
        toast('Aucune chaîne disponible');
        return () => {};
    }
    const byKey = new Map(list.map((c) => [c.key, c]));
    let count = TILE_COUNTS.includes(prefs.mosaicTiles) ? prefs.mosaicTiles : 4;
    // Sélection mémorisée, par case (positions conservées ; clés inconnues vidées).
    let selected = (Array.isArray(prefs.mosaicChannels) ? prefs.mosaicChannels : [])
        .slice(0, 6)
        .map((k) => (k && byKey.has(k)) ? k : null);
    // Première utilisation : pré-remplir avec les chaînes de la liste courante.
    if (!selected.some(Boolean) && defaultKeys?.length) {
        selected = defaultKeys.filter((k) => byKey.has(k)).slice(0, 6);
    }
    let tiles = [];
    let staggerTimers = [];
    let closed = false;

    const overlay = document.createElement('div');
    overlay.className = 'mosaic';
    document.body.appendChild(overlay);
    document.body.classList.add('mosaic-open');

    const persist = () => savePrefs({mosaicChannels: selected.slice(0, 6)});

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

    // Choisir / remplacer / vider la chaîne d'une case (index).
    async function choose(index) {
        const picked = await channelPicker(list, selected[index] || null);
        if (closed || picked === undefined) return; // annulé
        selected[index] = picked || null; // null = vider la case
        persist();
        build();
    }

    function build() {
        teardownTiles();
        const grid = $('.mo-grid', overlay);
        grid.style.setProperty('--mo-cols', columnsFor(count));
        grid.innerHTML = '';
        for (let i = 0; i < count; i++) {
            const key = selected[i];
            const ch = key ? byKey.get(key) : null;
            if (ch) {
                const tile = new Tile(ch, sourceId, i);
                tiles.push(tile);
                grid.appendChild(tile.el);
            } else {
                const empty = document.createElement('div');
                empty.className = 'mo-tile empty';
                render(empty, html`<button class="mo-add" data-add="${i}">${icon('plus')}<span>Choisir une chaîne</span></button>`);
                grid.appendChild(empty);
            }
        }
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
        <p class="mo-hint">Touche une chaîne pour l'ouvrir en grand, ou ${icon('edit')} pour changer la chaîne d'une case. Chaque case ouvre une connexion : si ton fournisseur les limite, certaines afficheront « indisponible ».</p>`);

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
        const addBtn = e.target.closest('[data-add]');
        if (addBtn) {
            choose(Number(addBtn.dataset.add));
            return;
        }
        const editBtn = e.target.closest('[data-edit]');
        if (editBtn) {
            e.stopPropagation();
            choose(Number(editBtn.dataset.edit));
            return;
        }
        const tile = e.target.closest('.mo-tile');
        if (tile && !tile.classList.contains('failed') && !tile.classList.contains('empty')) {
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

// Sélecteur de chaîne (recherche). Résout avec la clé choisie, null pour vider,
// ou undefined si annulé.
function channelPicker(channels, currentKey) {
    const m = modal({
        title: 'Choisir une chaîne',
        wide: true,
        body: html`
            <label class="search" style="margin-bottom:10px">${icon('search')}<input class="input" type="search" placeholder="Rechercher…" data-pick-search autocomplete="off"></label>
            ${currentKey ? html`<button class="btn btn-sm" data-pick-clear style="margin-bottom:10px">${icon('x')} Vider cette case</button>` : ''}
            <div class="pick-list" data-pick-list></div>`,
    });
    const listEl = $('[data-pick-list]', m.el);
    const search = $('[data-pick-search]', m.el);

    const draw = (q) => {
        const norm = normalize(q || '');
        const matches = (norm
            ? channels.filter((c) => normalize(c.name).includes(norm))
            : channels).slice(0, 80);
        render(listEl, html`${matches.map((c) => html`
            <button class="pick-row${c.key === currentKey ? ' active' : ''}" data-pick="${c.key}">
                ${c.logo ? html`<img src="${imgUrl(c.logo)}" alt="" loading="lazy">` : html`<span class="pick-logo">${icon('tv')}</span>`}
                <span class="pick-name">${c.name}</span>
                ${c.key === currentKey ? icon('check') : ''}
            </button>`)}
            ${!matches.length ? html`<p class="hint" style="padding:10px">Aucune chaîne trouvée.</p>` : ''}`);
    };

    search.addEventListener('input', () => draw(search.value));
    listEl.addEventListener('click', (e) => {
        const row = e.target.closest('[data-pick]');
        if (row) m.close(row.dataset.pick);
    });
    const clearBtn = $('[data-pick-clear]', m.el);
    if (clearBtn) clearBtn.addEventListener('click', () => m.close(null));

    draw('');
    setTimeout(() => search.focus(), 50);
    return m.closed; // clé | null | undefined
}
