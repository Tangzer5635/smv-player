import {api} from '../api.js';
import {$, confirmDialog, formatClock, html, imgUrl, initials, modal, normalize, render, renderIncremental, toast} from '../dom.js';
import {icon} from '../icons.js';
import {isFavorite, progressOf, resumeAt, state, subscribe, toggleFavorite} from '../store.js';
import {cancelDownload, downloadItem, downloadState, isDownloaded, offlineId, offlineSupported, onOffline, removeDownload} from '../offline.js';

// Barre de progression (reprise) pour un film ou un épisode
function progressBar(key) {
    const p = progressOf(key);
    if (!p || !p.duration) return '';
    const pct = Math.min(100, Math.max(2, (p.position / p.duration) * 100));
    return html`<span class="progress progress-mini"><span style="width:${pct.toFixed(1)}%"></span></span>`;
}

// ── Téléchargement hors-ligne ───────────────────────────────────────────────
// Met à jour l'apparence d'un bouton de téléchargement selon l'état courant.
function paintDownloadButton(btn, meta) {
    const id = offlineId(meta.sourceId, meta.key);
    const st = downloadState(id);
    const compact = btn.classList.contains('dl-compact');
    btn.dataset.state = st.status;
    btn.classList.toggle('dl-done', st.status === 'done');
    if (st.status === 'queued') {
        btn.innerHTML = compact ? icon('clock') : `${icon('clock')} En attente`;
        btn.title = 'En file d\'attente — toucher pour annuler';
    } else if (st.status === 'downloading') {
        const pct = st.total ? Math.round(st.ratio * 100) : 0;
        btn.innerHTML = compact ? `<span class="spinner spinner-sm"></span>` : `<span class="spinner spinner-sm"></span> ${pct}%`;
        btn.title = `Téléchargement… ${pct}% (toucher pour annuler)`;
    } else if (st.status === 'done') {
        btn.innerHTML = compact ? icon('check') : `${icon('check')} Hors-ligne`;
        btn.title = 'Disponible hors-ligne — toucher pour supprimer';
    } else {
        btn.innerHTML = compact ? icon('download') : `${icon('download')} Télécharger`;
        btn.title = 'Télécharger pour regarder hors-ligne';
    }
}

// Branche un bouton de téléchargement ; renvoie une fonction de nettoyage.
function wireDownloadButton(btn, meta) {
    const id = offlineId(meta.sourceId, meta.key);
    paintDownloadButton(btn, meta);
    btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const st = downloadState(id);
        if (st.status === 'downloading' || st.status === 'queued') {
            cancelDownload(id);
            return;
        }
        if (st.status === 'done') {
            if (await confirmDialog('Supprimer ce téléchargement de cet appareil ?', {confirmLabel: 'Supprimer', danger: true})) {
                await removeDownload(id);
            }
            return;
        }
        try {
            const rec = await downloadItem(meta);
            if (rec) toast('Disponible hors-ligne ✓', {type: 'ok'});
        } catch (err) {
            toast(err.message || 'Échec du téléchargement', {type: 'error'});
        }
    });
    return onOffline(() => {
        if (btn.isConnected) paintDownloadButton(btn, meta);
    });
}

// Épisodes déjà affichés : la fiche se rouvre instantanément (le serveur garde aussi un cache)
const EPISODES_TTL_MS = 10 * 60 * 1000;
const episodesCache = new Map();

function loadEpisodes(sourceId, key) {
    const cacheKey = `${sourceId}|${key}`;
    const cached = episodesCache.get(cacheKey);
    if (cached && Date.now() - cached.at < EPISODES_TTL_MS) return cached.promise;
    const promise = api.episodes(sourceId, key).then((res) => res.episodes);
    episodesCache.set(cacheKey, {promise, at: Date.now()});
    promise.catch(() => episodesCache.delete(cacheKey));
    if (episodesCache.size > 100) episodesCache.delete(episodesCache.keys().next().value);
    return promise;
}

// Prépare les épisodes dès le survol / l'appui sur une affiche de série
export function prefetchEpisodes(key) {
    if (!state.source || !String(key).startsWith('series:')) return;
    loadEpisodes(state.source.id, key).catch(() => null);
}

