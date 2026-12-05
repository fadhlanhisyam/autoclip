// AutoClip FILM: recap a film ("alur cerita film") with an AI narrator.
//  1. film from a file on this PC or a YouTube link
//  2. dialogue transcribed (Whisper, free) so the AI knows what happens when
//  3. AI writes an original narration split into parts (NASKAH.txt, editable)
//  4. free neural voice (Microsoft Edge: Ardi / Gadis) reads it
//  5. matching film footage, film sound muted except short original-audio moments
//  6. output: vertical parts (TikTok/Shorts) and/or one long 16:9 video + subtitles
// Free: yt-dlp + ffmpeg on this PC, Whisper/Gemini through the user's AutoClip site.

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildAss } from './lib/captions.mjs';
import { recapToText, textToRecap, fmtTime } from './lib/recap.mjs';
import { synthesize, VOICES } from './lib/edgetts.mjs';
import { driveReady, uploadFolder } from './lib/gdrive.mjs';
import { audioExtractArgs, audioChunkArgs } from './lib/commands.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const exe = (n) => (process.platform === 'win32' ? `${n}.exe` : n);
const readJson = (p, d) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, ''));
  } catch {
    return d;
  }
};

const cfg = { site: 'https://autoclip-gray.vercel.app', password: '', ...readJson(path.join(HERE, 'config.json'), {}) };
const FILM_CFG = path.join(HERE, 'film.json');
const f = {
  format: 3, // 1 short berseri, 2 panjang, 3 keduanya
  voice: 'ardi',
  rate: '+10%',
  watermark: '',
  language: 'auto', // language of the film's dialogue (Whisper)
  chapters: 0, // 0 = automatic (~1 part per 12 film minutes)
  partSeconds: 90, // length of each vertical part
  ...readJson(FILM_CFG, {}),
};
const saveF = () => fs.writeFileSync(FILM_CFG, JSON.stringify(f, null, 2));

// command-line options (Telegram bot): --bot --source X --format 1|2|3 --title T --result FILE
const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};
const BOT = argv.includes('--bot');
const RESULT_FILE = arg('--result');

const TOOLS = cfg.toolsDir || path.join(ROOT, 'tools');
const YTDLP = cfg.ytdlp || path.join(TOOLS, exe('yt-dlp'));
const FFMPEG = cfg.ffmpeg || path.join(TOOLS, exe('ffmpeg'));
const FFPROBE = cfg.ffprobe || path.join(TOOLS, exe('ffprobe'));
const RCLONE = cfg.rclone || path.join(TOOLS, exe('rclone'));
const FONT = cfg.font || path.join(ROOT, 'public', 'fonts', 'Poppins-Bold.ttf');
const OUT_ROOT = cfg.filmOutDir || path.join(os.homedir(), 'Videos', 'AutoClip Film');
const WORK = path.join(HERE, 'work');
const CACHE = path.join(HERE, 'cache');

const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
const LOGFILE = path.join(HERE, 'logs', `film-${today}.log`);
function log(...a) {
  const t = new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour12: false });
  console.log(`[${t}]`, ...a);
  try {
    fs.mkdirSync(path.dirname(LOGFILE), { recursive: true });
    fs.appendFileSync(LOGFILE, `[${t}] ${a.map(String).join(' ')}\r\n`);
  } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeName = (s, n = 80) => (s || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, n) || 'film';
const lastLine = (t) => String(t || '').trim().split(/\r?\n/).filter(Boolean).pop()?.slice(0, 300) || '';
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
const ytId = (s) => (/(?:v=|youtu\.be\/|shorts\/|live\/)([\w-]{11})/.exec(s) || [])[1];

// ---------- input ----------
let rl;
let lines;
async function ask(q) {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, terminal: false });
    lines = rl[Symbol.asyncIterator]();
  }
  process.stdout.write(q);
  const { value } = await lines.next();
  return (value ?? '').trim();
}

