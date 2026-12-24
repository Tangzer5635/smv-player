import {$, confirmDialog, formatBytes, html, render, toast} from '../dom.js';
import {icon} from '../icons.js';
import {api} from '../api.js';

function fmtDuration(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

function fmtDate(ts) {
    try {
        return new Date(ts).toLocaleString('fr-FR', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'});
    } catch (_) {
        return '';
    }
}

function activeRow(r) {
    return html`<div class="dl-item recording" data-id="${r.id}">
        <span class="dl-thumb"><span class="rec-dot"></span></span>
        <span class="dl-info">
            <span class="dl-name">${r.title}</span>
            <span class="dl-sub">Enregistrement en cours · ${fmtDuration(r.durationMs)} · ${formatBytes(r.bytes || 0)}</span>
        </span>
        <button class="btn btn-sm btn-danger" data-stop="${r.id}">${icon('stop')} Arrêter</button>
    </div>`;
}

function doneRow(r) {
    const failed = r.status === 'error';
    const sub = failed
        ? (r.error || 'Échec de l\'enregistrement')
        : `${fmtDate(r.startedAt)} · ${fmtDuration(r.durationMs)} · ${formatBytes(r.bytes || 0)}${r.status === 'interrupted' ? ' · interrompu' : ''}`;
    return html`<div class="dl-item${failed ? ' failed' : ''}" data-id="${r.id}">
        ${r.playable ? html`<button class="dl-play" data-play="${r.id}">
            <span class="dl-thumb">${icon('tv')}<span class="dl-go">${icon('play')}</span></span>
            <span class="dl-info"><span class="dl-name">${r.title}</span><span class="dl-sub">${sub}</span></span>
        </button>` : html`<div class="dl-play" style="cursor:default">
            <span class="dl-thumb">${icon(failed ? 'alert' : 'tv')}</span>
            <span class="dl-info"><span class="dl-name">${r.title}</span><span class="dl-sub">${sub}</span></span>
        </div>`}
        ${r.playable ? html`<a class="icon-btn" href="${api.recordingDownloadUrl(r.id)}" download data-download="${r.id}" aria-label="Télécharger">${icon('download')}</a>` : ''}
        <button class="icon-btn" data-remove="${r.id}" aria-label="Supprimer">${icon('trash')}</button>
    </div>`;
}

/**
 * Vue « Enregistrements » : captures du direct (DVR) réalisées côté serveur.
 */
export function renderRecordings(root, ctx) {
    let timer = null;

    async function draw() {
        let list = [];
        try {
            list = (await api.recordings()).recordings || [];
        } catch (_) {
            render(root, html`<div class="view-pad"><div class="empty-state" style="min-height:50%">${icon('record')}
                <h2>Indisponible</h2><p>Impossible de charger les enregistrements.</p></div></div>`);
            return;
        }

        const active = list.filter((r) => r.status === 'recording');
        const rest = list.filter((r) => r.status !== 'recording');

        // Rafraîchissement auto tant qu'une capture tourne
        clearInterval(timer);
        if (active.length) timer = setInterval(draw, 3000);

        if (!list.length) {
            render(root, html`<div class="view-pad"><div class="empty-state" style="min-height:55%">${icon('record')}
                <h2>Aucun enregistrement</h2>
                <p>Ouvre une chaîne en direct et touche le bouton ${icon('record')} pour l'enregistrer. Tu la retrouveras ici.</p></div></div>`);
            return;
        }

        render(root, html`<div class="view-pad">
            <h2 class="section-title">${icon('record')} Enregistrements <span class="badge">${rest.length}</span></h2>
            ${active.length ? html`<div class="dl-list">${active.map(activeRow)}</div>` : ''}
            ${rest.length ? html`<div class="dl-list">${rest.map(doneRow)}</div>` : ''}
        </div>`);
    }

    let lastDownload = 0;
    root.addEventListener('click', async (e) => {
        // Téléchargement : un seul par appui. Sur iPhone, un même tap peut
        // déclencher deux clics ; on ignore le second pour éviter le doublon.
        const dlLink = e.target.closest('[data-download]');
        if (dlLink) {
            const now = Date.now();
            if (now - lastDownload < 1500) {
                e.preventDefault();
                return;
            }
            lastDownload = now;
            return; // on laisse le navigateur lancer ce téléchargement
        }
        const stopBtn = e.target.closest('[data-stop]');
        if (stopBtn) {
            stopBtn.disabled = true;
            await api.stopRecording(stopBtn.dataset.stop).catch(() => {});
            toast('Enregistrement arrêté');
            setTimeout(draw, 600);
            return;
        }
        const playBtn = e.target.closest('[data-play]');
        if (playBtn) {
            const list = (await api.recordings()).recordings || [];
            const r = list.find((x) => x.id === playBtn.dataset.play);
            if (r) {
                ctx.openTheater({
                    title: r.title,
                    subtitle: r.channel || '',
                    key: `rec:${r.id}`,
                    directSrc: api.recordingStreamUrl(r.id),
                });
            }
            return;
        }
        const rmBtn = e.target.closest('[data-remove]');
        if (rmBtn) {
            const ok = await confirmDialog('Supprimer cet enregistrement ?', {confirmLabel: 'Supprimer', danger: true});
            if (ok) {
                await api.removeRecording(rmBtn.dataset.remove).catch(() => {});
                toast('Enregistrement supprimé');
                draw();
            }
        }
    });

    draw();
    return () => clearInterval(timer);
}