// Survol (souris), focus (télécommande) ou appui : on lance la requête avant le clic
export function bindEpisodePrefetch(root) {
    let timer = null;
    const later = (e, delay) => {
        clearTimeout(timer);
        const card = e.target.closest?.('[data-open^="series:"]');
        if (card) timer = setTimeout(() => prefetchEpisodes(card.dataset.open), delay);
    };
    root.addEventListener('pointerover', (e) => later(e, 200));
    root.addEventListener('focusin', (e) => later(e, 300));
    root.addEventListener('pointerout', () => clearTimeout(timer));
    root.addEventListener('pointerdown', (e) => {
        const card = e.target.closest?.('[data-open^="series:"]');
        if (card) prefetchEpisodes(card.dataset.open);
    });
}

export function posterCard(entry) {
    return html`<button class="card" data-open="${entry.key}">
        <div class="poster">
            ${entry.logo ? html`<img src="${imgUrl(entry.logo)}" alt="" loading="lazy" data-fallback="${initials(entry.name)}" class="poster-img">` : ''}
            <div class="initials">${entry.logo ? '' : entry.name}</div>
            ${isFavorite(entry.key) ? html`<span class="star">${icon('starFill')}</span>` : ''}
        </div>
        <span class="t">${entry.name}</span>
        <span class="s">${[entry.year, entry.category].filter(Boolean).join(' · ')}</span>
    </button>`;
}

/**
 * Fiche d'un film ou d'une série ; ctx.openTheater lance la lecture plein écran.
 */
