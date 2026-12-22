const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

const {startSmv, client, waitForJob} = require('./helpers');
const {startFakeIptv} = require('./fixtures/fake-iptv');
const {generateMedia} = require('./fixtures/media');

const media = generateMedia(path.join(os.tmpdir(), 'smv-test-media'));

test('SMV Player : parcours complet de l\'API', {skip: !media && 'ffmpeg absent'}, async (t) => {
    const iptv = await startFakeIptv({mediaDir: media.dir});
    const smv = await startSmv();
    t.after(async () => {
        await smv.close();
        await iptv.close();
    });
    const api = client(smv.url);
    let sourceId;

    await t.test('installation protégée par le code affiché dans les logs', async () => {
        let res = await api.get('/api/session');
        assert.equal(res.data.setupRequired, true);
        res = await api.get('/api/sources');
        assert.equal(res.status, 401);
        res = await api.post('/api/setup', {code: 'FAUX', username: 'admin', password: 'motdepasse'});
        assert.equal(res.status, 403);
        res = await api.post('/api/setup', {code: smv.app.auth.setupCode, username: 'admin', password: 'motdepasse'});
        assert.equal(res.status, 200);
        assert.match(api.cookie, /^smv_session=/);
        res = await api.post('/api/setup', {code: 'X', username: 'autre', password: 'motdepasse'});
        assert.equal(res.status, 409, 'une seule installation');
    });

    await t.test('connexion : erreur générique puis blocage après 5 échecs', async () => {
        const other = client(smv.url);
        for (let i = 0; i < 5; i++) {
            const res = await other.post('/api/login', {username: 'admin', password: 'mauvais'});
            assert.equal(res.status, 401);
        }
        const blocked = await other.post('/api/login', {username: 'admin', password: 'motdepasse'});
        assert.equal(blocked.status, 429);
        assert.ok(blocked.headers.get('retry-after'));
        smv.app.auth.limiter.entries.clear();
        const ok = await other.post('/api/login', {username: 'ADMIN', password: 'motdepasse'});
        assert.equal(ok.status, 200);
    });

    await t.test('protection CSRF : JSON et même origine exigés', async () => {
        const form = await fetch(`${smv.url}/api/logout`, {
            method: 'POST', headers: {Cookie: api.cookie, 'Content-Type': 'application/x-www-form-urlencoded'}, body: 'a=1',
        });
        assert.equal(form.status, 415);
        const cross = await api.post('/api/logout', {}, {Origin: 'https://ailleurs.example'});
        assert.equal(cross.status, 403);
    });

    await t.test('source Stalker : chargement en tâche de fond et bibliothèque sans secrets', async () => {
        const created = await api.post('/api/sources', {
            type: 'stalker', name: 'Portail', portalUrl: `${iptv.url}/c/`, mac: '00:1a:79:00:00:01',
        });
        assert.equal(created.status, 200);
        sourceId = created.data.source.id;
        const job = await waitForJob(api, created.data.jobId);
        assert.equal(job.status, 'done', job.error);
        assert.deepEqual(job.result.counts, {live: 450, vod: 3, series: 2}, 'catégories FR uniquement');

        const lib = await api.get(`/api/sources/${sourceId}/library`);
        assert.equal(lib.data.live.length, 450);
        const raw = JSON.stringify(lib.data);
        assert.ok(!raw.includes('00:1A:79'), 'pas de MAC');
        assert.ok(!raw.includes('ffmpeg http'), 'pas de commande de lecture');
        assert.equal(lib.data.live[0].logo, `${iptv.url}/logos/1.png`, 'logo relatif résolu');

        // Bibliothèque déjà en cache dans le navigateur : seuls favoris et historique reviennent
        assert.ok(lib.data.libraryUpdatedAt);
        const same = await api.get(`/api/sources/${sourceId}/library?since=${encodeURIComponent(lib.data.libraryUpdatedAt)}`);
        assert.equal(same.data.unchanged, true);
        assert.equal(same.data.live, undefined);
        assert.deepEqual(same.data.favorites, []);
        const stale = await api.get(`/api/sources/${sourceId}/library?since=2000-01-01T00:00:00.000Z`);
        assert.equal(stale.data.live.length, 450);
    });

    await t.test('lecture d\'une chaîne : lien créé par le serveur, flux relayé', async () => {
        const res = await api.post(`/api/sources/${sourceId}/play`, {key: 'live:100'});
        assert.equal(res.status, 200, JSON.stringify(res.data));
        assert.equal(res.data.kind, 'mpegts');
        const ctrl = new AbortController();
        const stream = await fetch(smv.url + res.data.streamUrl, {signal: ctrl.signal});
        assert.equal(stream.status, 200);
        const reader = stream.body.getReader();
        const {value} = await reader.read();
        assert.equal(value[0], 0x47, 'paquets MPEG-TS');
        ctrl.abort();
        const portal = iptv.log.filter((l) => l.path === '/play/live.php').pop();
        assert.match(portal.headers.cookie, /mac=00%3A1A%3A79/, 'en-têtes STB transmis');

        const lib = await api.get(`/api/sources/${sourceId}/library`);
        assert.equal(lib.data.history[0].key, 'live:100');
    });

    await t.test('direct : flux continu, reconnexion quand le fournisseur coupe', async () => {
        iptv.state.dropLiveAfterBurst = true;
        try {
            const res = await api.post(`/api/sources/${sourceId}/play`, {key: 'live:106'});
            assert.equal(res.status, 200, JSON.stringify(res.data));
            const ctrl = new AbortController();
            const stream = await fetch(smv.url + res.data.streamUrl, {signal: ctrl.signal});
            assert.equal(stream.status, 200);
            const reader = stream.body.getReader();
            const readWithTimeout = (ms) => Promise.race([
                reader.read(),
                new Promise((r) => setTimeout(() => r({done: true, timedOut: true}), ms)),
            ]);
            let total = 0;
            const deadline = Date.now() + 1500;
            while (Date.now() < deadline) {
                const {done, value} = await readWithTimeout(900);
                if (done) break;
                total += value.length;
            }
            ctrl.abort();
            // Le fournisseur a coupé après chaque rafale → le serveur a rouvert le flux
            const drops = iptv.log.filter((l) => l.path.startsWith('DROP ')).length;
            assert.ok(total > 0, 'le direct diffuse des octets');
            assert.ok(drops >= 2, `reconnexion amont automatique (${drops} coupures encaissées)`);
        } finally {
            iptv.state.dropLiveAfterBurst = false;
        }
    });

    await t.test('portail renvoyant un lien sans identifiant (stream= vide)', async () => {
        const readTs = async (streamUrl) => {
            const ctrl = new AbortController();
            const stream = await fetch(smv.url + streamUrl, {signal: ctrl.signal});
            assert.equal(stream.status, 200);
            const {value} = await stream.body.getReader().read();
            ctrl.abort();
            return value;
        };
        // 1. Nouvelle demande au format « localhost/ch/<id>_ » : lien valide
        let res = await api.post(`/api/sources/${sourceId}/play`, {key: 'live:103'});
        assert.equal(res.status, 200, JSON.stringify(res.data));
        assert.equal((await readTs(res.data.streamUrl))[0], 0x47);
        let played = iptv.log.filter((l) => l.path === '/play/live.php').pop();
        assert.match(played.query, /stream=103&.*play_token=GOOD103/);

        // 2. Le portail ne sait pas faire mieux : URL de la liste (son propre jeton)
        res = await api.post(`/api/sources/${sourceId}/play`, {key: 'live:104', previous: res.data.id});
        assert.equal(res.status, 200, JSON.stringify(res.data));
        assert.equal((await readTs(res.data.streamUrl))[0], 0x47);
        played = iptv.log.filter((l) => l.path === '/play/live.php').pop();
        assert.match(played.query, /stream=104&.*play_token=LIST104/);
        assert.ok(!iptv.log.some((l) => /play_token=EMPTY/.test(l.query || '')), 'jeton du lien vide jamais utilisé');

        // 3. URL de la liste périmée (refusée) : le proxy passe au lien du portail complété
        res = await api.post(`/api/sources/${sourceId}/play`, {key: 'live:105', previous: res.data.id});
        assert.equal(res.status, 200, JSON.stringify(res.data));
        assert.equal((await readTs(res.data.streamUrl))[0], 0x47);
        const tries = iptv.log.filter((l) => l.path === '/play/live.php' && /stream=105/.test(l.query)).map((l) => l.query);
        assert.match(tries[0], /play_token=STALE105/);
        assert.match(tries.at(-1), /stream=105&.*play_token=PORTAL105/);
    });

    await t.test('flux refusé par le fournisseur : code HTTP conservé', async () => {
        const res = await api.post(`/api/sources/${sourceId}/play`, {key: 'live:102'});
        const stream = await fetch(smv.url + res.data.streamUrl);
        assert.equal(stream.status, 456);
        assert.match(await stream.text(), /Flux refusé/);

        // Le HLS (iPhone, mode compatibilité) renvoie le même refus sans relancer ffmpeg
        const before = iptv.log.filter((l) => l.path === '/blocked').length;
        for (let i = 0; i < 2; i++) {
            const hls = await fetch(smv.url + res.data.hlsUrl);
            assert.equal(hls.status, 456);
            assert.match(await hls.text(), /Flux refusé/);
        }
        const again = await fetch(smv.url + res.data.streamUrl);
        assert.equal(again.status, 456);
        await again.text();
        assert.equal(iptv.log.filter((l) => l.path === '/blocked').length, before, 'fournisseur non resollicité');
    });

    await t.test('téléchargement hors-ligne : fichier servi, direct refusé', async () => {
        // Film MP4 → descripteur de téléchargement + fichier récupérable
        const info = await api.post(`/api/sources/${sourceId}/download`, {key: 'vod:901'});
        assert.equal(info.status, 200, JSON.stringify(info.data));
        assert.equal(info.data.kind, 'mp4');
        assert.equal(info.data.mime, 'video/mp4');
        assert.ok(info.data.streamUrl.startsWith('/s/'));
        const file = await fetch(smv.url + info.data.streamUrl);
        assert.equal(file.status, 200);
        assert.ok(Number(file.headers.get('content-length')) > 0, 'taille connue pour la progression');
        await file.body.cancel();

        // Le direct n'est pas téléchargeable
        const live = await api.post(`/api/sources/${sourceId}/download`, {key: 'live:100'});
        assert.equal(live.status, 400);
    });

    await t.test('téléchargement hors-ligne : MKV/HEVC transcodé en MP4', async () => {
        // Film MKV/HEVC → transcodage à la volée, lisible partout (iPhone compris)
        const info = await api.post(`/api/sources/${sourceId}/download`, {key: 'vod:900'});
        assert.equal(info.status, 200, JSON.stringify(info.data));
        assert.equal(info.data.kind, 'mp4');
        assert.equal(info.data.mime, 'video/mp4');
        assert.equal(info.data.transcode, true, 'MKV/HEVC transcodé');
        assert.ok(info.data.playsEverywhere, 'lisible partout après transcodage');
        assert.ok(info.data.streamUrl.endsWith('/download.mp4'), info.data.streamUrl);

        const file = await fetch(smv.url + info.data.streamUrl);
        assert.equal(file.status, 200);
        assert.equal(file.headers.get('content-type'), 'video/mp4');
        // On lit le début du flux et on vérifie la signature MP4 (boîte « ftyp »)
        const reader = file.body.getReader();
        const first = (await reader.read()).value;
        await reader.cancel();
        assert.ok(first && first.length >= 8, 'des octets MP4 arrivent');
        const sig = Buffer.from(first.subarray(4, 8)).toString('latin1');
        assert.equal(sig, 'ftyp', `boîte MP4 attendue, reçu « ${sig} »`);
    });

    await t.test('pistes : audio multiples, sous-titres en WebVTT, bascule audio', async () => {
        // Film multipiste (2 audio FR/EN + 1 sous-titre FR)
        const play = await api.post(`/api/sources/${sourceId}/play`, {key: 'vod:902'});
        assert.equal(play.status, 200, JSON.stringify(play.data));
        assert.ok(play.data.tracksUrl, 'URL des pistes fournie pour la VOD');
        assert.equal(play.data.audioTrack, 0);

        const tr = await fetch(smv.url + play.data.tracksUrl, {headers: {cookie: api.cookie}});
        const tracks = await tr.json();
        assert.equal(tracks.audio.length, 2, 'deux pistes audio');
        assert.equal(tracks.audio[0].lang, 'fre');
        assert.equal(tracks.audio[1].lang, 'eng');
        assert.equal(tracks.subs.length, 1, 'une piste de sous-titres');
        assert.equal(tracks.subs[0].text, true, 'sous-titre texte convertible');

        // Conversion du sous-titre en WebVTT
        const vtt = await fetch(smv.url + `/s/${play.data.id}/sub/0.vtt`, {headers: {cookie: api.cookie}});
        assert.equal(vtt.status, 200);
        assert.match(vtt.headers.get('content-type'), /text\/vtt/);
        const body = await vtt.text();
        assert.ok(body.startsWith('WEBVTT'), 'en-tête WebVTT');
        assert.match(body, /Bonjour le monde/, 'contenu du sous-titre présent');

        // Bascule sur la piste audio anglaise : le flux transcodé redémarre
        const play2 = await api.post(`/api/sources/${sourceId}/play`, {key: 'vod:902', audioTrack: 1, previous: play.data.id});
        assert.equal(play2.data.audioTrack, 1);
        const hls = await fetch(smv.url + play2.data.hlsUrl, {headers: {cookie: api.cookie}});
        assert.equal(hls.status, 200, 'HLS démarre avec la piste audio choisie');
        await api.del(`/api/play/${play2.data.id}`);
    });

    await t.test('pistes : direct sans énumération, sous-titre introuvable → 404', async () => {
        const live = await api.post(`/api/sources/${sourceId}/play`, {key: 'live:100'});
        assert.equal(live.data.tracksUrl, null, 'pas de pistes pour le direct');
        // Un index de sous-titre inexistant sur une VOD → 404
        const vod = await api.post(`/api/sources/${sourceId}/play`, {key: 'vod:901'});
        const miss = await fetch(smv.url + `/s/${vod.data.id}/sub/5.vtt`, {headers: {cookie: api.cookie}});
        assert.equal(miss.status, 404);
        await api.del(`/api/play/${vod.data.id}`);
        await api.del(`/api/play/${live.data.id}`);
    });

    await t.test('VOD MP4 : requêtes partielles (avance rapide)', async () => {
        const res = await api.post(`/api/sources/${sourceId}/play`, {key: 'vod:901'});
        assert.equal(res.data.kind, 'mp4');
        const part = await fetch(smv.url + res.data.streamUrl, {headers: {Range: 'bytes=100-199'}});
        assert.equal(part.status, 206);
        assert.equal((await part.arrayBuffer()).byteLength, 100);
    });

    await t.test('séries : saisons dépliées et lecture d\'un épisode', async () => {
        const handshakes = () => iptv.log.filter((l) => (l.query || '').includes('action=handshake')).length;
        const before = handshakes();
        const res = await api.get(`/api/sources/${sourceId}/episodes?series=series:700`);
        assert.equal(handshakes(), before, 'session du portail réutilisée');
        assert.equal(res.data.episodes.length, 5);
        const last = res.data.episodes.at(-1);
        assert.deepEqual([last.season, last.episode], [2, 2]);
        const play = await api.post(`/api/sources/${sourceId}/play`, {key: last.key});
        assert.equal(play.status, 200);
        assert.match(play.data.title, /S2 E2/);
        await fetch(smv.url + play.data.streamUrl, {headers: {Range: 'bytes=0-0'}});
        assert.ok(iptv.log.some((l) => l.path === '/movie/2.mp4' && l.query.includes('series=2')));
    });

    await t.test('séries Ministra 5 : series_id ignoré, saisons FR uniquement', async () => {
        const res = await api.get(`/api/sources/${sourceId}/episodes?series=series:800`);
        assert.equal(res.status, 200, JSON.stringify(res.data));
        assert.equal(res.data.episodes.length, 40, '2 saisons FR × 20 épisodes (pages de 14)');
        assert.deepEqual([...new Set(res.data.episodes.map((e) => e.season))], [1, 2]);
        assert.ok(!iptv.log.some((l) => /series_id=800&p=2/.test(l.query || '')), 'catalogue non parcouru');
        const last = res.data.episodes.at(-1);
        assert.equal(last.episode, 20);
        const play = await api.post(`/api/sources/${sourceId}/play`, {key: last.key});
        assert.equal(play.status, 200, JSON.stringify(play.data));
        assert.match(play.data.title, /S2 E20/);
    });

    await t.test('reprendre la lecture : progression enregistrée, terminée, oubliée', async () => {
        // Progression en cours → présente dans la bibliothèque (Continuer à regarder)
        let res = await api.put(`/api/sources/${sourceId}/progress`, {
            key: 'vod:901', position: 600, duration: 2400, name: 'Film test', logo: 'http://x/p.jpg',
        });
        assert.equal(res.status, 200);
        let lib = await api.get(`/api/sources/${sourceId}/library`);
        let r = lib.data.resume.find((e) => e.key === 'vod:901');
        assert.ok(r, 'reprise présente');
        assert.deepEqual([r.position, r.duration, r.name], [600, 2400, 'Film test']);
        assert.ok(!JSON.stringify(lib.data.resume).includes('password'), 'pas de secret dans la reprise');

        // Épisode : le nom de la série est conservé pour l'afficher sans recharger
        await api.put(`/api/sources/${sourceId}/progress`, {
            key: 'ep:42', position: 120, duration: 1500, name: 'Ma série', series: 'Ma série',
        });
        lib = await api.get(`/api/sources/${sourceId}/library`);
        assert.equal(lib.data.resume.find((e) => e.key === 'ep:42')?.series, 'Ma série');
        assert.equal(lib.data.resume[0].key, 'ep:42', 'le plus récent en tête');

        // Film quasiment terminé (≥ 92 %) → retiré de la reprise
        await api.put(`/api/sources/${sourceId}/progress`, {key: 'vod:901', position: 2300, duration: 2400});
        lib = await api.get(`/api/sources/${sourceId}/library`);
        assert.ok(!lib.data.resume.some((e) => e.key === 'vod:901'), 'film terminé oublié');

        // Position trop courte (< 15 s) → non enregistrée
        await api.put(`/api/sources/${sourceId}/progress`, {key: 'ep:42', position: 3, duration: 1500});
        lib = await api.get(`/api/sources/${sourceId}/library`);
        assert.ok(!lib.data.resume.some((e) => e.key === 'ep:42'), 'début à peine entamé oublié');
    });

    await t.test('jeton du portail expiré : nouvelle session automatique', async () => {
        iptv.revokeTokens();
        const before = iptv.log.filter((l) => (l.query || '').includes('action=handshake')).length;
        const play = await api.post(`/api/sources/${sourceId}/play`, {key: 'vod:901'});
        assert.equal(play.status, 200, JSON.stringify(play.data));
        assert.equal(iptv.log.filter((l) => (l.query || '').includes('action=handshake')).length, before + 1);
    });

    await t.test('guide des programmes', async () => {
        const res = await api.get(`/api/sources/${sourceId}/epg?key=live:100`);
        assert.equal(res.data.programmes[0].title, 'Journal');
        // Mini-grille du jour : plusieurs programmes à venir
        assert.ok(res.data.programmes.length >= 3, 'plusieurs programmes pour le guide');
        assert.equal(res.data.programmes[2].title, 'Film du soir');
    });

    await t.test('guide : « en ce moment » pour plusieurs chaînes', async () => {
        const res = await api.get(`/api/sources/${sourceId}/epg-now?keys=live:100,live:101,live:107`);
        assert.equal(res.status, 200, JSON.stringify(res.data));
        const now = res.data.now;
        assert.ok('live:100' in now, 'chaîne demandée présente');
        assert.equal(now['live:100'].title, 'Journal', 'programme en cours renvoyé');
        assert.ok(now['live:100'].start <= Date.now() && now['live:100'].stop > Date.now(), 'bien en cours');
    });

    await t.test('DVR : enregistrer le direct, lire (Range) et supprimer', async () => {
        const start = await api.post(`/api/sources/${sourceId}/record`, {key: 'live:100', title: 'Mon direct'});
        assert.equal(start.status, 200, JSON.stringify(start.data));
        const rec = start.data.recording;
        assert.equal(rec.status, 'recording');
        assert.equal(rec.title, 'Mon direct');

        // Le direct ne peut être enregistré que si c'est bien une chaîne en direct
        const bad = await api.post(`/api/sources/${sourceId}/record`, {key: 'vod:902'});
        assert.equal(bad.status, 400);

        // Laisse ffmpeg capturer quelques secondes du flux (fixture rebouclée)
        await new Promise((r) => setTimeout(r, 2500));
        const stop = await api.post(`/api/recordings/${rec.id}/stop`, {});
        assert.equal(stop.data.success, true);

        // Attend la finalisation (sortie de ffmpeg + réécriture de l'index)
        let done = null;
        for (let i = 0; i < 60; i++) {
            const list = await api.get('/api/recordings');
            done = list.data.recordings.find((r) => r.id === rec.id);
            if (done && done.status !== 'recording') break;
            await new Promise((r) => setTimeout(r, 200));
        }
        assert.ok(done, 'enregistrement présent dans la liste');
        assert.equal(done.status, 'done', done.error || 'statut inattendu');
        assert.ok(done.playable, 'lisible');
        assert.ok(done.bytes > 64 * 1024, `fichier non vide (${done.bytes} o)`);

        // Lecture complète : MP4 lisible nativement
        const full = await fetch(`${smv.url}/api/recordings/${rec.id}/stream`, {headers: {Cookie: api.cookie}});
        assert.equal(full.status, 200);
        assert.equal(full.headers.get('content-type'), 'video/mp4');
        assert.equal(full.headers.get('accept-ranges'), 'bytes');
        const buf = Buffer.from(await full.arrayBuffer());
        assert.ok(buf.slice(4, 8).toString() === 'ftyp', 'boîte MP4 ftyp présente');

        // Requête Range : 206 partiel
        const part = await fetch(`${smv.url}/api/recordings/${rec.id}/stream`, {headers: {Cookie: api.cookie, Range: 'bytes=0-99'}});
        assert.equal(part.status, 206);
        assert.equal(part.headers.get('content-length'), '100');
        assert.match(part.headers.get('content-range'), /^bytes 0-99\//);

        // Téléchargement : pièce jointe nommée, fichier complet SANS Range
        // (annoncer Accept-Ranges sur un mp4 en pièce jointe fait télécharger
        // iPhone en double). Range n'est servi que pour la lecture.
        const dl = await fetch(`${smv.url}/api/recordings/${rec.id}/download`, {headers: {Cookie: api.cookie}});
        assert.equal(dl.status, 200);
        assert.match(dl.headers.get('content-disposition') || '', /attachment.*Mon direct/);
        assert.equal(dl.headers.get('accept-ranges'), null, 'pas d\'Accept-Ranges sur le téléchargement');
        assert.equal(dl.headers.get('content-length'), String(done.bytes), 'fichier complet');
        const rng = await fetch(`${smv.url}/api/recordings/${rec.id}/download`, {headers: {Cookie: api.cookie, Range: 'bytes=0-99'}});
        assert.equal(rng.status, 200, 'le téléchargement ignore Range (pas de 206)');
        await dl.arrayBuffer();
        await rng.arrayBuffer();

        // Un autre compte ne voit pas / n'accède pas à l'enregistrement
        const mallory = client(smv.url);
        await mallory.post('/api/register', {username: 'mallory-dvr', password: 'motdepasse'});
        const theirs = await mallory.get('/api/recordings');
        assert.ok(!theirs.data.recordings.some((r) => r.id === rec.id), 'invisible pour autrui');
        const steal = await fetch(`${smv.url}/api/recordings/${rec.id}/stream`, {headers: {Cookie: mallory.cookie}});
        assert.equal(steal.status, 404, 'inaccessible pour autrui');

        // Suppression
        const del = await api.del(`/api/recordings/${rec.id}`);
        assert.equal(del.data.success, true);
        const after = await api.get('/api/recordings');
        assert.ok(!after.data.recordings.some((r) => r.id === rec.id), 'retiré de la liste');
    });

    await t.test('surveillance : vérification manuelle et notification', async () => {
        const started = await api.post('/api/monitor/run', {});
        assert.equal(started.status, 200, JSON.stringify(started.data));
        const result = await waitForJob(api, started.data.jobId);
        assert.equal(result.status, 'done', result.error);
        assert.ok(result.result.total >= 1, 'au moins une source testée');
        assert.ok(result.result.ok >= 1, 'une chaîne démarre sans erreur');

        const notif = await api.get('/api/notifications');
        assert.equal(notif.status, 200);
        assert.ok(notif.data.items.length >= 1, 'une notification créée');
        assert.equal(notif.data.unread, notif.data.items.length);
        assert.match(notif.data.items[0].title, /OK/);
        assert.deepEqual(notif.data.monitor.times, ['12:00', '20:00']);

        const read = await api.post('/api/notifications/read', {});
        assert.equal(read.data.unread, 0);
    });

    await t.test('surveillance : les notifications restent privées à chaque compte', async () => {
        const bob = client(smv.url);
        await bob.post('/api/register', {username: 'bob-notif', password: 'motdepasse'});
        const notif = await bob.get('/api/notifications');
        assert.equal(notif.status, 200);
        assert.equal(notif.data.items.length, 0, 'aucune notification d\'un autre compte');
    });

    await t.test('transcodage HLS : MPEG-2 réencodé en H.264 pour l\'iPhone', async () => {
        const res = await api.post(`/api/sources/${sourceId}/play`, {key: 'live:101', quality: '480p'});
        assert.equal(res.data.transcodeRequired, true);
        const playlist = await fetch(smv.url + res.data.hlsUrl);
        assert.equal(playlist.status, 200, await playlist.clone().text());
        const text = await playlist.text();
        assert.match(text, /#EXTINF/);
        const segment = text.split('\n').find((l) => l && !l.startsWith('#'));
        const base = res.data.hlsUrl.replace(/index\.m3u8$/, '');
        const seg = await fetch(smv.url + base + segment);
        assert.equal(seg.status, 200);
        assert.ok((await seg.arrayBuffer()).byteLength > 1000);
        const sys = await api.get('/api/system');
        assert.ok(sys.data.streams.some((s) => s.transcoding && s.quality === '480p'));
        await api.del(`/api/play/${res.data.id}`);
    });

    await t.test('favoris et PIN parental', async () => {
        const fav = await api.put(`/api/sources/${sourceId}/favorites`, {keys: ['live:100', 'inconnu']});
        assert.deepEqual(fav.data.favorites, ['live:100']);
        await api.patch(`/api/sources/${sourceId}`, {pin: '1234'});
        let res = await api.get(`/api/sources/${sourceId}/library`);
        assert.equal(res.status, 403);
        assert.equal(res.data.pinRequired, true);
        res = await api.get(`/api/sources/${sourceId}/library`, {'X-Source-Pin': '0000'});
        assert.equal(res.status, 403);
        res = await api.get(`/api/sources/${sourceId}/library`, {'X-Source-Pin': '1234'});
        assert.equal(res.status, 200);
        assert.deepEqual(res.data.favorites, ['live:100']);
        const list = await api.get('/api/sources');
        assert.equal(list.data[0].locked, true);
        assert.ok(!JSON.stringify(list.data).includes('1234'), 'PIN jamais renvoyé');
    });

    await t.test('liste M3U par URL : identifiants masqués', async () => {
        const created = await api.post('/api/sources', {type: 'm3u', name: 'Liste', m3uUrl: `${iptv.url}/list.m3u?username=u&password=secret`});
        const job = await waitForJob(api, created.data.jobId);
        assert.equal(job.status, 'done', job.error);
        const list = await api.get('/api/sources');
        const m3u = list.data.find((s) => s.type === 'm3u');
        assert.match(m3u.m3uUrl, /password=\*\*\*/);
        const lib = await api.get(`/api/sources/${m3u.id}/library`);
        assert.equal(lib.data.live[0].name, 'Chaîne M3U, info');
        const play = await api.post(`/api/sources/${m3u.id}/play`, {key: lib.data.vod[0].key});
        assert.equal(play.data.kind, 'mp4');
    });

    await t.test('images distantes relayées (contenu mixte HTTPS)', async () => {
        const res = await fetch(`${smv.url}/api/img?u=${encodeURIComponent(`${iptv.url}/logo.png`)}`, {headers: {Cookie: api.cookie}});
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'image/png');
        const anon = await fetch(`${smv.url}/api/img?u=${encodeURIComponent(`${iptv.url}/logo.png`)}`);
        assert.equal(anon.status, 401);
    });

    await t.test('interface servie avec CSP, routes client renvoyées vers index.html', async () => {
        const home = await fetch(`${smv.url}/`);
        assert.equal(home.status, 200);
        assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
        const deep = await fetch(`${smv.url}/films`);
        assert.equal(deep.status, 200);
        const traversal = await fetch(`${smv.url}/%2e%2e/package.json`);
        assert.notEqual(traversal.status, 200);
        const vendor = await fetch(`${smv.url}/vendor/hls.min.js`);
        assert.equal(vendor.status, 200);
    });

    await t.test('comptes : inscription libre, sources séparées, réglages réservés à l\'admin', async () => {
        let res = await client(smv.url).get('/api/session');
        assert.equal(res.data.signupEnabled, true);

        const bob = client(smv.url);
        res = await bob.post('/api/register', {username: 'bob', password: 'court'});
        assert.equal(res.status, 400, 'mot de passe trop court');
        res = await bob.post('/api/register', {username: 'Admin', password: 'motdepasse'});
        assert.equal(res.status, 400, 'identifiant déjà pris');
        res = await bob.post('/api/register', {username: 'bob', password: 'motdepasse'});
        assert.equal(res.status, 200);
        assert.equal(res.data.user.admin, false);

        res = await bob.get('/api/session');
        assert.deepEqual(res.data.user, {username: 'bob', admin: false});
        res = await bob.get('/api/sources');
        assert.deepEqual(res.data, [], 'nouveau compte sans source');
        res = await bob.get(`/api/sources/${sourceId}/library`);
        assert.equal(res.status, 404, 'source d\'un autre compte invisible');
        res = await bob.del(`/api/sources/${sourceId}`);
        assert.equal(res.status, 404);
        res = await bob.get('/api/settings');
        assert.equal(res.status, 403);
        res = await bob.put('/api/settings', {allowSignup: true});
        assert.equal(res.status, 403);

        res = await bob.post('/api/sources', {type: 'm3u', name: 'Liste Bob', m3uContent: '#EXTM3U\n#EXTINF:-1,Chaîne\nhttp://exemple.test/1.ts\n'});
        assert.equal(res.status, 200, JSON.stringify(res.data));
        assert.equal((await bob.get('/api/sources')).data.length, 1);
        assert.ok(!(await api.get('/api/sources')).data.some((s) => s.name === 'Liste Bob'), 'invisible pour l\'admin');
        assert.ok((await api.get('/api/sources')).data.some((s) => s.id === sourceId), 'admin garde ses sources');

        res = await api.get('/api/session');
        assert.equal(res.data.user.admin, true);
        res = await api.put('/api/settings', {allowSignup: false});
        assert.equal(res.data.allowSignup, false);
        res = await client(smv.url).post('/api/register', {username: 'carol', password: 'motdepasse'});
        assert.equal(res.status, 403, 'inscription désactivée');
        await api.put('/api/settings', {allowSignup: true});
    });

    await t.test('déconnexion de tous les appareils', async () => {
        await api.post('/api/account/logout-all');
        const res = await api.get('/api/sources');
        assert.equal(res.status, 401);
    });
});
