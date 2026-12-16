/*
 * Génère les médias de test avec ffmpeg (mire + son) : TS H.264/MP2, TS MPEG-2,
 * MKV HEVC, MP4 H.264/AAC. Résultat mis en cache dans le dossier donné.
 */
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');

function findFfmpeg() {
    const candidates = [process.env.SMV_FFMPEG_PATH, 'ffmpeg'];
    try {
        candidates.push(require('ffmpeg-static'));
    } catch (_) {
    }
    return candidates.find((c) => c && spawnSync(c, ['-version']).status === 0) || null;
}

function generateMedia(dir) {
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) return null;
    fs.mkdirSync(dir, {recursive: true});
    const source = ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440'];
    const outputs = {
        'live.ts': ['-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-c:a', 'mp2', '-f', 'mpegts'],
        'mpeg2.ts': ['-t', '12', '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'mpegts'],
        'movie_hevc.mkv': ['-t', '10', '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error', '-c:a', 'ac3'],
        'movie.mp4': ['-t', '10', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-movflags', '+faststart'],
    };
    for (const [name, args] of Object.entries(outputs)) {
        const target = path.join(dir, name);
        if (fs.existsSync(target) && fs.statSync(target).size > 0) continue;
        const out = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...source, ...args, target]);
        if (out.status !== 0) throw new Error(`ffmpeg (${name}) : ${out.stderr}`);
    }

    // Film multipiste : 2 pistes audio (FR/EN) + 1 piste de sous-titres (FR).
    // Sert à tester la sélection des pistes et la conversion en WebVTT.
    const multi = path.join(dir, 'movie_multi.mkv');
    if (!(fs.existsSync(multi) && fs.statSync(multi).size > 0)) {
        const srt = path.join(dir, 'subs_fr.srt');
        fs.writeFileSync(srt, '1\n00:00:00,500 --> 00:00:03,000\nBonjour le monde\n\n2\n00:00:04,000 --> 00:00:07,000\nSous-titre de test\n');
        const out = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25',
            '-f', 'lavfi', '-i', 'sine=frequency=440',
            '-f', 'lavfi', '-i', 'sine=frequency=880',
            '-i', srt,
            '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s',
            '-metadata:s:a:0', 'language=fre', '-metadata:s:a:0', 'title=Français',
            '-metadata:s:a:1', 'language=eng', '-metadata:s:a:1', 'title=English',
            '-metadata:s:s:0', 'language=fre',
            '-t', '10', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-c:s', 'srt',
            multi]);
        if (out.status !== 0) throw new Error(`ffmpeg (movie_multi.mkv) : ${out.stderr}`);
    }
    return {dir, ffmpeg};
}

module.exports = {generateMedia, findFfmpeg};

if (require.main === module) {
    const result = generateMedia(path.resolve(process.argv[2] || 'test-media'));
    console.log(result ? `Médias générés dans ${result.dir}` : 'ffmpeg introuvable');
}