export function openDetail(entry, ctx) {
    const isSeries = entry.key.startsWith('series:');
    let episodes = null;
    let season = null;
    let epDlOffs = [];
    const episodeName = (e) => `${entry.name} · ${e.season ? `S${e.season}` : ''}E${e.episode}`;

    const m = modal({
        title: isSeries ? 'Série' : 'Film',
        wide: true,
        body: html`<div class="detail">
            <div class="poster">
                ${entry.logo ? html`<img src="${imgUrl(entry.logo)}" alt="" data-fallback="${initials(entry.name)}">` : html`<div class="initials">${entry.name}</div>`}
            </div>
            <div style="min-width:0">
                <h2>${entry.name}</h2>
                <div class="meta">
                    ${entry.year ? html`<span class="badge">${entry.year}</span>` : ''}
                    ${entry.rating ? html`<span class="badge badge-warn">★ ${entry.rating}</span>` : ''}
                    ${entry.category ? html`<span class="badge">${entry.category}</span>` : ''}
                </div>
                ${entry.description ? html`<p>${entry.description}</p>` : ''}
                <div class="row">
                    ${isSeries ? '' : (resumeAt(entry.key)
                        ? html`<button class="btn btn-primary" data-play>${icon('play')} Reprendre à ${formatClock(resumeAt(entry.key) * 1000)}</button>
                               <button class="btn" data-play-start>${icon('rewind')} Depuis le début</button>`
                        : html`<button class="btn btn-primary" data-play>${icon('play')} Lire</button>`)}
                    <button class="btn" data-fav>${icon(isFavorite(entry.key) ? 'starFill' : 'star')} ${isFavorite(entry.key) ? 'Retirer des favoris' : 'Ajouter aux favoris'}</button>
                    ${!isSeries && offlineSupported() ? html`<button class="btn dl-btn" data-dl-film></button>` : ''}
                </div>
                ${isSeries ? html`<div data-episodes><div class="row" style="margin-top:18px"><div class="spinner spinner-sm"></div> Chargement des épisodes…</div></div>` : ''}
            </div>
        </div>`,
        onMount: (el, self) => {
            const offs = [];
            self.closed.then(() => {
                offs.forEach((fn) => fn());
                epDlOffs.forEach((fn) => fn());
            });
            const dlFilm = el.querySelector('[data-dl-film]');
            if (dlFilm) {
                offs.push(wireDownloadButton(dlFilm, {
                    sourceId: state.source.id, key: entry.key, name: entry.name, logo: entry.logo,
                }));
            }
            const playFilm = (fromStart) => {
                m.close();
                ctx.openTheater({
                    key: entry.key, title: entry.name, subtitle: entry.year || entry.category, logo: entry.logo,
                    ...(fromStart ? {resumeAt: 0} : {}),
                });
            };
            el.querySelector('[data-play]')?.addEventListener('click', () => playFilm(false));
            el.querySelector('[data-play-start]')?.addEventListener('click', () => playFilm(true));
            const favBtn = el.querySelector('[data-fav]');
            favBtn.addEventListener('click', async () => {
                await toggleFavorite(entry.key);
                const on = isFavorite(entry.key);
                favBtn.innerHTML = `${icon(on ? 'starFill' : 'star')} ${on ? 'Retirer des favoris' : 'Ajouter aux favoris'}`;
            });
            el.addEventListener('click', (e) => {
                const s = e.target.closest('[data-season]');
                if (s) {
                    season = s.dataset.season;
                    renderEpisodes(el);
                    return;
                }
                const ep = e.target.closest('[data-episode]');
                if (ep) {
                    // Liste de la saison affichée → enchaînement automatique des épisodes
                    const seasonList = episodes.filter((x) => String(x.season ?? '') === season);
                    const idx = Math.max(0, seasonList.findIndex((x) => x.key === ep.dataset.episode));
                    const toTarget = (e2) => ({
                        key: e2.key,
                        title: entry.name,
                        subtitle: `${e2.season ? `Saison ${e2.season} · ` : ''}Épisode ${e2.episode}${e2.title && !/^Épisode \d+$/.test(e2.title) ? ` · ${e2.title}` : ''}`,
                        logo: e2.logo || entry.logo,
                    });
                    m.close();
                    ctx.openTheater({
                        ...toTarget(seasonList[idx]),
                        series: entry.name,
                        playlist: {items: seasonList.map(toTarget), index: idx},
                    });
                }
            });
        },
    });

    function renderEpisodes(el) {
        const box = el.querySelector('[data-episodes]');
        if (!episodes.length) {
            render(box, html`<p style="margin-top:18px">Aucun épisode disponible.</p>`);
            return;
        }
        const seasons = [...new Set(episodes.map((e) => String(e.season ?? '')))];
        if (season === null || !seasons.includes(season)) season = seasons[0];
        const list = episodes.filter((e) => String(e.season ?? '') === season);
        const canDownload = offlineSupported();
        render(box, html`
            ${seasons.length > 1 || seasons[0] ? html`<div class="seasons segmented">${seasons.map((s) => html`
                <button data-season="${s}" class="${s === season ? 'active' : ''}">${s ? `Saison ${s}` : 'Épisodes'}</button>`)}</div>` : ''}
            ${canDownload && list.length > 1 ? html`<div class="row" style="margin-top:12px">
                <button class="btn dl-btn dl-season" data-dl-season></button>
            </div>` : ''}
            <div class="episodes" style="margin-top:12px">${list.map((e) => html`
                <div class="episode-row">
                    <button class="episode" data-episode="${e.key}">
                        <span class="n">E${e.episode}</span>
                        <span class="t">${e.title}${progressBar(e.key)}</span>
                        ${icon('play')}
                    </button>
                    ${canDownload ? html`<button class="icon-btn dl-btn dl-compact" data-dl-ep="${e.key}"></button>` : ''}
                </div>`)}</div>`);

        // (Re)branche les boutons de téléchargement des épisodes
        epDlOffs.forEach((fn) => fn());
        epDlOffs = [];
        if (canDownload) {
            for (const e of list) {
                const btn = box.querySelector(`[data-dl-ep="${CSS.escape(e.key)}"]`);
                if (btn) {
                    epDlOffs.push(wireDownloadButton(btn, {
                        sourceId: state.source.id, key: e.key, name: episodeName(e),
                        logo: e.logo || entry.logo, series: entry.name,
                    }));
                }
            }
            const seasonBtn = box.querySelector('[data-dl-season]');
            if (seasonBtn) epDlOffs.push(wireSeasonButton(seasonBtn, list));
        }
    }

    // Bouton « Télécharger la saison » : enfile tous les épisodes manquants.
    function wireSeasonButton(btn, list) {
        const metas = list.map((e) => ({
            sourceId: state.source.id, key: e.key, name: episodeName(e),
            logo: e.logo || entry.logo, series: entry.name,
        }));
        const paint = () => {
            if (!btn.isConnected) return;
            const done = metas.filter((mt) => downloadState(offlineId(mt.sourceId, mt.key)).status === 'done').length;
            const busy = metas.some((mt) => ['downloading', 'queued'].includes(downloadState(offlineId(mt.sourceId, mt.key)).status));
            if (done === metas.length) {
                btn.innerHTML = `${icon('check')} Saison hors-ligne`;
                btn.disabled = true;
            } else {
                btn.disabled = false;
                btn.innerHTML = busy
                    ? `${icon('layers')} Saison en cours… (${done}/${metas.length})`
                    : `${icon('layers')} Télécharger la saison (${done}/${metas.length})`;
            }
        };
        paint();
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            let added = 0;
            for (const mt of metas) {
                const st = downloadState(offlineId(mt.sourceId, mt.key)).status;
                if (st === 'none') {
                    downloadItem(mt).then((rec) => {
                        if (rec) toast(`${mt.name} ✓`, {type: 'ok'});
                    }).catch((err) => toast(err.message || 'Échec', {type: 'error'}));
                    added++;
                }
            }
            if (added) toast(`${added} épisode(s) en file d'attente`, {type: 'ok'});
        });
        return onOffline(paint);
    }

    if (isSeries) {
        loadEpisodes(state.source.id, entry.key)
            .then((list) => {
                episodes = list;
                if (m.el.isConnected) renderEpisodes(m.el);
            })
            .catch((err) => {
                const box = m.el.querySelector('[data-episodes]');
                if (box) render(box, html`<p class="error-text" style="margin-top:18px">${err.message}</p>`);
            });
    }
    return m.closed;
}

