import {html, imgUrl, initials, logoImg, render, timeAgo} from '../dom.js';
import {icon} from '../icons.js';
import {isFavorite, item, state, subscribe} from '../store.js';
import {bindEpisodePrefetch, openDetail, posterCard} from './catalog.js';

function channelRow(ch, extra = '') {
    return html`<div class="channel" data-live="${ch.key}" role="button" tabindex="0">
        ${logoImg(ch.logo, ch.name)}
        <span class="info"><span class="name">${ch.name}</span><span class="sub">${extra || ch.group}</span></span>
        ${icon('play')}
    </div>`;
}

// Temps restant d'une vidéo en cours (ex. « 42 min restantes »)
function remainingLabel(entry) {
    const left = Math.max(0, (entry.duration || 0) - (entry.position || 0));
    if (!left) return 'En cours';
    const min = Math.round(left / 60);
    if (min < 1) return 'Bientôt terminé';
    if (min < 60) return `${min} min restantes`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `${h} h ${m} min restantes` : `${h} h restantes`;
}

// Carte « Continuer à regarder » : affiche + barre de progression + reprise
function resumeCard(entry) {
    const pct = entry.duration ? Math.min(100, Math.max(3, (entry.position / entry.duration) * 100)) : 0;
    const sub = entry.series && entry.series !== entry.name ? entry.series : remainingLabel(entry);
    return html`<button class="card resume-card" data-resume="${entry.key}">
        <div class="poster">
            ${entry.logo ? html`<img src="${imgUrl(entry.logo)}" alt="" loading="lazy" data-fallback="${initials(entry.name)}" class="poster-img">` : ''}
            <div class="initials">${entry.logo ? '' : entry.name}</div>
            <span class="resume-play">${icon('play')}</span>
            <span class="progress progress-rail"><span style="width:${pct.toFixed(1)}%"></span></span>
        </div>
        <span class="t">${entry.name}</span>
        <span class="s">${sub}</span>
    </button>`;
}

/**
 * Favoris et historique de la source active.
 */
export function renderFavorites(root, ctx) {
    function draw() {
        const lib = state.library;
        const favs = [...state.favorites].map(item).filter(Boolean);
        const channels = favs.filter((e) => e.key.startsWith('live:'));
        const movies = favs.filter((e) => e.key.startsWith('vod:'));
        const series = favs.filter((e) => e.key.startsWith('series:'));
        const recent = state.history.map((h) => ({entry: item(h.key), at: h.at})).filter((r) => r.entry).slice(0, 15);
        const resume = (state.resume || []).filter((e) => e && e.key);

        if (!lib) return;
        if (!favs.length && !recent.length && !resume.length) {
            render(root, html`<div class="empty-state" style="min-height:60%">${icon('star')}
                <h2>Pas encore de favoris</h2>
                <p>Touchez l'étoile d'une chaîne, d'un film ou d'une série pour la retrouver ici.</p></div>`);
            return;
        }
        render(root, html`<div class="view-pad">
            ${resume.length ? html`<h2 class="section-title">${icon('play')} Continuer à regarder</h2>
                <div class="grid compact">${resume.map(resumeCard)}</div>` : ''}
            ${channels.length ? html`<h2 class="section-title">${icon('tv')} Chaînes <span class="badge">${channels.length}</span></h2>
                <div class="rows">${channels.map((ch) => channelRow(ch))}</div>` : ''}
            ${movies.length ? html`<h2 class="section-title">${icon('film')} Films <span class="badge">${movies.length}</span></h2>
                <div class="grid compact">${movies.map(posterCard)}</div>` : ''}
            ${series.length ? html`<h2 class="section-title">${icon('layers')} Séries <span class="badge">${series.length}</span></h2>
                <div class="grid compact">${series.map(posterCard)}</div>` : ''}
            ${recent.length ? html`<h2 class="section-title">${icon('clock')} Récemment regardé</h2>
                <div class="rows">${recent.map(({entry, at}) => (entry.key.startsWith('live:')
                    ? channelRow(entry, `${entry.group} · ${timeAgo(at)}`)
                    : html`<div class="channel" data-open="${entry.key}" role="button" tabindex="0">
                        ${logoImg(entry.logo, entry.name)}
                        <span class="info"><span class="name">${entry.name}</span><span class="sub">Film · ${timeAgo(at)}</span></span>
                        ${icon(isFavorite(entry.key) ? 'starFill' : 'play')}
                    </div>`))}</div>` : ''}
        </div>`);
    }

    bindEpisodePrefetch(root);
    root.addEventListener('click', (e) => {
        const resume = e.target.closest('[data-resume]');
        if (resume) {
            const entry = (state.resume || []).find((r) => r.key === resume.dataset.resume);
            if (entry) ctx.openTheater({key: entry.key, title: entry.name, logo: entry.logo, series: entry.series});
            return;
        }
        const liveRow = e.target.closest('[data-live]');
        if (liveRow) {
            ctx.navigate('direct', {play: liveRow.dataset.live});
            return;
        }
        const open = e.target.closest('[data-open]');
        if (open) {
            const entry = item(open.dataset.open);
            if (entry) openDetail(entry, ctx);
        }
    });

    const unsubscribe = subscribe((type) => {
        if (type === 'favorites' || type === 'history' || type === 'resume') draw();
    });
    draw();
    return unsubscribe;
}
