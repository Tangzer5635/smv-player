import {$, html, logoImg, normalize, render} from '../dom.js';
import {icon} from '../icons.js';
import {isFavorite, item, state, subscribe} from '../store.js';
import {openDetail, posterCard} from './catalog.js';

const PER_SECTION = 120; // plafond par section (films / séries / chaînes)

const SORTS = {
    default: {label: 'Pertinence', fn: null},
    az: {label: 'A → Z', fn: (a, b) => a.name.localeCompare(b.name, 'fr', {sensitivity: 'base'})},
    note: {label: 'Mieux notés', fn: (a, b) => (parseFloat(b.rating) || 0) - (parseFloat(a.rating) || 0)},
};

function channelRow(ch) {
    return html`<div class="channel" data-live="${ch.key}" role="button" tabindex="0">
        ${logoImg(ch.logo, ch.name)}
        <span class="info"><span class="name">${ch.name}</span><span class="sub">${ch.group || ''}</span></span>
        ${icon(isFavorite(ch.key) ? 'starFill' : 'play')}
    </div>`;
}

function sortList(list, sort) {
    const fn = SORTS[sort]?.fn;
    return fn ? [...list].sort(fn) : list;
}

/**
 * Recherche globale : chaînes, films et séries de la source active en une fois.
 */
export function renderSearch(root, ctx) {
    const lib = state.library;
    const live = lib?.live || [];
    const vod = lib?.vod || [];
    const series = lib?.series || [];
    let query = '';
    let sort = 'default';
    let timer = null;

    render(root, html`
        <div class="toolbar">
            <label class="search">${icon('search')}<input class="input" type="search" placeholder="Chaîne, film ou série…" data-search autocomplete="off"></label>
            <select class="input" data-sort aria-label="Trier">
                ${Object.entries(SORTS).map(([id, s]) => html`<option value="${id}">${s.label}</option>`)}
            </select>
            <span class="count" data-count></span>
        </div>
        <div data-results></div>`);

    const results = $('[data-results]', root);
    const sortSel = $('[data-sort]', root);

    function section(title, iconName, list, body) {
        if (!list.length) return '';
        const shown = list.slice(0, PER_SECTION);
        const more = list.length - shown.length;
        return html`<h2 class="section-title">${icon(iconName)} ${title} <span class="badge">${list.length}</span></h2>
            ${body(shown)}
            ${more > 0 ? html`<p class="more-hint">+ ${more} autre${more > 1 ? 's' : ''} — précisez votre recherche</p>` : ''}`;
    }

    function refresh() {
        const q = normalize(query);
        if (!q) {
            render(results, html`<div class="empty-state" style="min-height:50%">${icon('search')}
                <h2>Rechercher</h2>
                <p>Tapez pour trouver une chaîne, un film ou une série dans toute la source.</p></div>`);
            $('[data-count]', root).textContent = '';
            return;
        }
        const match = (e) => normalize(e.name).includes(q);
        const liveHits = sortList(live.filter((c) => match(c) || String(c.number) === query), sort);
        const vodHits = sortList(vod.filter(match), sort);
        const serieHits = sortList(series.filter(match), sort);
        const total = liveHits.length + vodHits.length + serieHits.length;
        $('[data-count]', root).textContent = `${total} résultat${total > 1 ? 's' : ''}`;

        if (!total) {
            render(results, html`<div class="empty-state" style="min-height:50%">${icon('search')}
                <h2>Aucun résultat</h2><p>pour « ${query} »</p></div>`);
            return;
        }
        render(results, html`<div class="view-pad">
            ${section('Films', 'film', vodHits, (l) => html`<div class="grid compact">${l.map(posterCard)}</div>`)}
            ${section('Séries', 'layers', serieHits, (l) => html`<div class="grid compact">${l.map(posterCard)}</div>`)}
            ${section('Chaînes', 'tv', liveHits, (l) => html`<div class="rows">${l.map(channelRow)}</div>`)}
        </div>`);
    }

    $('[data-search]', root).addEventListener('input', (e) => {
        query = e.target.value.trim();
        clearTimeout(timer);
        timer = setTimeout(refresh, 110);
    });
    sortSel.addEventListener('change', (e) => {
        sort = e.target.value;
        refresh();
    });

    results.addEventListener('click', (e) => {
        const liveRow = e.target.closest('[data-live]');
        if (liveRow) {
            ctx.navigate('direct', {play: liveRow.dataset.live});
            return;
        }
        const card = e.target.closest('[data-open]');
        if (card) {
            const entry = item(card.dataset.open);
            if (entry) openDetail(entry, ctx);
        }
    });

    const unsubscribe = subscribe((type) => {
        if (type === 'favorites') refresh();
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
    setTimeout(() => $('[data-search]', root)?.focus(), 0);
    return () => {
        clearTimeout(timer);
        unsubscribe();
    };
}
