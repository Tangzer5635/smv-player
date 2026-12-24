import {api} from '../api.js';
import {$, confirmDialog, esc, formatClock, html, logoImg, modal, normalize, render, renderIncremental, toast} from '../dom.js';
import {icon} from '../icons.js';
import {isFavorite, item, noteHistory, prefs, savePrefs, state, subscribe, toggleFavorite} from '../store.js';
import {hasReminder, onReminders, reminderId, toggleReminder} from '../reminders.js';
import {openMosaic} from '../mosaic.js';

const ALL = '__all';
const FAV = '__fav';
const RECENT = '__recent';

function groupsOf(live) {
    const counts = new Map();
    for (const ch of live) counts.set(ch.group, (counts.get(ch.group) || 0) + 1);
    return [...counts.entries()].map(([name, count]) => ({id: name, name, count}));
}

function channelRow(ch, playingKey) {
    const fav = isFavorite(ch.key);
    return html`<div class="channel${ch.key === playingKey ? ' playing' : ''}" data-key="${ch.key}" role="button" tabindex="0">
        <span class="num">${ch.number || ''}</span>
        ${logoImg(ch.logo, ch.name)}
        <span class="info"><span class="name">${ch.name}</span><span class="sub">${ch.group}</span><span class="ch-now" data-now></span></span>
        <button class="icon-btn fav${fav ? ' active' : ''}" data-fav="${ch.key}" aria-label="Favori">${icon(fav ? 'starFill' : 'star')}</button>
    </div>`;
}

/**
 * Vue « Direct ». ctx.player : lecteur partagé ; ctx.pending : chaîne à lancer.
 */
