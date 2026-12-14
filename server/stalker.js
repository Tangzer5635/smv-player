const axios = require('axios');
const {axiosNetOptions, resolveProxy} = require('./net');

// ── Helpers partagés ─────────────────────────────────────────────────────────

// Proxy éventuel choisi pour le portail : les flux suivront le même chemin (server/net.js)
async function createClient(headers, timeoutMs, serverBase) {
    return axios.create({
        headers,
        timeout: timeoutMs,
        ...(await axiosNetOptions(serverBase)),
    });
}

function normalizeServerBase(portalUrl) {
    let serverBase = String(portalUrl || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(serverBase)) serverBase = `http://${serverBase}`;
    if (!/\/c(\/)?$/.test(serverBase)) serverBase += '/c';
    return serverBase;
}

function buildCookie(mac) {
    return `mac=${encodeURIComponent(mac)}; stb_lang=en; timezone=Europe%2FParis`;
}

// En-têtes STB par défaut (session reconstituée quand aucune n'a été mémorisée)
function defaultSession({portalUrl, mac, userAgent}) {
    const serverBase = normalizeServerBase(portalUrl);
    return {
        serverBase,
        mac,
        token: '',
        stalkerHeaders: JSON.stringify({
            'User-Agent': userAgent,
            'Cookie': buildCookie(mac),
            'X-User-Agent': 'Model: MAG250; Link: WiFi',
            'Referrer': `${serverBase}/`,
        }),
    };
}

// Logos / affiches parfois relatifs au portail
function absoluteImage(value, serverBase) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    try {
        return new URL(raw, new URL(serverBase).origin + '/').toString();
    } catch (_) {
        return '';
    }
}

// ── Requêtes parallèles ──────────────────────────────────────────────────────
// Les portails renvoient de petites pages (souvent 14 éléments) : les charger une
// par une rendait le chargement d'une source et des épisodes très lent. Les pages
// et catégories sont désormais demandées en parallèle, dans une limite raisonnable
// pour ne pas se faire bloquer par le portail (SMV_PORTAL_CONCURRENCY, 6 par défaut).
const PORTAL_CONCURRENCY = Math.min(16, Math.max(1, Number.parseInt(process.env.SMV_PORTAL_CONCURRENCY, 10) || 6));
const MAX_PAGES = 5000;

function createLimiter(max = PORTAL_CONCURRENCY) {
    let active = 0;
    const queue = [];
    const next = () => {
        if (active >= max || !queue.length) return;
        active++;
        const {fn, resolve, reject} = queue.shift();
        Promise.resolve()
            .then(fn)
            .then(resolve, reject)
            .finally(() => {
                active--;
                next();
            });
    };
    return (fn) => new Promise((resolve, reject) => {
        queue.push({fn, resolve, reject});
        next();
    });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Une nouvelle tentative pour les erreurs passagères (portail surchargé, coupure)
async function withRetry(fn, retries = 1) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (attempt >= retries) throw err;
            await sleep(400 * (attempt + 1));
        }
    }
}

/**
 * Charge toutes les pages d'une liste Stalker : la première donne le total et la
 * taille des pages, les suivantes sont demandées en parallèle.
 * get(url) : requête limitée (createLimiter) renvoyant la réponse axios.
 */
async function fetchPages(get, buildUrl, labelForLog, onPage, {maxPages = MAX_PAGES, accept = null} = {}) {
    const readPage = async (page) => {
        const res = await withRetry(() => get(buildUrl(page)));
        const data = res.data?.js?.data;
        return {data: Array.isArray(data) ? data : [], total: Number(res.data?.js?.total_items) || 0};
    };

    let first;
    try {
        first = await readPage(1);
    } catch (e) {
        console.warn(`⚠️ Erreur ${labelForLog} page 1:`, e.message);
        return [];
    }
    if (!first.data.length) return [];
    // Réponse qui ne correspond pas à la demande (ex. portail ignorant un paramètre) : on s'arrête là
    if (accept && !accept(first.data, first.total)) return null;
    onPage?.(first.data.length);

    const pageSize = first.data.length;
    const lastPage = Math.min(maxPages, Math.ceil(first.total / pageSize));
    const pages = [first.data];
    if (lastPage > 1) {
        const rest = await Promise.all(Array.from({length: lastPage - 1}, (_, i) => i + 2).map((page) =>
            readPage(page)
                .then(({data}) => {
                    onPage?.(data.length);
                    return data;
                })
                .catch((e) => {
                    console.warn(`⚠️ Erreur ${labelForLog} page ${page}:`, e.message);
                    return [];
                })));
        pages.push(...rest);
    }

    const items = pages.flat();
    console.log(`  ${labelForLog}: ${items.length} | total: ${first.total} (${pages.length} pages)`);
    return items;
}

