/*
 * Faux fournisseur IPTV pour les tests : portail Stalker, liste M3U, flux TS
 * en direct (débit régulé), fichiers VOD (Range), HLS, images et refus.
 *
 *   const iptv = await startFakeIptv({mediaDir});   // iptv.url, iptv.log, iptv.close()
 *   node test/fixtures/fake-iptv.js <mediaDir> [port]  (serveur autonome)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

// PNG 1×1 rouge
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');

function startFakeIptv({mediaDir, port = 0, channels = 450} = {}) {
    const log = [];
    // Interrupteurs de comportement pour les tests (ex. couper le direct)
    const state = {dropLiveAfterBurst: false};
    // Jetons numérotés : revokeTokens() invalide ceux déjà émis (jeton expiré)
    let tokenSeq = 0;
    let minToken = 0;
    const file = (name) => path.join(mediaDir, name);

    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        log.push({path: u.pathname, query: u.search, headers: req.headers});
        const host = req.headers.host;
        const json = (js) => {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({js}));
        };

        if (u.pathname === '/logo.png') {
            res.writeHead(200, {'Content-Type': 'image/png'});
            res.end(PNG);
            return;
        }
        if (u.pathname === '/list.m3u') {
            res.writeHead(200, {'Content-Type': 'audio/x-mpegurl'});
            res.end([
                '#EXTM3U',
                `#EXTINF:-1 tvg-logo="http://${host}/logo.png" group-title="FR | Info",Chaîne M3U, info`,
                `http://${host}/play/live.php?stream=1&extension=ts`,
                '#EXTINF:-1 group-title="Films",Film M3U',
                `http://${host}/movie/user/pass/2.mp4`,
            ].join('\n'));
            return;
        }

        // Tout le reste exige la MAC comme un vrai portail
        if (!/mac=/.test(req.headers.cookie || '') && !/mac=/.test(u.search)) {
            res.writeHead(403);
            res.end('no mac');
            return;
        }

        if (u.pathname === '/c/portal.php') {
            const q = u.searchParams;
            const action = q.get('action');
            const type = q.get('type');
            if (action === 'handshake') return json({token: `TOK${++tokenSeq}`});
            const tokenNum = Number(/Bearer TOK(\d+)/.exec(req.headers.authorization || '')?.[1]);
            if (!tokenNum || tokenNum < minToken) {
                res.writeHead(401);
                res.end('auth');
                return;
            }
            if (action === 'get_profile') return json({id: 1});
            if (action === 'get_genres') return json([{id: '1', title: 'FR | GENERAL'}, {id: '2', title: 'UK | SPORT'}]);
            if (action === 'get_categories' && type === 'vod') return json([{id: '10', title: 'FR | FILMS'}, {id: '11', title: 'DE | FILME'}]);
            if (action === 'get_categories' && type === 'series') return json([{id: '20', title: 'FR | SERIES'}]);
            if (action === 'get_short_epg') {
                const now = Math.floor(Date.now() / 1000);
                const size = Number(q.get('size')) || 4;
                const base = [
                    {name: 'Journal', descr: 'Les infos', start_timestamp: now - 600, stop_timestamp: now + 1200},
                    {name: 'Météo', descr: 'Prévisions', start_timestamp: now + 1200, stop_timestamp: now + 1500},
                    {name: 'Film du soir', descr: 'Un grand classique', start_timestamp: now + 1500, stop_timestamp: now + 7500},
                    {name: 'Débat', descr: '', start_timestamp: now + 7500, stop_timestamp: now + 9300},
                ];
                return json(base.slice(0, Math.max(2, size)));
            }
            if (action === 'get_ordered_list') {
                const page = Number(q.get('p')) || 1;
                if (type === 'itv' && q.get('genre') === '1') {
                    const all = Array.from({length: channels}, (_, i) => ({
                        id: String(100 + i), name: `FR: Chaîne ${i + 1}`, number: String(i + 1),
                        cmd: `ffmpeg http://localhost/ch/${100 + i}`, logo: i === 0 ? '/logos/1.png' : '', tv_genre_id: '1',
                    }));
                    all[1].cmd = 'ffmpeg http://localhost/ch/mpeg2';
                    all[2].cmd = 'ffmpeg http://localhost/ch/blocked';
                    // Portails dont la liste contient déjà l'URL complète avec jeton
                    all[3].cmd = `ffmpeg http://${host}/play/live.php?mac=00:1A:79:00:00:01&stream=103&extension=ts&play_token=LIST103`;
                    all[4].cmd = `ffmpeg http://${host}/play/live.php?mac=00:1A:79:00:00:01&stream=104&extension=ts&play_token=LIST104`;
                    all[5].cmd = `ffmpeg http://${host}/play/live.php?mac=00:1A:79:00:00:01&stream=105&extension=ts&play_token=STALE105`;
                    return json({total_items: all.length, data: all.slice((page - 1) * 200, page * 200)});
                }
                if (type === 'itv' && q.get('genre') === '2') {
                    return json({total_items: 1, data: page > 1 ? [] : [{id: '900', name: 'UK Sport', cmd: 'ffmpeg http://localhost/ch/900', tv_genre_id: '2'}]});
                }
                if (type === 'vod') {
                    return json({total_items: 3, data: page > 1 ? [] : [
                        {id: '900', name: 'Film HEVC', cmd: '/media/file_900.mkv', screenshot_uri: `http://${host}/logo.png`, year: '2020', description: 'Un film'},
                        {id: '901', name: 'Film MP4', cmd: '/media/file_901.mp4'},
                        {id: '902', name: 'Film Multipiste', cmd: '/media/file_902.mkv'},
                    ]});
                }
                // Portail « Ministra 5 » pour la série 800 : series_id ignoré (catalogue renvoyé),
                // saisons via movie_id, épisodes via season_id, saisons FR et EN mélangées
                if (type === 'series' && q.get('movie_id') === '800') {
                    const season = q.get('season_id');
                    if (season === '0') {
                        return json({total_items: 3, data: page > 1 ? [] : [
                            {id: '800:1', name: 'Saison 1 [FR]', is_season: true},
                            {id: '800:2', name: 'Saison 2 [FR]', is_season: true},
                            {id: '800:3', name: 'Season 1 [EN]', is_season: true},
                        ]});
                    }
                    const n = Number(season.split(':')[1]);
                    const all = Array.from({length: 20}, (_, i) => ({
                        id: `${season}:${i + 1}`, name: `Episode ${i + 1}`, series_number: i + 1, is_episode: true,
                        cmd: `/media/series_800_s${n}_e${i + 1}`,
                    }));
                    return json({total_items: all.length, data: all.slice((page - 1) * 14, page * 14)});
                }
                if (type === 'series' && q.get('series_id') && q.get('series_id') !== '700') {
                    return json({total_items: 5000, data: Array.from({length: 14}, (_, i) => ({id: String(5000 + (page - 1) * 14 + i), name: 'Autre série', series: [1, 2]}))});
                }
                if (type === 'series' && q.get('series_id')) {
                    // Format « Ministra » : une entrée par saison, épisodes dans « series »
                    return json({total_items: 2, data: page > 1 ? [] : [
                        {id: '700:1', name: 'Saison 1', series: [1, 2, 3], cmd: '/media/series_700_s1'},
                        {id: '700:2', name: 'Saison 2', series: [1, 2], cmd: '/media/series_700_s2'},
                    ]});
                }
                if (type === 'series') {
                    return json({total_items: 2, data: page > 1 ? [] : [
                        {id: '700', name: 'Série Test', cmd: '/media/series_700'},
                        {id: '800', name: 'Série Ministra', cmd: '/media/series_800'},
                    ]});
                }
                return json({total_items: 0, data: []});
            }
            if (action === 'create_link') {
                const cmd = q.get('cmd') || '';
                // Commande « URL complète » non reconnue : lien sans identifiant, jeton inutilisable
                const empty = (token) => json({id: null, cmd: `ffmpeg http://${host}/play/live.php?mac=00:1A:79:00:00:01&stream=&extension=ts&play_token=${token}`});
                if (/stream=105&|localhost\/ch\/105_/.test(cmd)) return empty('PORTAL105');
                if (/\/play\/live\.php/.test(cmd) || /localhost\/ch\/104_/.test(cmd)) return empty('EMPTY');
                if (/localhost\/ch\/103_/.test(cmd)) return json({id: '103', cmd: `ffmpeg http://${host}/play/live.php?mac=00:1A:79:00:00:01&stream=103&extension=ts&play_token=GOOD103`});
                if (/mpeg2/.test(cmd)) return json({cmd: `ffmpeg http://${host}/live/mpeg2`});
                if (/blocked/.test(cmd)) return json({cmd: `ffmpeg http://${host}/blocked`});
                if (/\/ch\//.test(cmd)) return json({cmd: `ffmpeg http://${host}/play/live.php?stream=1&extension=ts&play_token=abc`});
                if (/902/.test(cmd)) return json({cmd: `http://${host}/movie/3.mkv`});
                if (/901/.test(cmd)) return json({cmd: `http://${host}/movie/2.mp4`});
                if (/series_700/.test(cmd)) return json({cmd: `http://${host}/movie/2.mp4?series=${q.get('series')}`});
                return json({cmd: `http://${host}/movie/1.mkv`});
            }
            return json(null);
        }

        if (u.pathname === '/blocked') {
            res.writeHead(456, {'Content-Type': 'text/html; charset=UTF-8', Server: 'nginx/1.28.0'});
            res.end('');
            return;
        }

        // Jeton émis pour un lien sans identifiant de flux : refusé comme par le vrai CDN
        if (u.pathname === '/play/live.php' && ['EMPTY', 'STALE105'].includes(u.searchParams.get('play_token'))) {
            res.writeHead(456, {'Content-Type': 'text/html; charset=UTF-8', Server: 'CDN PROXY SERVICE'});
            res.end('');
            return;
        }

        if (u.pathname === '/play/live.php' || u.pathname === '/live/mpeg2') {
            const data = fs.readFileSync(file(u.pathname === '/live/mpeg2' ? 'mpeg2.ts' : 'live.ts'));
            res.writeHead(200, {'Content-Type': 'application/octet-stream'});
            const rate = data.length / 12;
            const chunk = Math.max(188, Math.round(rate / 10));
            let off = 0;
            // 3 s d'avance puis temps réel
            const send = (n) => {
                const start = off % data.length;
                res.write(data.subarray(start, Math.min(data.length, start + n)));
                off += n;
            };
            send(chunk * 30);
            // Simule un fournisseur qui coupe la connexion après la rafale initiale
            // (comportement courant des liens live Stalker).
            if (state.dropLiveAfterBurst) {
                log.push({path: 'DROP ' + u.pathname, query: u.search});
                res.end();
                return;
            }
            const timer = setInterval(() => {
                if (res.destroyed) return clearInterval(timer);
                send(chunk);
            }, 100);
            req.on('close', () => {
                clearInterval(timer);
                log.push({path: 'CLOSED ' + u.pathname});
            });
            return;
        }

        const files = {'/movie/1.mkv': 'movie_hevc.mkv', '/movie/2.mp4': 'movie.mp4', '/movie/user/pass/2.mp4': 'movie.mp4', '/movie/3.mkv': 'movie_multi.mkv'};
        const name = files[u.pathname];
        if (!name) {
            res.writeHead(404);
            res.end();
            return;
        }
        const p = file(name);
        const size = fs.statSync(p).size;
        const type = name.endsWith('.mp4') ? 'video/mp4' : 'video/x-matroska';
        const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
        if (m) {
            const start = Number(m[1]);
            const end = m[2] ? Number(m[2]) : size - 1;
            res.writeHead(206, {'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes'});
            fs.createReadStream(p, {start, end}).pipe(res);
            return;
        }
        res.writeHead(200, {'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes'});
        fs.createReadStream(p).pipe(res);
    });

    return new Promise((resolve) => {
        server.listen(port, process.env.FAKE_IPTV_HOST || '127.0.0.1', () => {
            const url = `http://${process.env.FAKE_IPTV_HOST || '127.0.0.1'}:${server.address().port}`;
            const revokeTokens = () => {
                minToken = tokenSeq + 1;
            };
            resolve({url, log, server, revokeTokens, state, close: () => new Promise((r) => server.close(() => r()))});
        });
    });
}

module.exports = {startFakeIptv};

if (require.main === module) {
    const [mediaDir, port] = process.argv.slice(2);
    startFakeIptv({mediaDir: path.resolve(mediaDir), port: Number(port) || 9400}).then(({url}) => console.log(`Faux IPTV : ${url}`));
}
