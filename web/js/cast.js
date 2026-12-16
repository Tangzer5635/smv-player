/*
 * Diffusion vers un téléviseur.
 *
 *  - Chromecast / Google TV : via le SDK Google Cast (Chrome desktop & Android).
 *    Le SDK est chargé à la demande ; s'il est bloqué ou absent, aucun bouton
 *    n'apparaît (dégradation silencieuse).
 *  - AirPlay (iPhone/iPad → Apple TV) : géré nativement par le lecteur vidéo
 *    (bouton AirPlay distinct), voir player.js.
 *
 * Les flux sont diffusés via leur URL publique (jeton d'identifiant de session
 * dans l'URL, sans cookie) : le téléviseur les récupère directement.
 */

let framework = null; // window.cast.framework une fois prêt
let ready = false;
let loadingStarted = false;
const listeners = new Set();

export function onCastState(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function emit() {
    const s = castState();
    listeners.forEach((fn) => {
        try {
            fn(s);
        } catch (_) {
        }
    });
}

// Le SDK émetteur Google Cast ne fonctionne que sur Chrome/Chromium (desktop)
// et Chrome Android. Pas sur iOS (où l'on utilise AirPlay à la place).
export function castSupported() {
    const ua = navigator.userAgent;
    if (/iPhone|iPad|iPod/.test(ua)) return false;
    return !!(window.chrome && (/Chrome|CriOS/.test(ua)) && !/Edg\/|OPR\//.test(ua));
}

export function initCast() {
    if (loadingStarted || !castSupported()) return;
    loadingStarted = true;
    // Le SDK appelle ce hook global quand il est prêt
    window.__onGCastApiAvailable = (isAvailable) => {
        if (isAvailable) setup();
    };
    const s = document.createElement('script');
    s.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
    s.async = true;
    s.onerror = () => {
        // Hors-ligne ou bloqué : pas de Chromecast, on n'affiche simplement rien.
        loadingStarted = false;
    };
    document.head.appendChild(s);
}

function setup() {
    try {
        const cf = window.cast.framework;
        const cc = window.chrome.cast;
        const ctx = cf.CastContext.getInstance();
        ctx.setOptions({
            receiverApplicationId: cc.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
            autoJoinPolicy: cc.AutoJoinPolicy.ORIGIN_SCOPED,
        });
        framework = cf;
        ready = true;
        ctx.addEventListener(cf.CastContextEventType.CAST_STATE_CHANGED, emit);
        ctx.addEventListener(cf.CastContextEventType.SESSION_STATE_CHANGED, emit);
        emit();
    } catch (_) {
    }
}

// 'none' (pas d'appareil), 'available', 'connecting', 'connected'
export function castState() {
    if (!ready || !framework) return 'none';
    try {
        const S = framework.CastState;
        const st = framework.CastContext.getInstance().getCastState();
        if (st === S.CONNECTED) return 'connected';
        if (st === S.CONNECTING) return 'connecting';
        if (st === S.NO_DEVICES_AVAILABLE) return 'none';
        return 'available';
    } catch (_) {
        return 'none';
    }
}

export function castDeviceName() {
    try {
        return framework.CastContext.getInstance().getCurrentSession()?.getCastDevice()?.friendlyName || 'le téléviseur';
    } catch (_) {
        return 'le téléviseur';
    }
}

export function isConnected() {
    return castState() === 'connected';
}

// Lance la diffusion : ouvre le sélecteur d'appareil si besoin, puis charge le flux.
export async function castMedia({url, mime, title, subtitle, currentTime = 0, live = false}) {
    if (!ready) throw new Error('Diffusion indisponible');
    const cf = framework;
    const cc = window.chrome.cast;
    const ctx = cf.CastContext.getInstance();
    if (ctx.getCastState() !== cf.CastState.CONNECTED) {
        await ctx.requestSession(); // ouvre le sélecteur (geste utilisateur requis)
    }
    const session = ctx.getCurrentSession();
    if (!session) throw new Error('Aucun appareil sélectionné');
    const info = new cc.media.MediaInfo(url, mime);
    info.streamType = live ? cc.media.StreamType.LIVE : cc.media.StreamType.BUFFERED;
    info.metadata = new cc.media.GenericMediaMetadata();
    info.metadata.title = title || 'SMV Player';
    if (subtitle) info.metadata.subtitle = subtitle;
    const req = new cc.media.LoadRequest(info);
    if (!live && currentTime > 0) req.currentTime = currentTime;
    await session.loadMedia(req);
    return castDeviceName();
}

export function stopCast() {
    try {
        framework?.CastContext.getInstance().endCurrentSession(true);
    } catch (_) {
    }
}