// ---------- processes ----------
function run(cmd, args, { cwd } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, windowsHide: true });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => resolve({ code: -1, out, err: String(e) }));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
async function ytdlp(args) {
  let r = await run(YTDLP, ['--no-progress', '--ffmpeg-location', TOOLS, '--js-runtimes', `node:${process.execPath}`, ...args]);
  if (r.code !== 0 && /no such option.*js-runtimes/i.test(r.err)) r = await run(YTDLP, ['--no-progress', '--ffmpeg-location', TOOLS, ...args]);
  return r;
}
async function ffmpeg(args, cwd) {
  const r = await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args], { cwd });
  if (r.code !== 0) throw new Error(`ffmpeg gagal: ${r.err.slice(-600)}`);
}
async function probe(file) {
  const r = await run(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  if (r.code !== 0) throw new Error(`file tidak bisa dibaca: ${r.err.slice(-300)}`);
  const j = JSON.parse(r.out);
  const v = (j.streams || []).find((s) => s.codec_type === 'video');
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  return { w: v?.width, h: v?.height, duration: Number(j.format?.duration || 0), hasAudio: !!a };
}

async function api(pathname, init = {}, tries = 3) {
  let last;
  let waited = 0;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(cfg.site.replace(/\/$/, '') + pathname, {
        ...init,
        headers: { ...(init.headers || {}), 'x-app-password': cfg.password },
        signal: AbortSignal.timeout(330000),
      });
      const text = await res.text();
      let data = {};
      try {
        data = JSON.parse(text);
      } catch {}
      if (res.status === 401) throw Object.assign(new Error('Password AutoClip salah. Jalankan SETUP-WORKER.bat lagi.'), { fatal: true });
      if (res.ok) return data;
      if (res.status === 429 && data.retryAfter) {
        const sec = Math.min(Number(data.retryAfter) + 15, 3 * 3600);
        if (data.daily && sec > 3600) {
          throw Object.assign(new Error(`Kuota transkrip harian Groq (gratis) habis. Jalankan lagi ±${Math.ceil(sec / 3600)} jam lagi — transkrip yang sudah jadi tersimpan.`), { fatal: true });
        }
        if (waited + sec > 4 * 3600) throw Object.assign(new Error('Kuota transkrip Groq habis terlalu lama.'), { fatal: true });
        log(`  ⏳ Batas gratis transkrip (±2 jam audio per jam) tercapai. Menunggu ${Math.ceil(sec / 60)} menit, lalu lanjut otomatis… (biarkan jendela ini terbuka)`);
        await sleep(sec * 1000);
        waited += sec;
        i--;
        continue;
      }
      last = new Error(data.error || `HTTP ${res.status}: ${text.slice(0, 200)}`);
    } catch (e) {
      if (e.fatal) throw e;
      last = e;
    }
    log(`  ! ${pathname} gagal (percobaan ${i + 1}/${tries}): ${String(last.message).slice(0, 200)}`);
    await sleep(10000 * (i + 1));
  }
  throw last;
}

// ---------- voice ----------
const voiceId = () => VOICES[f.voice] || f.voice || VOICES.ardi;

// Windows' own voice as a last resort (only if an Indonesian voice is installed)
async function sapiTTS(text, wavFile) {
  if (process.platform !== 'win32') throw new Error('suara cadangan hanya untuk Windows');
  const txt = wavFile + '.txt';
  fs.writeFileSync(txt, text, 'utf8');
  const ps = `Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; $v=$s.GetInstalledVoices()|?{$_.VoiceInfo.Culture.Name -eq 'id-ID'}|select -First 1; if(-not $v){exit 3}; $s.SelectVoice($v.VoiceInfo.Name); $s.Rate=1; $s.SetOutputToWaveFile('${wavFile.replace(/'/g, "''")}'); $s.Speak([IO.File]::ReadAllText('${txt.replace(/'/g, "''")}')); $s.Dispose()`;
  const r = await run('powershell.exe', ['-NoProfile', '-Command', ps]);
  fs.rmSync(txt, { force: true });
  if (r.code === 3) throw new Error('suara Indonesia bawaan Windows tidak terpasang');
  if (r.code !== 0 || !fs.existsSync(wavFile)) throw new Error('suara Windows gagal');
}
let useSapi = false;