/**
 * Vue « Films » (kind = 'vod') ou « Séries » (kind = 'series').
 */
export function renderCatalog(root, ctx, kind) {
    const all = (kind === 'vod' ? state.library?.vod : state.library?.series) || [];
    const categories = [...new Set(all.map((e) => e.category))];
    let category = '';
    let query = '';
    let list = null;

    render(root, html`
        <div class="toolbar">
            <label class="search">${icon('search')}<input class="input" type="search" placeholder="${kind === 'vod' ? 'Rechercher un film' : 'Rechercher une série'}" data-search autocomplete="off"></label>
            <select class="input" data-category aria-label="Catégorie">
                <option value="">Toutes les catégories</option>
                ${categories.map((c) => html`<option value="${c}">${c}</option>`)}
            </select>
            <span class="count" data-count></span>
        </div>
        <div class="grid" data-grid></div>`);

    const grid = $('[data-grid]', root);

    function refresh() {
        list?.disconnect();
        const q = normalize(query);
        const items = all.filter((e) => (!category || e.category === category) && (!q || normalize(e.name).includes(q)));
        $('[data-count]', root).textContent = `${items.length} ${kind === 'vod' ? 'film' : 'série'}${items.length > 1 ? 's' : ''}`;
        grid.innerHTML = '';
        if (!items.length) {
            render(grid, html`<div class="empty-state" style="grid-column:1/-1">${icon(kind === 'vod' ? 'film' : 'layers')}
                <p>${all.length ? 'Aucun résultat.' : `Aucun${kind === 'vod' ? ' film' : 'e série'} dans cette source.`}</p></div>`);
            return;
        }
        list = renderIncremental(grid, items, posterCard, {chunk: 60, root: ctx.scroller});
    }

    $('[data-search]', root).addEventListener('input', (e) => {
        query = e.target.value.trim();
        refresh();
    });
    $('[data-category]', root).addEventListener('change', (e) => {
        category = e.target.value;
        refresh();
    });
    if (kind === 'series') bindEpisodePrefetch(grid);
    grid.addEventListener('click', (e) => {
        const card = e.target.closest('[data-open]');
        if (!card) return;
        const entry = all.find((x) => x.key === card.dataset.open);
        if (entry) openDetail(entry, ctx);
    });

    const unsubscribe = subscribe((type) => {
        if (type === 'favorites') {
            grid.querySelectorAll('[data-open]').forEach((card) => {
                const star = card.querySelector('.star');
                const on = isFavorite(card.dataset.open);
                if (on && !star) card.querySelector('.poster').insertAdjacentHTML('beforeend', `<span class="star">${icon('starFill')}</span>`);
                if (!on && star) star.remove();
            });
        }
    });

    refresh();
    ctx.setKeys((e) => {
        if (e.key === '/') {
            e.preventDefault();
            $('[data-search]', root).focus();
            return true;
        }
        return false;
    });
    return () => {
        list?.disconnect();
        unsubscribe();
    };
}
