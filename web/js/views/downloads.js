import {$, confirmDialog, formatBytes, html, imgUrl, initials, render, toast} from '../dom.js';
import {icon} from '../icons.js';
import {
    activeDownloads, cancelAllDownloads, cancelDownload, listDownloads, offlineSupported,
    onOffline, queuedDownloads, removeDownload, storageInfo,
} from '../offline.js';

function card(rec) {
    const sub = [rec.series && rec.series !== rec.name ? rec.series : '', formatBytes(rec.size || 0)].filter(Boolean).join(' · ');
    const warn = rec.playsEverywhere === false
        ? html`<span class="dl-warn" title="Format non garanti sur iPhone">${icon('alert')}</span>` : '';
    return html`<div class="dl-item" data-id="${rec.id}">
        <button class="dl-play" data-play="${rec.id}">
            <span class="dl-thumb">
                ${rec.logo ? html`<img src="${imgUrl(rec.logo)}" alt="" loading="lazy" data-fallback="${initials(rec.name)}">` : html`<span class="initials">${rec.name}</span>`}
                <span class="dl-go">${icon('play')}</span>
            </span>
            <span class="dl-info"><span class="dl-name">${rec.name} ${warn}</span><span class="dl-sub">${sub}</span></span>
        </button>
        <button class="icon-btn" data-remove="${rec.id}" aria-label="Supprimer">${icon('trash')}</button>
    </div>`;
}

function activeRow(dl) {
    const pct = dl.total ? Math.round((dl.received / dl.total) * 100) : 0;
    const label = dl.total
        ? `${formatBytes(dl.received)} / ${formatBytes(dl.total)} · ${pct}%`
        : `${formatBytes(dl.received)} téléchargés…`;
    const name = dl.meta?.name || 'Téléchargement…';
    return html`<div class="dl-item downloading" data-id="${dl.id}">
        <span class="dl-thumb"><span class="spinner spinner-sm"></span></span>
        <span class="dl-info"><span class="dl-name">${name}</span>
            <span class="dl-sub">${label}</span>
            <span class="progress"><span style="width:${Math.max(3, pct)}%"></span></span></span>
        <button class="icon-btn" data-cancel="${dl.id}" aria-label="Annuler">${icon('trash')}</button>
    </div>`;
}

function queuedRow(q) {
    const name = q.meta?.name || 'En attente…';
    return html`<div class="dl-item queued" data-id="${q.id}">
        <span class="dl-thumb">${icon('clock')}</span>
        <span class="dl-info"><span class="dl-name">${name}</span>
            <span class="dl-sub">En file d'attente</span></span>
        <button class="icon-btn" data-cancel="${q.id}" aria-label="Retirer de la file">${icon('trash')}</button>
    </div>`;
}

/**
 * Vue « Téléchargements » : films et épisodes disponibles hors-ligne.
 * Accessible même sans connexion.
 */
export function renderDownloads(root, ctx) {
    if (!offlineSupported()) {
        render(root, html`<div class="view-pad"><div class="empty-state" style="min-height:50%">${icon('download')}
            <h2>Hors-ligne indisponible</h2><p>Ce navigateur ne permet pas d'enregistrer des vidéos.</p></div></div>`);
        return () => {};
    }

    async function draw() {
        const records = await listDownloads();
        const downloading = activeDownloads();
        const pending = queuedDownloads();
        const info = await storageInfo();
        const used = records.reduce((n, r) => n + (r.size || 0), 0);
        const storageLine = info
            ? `${formatBytes(info.usage)} utilisés sur cet appareil${info.quota ? ` · ~${formatBytes(info.quota)} disponibles` : ''}`
            : `${formatBytes(used)} enregistrés`;

        if (!records.length && !downloading.length && !pending.length) {
            render(root, html`<div class="view-pad"><div class="empty-state" style="min-height:55%">${icon('download')}
                <h2>Aucun téléchargement</h2>
                <p>Ouvre un film ou un épisode et touche « Télécharger » pour le regarder hors-ligne.</p></div></div>`);
            return;
        }
        const busy = downloading.length + pending.length;
        render(root, html`<div class="view-pad">
            <h2 class="section-title">${icon('download')} Hors-ligne <span class="badge">${records.length}</span></h2>
            <p class="hint">${storageLine}</p>
            ${busy ? html`<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:8px">
                <span class="hint">${busy} en cours ou en attente</span>
                <button class="btn btn-sm" data-cancel-all>${icon('trash')} Tout annuler</button>
            </div>` : ''}
            ${downloading.length ? html`<div class="dl-list">${downloading.map(activeRow)}</div>` : ''}
            ${pending.length ? html`<div class="dl-list">${pending.map(queuedRow)}</div>` : ''}
            ${records.length ? html`<div class="dl-list">${records.map(card)}</div>` : ''}
        </div>`);
    }

    root.addEventListener('click', async (e) => {
        const playBtn = e.target.closest('[data-play]');
        if (playBtn) {
            const records = await listDownloads();
            const rec = records.find((r) => r.id === playBtn.dataset.play);
            if (rec) {
                ctx.openTheater({
                    sourceId: rec.sourceId, key: rec.key, title: rec.name,
                    subtitle: rec.series && rec.series !== rec.name ? rec.series : '',
                    logo: rec.logo, series: rec.series,
                });
            }
            return;
        }
        const cancelBtn = e.target.closest('[data-cancel]');
        if (cancelBtn) {
            cancelDownload(cancelBtn.dataset.cancel);
            return;
        }
        if (e.target.closest('[data-cancel-all]')) {
            cancelAllDownloads();
            toast('Téléchargements annulés');
            return;
        }
        const rmBtn = e.target.closest('[data-remove]');
        if (rmBtn) {
            const ok = await confirmDialog('Supprimer ce téléchargement de cet appareil ?', {confirmLabel: 'Supprimer', danger: true});
            if (ok) {
                await removeDownload(rmBtn.dataset.remove);
                toast('Téléchargement supprimé');
            }
        }
    });

    const off = onOffline(() => draw());
    draw();
    return off;
}