export function renderLive(root, ctx) {
    const {player} = ctx;
    const live = state.library?.live || [];
    const groups = groupsOf(live);
    let group = [ALL, FAV, RECENT].includes(prefs.liveGroup) || groups.some((g) => g.id === prefs.liveGroup) ? prefs.liveGroup : ALL;
    let query = '';
    let filtered = [];
    let list = null;
    let epgTimer = null;
    const epgNowCache = new Map(); // key → {title,start,stop} | null
    const epgPending = new Set();
    let nowScrollTimer = null;
    let nowRefreshTimer = null;
    let mosaicClose = null;

    render(root, html`
        <div class="live idle">
            <aside class="live-cats" data-cats></aside>
            <section class="live-list" data-list>
                <div class="live-list-head">
                    <div class="chips" data-chips></div>
                    <label class="search">${icon('search')}<input class="input" type="search" placeholder="Rechercher une chaîne" data-search autocomplete="off"></label>
                    <button class="icon-btn mosaic-btn" data-mosaic aria-label="Mosaïque multi-chaînes" title="Mosaïque multi-chaînes">${icon('grid')}</button>
                </div>
                <div data-rows></div>
            </section>
            <section class="live-stage">
                <div data-slot></div>
                <div class="stage-info" data-info></div>
            </section>
        </div>`);

    const layout = $('.live', root);
    const rows = $('[data-rows]', root);
    const listEl = $('[data-list]', root);
    player.mount($('[data-slot]', root));
    player.el.classList.remove('show-ui');

    const special = () => [
        {id: ALL, name: 'Toutes les chaînes', count: live.length},
        {id: FAV, name: 'Favoris', count: live.filter((c) => isFavorite(c.key)).length},
        {id: RECENT, name: 'Récentes', count: state.history.filter((h) => h.key.startsWith('live:')).length},
    ];

    function renderGroups() {
        const all = special();
        render($('[data-cats]', root), html`
            ${all.map((g) => html`<button class="cat${g.id === group ? ' active' : ''}" data-group="${g.id}"><span>${g.name}</span><span class="count">${g.count}</span></button>`)}
            <div class="cat-title">Catégories</div>
            ${groups.map((g) => html`<button class="cat${g.id === group ? ' active' : ''}" data-group="${g.id}"><span>${g.name}</span><span class="count">${g.count}</span></button>`)}`);
        render($('[data-chips]', root), html`${[...all, ...groups].map((g) => html`
            <button class="chip${g.id === group ? ' active' : ''}" data-group="${g.id}">${g.id === ALL ? 'Toutes' : g.name}</button>`)}`);
    }

    function computeList() {
        let base;
        if (group === FAV) base = live.filter((c) => isFavorite(c.key));
        else if (group === RECENT) base = state.history.map((h) => item(h.key)).filter((c) => c?.key.startsWith('live:'));
        else if (group === ALL) base = live;
        else base = live.filter((c) => c.group === group);
        if (query) {
            const q = normalize(query);
            base = base.filter((c) => normalize(c.name).includes(q) || String(c.number) === query);
        }
        return base;
    }

    function renderRows({keepScroll = false} = {}) {
        const scroll = listEl.scrollTop;
        list?.disconnect();
        filtered = computeList();
        rows.innerHTML = '';
        if (!filtered.length) {
            render(rows, html`<div class="empty-state">${icon(group === FAV ? 'star' : 'search')}
                <p>${group === FAV ? 'Aucune chaîne favorite : touchez l\'étoile d\'une chaîne.' : 'Aucune chaîne trouvée.'}</p></div>`);
            return;
        }
        const playingKey = player.current?.live ? player.current.key : null;
        list = renderIncremental(rows, filtered, (ch) => channelRow(ch, playingKey), {root: window.matchMedia('(max-width: 900px)').matches ? null : listEl});
        const idx = filtered.findIndex((c) => c.key === playingKey);
        if (idx >= 0) list.ensure(idx);
        if (keepScroll) listEl.scrollTop = scroll;
        scheduleNow();
    }

    function markPlaying() {
        const key = player.current?.live ? player.current.key : null;
        rows.querySelectorAll('.channel.playing').forEach((el) => el.classList.remove('playing'));
        if (key) rows.querySelector(`[data-key="${CSS.escape(key)}"]`)?.classList.add('playing');
    }

    async function loadEpg(ch) {
        clearInterval(epgTimer);
        const box = $('[data-epg]', root);
        if (!box || state.source?.type !== 'stalker') return;
        const show = (programmes) => {
            const now = Date.now();
            const current = programmes.find((p) => p.start <= now && p.stop > now);
            const next = programmes.find((p) => p.start >= (current?.stop || now));
            if (!current && !next) {
                box.hidden = true;
                return;
            }
            box.hidden = false;
            const pct = current ? Math.min(100, ((now - current.start) / (current.stop - current.start)) * 100) : 0;
            render(box, html`
                ${current ? html`<div class="epg-now"><div class="label">En ce moment</div>
                    <div class="title">${current.title}</div>
                    <div class="time">${formatClock(current.start)} – ${formatClock(current.stop)}</div>
                    <div class="progress"><div style="width:${pct.toFixed(1)}%"></div></div>
                    ${current.description ? html`<div class="desc">${current.description}</div>` : ''}</div>` : ''}
                ${next ? html`<div class="epg-next"><div class="label">Ensuite · ${formatClock(next.start)}</div><div class="title">${next.title}</div></div>` : ''}`);
        };
        try {
            const {programmes} = await api.epg(state.source.id, ch.key);
            if (player.current?.key !== ch.key) return;
            show(programmes);
            epgTimer = setInterval(() => show(programmes), 30000);
        } catch (_) {
            box.hidden = true;
        }
    }

    // ── « En ce moment » par chaîne (lignes de la liste) ─────────────────────
    function fillNow(el) {
        const slot = el.querySelector('[data-now]');
        if (!slot) return;
        const cur = epgNowCache.get(el.dataset.key);
        if (!cur) {
            slot.textContent = '';
            el.classList.remove('has-now');
            return;
        }
        const now = Date.now();
        const pct = cur.stop > cur.start ? Math.min(100, Math.max(0, ((now - cur.start) / (cur.stop - cur.start)) * 100)) : 0;
        slot.innerHTML = `<span class="now-bar"><span style="width:${pct.toFixed(0)}%"></span></span><span class="now-t">${esc(cur.title)}</span>`;
        el.classList.add('has-now');
    }

    async function refreshVisibleEpg() {
        if (state.source?.type !== 'stalker') return;
        // Pendant qu'une chaîne en direct est active, le portail garde une
        // connexion ouverte pour le flux. La plupart des portails limitent le
        // nombre de connexions simultanées par MAC : lancer des requêtes EPG
        // en parallèle fait tomber le flux (« mise en mémoire tampon »). On ne
        // sollicite donc « en ce moment » que lorsque rien n'est diffusé ; les
        // lignes déjà en cache restent affichées.
        if (player.current?.live) return;
        const all = [...rows.querySelectorAll('.channel[data-key]')];
        const need = [];
        for (const el of all) {
            const r = el.getBoundingClientRect();
            const visible = r.bottom > -100 && r.top < (window.innerHeight || 800) + 200;
            if (!visible) continue;
            const key = el.dataset.key;
            if (epgNowCache.has(key)) fillNow(el);
            else if (!epgPending.has(key)) need.push(key);
        }
        if (!need.length) return;
        const batch = need.slice(0, 24);
        batch.forEach((k) => epgPending.add(k));
        try {
            const {now} = await api.epgNow(state.source.id, batch);
            for (const k of batch) epgNowCache.set(k, now[k] || null);
        } catch (_) {
            batch.forEach((k) => epgPending.delete(k));
            return;
        }
        batch.forEach((k) => epgPending.delete(k));
        for (const el of rows.querySelectorAll('.channel[data-key]')) {
            if (batch.includes(el.dataset.key)) fillNow(el);
        }
    }

    const scheduleNow = () => {
        clearTimeout(nowScrollTimer);
        nowScrollTimer = setTimeout(refreshVisibleEpg, 250);
    };

    // ── Guide détaillé d'une chaîne (grille du jour + rappels) ────────────────
    async function openGuide(ch) {
        if (!ch || state.source?.type !== 'stalker') return;
        const m = modal({
            title: `Guide · ${ch.name}`,
            wide: true,
            body: html`<div data-guide><div class="row" style="padding:10px"><div class="spinner spinner-sm"></div> Chargement du guide…</div></div>`,
        });
        let programmes = [];
        try {
            ({programmes} = await api.epg(state.source.id, ch.key));
        } catch (_) {
        }
        if (!m.el.isConnected) return;
        const draw = () => renderGuide(m.el.querySelector('[data-guide]'), ch, programmes);
        draw();
        const off = onReminders(() => {
            if (m.el.isConnected) draw();
        });
        m.closed.then(off);
        m.el.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-remind]');
            if (!btn) return;
            const start = Number(btn.dataset.remind);
            const prog = programmes.find((p) => p.start === start);
            if (!prog) return;
            const on = toggleReminder({
                id: reminderId(state.source.id, ch.key, start),
                sourceId: state.source.id, key: ch.key, channel: ch.name,
                title: prog.title, start, logo: ch.logo,
            });
            toast(on ? `Rappel activé · ${prog.title}` : 'Rappel retiré');
        });
    }

    function renderGuide(box, ch, programmes) {
        if (!programmes.length) {
            render(box, html`<div class="empty-state" style="min-height:140px">${icon('clock')}
                <p>Aucun programme disponible pour cette chaîne.</p></div>`);
            return;
        }
        const now = Date.now();
        render(box, html`<div class="guide-list">${programmes.map((p) => {
            const live = p.start <= now && p.stop > now;
            const past = p.stop <= now;
            const on = hasReminder(reminderId(state.source.id, ch.key, p.start));
            return html`<div class="guide-row${live ? ' live' : ''}${past ? ' past' : ''}">
                <div class="g-time">${formatClock(p.start)}<span class="g-to">${formatClock(p.stop)}</span></div>
                <div class="g-info"><div class="g-title">${p.title}</div>${p.description ? html`<div class="g-desc">${p.description}</div>` : ''}</div>
                ${live ? html`<span class="badge badge-live">● EN DIRECT</span>`
                    : past ? ''
                    : html`<button class="icon-btn g-remind${on ? ' on' : ''}" data-remind="${p.start}" title="${on ? 'Retirer le rappel' : 'Me rappeler'}">${icon('bell')}</button>`}
            </div>`;
        })}</div>`);
    }

    function renderInfo() {
        const ch = player.current?.live ? item(player.current.key) : null;
        layout.classList.toggle('idle', !ch);
        const info = $('[data-info]', root);
        if (!ch) {
            info.innerHTML = '';
            return;
        }
        const fav = isFavorite(ch.key);
        render(info, html`
            <div class="stage-head">
                ${logoImg(ch.logo, ch.name)}
                <div class="grow" style="min-width:0">
                    <h2>${ch.name}</h2>
                    <div class="sub">${ch.number ? `N° ${ch.number} · ` : ''}${ch.group}</div>
                </div>
                <button class="icon-btn rec-btn" data-record="${ch.key}" aria-label="Enregistrer cette chaîne" title="Enregistrer">${icon('record')}</button>
                <button class="icon-btn" data-guide-open="${ch.key}" aria-label="Guide des programmes" title="Guide">${icon('clock')}</button>
                <button class="icon-btn${fav ? ' active' : ''}" data-fav="${ch.key}" aria-label="Favori">${icon(fav ? 'starFill' : 'star')}</button>
            </div>
            <div class="epg" data-epg hidden></div>`);
        loadEpg(ch);
    }

    function play(ch) {
        if (!ch || !state.source) return;
        player.play({
            sourceId: state.source.id,
            key: ch.key,
            title: ch.name,
            subtitle: ch.group,
            logo: ch.logo,
            live: true,
        });
        noteHistory(ch.key);
        markPlaying();
        renderInfo();
    }

    function zap(direction) {
        if (!filtered.length) return;
        const idx = filtered.findIndex((c) => c.key === player.current?.key);
        const next = filtered[(idx + direction + filtered.length) % filtered.length];
        play(next);
        list?.ensure(filtered.indexOf(next));
        rows.querySelector(`[data-key="${CSS.escape(next.key)}"]`)?.scrollIntoView({block: 'nearest'});
    }

    player.on('prev', () => zap(-1));
    player.on('next', () => zap(1));
    player.on('close', null);

    async function toggleRecord(key, btn) {
        const ch = item(key);
        try {
            const res = await api.record(state.source.id, {key, title: ch?.name});
            if (res.already) {
                const ok = await confirmDialog(
                    `« ${ch?.name || 'Cette chaîne'} » est déjà en cours d'enregistrement. L'arrêter ?`,
                    {confirmLabel: 'Arrêter', danger: true});
                if (ok) {
                    await api.stopRecording(res.recording.id);
                    toast('Enregistrement arrêté');
                    btn?.classList.remove('active');
                }
                return;
            }
            btn?.classList.add('active');
            toast('Enregistrement démarré — à retrouver dans « Enregistrements »');
        } catch (err) {
            toast(err.data?.error || err.message || 'Enregistrement impossible', {type: 'error'});
        }
    }

    function openMosaicView() {
        if (!live.length) {
            toast('Aucune chaîne à afficher');
            return;
        }
        // Libère la lecture simple en cours : ses tuiles rouvriront les connexions.
        player.stop();
        mosaicClose = openMosaic({
            allChannels: live,
            defaultKeys: filtered.map((c) => c.key),
            sourceId: state.source.id,
            onPick: (key) => {
                const ch = item(key);
                if (ch) play(ch);
            },
            onClose: () => {
                mosaicClose = null;
            },
        });
    }

    root.addEventListener('click', (e) => {
        if (e.target.closest('[data-mosaic]')) {
            e.stopPropagation();
            openMosaicView();
            return;
        }
        const recBtn = e.target.closest('[data-record]');
        if (recBtn) {
            e.stopPropagation();
            toggleRecord(recBtn.dataset.record, recBtn);
            return;
        }
        const favBtn = e.target.closest('[data-fav]');
        if (favBtn) {
            e.stopPropagation();
            toggleFavorite(favBtn.dataset.fav);
            return;
        }
        const guideBtn = e.target.closest('[data-guide-open]');
        if (guideBtn) {
            e.stopPropagation();
            openGuide(item(guideBtn.dataset.guideOpen));
            return;
        }
        const groupBtn = e.target.closest('[data-group]');
        if (groupBtn) {
            group = groupBtn.dataset.group;
            savePrefs({liveGroup: group});
            renderGroups();
            renderRows();
            listEl.scrollTop = 0;
            groupBtn.scrollIntoView({block: 'nearest', inline: 'center'});
            return;
        }
        // Toucher la ligne « en ce moment » ouvre le guide plutôt que de lancer
        const nowSlot = e.target.closest('.ch-now');
        if (nowSlot && nowSlot.textContent) {
            const r = e.target.closest('.channel[data-key]');
            if (r) {
                e.stopPropagation();
                openGuide(item(r.dataset.key));
                return;
            }
        }
        const row = e.target.closest('.channel[data-key]');
        if (row) play(item(row.dataset.key));
    });
    listEl.addEventListener('scroll', scheduleNow, {passive: true});
    root.addEventListener('keydown', (e) => {
        const row = e.target.closest?.('.channel[data-key]');
        if (row && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            play(item(row.dataset.key));
        }
    });
    $('[data-search]', root).addEventListener('input', (e) => {
        query = e.target.value.trim();
        renderRows();
    });

    const unsubscribe = subscribe((type) => {
        if (type === 'favorites') {
            const favs = special()[1].count;
            root.querySelectorAll(`[data-group="${FAV}"] .count`).forEach((el) => {
                el.textContent = favs;
            });
            rows.querySelectorAll('[data-fav]').forEach((btn) => {
                const on = isFavorite(btn.dataset.fav);
                btn.classList.toggle('active', on);
                btn.innerHTML = icon(on ? 'starFill' : 'star');
            });
            const stageFav = $('[data-info] [data-fav]', root);
            if (stageFav) {
                const on = isFavorite(stageFav.dataset.fav);
                stageFav.classList.toggle('active', on);
                stageFav.innerHTML = icon(on ? 'starFill' : 'star');
            }
            if (group === FAV) renderRows({keepScroll: true});
        }
    });

    renderGroups();
    renderRows();
    // Rafraîchit « en ce moment » régulièrement : avance les barres et renouvelle
    // le cache (expiré côté serveur au bout de 3 min) pour suivre les changements
    // de programme.
    nowRefreshTimer = setInterval(() => {
        if (Date.now() % (5 * 60 * 1000) < 60 * 1000) {
            epgNowCache.clear();
            epgPending.clear();
        }
        for (const el of rows.querySelectorAll('.channel.has-now')) fillNow(el);
        refreshVisibleEpg();
    }, 60 * 1000);
    if (ctx.pending) {
        play(item(ctx.pending));
    } else if (player.current?.live && item(player.current.key)) {
        markPlaying();
        renderInfo();
    }

    // Raccourcis clavier propres au direct
    ctx.setKeys((e) => {
        if (e.key === 'ArrowUp' && player.current) {
            e.preventDefault();
            zap(-1);
            return true;
        }
        if (e.key === 'ArrowDown' && player.current) {
            e.preventDefault();
            zap(1);
            return true;
        }
        if (e.key === '/') {
            e.preventDefault();
            $('[data-search]', root).focus();
            return true;
        }
        return false;
    });

    return () => {
        clearInterval(epgTimer);
        clearInterval(nowRefreshTimer);
        clearTimeout(nowScrollTimer);
        mosaicClose?.();
        list?.disconnect();
        unsubscribe();
    };
}

export function emptyLibrary(root, {onAdd}) {
    const hasSources = state.sources.length > 0;
    render(root, html`<div class="empty-state" style="min-height:70%">
        ${icon('tv')}
        <h2>${hasSources ? 'Aucune source ouverte' : 'Bienvenue sur SMV Player'}</h2>
        <p>${hasSources
            ? 'Choisissez une source en haut à droite, ou ajoutez-en une nouvelle.'
            : 'Ajoutez votre portail Stalker (URL + MAC) ou votre liste M3U pour commencer.'}</p>
        <button class="btn btn-primary" data-add>${icon('plus')} Ajouter une source</button>
    </div>`);
    root.querySelector('[data-add]').addEventListener('click', onAdd);
    return () => {};
}