/**
 * Filtre les genres FR selon des mots-clés et un préfixe de catégorie optionnel.
 * Si aucun genre ne correspond, retourne tous les genres.
 */
function filterFRGenres(allGenres, extraKeywords = []) {
    const FR_KEYWORDS = [
        'fr', 'fr:', 'fr |', 'fra', 'france', 'français', 'francais',
        'french', '| fr', '🇫🇷', 'tf1', 'tmc', 'tpf', '|fr|', '{fr}', '[fr]',
        '|eu|', 'eu|', '| eu |', 'eu fr', 'europe',
        ...extraKeywords.map(k => k.toLowerCase()),
    ];

    const filtered = allGenres.filter((g) => {
        const name = (g.title || g.name || '').toLowerCase().trim();
        return FR_KEYWORDS.some((kw) => name.startsWith(kw) || name.includes(kw));
    });

    return filtered.length > 0 ? filtered : allGenres;
}

function normalizeFrenchLabel(value) {
    return (value || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .trim();
}

function isFrenchCategoryLabel(label) {
    const raw = label || '';
    if (/\[fr\]/i.test(raw)) return true;
    const name = normalizeFrenchLabel(raw);
    if (!name) return false;
    if (/\bfr\b/.test(name)) return true;
    const keywords = [
        'france',
        'francais',
        'french',
        'vostfr',
        'vost fr',
        'vf',
        'vof',
    ];
    return keywords.some((kw) => name.includes(kw));
}

function filterFrenchCategories(allCategories) {
    return allCategories.filter((g) => isFrenchCategoryLabel(g.title || g.name || ''));
}

// ── Session : handshake + profil STB ─────────────────────────────────────────
// Le handshake et le profil coûtaient deux allers-retours avant chaque liste
// d'épisodes, chaque lecture et chaque guide des programmes : la session est
// désormais gardée en mémoire et renouvelée seulement si le portail refuse le jeton.
const SESSION_TTL_MS = 10 * 60 * 1000;
const sessions = new Map();

// Réponse d'un portail qui n'accepte plus le jeton (HTTP 401/403 ou réponse sans « js »)
function isAuthFailure(res, err) {
    if (err) return [401, 403].includes(err.response?.status);
    return !res?.data || typeof res.data !== 'object' || !('js' in res.data);
}

class PortalSession {
    constructor({serverBase, mac, stalkerHeaders, userAgent}) {
        this.serverBase = serverBase;
        this.mac = mac;
        this.baseHeaders = {
            'User-Agent': userAgent,
            ...stalkerHeaders,
            'Cookie': buildCookie(mac),
        };
        this.token = '';
        this.axiosInst = null;
        this.openedAt = 0;
        this.opening = null;
    }

    // Handshake + profil ; les appels simultanés partagent le même handshake
    open(timeoutMs) {
        if (!this.opening) {
            this.opening = (async () => {
                if (!this.axiosInst) this.axiosInst = await createClient({}, timeoutMs, this.serverBase);
                const hsRes = await this.axiosInst.get(
                    `${this.serverBase}/portal.php?action=handshake&type=stb&token=&JsHttpRequest=1-xml`,
                    {headers: {...this.baseHeaders, Authorization: ''}, timeout: timeoutMs}
                );
                const token = hsRes.data?.js?.token;
                if (!token) throw new Error('Token non reçu');
                this.token = token;
                this.baseHeaders = {...this.baseHeaders, Authorization: `Bearer ${token}`};
                try {
                    await this.axiosInst.get(
                        `${this.serverBase}/portal.php?action=get_profile&type=stb&JsHttpRequest=1-xml`,
                        {headers: this.baseHeaders, timeout: timeoutMs}
                    );
                } catch (_) {
                }
                this.openedAt = Date.now();
            })().finally(() => {
                this.opening = null;
            });
        }
        return this.opening;
    }

    // GET authentifié ; un jeton refusé déclenche un nouveau handshake puis un second essai
    async get(url, {timeoutMs = 30000} = {}) {
        if (this.opening) await this.opening;
        const usedToken = this.token;
        const attempt = () => this.axiosInst.get(url, {headers: this.baseHeaders, timeout: timeoutMs});
        let res;
        let error;
        try {
            res = await attempt();
        } catch (err) {
            error = err;
        }
        if (!isAuthFailure(res, error)) {
            if (error) throw error;
            return res;
        }
        // Un autre appel a peut-être déjà renouvelé le jeton
        if (this.token === usedToken) await this.open(timeoutMs);
        return attempt();
    }
}

/**
 * Session du portail, réutilisée tant qu'elle est récente.
 * fresh : force un nouveau handshake (chargement complet de la source).
 */
async function getSession({serverBase, mac, stalkerHeaders = {}, userAgent, timeoutMs = 30000, fresh = false}) {
    const proxy = await resolveProxy(serverBase).catch(() => null);
    const key = `${serverBase}|${String(mac).toUpperCase()}|${proxy || ''}|${userAgent || ''}`;
    let session = sessions.get(key);
    if (session && !fresh && Date.now() - session.openedAt < SESSION_TTL_MS) {
        if (session.opening) await session.opening;
        return session;
    }
    if (!session || session.opening === null) {
        session = new PortalSession({serverBase, mac, stalkerHeaders, userAgent});
        sessions.set(key, session);
    }
    try {
        await session.open(timeoutMs);
    } catch (err) {
        if (sessions.get(key) === session) sessions.delete(key);
        throw err;
    }
    if (sessions.size > 50) sessions.delete(sessions.keys().next().value);
    return session;
}

// Compatibilité : ancienne signature (stalkerHeaders en JSON)
function sessionFrom({serverBase, mac, userAgent, stalkerHeadersJson, timeoutMs, fresh}) {
    let stalkerHeaders = {};
    try {
        stalkerHeaders = JSON.parse(stalkerHeadersJson || '{}');
    } catch (_) {
    }
    delete stalkerHeaders.Authorization;
    return getSession({serverBase, mac, stalkerHeaders, userAgent, timeoutMs, fresh});
}

// ── Stalker Connect ───────────────────────────────────────────────────────────
async function connect({portalUrl, mac, userAgent, timeoutMs, frenchOnly = true}, onProgress = () => {}) {
    const serverBase = normalizeServerBase(portalUrl);
    const stalkerHeaders = {
        'User-Agent': userAgent,
        'Cookie': buildCookie(mac),
        'X-User-Agent': 'Model: MAG250; Link: WiFi',
        'Referrer': `${serverBase}/`,
    };

    console.log(`Portail: ${serverBase}`);
    console.log(`MAC: ${mac}`);
    const startedAt = Date.now();

    // ── ÉTAPE 1 : Handshake + profil ──
    onProgress({step: 'handshake', message: 'Connexion au portail…'});
    const session = await getSession({serverBase, mac, stalkerHeaders, userAgent, timeoutMs, fresh: true});
    const token = session.token;
    console.log(`Token: ${token}`);

    // Toutes les requêtes du chargement passent par la même file limitée
    const limit = createLimiter();
    const get = (url) => limit(() => session.get(url, {timeoutMs}));
    const listUrl = (type, genreId) => (page) =>
        `${serverBase}/portal.php?action=get_ordered_list&type=${type}&genre=${genreId}&fav=0&sortby=number&p=${page}&JsHttpRequest=1-xml`;

    // Progression commune aux trois listes chargées en parallèle
    const counts = {live: 0, vod: 0, series: 0};
    let lastReport = 0;
    const report = (force = false) => {
        const now = Date.now();
        if (!force && now - lastReport < 250) return;
        lastReport = now;
        const parts = [`Chaînes : ${counts.live}`, `Films : ${counts.vod}`, `Séries : ${counts.series}`];
        onProgress({step: 'library', message: parts.join(' · '), count: counts.live + counts.vod + counts.series});
    };
    const counter = (kind) => (n) => {
        counts[kind] += n;
        report();
    };

    // Catégories chargées en parallèle, résultat dans l'ordre des catégories
    const loadCategories = (type, categories, kind, label) => Promise.all(categories.map((cat) =>
        fetchPages(get, listUrl(type, cat.id), `${label} ${cat.title || cat.name || ''}`, counter(kind))));

    // ── Chaînes (genres ITV, filtre FR) ──
    const loadLive = async () => {
        let itvGenres = [];
        const itvGenreMap = {};
        try {
            const genRes = await get(`${serverBase}/portal.php?action=get_genres&type=itv&JsHttpRequest=1-xml`);
            const allGenres = Array.isArray(genRes.data?.js) ? genRes.data.js : [];
            itvGenres = frenchOnly ? filterFRGenres(allGenres) : allGenres;
            console.log(`Genres ITV FR filtrés: ${itvGenres.length} / ${allGenres.length}`);
            allGenres.forEach((g) => {
                itvGenreMap[g.id] = g.title;
            });
        } catch (e) {
            console.warn('Genres ITV:', e.message);
        }

        const channels = [];
        const pushChannel = (item, fallbackGroup) => {
            channels.push({
                id: item.id || Math.random().toString(36).slice(2),
                name: item.name || 'Sans nom',
                number: parseInt(item.number) || channels.length + 1,
                cmd: item.cmd || '',
                logo: absoluteImage(item.logo, serverBase),
                group: itvGenreMap[item.tv_genre_id] || fallbackGroup || 'Autres',
            });
        };
        if (itvGenres.length > 0) {
            const lists = await loadCategories('itv', itvGenres, 'live', '📺');
            lists.forEach((items, i) => items.forEach((item) => pushChannel(item, itvGenres[i].title)));
        } else {
            // Fallback: charger toutes les chaînes sans filtre genre
            const items = await fetchPages(get, listUrl('itv', ''), '📺 all', counter('live'));
            items.forEach((item) => pushChannel(item));
        }
        console.log(`Total ITV: ${channels.length} chaînes`);
        return channels;
    };

    // ── Films / séries (catégories FR) ──
    const loadCatalog = async (type, kind, label, fallbackName, mapItem) => {
        try {
            const genRes = await get(`${serverBase}/portal.php?action=get_categories&type=${type}&JsHttpRequest=1-xml`);
            const all = Array.isArray(genRes.data?.js) ? genRes.data.js : [];
            const categories = frenchOnly ? filterFrenchCategories(all) : all;
            console.log(`Catégories ${type} FR: ${categories.length} / ${all.length}`);
            const lists = await loadCategories(type, categories, kind, label);
            const result = [];
            lists.forEach((items, i) => {
                const catName = categories[i].title || categories[i].name || fallbackName;
                items.forEach((item) => result.push(mapItem(item, catName)));
            });
            console.log(`Total ${type}: ${result.length}`);
            return result;
        } catch (e) {
            console.warn(`⚠️ ${type} non disponible:`, e.message);
            return [];
        }
    };

    const [channels, vod, series] = await Promise.all([
        loadLive(),
        loadCatalog('vod', 'vod', '🎬', 'VOD', (item, catName) => ({
            id: item.id || Math.random().toString(36).slice(2),
            name: item.name || item.title || 'Sans titre',
            cmd: item.cmd || '',
            logo: absoluteImage(item.screenshot_uri || item.logo, serverBase),
            category: catName,
            description: item.description || '',
            year: item.year || '',
            rating: item.rating_imdb || item.rating || '',
        })),
        loadCatalog('series', 'series', '🎞️', 'Séries', (item, catName) => ({
            id: item.id || Math.random().toString(36).slice(2),
            name: item.name || item.title || 'Sans titre',
            cmd: item.cmd || '',
            logo: absoluteImage(item.screenshot_uri || item.logo, serverBase),
            category: catName,
            description: item.description || '',
            year: item.year || '',
            rating: item.rating_imdb || item.rating || '',
            seasons: item.seasons || item.season_count || '',
            isSeries: true,
            seriesId: item.id,
        })),
    ]);
    report(true);
    console.log(`Source chargée en ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);

    return {
        success: true,
        channels,
        vod,
        series,
        token: session.token,
        serverBase,
        mac,
        stalkerHeaders: JSON.stringify({...stalkerHeaders, Authorization: `Bearer ${session.token}`}),
    };
}

// ── Stalker Get Stream ────────────────────────────────────────────────────────
async function getStream({
    serverBase,
    mac,
    cmd,
    stalkerHeadersJson,
    contentType,
    seriesIndex,
    episodeId,
    containerExtension,
    userAgent,
}) {
    const session = await sessionFrom({serverBase, mac, userAgent, stalkerHeadersJson, timeoutMs: 30000});

    const resolvedType = contentType === 'vod' || contentType === 'series' ? contentType : 'itv';
    const requestedSeriesIndex = resolvedType === 'series'
        ? Math.max(0, Number.parseInt(seriesIndex, 10) || 0)
        : 0;

    const createLink = async (type, cmdValue, series) => {
        const createUrl = `${serverBase}/portal.php?action=create_link&type=${type}&cmd=${encodeURIComponent(cmdValue)}&series=${series}&forced_storage=undefined&disable_ad=0&download=0&force_ch_link_check=0&JsHttpRequest=1-xml`;
        console.log('Create link:', createUrl);
        const linkRes = await session.get(createUrl);
        console.log('Réponse create_link:', JSON.stringify(linkRes.data?.js));
        return linkRes.data?.js;
    };

    let jsData = await createLink(resolvedType, cmd, requestedSeriesIndex);

    if (!jsData?.cmd && resolvedType === 'series') {
        const fallbackCandidates = [
            ['series', Math.max(0, requestedSeriesIndex - 1)],
            ['series', 0],
            ['vod', requestedSeriesIndex],
            ['vod', Math.max(0, requestedSeriesIndex - 1)],
            ['vod', 0],
        ];

        for (const [fallbackType, fallbackSeries] of fallbackCandidates) {
            try {
                const fallback = await createLink(fallbackType, cmd, fallbackSeries);
                if (fallback?.cmd) {
                    jsData = fallback;
                    break;
                }
            } catch (fallbackErr) {
                console.warn('Fallback create_link erreur:', fallbackErr.message);
            }
        }
    }

    let streamUrl = stripCmdPrefix(jsData?.cmd);
    const fallbackUrls = [];

    // Lien sans identifiant de flux (« stream= » vide) : le portail n'a pas reconnu la
    // commande, typiquement quand la liste des chaînes contient déjà l'URL complète.
    if (hasEmptyStreamId(streamUrl)) {
        const streamId = extractStreamId(cmd);
        console.warn(`⚠️ Lien sans identifiant de flux (stream= vide)${streamId ? `, chaîne ${streamId}` : ''}`);
        if (resolvedType === 'itv' && streamId) {
            // Commande au format habituel des portails Stalker
            try {
                const retried = stripCmdPrefix((await createLink('itv', `ffmpeg http://localhost/ch/${streamId}_`, 0))?.cmd);
                if (/^https?:\/\//i.test(retried) && !hasEmptyStreamId(retried)) streamUrl = retried;
            } catch (err) {
                console.warn('create_link (format localhost/ch) erreur:', err.message);
            }
        }
        if (hasEmptyStreamId(streamUrl)) {
            // Derniers recours, essayés dans l'ordre par le proxy : l'URL de la liste
            // (avec son propre jeton), puis le lien du portail complété avec l'identifiant
            const patched = streamId ? streamUrl.replace(/([?&]stream=)(?=&|$)/, `$1${streamId}`) : '';
            const candidates = [...new Set([stripCmdPrefix(cmd), patched])]
                .filter((u) => /^https?:\/\//i.test(u) && !hasEmptyStreamId(u));
            if (candidates.length) {
                streamUrl = candidates[0];
                fallbackUrls.push(...candidates.slice(1));
            }
        }
    }

    if (resolvedType === 'series' && /^https?:\/\/.+\/series\/[^/]+\/[^/]+\/\.\?/i.test(streamUrl) && episodeId) {
        const safeEpisodeId = String(episodeId).trim();
        const safeExtension = String(containerExtension || 'mkv').trim().replace(/^\./, '') || 'mkv';
        streamUrl = streamUrl.replace(/\/\.\?/, `/${safeEpisodeId}.${safeExtension}?`);
        console.log('URL série reconstruite:', streamUrl);
    }

    if (!streamUrl || !streamUrl.startsWith('http')) {
        const fallbackUrl = stripCmdPrefix(cmd);
        if (fallbackUrl.startsWith('http')) {
            streamUrl = fallbackUrl;
        } else {
            return {success: false, error: 'Impossible de créer le lien'};
        }
    }

    console.log('Stream URL finale:', streamUrl);
    if (fallbackUrls.length) console.log('Liens de secours:', fallbackUrls.join(' | '));
    return {success: true, url: streamUrl, fallbackUrls, headers: {...session.baseHeaders}, token: session.token};
}

// « ffmpeg http://… » → « http://… »
function stripCmdPrefix(value) {
    const text = String(value || '').trim();
    return /^(ffmpeg|ffrt\d*|auto)\s+/i.test(text) ? text.replace(/^\S+\s+/, '') : text;
}

function hasEmptyStreamId(url) {
    return /[?&]stream=(?=&|$)/.test(String(url || ''));
}

function extractStreamId(cmd) {
    const text = String(cmd || '');
    const m = /[?&]stream=(\d+)/.exec(text) || /\/ch\/(\d+)/.exec(text);
    return m ? m[1] : '';
}

// ── Stalker épisodes de série ────────────────────────────────────────────────
// Pas plus de pages pour une seule série : au-delà, c'est le catalogue entier
const EPISODE_MAX_PAGES = 40;

// Saisons / épisodes marqués FR (FR, VF, VOSTFR…) : s'il y en a, on ne garde qu'eux
function preferFrench(items, frenchOnly) {
    if (!frenchOnly) return items;
    const label = (i) => [i.name, i.title, i.episode_name, i.lang, i.language].filter((v) => typeof v === 'string').join(' ');
    const fr = items.filter((i) => isFrenchCategoryLabel(label(i)));
    return fr.length ? fr : items;
}

// Les éléments renvoyés appartiennent-ils bien à la série demandée ?
function belongsTo(seriesId) {
    const base = String(seriesId).split(':')[0];
    return (data) => data.every((i) => i.is_season || i.is_episode
        || i.series_number != null || i.episode_number != null || i.season_number != null
        || String(i.id ?? '').split(':')[0] === base
        || String(i.movie_id ?? i.video_id ?? '') === base);
}

/**
 * Épisodes d'une série. Deux formats de portail :
 *  - ancien : get_ordered_list&series_id=… → saisons avec la liste des épisodes (« series »)
 *  - Ministra 5 : movie_id=…&season_id=0 → saisons, puis season_id=<saison> → épisodes
 * Un portail qui ignore le paramètre renvoie tout le catalogue : c'est détecté
 * dès la première page au lieu de parcourir des milliers de pages.
 */
async function seriesEpisodes({serverBase, mac, seriesId, stalkerHeadersJson, userAgent, frenchOnly = true}) {
    const session = await sessionFrom({serverBase, mac, userAgent, stalkerHeadersJson, timeoutMs: 30000});
    const limit = createLimiter();
    const get = (url) => limit(() => session.get(url));
    const id = encodeURIComponent(seriesId);
    const list = (params, label) => fetchPages(
        get,
        (page) => `${serverBase}/portal.php?action=get_ordered_list&type=series&${params}&p=${page}&JsHttpRequest=1-xml`,
        `🎞️ ${label} ${seriesId}`,
        null,
        {maxPages: EPISODE_MAX_PAGES, accept: belongsTo(seriesId)}
    );

    let items = await list(`series_id=${id}`, 'épisodes');
    if (!items?.length) {
        const seasons = await list(`movie_id=${id}&season_id=0&episode_id=0`, 'saisons');
        if (seasons?.length) {
            const kept = preferFrench(seasons, frenchOnly);
            // Saisons sans liste d'épisodes intégrée : une requête par saison, en parallèle
            const expanded = await Promise.all(kept.map(async (season, index) => {
                if (Array.isArray(season.series) && season.series.length) return [season];
                if (!season.is_season) return [season];
                const seasonNum = firstInt(season, ['season_number', 'season_num'])
                    ?? toIntOrNull(/(?:season|saison|s)\s*(\d+)/i.exec(season.name || '')?.[1])
                    ?? toIntOrNull(/:(\d+)$/.exec(String(season.id))?.[1])
                    ?? index + 1;
                const episodes = await fetchPages(
                    get,
                    (page) => `${serverBase}/portal.php?action=get_ordered_list&type=series&movie_id=${id}&season_id=${encodeURIComponent(season.id)}&episode_id=0&p=${page}&JsHttpRequest=1-xml`,
                    `🎞️ saison ${season.id}`,
                    null,
                    {maxPages: EPISODE_MAX_PAGES}
                );
                return (episodes || []).map((ep) => ({...ep, season_num: seasonNum}));
            }));
            items = expanded.flat();
        }
    }
    if (!items?.length) console.warn(`⚠️ Aucun épisode reconnu pour la série ${seriesId}`);
    const episodes = normalizeEpisodes(preferFrench(items || [], frenchOnly), {seriesId, serverBase});
    return {success: true, episodes, token: session.token};
}

// ── Normalisation des épisodes ───────────────────────────────────────────────
function toIntOrNull(value) {
    if (Array.isArray(value)) return null;
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) ? n : null;
}