// text -> { file (audio), words: [{word,start,end}], dur } ; cached per text + voice
async function tts(text) {
  const dir = path.join(CACHE, 'tts');
  fs.mkdirSync(dir, { recursive: true });
  const key = hash(`${voiceId()}|${f.rate}|${useSapi}|${text}`);
  const meta = path.join(dir, `${key}.json`);
  const cached = readJson(meta, null);
  if (cached && fs.existsSync(cached.file)) return cached;
  let file;
  let words = [];
  if (!useSapi) {
    let lastErr;
    for (let i = 0; i < 4 && !file; i++) {
      try {
        const r = await synthesize(text, { voice: voiceId(), rate: f.rate });
        file = path.join(dir, `${key}.mp3`);
        fs.writeFileSync(file, r.audio);
        words = r.words;
      } catch (e) {
        lastErr = e;
        await sleep(3000 * (i + 1));
      }
    }
    if (!file) throw new Error(`suara AI gagal: ${lastErr?.message}`);
  } else {
    file = path.join(dir, `${key}.wav`);
    await sapiTTS(text, file);
  }
  const p = await probe(file);
  const dur = p.duration || 1;
  if (!words.length) {
    // no word timings (Windows voice): spread the words over the audio
    const ws = text.split(/\s+/).filter(Boolean);
    const total = ws.reduce((a, w) => a + w.length + 1, 0);
    let t = 0;
    words = ws.map((w) => {
      const len = ((w.length + 1) / total) * dur;
      const o = { word: w, start: t, end: t + len * 0.9 };
      t += len;
      return o;
    });
  }
  const out = { file, words, dur };
  fs.writeFileSync(meta, JSON.stringify(out));
  return out;
}

async function checkVoice() {
  try {
    await synthesize('Tes suara.', { voice: voiceId(), rate: f.rate });
    return true;
  } catch (e) {
    log(`  ! Suara AI Microsoft tidak bisa dihubungi (${e.message}).`);
    try {
      const tmp = path.join(os.tmpdir(), `autoclip-sapi-${Date.now()}.wav`);
      await sapiTTS('Tes suara.', tmp);
      fs.rmSync(tmp, { force: true });
      useSapi = true;
      log('  → Memakai suara bawaan Windows sebagai cadangan (kurang natural).');
      return true;
    } catch (e2) {
      throw Object.assign(new Error(`Suara AI tidak tersedia: ${e.message}. Cek koneksi internet lalu coba lagi; kalau tetap HTTP 403, Microsoft mengubah sistemnya lagi (kabari Claude untuk update).`), { fatal: true });
    }
  }
}

