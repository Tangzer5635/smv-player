import {api} from '../api.js';
import {$, formatClock, html, imgUrl, initials, modal, normalize, render, renderIncremental} from '../dom.js';
import {icon} from '../icons.js';
import {isFavorite, progressOf, resumeAt, state, subscribe, toggleFavorite} from '../store.js';

// Barre de progression (reprise) pour un film ou un épisode
function progressBar(key) {
    const p = progressOf(key);
    if (!p || !p.duration) return '';
    const pct = Math.min(100, Math.max(2, (p.position / p.duration) * 100));
    return html`<span class="progress progress-mini"><span style="width:${pct.toFixed(1)}%"></span></span>`;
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
                </div>
                ${isSeries ? html`<div data-episodes><div class="row" style="margin-top:18px"><div class="spinner spinner-sm"></div> Chargement des épisodes…</div></div>` : ''}
            </div>
        </div>`,
        onMount: (el) => {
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
        render(box, html`
            ${seasons.length > 1 || seasons[0] ? html`<div class="seasons segmented">${seasons.map((s) => html`
                <button data-season="${s}" class="${s === season ? 'active' : ''}">${s ? `Saison ${s}` : 'Épisodes'}</button>`)}</div>` : ''}
            <div class="episodes" style="margin-top:12px">${list.map((e) => html`
                <button class="episode" data-episode="${e.key}">
                    <span class="n">E${e.episode}</span>
                    <span class="t">${e.title}${progressBar(e.key)}</span>
                    ${icon('play')}
                </button>`)}</div>`);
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