function firstInt(item, fields) {
    for (const field of fields) {
        const n = toIntOrNull(item[field]);
        if (n !== null) return n;
    }
    return null;
}

const SEASON_FIELDS = ['season_num', 'season_number', 'season', 'season_id'];
const EPISODE_FIELDS = ['episode_num', 'episode_number', 'series_number', 'series', 'number', 'sort_num'];
const INDEX_FIELDS = ['series_number', 'series', 'episode_number', 'number'];

/**
 * Les portails renvoient soit un élément par épisode, soit (Ministra) un élément
 * par saison avec la liste des numéros d'épisodes dans « series » : ce dernier
 * cas est déplié en épisodes (create_link avec series=<numéro>).
 */
function normalizeEpisodes(items, {seriesId, serverBase}) {
    const episodes = [];
    items.forEach((item, index) => {
        const cmd = item.cmd || item.play_cmd || item.movie_cmd || item.path || '';
        const logo = absoluteImage(item.screenshot_uri || item.logo, serverBase);
        const containerExtension = item.container_extension || item.extension || item.ext || 'mkv';
        const title = item.name || item.title || item.episode_name || '';

        if (Array.isArray(item.series) && item.series.length) {
            const seasonFromName = /(?:season|saison|s)\s*(\d+)/i.exec(title)?.[1];
            const season = firstInt(item, SEASON_FIELDS) ?? toIntOrNull(seasonFromName) ?? index + 1;
            item.series.forEach((num) => {
                const episode = toIntOrNull(num);
                if (episode === null) return;
                episodes.push({
                    id: `${item.id || seriesId}-${episode}`,
                    title: `Épisode ${episode}`,
                    season,
                    episode,
                    seriesIndex: episode,
                    episodeId: null,
                    containerExtension,
                    logo,
                    cmd,
                });
            });
            return;
        }

        const episode = firstInt(item, EPISODE_FIELDS) ?? index + 1;
        episodes.push({
            id: String(item.id || `${seriesId}-${index}`),
            title: title || `Épisode ${episode}`,
            season: firstInt(item, SEASON_FIELDS),
            episode,
            seriesIndex: firstInt(item, INDEX_FIELDS) ?? index + 1,
            episodeId: item.episode_id || item.id || item.video_id || item.movie_id || null,
            containerExtension,
            logo,
            cmd,
        });
    });
    return episodes;
}

// ── Guide des programmes (maintenant / ensuite) ─────────────────────────────
async function shortEpg({serverBase, mac, stalkerHeadersJson, userAgent, channelId, size = 4}) {
    const session = await sessionFrom({serverBase, mac, userAgent, stalkerHeadersJson, timeoutMs: 15000});
    const res = await session.get(
        `${serverBase}/portal.php?type=itv&action=get_short_epg&ch_id=${encodeURIComponent(channelId)}&size=${size}&JsHttpRequest=1-xml`,
        {timeoutMs: 15000}
    );
    const list = Array.isArray(res.data?.js) ? res.data.js : [];
    return list
        .map((p) => ({
            title: String(p.name || p.title || '').trim(),
            description: String(p.descr || p.description || '').trim(),
            start: Number(p.start_timestamp) * 1000 || Date.parse(p.time) || 0,
            stop: Number(p.stop_timestamp) * 1000 || Date.parse(p.time_to) || 0,
        }))
        .filter((p) => p.title && p.start && p.stop > p.start);
}

module.exports = {connect, getStream, seriesEpisodes, shortEpg, defaultSession, normalizeServerBase, normalizeEpisodes, stripCmdPrefix, hasEmptyStreamId, extractStreamId};