// ---------- source ----------
async function getFilm(source, dir) {
  const id = ytId(source);
  if (id) {
    const file = path.join(CACHE, 'films', `${id}.mp4`);
    let title = '';
    const r0 = await ytdlp(['--skip-download', '--print', '%(title)s', `https://www.youtube.com/watch?v=${id}`]);
    title = lastLine(r0.out);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      log('  Download film dari YouTube (bisa lama)…');
      const r = await ytdlp([
        '-f', 'bv*[height<=1080][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]/b',
        '--merge-output-format', 'mp4',
        '-o', path.join(path.dirname(file), `${id}.%(ext)s`),
        `https://www.youtube.com/watch?v=${id}`,
      ]);
      if (!fs.existsSync(file)) throw new Error(`download gagal: ${lastLine(r.err)}`);
    }
    return { file, key: id, title, url: `https://www.youtube.com/watch?v=${id}` };
  }
  const file = source.replace(/^["']|["']$/g, '').trim();
  if (!fs.existsSync(file)) throw new Error(`file tidak ditemukan: ${file}`);
  const st = fs.statSync(file);
  return { file, key: hash(`${path.resolve(file)}|${st.size}`), title: path.basename(file).replace(/\.[^.]+$/, '').replace(/[._]+/g, ' ').replace(/\b(1080p|720p|2160p|x264|x265|hevc|web-?dl|bluray|webrip)\b.*$/i, '').trim() };
}

async function transcribe(film, key, duration, dir) {
  const cacheFile = path.join(CACHE, `film-${key}.json`);
  const cache = readJson(cacheFile, {});
  if (cache.done) return cache.segments;
  await ffmpeg(audioExtractArgs(film, 'speech.mp3'), dir);
  const CH = 480;
  const parts = Math.ceil(duration / CH);
  const segments = [];
  for (let i = 0, s0 = 0; s0 < duration; i++, s0 += CH) {
    const k = String(s0);
    let t = cache[k];
    if (!t) {
      const name = `chunk_${i}.mp3`;
      await ffmpeg(audioChunkArgs('speech.mp3', s0, CH, name), dir);
      const buf = fs.readFileSync(path.join(dir, name));
      if (buf.length < 2000) continue;
      log(`  Transkrip dialog film ${i + 1}/${parts}…`);
      const fd = new FormData();
      fd.append('file', new Blob([buf], { type: 'audio/mpeg' }), name);
      fd.append('language', f.language || 'auto');
      const r = await api('/api/transcribe', { method: 'POST', body: fd });
      t = { segments: r.segments };
      cache[k] = t;
      fs.mkdirSync(CACHE, { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify(cache));
    }
    segments.push(...t.segments.map((x) => ({ start: x.start + s0, end: x.end + s0, text: x.text })));
  }
  cache.done = true;
  cache.segments = segments;
  fs.writeFileSync(cacheFile, JSON.stringify({ done: true, segments }));
  return segments;
}

// ---------- review the script ----------
async function reviewScript(file) {
  if (BOT) {
    console.log(`@@NASKAH ${file}`);
    const a = (await ask('')).toLowerCase();
    if (a === 'batal') throw Object.assign(new Error('dibatalkan dari Telegram'), { fatal: true });
    return;
  }
  if (process.platform === 'win32') spawn('notepad.exe', [file], { detached: true, stdio: 'ignore' }).unref();
  console.log(`
  NASKAH sudah jadi dan dibuka di Notepad:
    ${file}
  Silakan baca. Boleh diedit (ubah kalimat, hapus baris, hapus/geser [ASLI ...]).
  Setelah selesai: simpan (Ctrl+S), kembali ke sini, tekan Enter untuk mulai membuat video.
  (Ketik  batal  lalu Enter untuk berhenti.)`);
  const a = (await ask('> ')).toLowerCase();
  if (a === 'batal') throw Object.assign(new Error('dibatalkan'), { fatal: true });
}

// ---------- render ----------
const OUT = {
  short: { w: 1080, h: 1920 },
  long: { w: 1920, h: 1080 },
};

function layout(kind, srcW, srcH, subs) {
  const fonts = `:fontsdir=fonts`;
  if (kind === 'long') {
    return `[0:v]scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30${subs ? `,ass=${subs}${fonts}` : ''}[v]`;
  }
  return (
    `[0:v]split[a][b];` +
    `[a]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=20:2,eq=brightness=-0.15[bg];` +
    `[b]scale=1080:-2[fg];` +
    `[bg][fg]overlay=0:(H-h)/2,setsar=1,fps=30${subs ? `,ass=${subs}${fonts}` : ''}[v]`
  );
}

// where text goes on the 9:16 canvas (captions.mjs uses 720x1280 for shorts)
function shortPositions(srcW, srcH) {
  const fgH = Math.min(1920, (1080 * srcH) / srcW);
  const k = 1280 / 1920;
  return { capY: ((1920 + fgH) / 2 + 130) * k, topY: Math.max(60, ((1920 - fgH) / 2 - 170) * k) };
}

const AUDIO_OUT = ['-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2'];
const VIDEO_OUT = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-r', '30'];
const NORM = 'loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000';

async function renderSegment(seg, kind, film, info, dir, out) {
  const { w: srcW, h: srcH, duration } = info;
  const subs = `${path.basename(out, '.mp4')}.ass`;
  const pos = shortPositions(srcW, srcH);
  const assOpts =
    kind === 'long'
      ? { playW: 1920, playH: 1080, posY: 960, fontSize: 64, maxWords: 6, uppercase: false, watermark: f.watermark }
      : { posY: pos.capY, fontSize: 50, maxWords: 4, watermark: f.watermark, topText: seg.top || '', topY: pos.topY, topSize: 40 };
  if (seg.t === 'asli') {
    const len = Math.max(1, Math.min(6, seg.end - seg.start));
    const start = Math.max(0, Math.min(seg.start, duration - len));
    fs.writeFileSync(path.join(dir, subs), buildAss([], 0, len, assOpts));
    const audio = info.hasAudio ? `[0:a]aresample=48000,aformat=channel_layouts=stereo,afade=t=in:d=0.15,afade=t=out:st=${(len - 0.2).toFixed(2)}:d=0.2,${NORM}[a]` : `anullsrc=r=48000:cl=stereo,atrim=0:${len}[a]`;
    await ffmpeg(['-y', '-ss', start.toFixed(2), '-t', len.toFixed(2), '-i', film, '-filter_complex', `${layout(kind, srcW, srcH, subs)};${audio}`, '-map', '[v]', '-map', '[a]', '-t', len.toFixed(2), ...VIDEO_OUT, ...AUDIO_OUT, out], dir);
    return len;
  }
  const v = seg.voice;
  const tempo = seg.tempo || 1; // >1 = narrator speaks a little faster so the part fits its target length
  const len = v.dur / tempo + 0.3;
  let start = seg.start;
  if (start + len > duration) start = Math.max(0, duration - len);
  const words = tempo === 1 ? v.words : v.words.map((w) => ({ ...w, start: w.start / tempo, end: w.end / tempo }));
  fs.writeFileSync(path.join(dir, subs), buildAss(words, 0, len, assOpts));
  await ffmpeg(
    ['-y', '-ss', start.toFixed(2), '-t', len.toFixed(2), '-i', film, '-i', v.file,
      '-filter_complex', `${layout(kind, srcW, srcH, subs)};[1:a]${tempo !== 1 ? `atempo=${tempo.toFixed(3)},` : ''}aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:${len.toFixed(2)},${NORM}[a]`,
      '-map', '[v]', '-map', '[a]', '-t', len.toFixed(2), ...VIDEO_OUT, ...AUDIO_OUT, out],
    dir,
  );
  return len;
}

async function renderVideo(name, segs, kind, film, info, dir, outFile, onProgress) {
  const files = [];
  let total = 0;
  for (let i = 0; i < segs.length; i++) {
    const out = path.join(dir, `${name}_${String(i).padStart(4, '0')}.mp4`);
    total += await renderSegment(segs[i], kind, film, info, dir, out);
    files.push(path.basename(out));
    onProgress && onProgress(i + 1, segs.length);
  }
  fs.writeFileSync(path.join(dir, `${name}.txt`), files.map((x) => `file '${x}'`).join('\n'));
  await ffmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', `${name}.txt`, '-c', 'copy', '-movflags', '+faststart', outFile], dir);
  for (const x of files) fs.rmSync(path.join(dir, x), { force: true });
  return total;
}

// Keep a vertical part close to its target length (e.g. 90 s):
// speed the narrator up a little (max 15%), then drop original-audio moments if still too long.
const segLen = (s, tempo = 1) => (s.t === 'asli' ? Math.max(1, Math.min(6, s.end - s.start)) : s.voice.dur / tempo + 0.3);
function fitPart(segs, target, partNo) {
  const total = () => segs.reduce((a, s) => a + segLen(s, s.tempo || 1), 0);
  if (!target || total() <= target + 2) return;
  const asli = segs.reduce((a, s) => a + (s.t === 'asli' ? segLen(s) : 0), 0);
  const voice = total() - asli;
  let tempo = voice / Math.max(1, target - asli);
  if (tempo > 1.15) {
    for (let i = segs.length - 1; i >= 0; i--) if (segs[i].t === 'asli') segs.splice(i, 1);
    tempo = total() / target;
  }
  tempo = Math.min(1.15, Math.max(1, tempo));
  for (const s of segs) if (s.t === 'vo') s.tempo = tempo;
  const t = total();
  log(`    Part ${partNo}: narasi dipercepat ${Math.round((tempo - 1) * 100)}% → ±${Math.round(t)} detik${t > target + 5 ? ` (masih lebih dari ${target} detik; pendekkan narasi part ini di NASKAH.txt kalau perlu)` : ''}`);
}

// ---------- one film ----------
async function processFilm(source, { title: titleIn, format } = {}) {
  const dir = path.join(WORK, `film-${Date.now()}`);
  fs.mkdirSync(path.join(dir, 'fonts'), { recursive: true });
  fs.copyFileSync(FONT, path.join(dir, 'fonts', 'Poppins-Bold.ttf'));
  try {
    const src = await getFilm(source, dir);
    const info = await probe(src.file);
    if (!info.duration || !info.w) throw new Error('file film tidak bisa dibaca (bukan video?)');
    const title = titleIn || src.title || 'Film';
    log(`=== ${title} (${fmtTime(info.duration)}, ${info.w}x${info.h}) ===`);

    // 1. what is said when
    log('  Transkrip dialog film (sekali saja, disimpan)…');
    const segments = info.hasAudio ? await transcribe(src.file, src.key, info.duration, dir) : [];
    log(`  ${segments.length} potongan dialog.`);

    // 2. the script
    const outDir = path.join(OUT_ROOT, today, safeName(title));
    fs.mkdirSync(outDir, { recursive: true });
    const naskah = path.join(outDir, 'NASKAH.txt');
    const recapCache = path.join(CACHE, `film-${src.key}-naskah.txt`);
    let reuse = false;
    if (fs.existsSync(recapCache)) {
      if (BOT) reuse = true;
      else reuse = (await ask('  Naskah film ini sudah pernah dibuat. Pakai lagi? (Enter = ya, b = buat baru)\n> ')).toLowerCase() !== 'b';
    }
    if (reuse) fs.copyFileSync(recapCache, naskah);
    else {
      log('  AI menulis naskah narasi (±1–3 menit)…');
      const r = await api('/api/recap', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, segments, duration: info.duration, chapters: f.chapters || undefined, notes: f.notes || '', language: 'id', partSeconds: f.partSeconds }),
      });
      if (!r.chapters?.length) throw new Error('AI tidak menghasilkan naskah');
      if (!r.title) r.title = title;
      fs.writeFileSync(naskah, recapToText(r));
      log(`  Naskah jadi: ${r.chapters.length} part (${r.provider || 'AI'}).`);
    }
    await reviewScript(naskah);
    const recap = textToRecap(fs.readFileSync(naskah, 'utf8'), { title });
    fs.copyFileSync(naskah, recapCache);
    const filmTitle = recap.title || title;

    // 3. voice for every line
    const wantShort = format === 1 || format === 3;
    const wantLong = format === 2 || format === 3;
    const texts = new Set();
    const n = recap.chapters.length;
    const partIntro = (i) => `Part ${i + 1}. ${recap.chapters[i].hook || ''}`.trim();
    const partOutro = (i) => (i < n - 1 ? `Bersambung ke part ${i + 2}.` : `Dan begitulah akhir kisah ${filmTitle}.`);
    for (const ch of recap.chapters) for (const b of ch.beats) if (b.t === 'vo') texts.add(b.text);
    if (wantShort) recap.chapters.forEach((_, i) => (texts.add(partIntro(i)), texts.add(partOutro(i))));
    if (wantLong) {
      if (recap.intro) texts.add(recap.intro);
      if (recap.outro) texts.add(recap.outro);
    }
    const list = [...texts];
    const voice = new Map();
    let doneTts = 0;
    log(`  Membuat suara narator (${list.length} kalimat, ${f.voice})…`);
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const t = list[next++];
        voice.set(t, await tts(t));
        if (++doneTts % 10 === 0 || doneTts === list.length) log(`    suara ${doneTts}/${list.length}`);
      }
    };
    await Promise.all([worker(), worker(), worker()]);

    const beatSegs = (ch) => ch.beats.map((b) => (b.t === 'vo' ? { t: 'vo', start: b.start, voice: voice.get(b.text) } : { ...b }));
    const made = [];

    // 4a. vertical parts
    if (wantShort) {
      for (let i = 0; i < n; i++) {
        const ch = recap.chapters[i];
        const vo = ch.beats.filter((b) => b.t === 'vo');
        const teaser = vo[Math.floor(vo.length / 2)] || vo[0]; // footage under the opening hook
        const last = ch.beats.at(-1);
        const top = `${filmTitle}\nPart ${i + 1}`;
        const segs = [
          { t: 'vo', start: teaser.start, voice: voice.get(partIntro(i)) },
          ...beatSegs(ch),
          { t: 'vo', start: last.end, voice: voice.get(partOutro(i)) },
        ].map((s) => ({ ...s, top }));
        fitPart(segs, f.partSeconds, i + 1);
        const name = `Part ${String(i + 1).padStart(2, '0')} - ${safeName(filmTitle, 60)}.mp4`;
        log(`  Render Part ${i + 1}/${n} (vertikal)…`);
        const len = await renderVideo(`p${i}`, segs, 'short', src.file, info, dir, path.join(outDir, name), (a, b) => {
          if (a % 8 === 0) log(`    potongan ${a}/${b}`);
        });
        made.push({ file: path.join(outDir, name), title: `${filmTitle} — Part ${i + 1}`, hook: ch.hook, len });
        log(`    ✓ ${name} (${fmtTime(len)})`);
      }
    }

    // 4b. one long 16:9 video
    if (wantLong) {
      const all = recap.chapters.flatMap(beatSegs);
      const firstVo = all.find((s) => s.t === 'vo');
      const segs = [
        ...(recap.intro ? [{ t: 'vo', start: firstVo.start, voice: voice.get(recap.intro) }] : []),
        ...all,
        ...(recap.outro ? [{ t: 'vo', start: recap.chapters.at(-1).beats.at(-1).end, voice: voice.get(recap.outro) }] : []),
      ];
      const name = `${safeName(filmTitle, 70)} - Alur Cerita Lengkap.mp4`;
      log(`  Render video panjang (16:9, ${segs.length} potongan)…`);
      const len = await renderVideo('long', segs, 'long', src.file, info, dir, path.join(outDir, name), (a, b) => {
        if (a % 15 === 0) log(`    potongan ${a}/${b}`);
      });
      made.push({ file: path.join(outDir, name), title: `${filmTitle} — Alur Cerita Lengkap`, hook: recap.intro, len });
      log(`    ✓ ${name} (${fmtTime(len)})`);
    }

    // 5. captions for posting
    const tag = `#${filmTitle.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()}`;
    fs.writeFileSync(
      path.join(outDir, 'CAPTION.txt'),
      [
        `FILM: ${filmTitle}`,
        src.url ? `SUMBER: ${src.url}` : '',
        '',
        ...made.flatMap((m) => [
          `==================== ${path.basename(m.file)} (${fmtTime(m.len)}) ====================`,
          `${m.title}`,
          m.hook || '',
          '',
          `🎬 Alur cerita film ${filmTitle} — narasi & suara dibuat sendiri.`,
          `#alurceritafilm #rekapfilm #filmrecap ${tag} #fyp`,
          '',
        ]),
      ].join('\r\n'),
    );
    return { title: filmTitle, outDir, made };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- main ----------
async function main() {
  console.log('\n================  AUTOCLIP FILM (alur cerita + narasi AI)  ================\n');
  for (const [name, p] of [['yt-dlp', YTDLP], ['ffmpeg', FFMPEG], ['ffprobe', FFPROBE], ['font', FONT]]) {
    if (!fs.existsSync(p)) throw new Error(`${name} tidak ditemukan di ${p}. Jalankan SETUP-WORKER.bat dulu.`);
  }
  if (!cfg.password) throw new Error('Password AutoClip belum diisi. Jalankan SETUP-WORKER.bat dulu.');
  await api('/api/auth', { method: 'POST' }, 2);

  let source = arg('--source');
  let title = arg('--title');
  let format = Number(arg('--format')) || 0;
  if (!BOT) {
    while (!source) source = await ask('Tempel link YouTube, ATAU seret (drag) file film ke jendela ini, lalu Enter:\n> ');
    title = (await ask('Judul film (membantu AI; Enter = dari nama file / YouTube):\n> ')) || undefined;
    const fm = await ask(`Format? 1 = short vertikal berseri (Part 1, 2, …)  2 = video panjang 16:9  3 = keduanya  (Enter = ${f.format})\n> `);
    if (/^[123]$/.test(fm)) f.format = +fm;
    const vc = await ask(`Suara narator? 1 = Ardi (pria)  2 = Gadis (wanita)  (Enter = ${f.voice})\n> `);
    if (vc === '1') f.voice = 'ardi';
    if (vc === '2') f.voice = 'gadis';
    const wm = await ask(`Watermark kecil? (Enter = ${f.watermark || 'tanpa'} | - = hapus)\n> `);
    if (wm) f.watermark = wm === '-' ? '' : wm.slice(0, 40);
    saveF();
  }
  if (!format) format = f.format;

  log('Mengecek suara AI…');
  await checkVoice();

  const drive = await driveReady(RCLONE);
  let result;
  try {
    result = await processFilm(source, { title, format });
  } catch (e) {
    if (RESULT_FILE) fs.writeFileSync(RESULT_FILE, JSON.stringify({ items: [{ title: title || source, error: e.message, made: [] }] }));
    throw e;
  }
  log(`\nSelesai: ${result.made.length} video di ${result.outDir}`);
  if (drive && result.made.length) {
    const remote = `AutoClip Film/${today}/${path.basename(result.outDir)}`;
    log('Upload ke Google Drive…');
    const up = await uploadFolder(drive, result.outDir, remote);
    log(up.ok ? `☁ Terupload ke Google Drive: ${remote}` : `! Upload Google Drive gagal: ${up.error} (file tetap ada di PC)`);
  }
  if (RESULT_FILE) fs.writeFileSync(RESULT_FILE, JSON.stringify({ items: [{ ...result }] }, null, 1));
  if (!BOT && process.platform === 'win32') spawn('explorer', [result.outDir], { detached: true, stdio: 'ignore' }).unref();
}

main()
  .catch((e) => {
    log('GAGAL:', e.message);
    process.exitCode = 1;
  })
  .finally(() => rl?.close());
