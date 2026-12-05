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
  voice: 'id-ID-GadisNeural',
  rate: '-5%', // a little slower than normal: easier to follow, especially for children
  pitch: '+0Hz',
  audience: 'anak', // 'anak' = children (gentle storyteller, kid-safe footage) | 'umum'
  musicVolume: 0.18,
  watermark: '',
  language: 'auto', // language of the film's dialogue (Whisper)
  chapters: 0, // 0 = automatic (~1 part per 12 film minutes)
  partSeconds: 90, // length of each vertical part
  ...readJson(FILM_CFG, {}),
};
// settings saved by the first version (fast +10% narration) -> new calmer defaults
if (!f.v2) Object.assign(f, { v2: true, rate: '-5%', pitch: '+0Hz', audience: 'anak' });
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
const MUSIC_DIR = cfg.musicDir || path.join(OUT_ROOT, 'MUSIK');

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
// Indonesian voices + expressive multilingual voices (they read Indonesian text too)
const VOICE_CHOICES = [
  { id: 'id-ID-GadisNeural', name: 'Gadis (wanita, Indonesia)' },
  { id: 'id-ID-ArdiNeural', name: 'Ardi (pria, Indonesia)' },
  { id: 'en-US-AvaMultilingualNeural', name: 'Ava (wanita, ekspresif)' },
  { id: 'en-US-EmmaMultilingualNeural', name: 'Emma (wanita, ceria)' },
  { id: 'en-US-AndrewMultilingualNeural', name: 'Andrew (pria, hangat)' },
  { id: 'en-US-BrianMultilingualNeural', name: 'Brian (pria, santai)' },
];
const voiceId = () => VOICES[f.voice] || f.voice || VOICES.gadis;
const voiceName = () => (VOICE_CHOICES.find((v) => v.id === voiceId()) || { name: voiceId() }).name;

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
  const key = hash(`${voiceId()}|${f.rate}|${f.pitch}|${useSapi}|${text}`);
  const meta = path.join(dir, `${key}.json`);
  const cached = readJson(meta, null);
  if (cached && fs.existsSync(cached.file)) return cached;
  let file;
  let words = [];
  if (!useSapi) {
    let lastErr;
    for (let i = 0; i < 4 && !file; i++) {
      try {
        const r = await synthesize(text, { voice: voiceId(), rate: f.rate, pitch: f.pitch });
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
    await synthesize('Tes suara.', { voice: voiceId(), rate: f.rate, pitch: f.pitch });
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

// TES-SUARA.bat: every voice reads the same short story, so the user can pick by ear
async function voiceSamples() {
  const outDir = path.join(OUT_ROOT, 'TES SUARA');
  fs.mkdirSync(outDir, { recursive: true });
  const text =
    'Halo teman-teman! Di sebuah desa kecil, hiduplah seorang anak pemberani bernama Raka. Suatu hari, dia menemukan peta harta karun di bawah tempat tidurnya. Wah, ke mana ya peta itu akan membawanya? Yuk, kita simak ceritanya!';
  const styles = [
    { tag: 'normal', rate: '-5%', pitch: '+0Hz' },
    { tag: 'ceria', rate: '+0%', pitch: '+6Hz' },
  ];
  let i = 0;
  for (const v of VOICE_CHOICES) {
    i++;
    for (const st of styles) {
      try {
        const r = await synthesize(text, { voice: v.id, rate: st.rate, pitch: st.pitch });
        const name = `${i} - ${v.name} - ${st.tag}.mp3`.replace(/[<>:"/\\|?*]/g, '');
        fs.writeFileSync(path.join(outDir, name), r.audio);
        log(`  ✓ ${name}`);
      } catch (e) {
        log(`  ✗ ${v.name} (${st.tag}): ${e.message}`);
      }
    }
  }
  log(`Contoh suara ada di: ${outDir}`);
  log('Dengarkan, lalu saat menjalankan FILM-RECAP.bat pilih nomor suaranya (dan gaya normal/ceria).');
  if (process.platform === 'win32') spawn('explorer', [outDir], { detached: true, stdio: 'ignore' }).unref();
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

// ---------- what is on screen: shot changes + AI descriptions of frames ----------
async function sceneCuts(film, key) {
  const file = path.join(CACHE, `film-${key}-cuts.json`);
  const cached = readJson(file, null);
  if (cached) return cached;
  log('  Mendeteksi pergantian shot (sekali saja, bisa beberapa menit)…');
  const r = await run(FFMPEG, ['-hide_banner', '-hwaccel', 'auto', '-i', film, '-an', '-sn', '-dn', '-vf', 'scale=160:-2,select=gt(scene\\,0.3),showinfo', '-f', 'null', '-']);
  const cuts = [...r.err.matchAll(/pts_time:\s*([\d.]+)/g)].map((m) => +Number(m[1]).toFixed(2));
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cuts));
  log(`  ${cuts.length} pergantian shot.`);
  return cuts;
}

// frames every few seconds -> grids of 12 with timestamps -> Gemini describes them
async function visualLog(film, key, duration, dir) {
  const file = path.join(CACHE, `film-${key}-visual.json`);
  const cache = readJson(file, { frames: [], doneSheets: 0, done: false });
  if (cache.done) return cache.frames;
  const every = Math.max(4, Math.min(12, Math.round(duration / 480)));
  const sheetsDir = path.join(dir, 'sheets');
  fs.mkdirSync(sheetsDir, { recursive: true });
  log(`  AI melihat adegan film (1 gambar tiap ±${every} detik)…`);
  const vf =
    `select=isnan(prev_selected_t)+gte(t-prev_selected_t\\,${every}),showinfo,scale=320:-2,` +
    `drawtext=fontfile=fonts/Poppins-Bold.ttf:text='%{pts\\:hms}':x=6:y=6:fontsize=16:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=3,tile=4x3`;
  const r = await run(FFMPEG, ['-hide_banner', '-skip_frame', 'nokey', '-i', film, '-an', '-sn', '-dn', '-vf', vf, '-fps_mode', 'vfr', '-q:v', '5', path.join('sheets', 's_%04d.jpg')], { cwd: dir });
  const times = [...r.err.matchAll(/pts_time:\s*([\d.]+)/g)].map((m) => +Number(m[1]).toFixed(1));
  const sheets = fs.readdirSync(sheetsDir).filter((x) => x.endsWith('.jpg')).sort();
  if (!sheets.length || !times.length) {
    log('  ! Gambar adegan tidak bisa diambil, lanjut tanpa.');
    return cache.frames;
  }
  const BATCH = 6;
  for (let i = cache.doneSheets; i < sheets.length; i += BATCH) {
    const batch = sheets.slice(i, i + BATCH).map((name, j) => ({
      b64: fs.readFileSync(path.join(sheetsDir, name)).toString('base64'),
      times: times.slice((i + j) * 12, (i + j) * 12 + 12),
    })).filter((s) => s.times.length);
    if (!batch.length) break;
    log(`    adegan ${Math.min(i + BATCH, sheets.length)}/${sheets.length}`);
    try {
      const res = await api('/api/scenes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sheets: batch }) }, 2);
      cache.frames.push(...(res.frames || []));
      cache.doneSheets = i + BATCH;
      fs.writeFileSync(file, JSON.stringify(cache));
    } catch (e) {
      if (e.fatal) throw e;
      log(`  ! AI belum bisa melihat sisa adegan (${String(e.message).slice(0, 120)}). Lanjut dengan yang sudah ada; bagian ini dilanjutkan saat dijalankan lagi.`);
      return cache.frames;
    }
    await sleep(4000); // stay under the free per-minute limit
  }
  cache.done = true;
  fs.writeFileSync(file, JSON.stringify(cache));
  return cache.frames;
}

// ---------- render ----------
const LEAD = 0.45; // picture shows a moment before the narrator speaks
const TAIL = 0.35; // short breath after each line

function layout(kind, input, subs) {
  const fonts = `:fontsdir=fonts`;
  if (kind === 'long') {
    return `${input}scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30${subs ? `,ass=${subs}${fonts}` : ''}[v]`;
  }
  return (
    `${input}split[a][b];` +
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

// film context for choosing footage: shot changes + frames unsuitable for kids
const ctx = { cuts: [], unsafe: [], every: 8 };
const isUnsafe = (t, len) => f.audience === 'anak' && ctx.unsafe.some((u) => u >= t - ctx.every / 2 && u <= t + len + ctx.every / 2);
function snapToCut(t, lo, hi) {
  // start a shot exactly at a nearby shot change, so we never start in the middle of a camera move
  let best = null;
  for (const c of ctx.cuts) {
    if (c < lo || c > hi) continue;
    if (best === null || Math.abs(c - t) < Math.abs(best - t)) best = c;
  }
  return best ?? t;
}

// footage for one narrated line: one continuous shot, or several shots spread over
// the beat's range so the picture keeps up with what is being told
function planShots(seg, len, duration) {
  const start = Math.max(0, Math.min(seg.start, duration - 1));
  const end = Math.max(start, Math.min(seg.end ?? start, duration));
  const range = end - start;
  const fit = (s, l) => Math.max(0, Math.min(s, duration - l));
  if (range <= len * 1.3) {
    let s = fit(snapToCut(start, start - 1.5, start + 1.0), len);
    for (let tries = 0; tries < 6 && isUnsafe(s, len); tries++) s = fit(s + len, len);
    return [{ s, l: len }];
  }
  const n = Math.max(2, Math.min(6, Math.round(len / 3.2)));
  const l = len / n;
  const shots = [];
  let prevEnd = -1;
  for (let i = 0; i < n; i++) {
    const target = start + (i * (range - l)) / (n - 1);
    let s = snapToCut(target, target - 1.5, target + 1.5);
    if (s < prevEnd) s = prevEnd;
    for (let tries = 0; tries < 4 && isUnsafe(s, l); tries++) s += l;
    s = fit(s, l);
    shots.push({ s, l });
    prevEnd = s + l;
  }
  return shots;
}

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
    const audio = info.hasAudio
      ? `[0:a]aresample=48000,aformat=channel_layouts=stereo,afade=t=in:d=0.15,afade=t=out:st=${(len - 0.2).toFixed(2)}:d=0.2,${NORM}[a]`
      : `anullsrc=r=48000:cl=stereo,atrim=0:${len}[a]`;
    await ffmpeg(['-y', '-ss', start.toFixed(2), '-t', len.toFixed(2), '-i', film, '-filter_complex', `${layout(kind, '[0:v]', subs)};${audio}`, '-map', '[v]', '-map', '[a]', '-t', len.toFixed(2), ...VIDEO_OUT, ...AUDIO_OUT, out], dir);
    return len;
  }
  const v = seg.voice;
  const tempo = seg.tempo || 1;
  const speech = v.dur / tempo;
  const len = LEAD + speech + TAIL;
  const shots = planShots(seg, len, duration);
  const words = v.words.map((w) => ({ ...w, start: LEAD + w.start / tempo, end: LEAD + w.end / tempo }));
  fs.writeFileSync(path.join(dir, subs), buildAss(words, 0, len, assOpts));
  const inputs = shots.flatMap((sh) => ['-ss', sh.s.toFixed(2), '-t', (sh.l + 0.05).toFixed(2), '-i', film]);
  const k = shots.length;
  const vid =
    k === 1
      ? layout(kind, '[0:v]', subs)
      : `${shots.map((sh, i) => `[${i}:v]trim=duration=${sh.l.toFixed(3)},setpts=PTS-STARTPTS,fps=30,setsar=1[s${i}]`).join(';')};` +
        `${shots.map((_, i) => `[s${i}]`).join('')}concat=n=${k}:v=1:a=0[cat];${layout(kind, '[cat]', subs)}`;
  const ms = Math.round(LEAD * 1000);
  await ffmpeg(
    ['-y', ...inputs, '-i', v.file,
      '-filter_complex', `${vid};[${k}:a]${tempo !== 1 ? `atempo=${tempo.toFixed(3)},` : ''}aresample=48000,aformat=channel_layouts=stereo,adelay=${ms}|${ms},apad,atrim=0:${len.toFixed(2)},${NORM}[a]`,
      '-map', '[v]', '-map', '[a]', '-t', len.toFixed(2), ...VIDEO_OUT, ...AUDIO_OUT, out],
    dir,
  );
  return len;
}

// optional background music from the MUSIK folder, quieter whenever the narrator talks
function pickMusic() {
  try {
    const files = fs.readdirSync(MUSIC_DIR).filter((x) => /\.(mp3|m4a|wav|ogg|aac|flac)$/i.test(x));
    return files.length ? path.join(MUSIC_DIR, files[Math.floor(Math.random() * files.length)]) : null;
  } catch {
    return null;
  }
}
async function addMusic(video, dir) {
  const music = pickMusic();
  if (!music) return false;
  const { duration } = await probe(video);
  const tmp = path.join(dir, `music_${Date.now()}.mp4`);
  const vol = Number(f.musicVolume) || 0.18;
  await ffmpeg(
    ['-y', '-i', video, '-stream_loop', '-1', '-i', music,
      '-filter_complex',
      `[0:a]asplit[n1][n2];[1:a]aresample=48000,aformat=channel_layouts=stereo,volume=${vol},afade=t=in:d=1.5,afade=t=out:st=${Math.max(0, duration - 2.5).toFixed(2)}:d=2.5[m0];` +
        `[m0][n1]sidechaincompress=threshold=0.02:ratio=6:attack=15:release=400[m];[n2][m]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[a]`,
      '-map', '0:v', '-map', '[a]', '-c:v', 'copy', ...AUDIO_OUT, '-t', duration.toFixed(2), '-movflags', '+faststart', tmp],
    dir,
  );
  fs.renameSync(tmp, video);
  log(`    ♪ musik: ${path.basename(music)}`);
  return true;
}

// Move a finished video from the work folder to the results folder (done by Node, not ffmpeg:
// Windows security / an open media player can block ffmpeg from writing there directly).
function placeOutput(tmp, finalFile) {
  const ext = path.extname(finalFile);
  const base = finalFile.slice(0, -ext.length);
  for (let i = 0; i < 20; i++) {
    const target = i ? `${base} (${i + 1})${ext}` : finalFile;
    try {
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    } catch {
      continue; // old file is open in a player: use another name
    }
    try {
      fs.renameSync(tmp, target);
      return target;
    } catch (e) {
      if (e.code === 'EXDEV') {
        fs.copyFileSync(tmp, target);
        fs.rmSync(tmp, { force: true });
        return target;
      }
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
    }
  }
  throw new Error(
    `Tidak bisa menyimpan ke ${path.dirname(finalFile)} (akses ditolak). Tutup video yang sedang diputar, atau izinkan node.exe di Windows Security > Ransomware protection > Controlled folder access.`,
  );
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
  const tmp = path.join(dir, `${name}_final.mp4`);
  await ffmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', `${name}.txt`, '-c', 'copy', '-movflags', '+faststart', tmp], dir);
  for (const x of files) fs.rmSync(path.join(dir, x), { force: true });
  await addMusic(tmp, dir);
  const placed = placeOutput(tmp, outFile);
  return { total, file: placed };
}

// Keep a vertical part close to its target length (e.g. 90 s): the narrator may speak at most
// 5% faster (more sounds rushed); then original-audio moments are dropped; otherwise it runs a bit longer.
const segLen = (s, tempo = 1) => (s.t === 'asli' ? Math.max(1, Math.min(6, s.end - s.start)) : LEAD + s.voice.dur / tempo + TAIL);
function fitPart(segs, target, partNo) {
  const total = () => segs.reduce((a, s) => a + segLen(s, s.tempo || 1), 0);
  if (!target || total() <= target + 3) return;
  for (let i = segs.length - 1; i >= 0 && total() > target + 3; i--) if (segs[i].t === 'asli') segs.splice(i, 1);
  if (total() > target + 3) {
    const fixed = segs.filter((s) => s.t === 'vo').length * (LEAD + TAIL);
    const speech = total() - fixed;
    const tempo = Math.min(1.05, Math.max(1, speech / Math.max(1, target - fixed)));
    for (const s of segs) if (s.t === 'vo') s.tempo = tempo;
  }
  const t = total();
  log(`    Part ${partNo}: ±${Math.round(t)} detik${t > target + 5 ? ` (lebih dari ${target} detik; pendekkan narasi part ini di NASKAH.txt kalau perlu)` : ''}`);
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

    // what is on screen, so narration and footage match
    let visual = [];
    try {
      ctx.cuts = await sceneCuts(src.file, src.key);
      visual = await visualLog(src.file, src.key, info.duration, dir);
      ctx.every = Math.max(4, Math.min(12, Math.round(info.duration / 480)));
      ctx.unsafe = visual.filter((v) => v.kid === false).map((v) => v.t);
      if (visual.length) log(`  AI sudah melihat ${visual.length} adegan${ctx.unsafe.length ? ` (${ctx.unsafe.length} ditandai tidak cocok untuk anak, dihindari)` : ''}.`);
    } catch (e) {
      if (e.fatal) throw e;
      log(`  ! Analisis adegan dilewati: ${e.message}`);
    }

    // 2. the script
    const outDir = path.join(OUT_ROOT, today, safeName(title, 60));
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
        body: JSON.stringify({ title, segments, visual, audience: f.audience, duration: info.duration, chapters: f.chapters || undefined, notes: f.notes || '', language: 'id', partSeconds: f.partSeconds }),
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
    const kids = f.audience === 'anak';
    const partOutro = (i) =>
      i < n - 1
        ? kids
          ? `Wah, apa yang terjadi selanjutnya ya? Tonton terus di part ${i + 2}!`
          : `Bersambung ke part ${i + 2}.`
        : kids
          ? `Dan begitulah akhir kisah ${filmTitle}. Sampai jumpa di cerita berikutnya, teman-teman!`
          : `Dan begitulah akhir kisah ${filmTitle}.`;
    for (const ch of recap.chapters) for (const b of ch.beats) if (b.t === 'vo') texts.add(b.text);
    if (wantShort) recap.chapters.forEach((_, i) => (texts.add(partIntro(i)), texts.add(partOutro(i))));
    if (wantLong) {
      if (recap.intro) texts.add(recap.intro);
      if (recap.outro) texts.add(recap.outro);
    }
    const list = [...texts];
    const voice = new Map();
    let doneTts = 0;
    log(`  Membuat suara narator (${list.length} kalimat, ${voiceName()})…`);
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const t = list[next++];
        voice.set(t, await tts(t));
        if (++doneTts % 10 === 0 || doneTts === list.length) log(`    suara ${doneTts}/${list.length}`);
      }
    };
    await Promise.all([worker(), worker(), worker()]);

    // original-audio moments that show something unsuitable for children are skipped
    const beatSegs = (ch) =>
      ch.beats
        .filter((b) => b.t === 'vo' || !isUnsafe(b.start, b.end - b.start))
        .map((b) => (b.t === 'vo' ? { t: 'vo', start: b.start, end: b.end, voice: voice.get(b.text) } : { ...b }));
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
          { t: 'vo', start: teaser.start, end: teaser.end, voice: voice.get(partIntro(i)) },
          ...beatSegs(ch),
          { t: 'vo', start: last.end, end: last.end + 8, voice: voice.get(partOutro(i)) },
        ].map((s) => ({ ...s, top }));
        fitPart(segs, f.partSeconds, i + 1);
        const name = `Part ${String(i + 1).padStart(2, '0')} - ${safeName(filmTitle, 45)}.mp4`;
        log(`  Render Part ${i + 1}/${n} (vertikal)…`);
        const { total: len, file } = await renderVideo(`p${i}`, segs, 'short', src.file, info, dir, path.join(outDir, name), (a, b) => {
          if (a % 8 === 0) log(`    potongan ${a}/${b}`);
        });
        made.push({ file, title: `${filmTitle} — Part ${i + 1}`, hook: ch.hook, len });
        log(`    ✓ ${path.basename(file)} (${fmtTime(len)})`);
      }
    }

    // 4b. one long 16:9 video
    if (wantLong) {
      const all = recap.chapters.flatMap(beatSegs);
      const firstVo = all.find((s) => s.t === 'vo');
      const segs = [
        ...(recap.intro ? [{ t: 'vo', start: firstVo.start, end: firstVo.end, voice: voice.get(recap.intro) }] : []),
        ...all,
        ...(recap.outro ? [{ t: 'vo', start: recap.chapters.at(-1).beats.at(-1).end, end: recap.chapters.at(-1).beats.at(-1).end + 10, voice: voice.get(recap.outro) }] : []),
      ];
      const name = `${safeName(filmTitle, 50)} - Alur Cerita Lengkap.mp4`;
      log(`  Render video panjang (16:9, ${segs.length} potongan)…`);
      const { total: len, file } = await renderVideo('long', segs, 'long', src.file, info, dir, path.join(outDir, name), (a, b) => {
        if (a % 15 === 0) log(`    potongan ${a}/${b}`);
      });
      made.push({ file, title: `${filmTitle} — Alur Cerita Lengkap`, hook: recap.intro, len });
      log(`    ✓ ${path.basename(file)} (${fmtTime(len)})`);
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
  if (argv.includes('--tes-suara')) {
    console.log('\n================  TES SUARA NARATOR  ================\n');
    return voiceSamples();
  }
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
    const au = await ask(`Penonton? 1 = anak-anak (pendongeng ramah anak)  2 = umum  (Enter = ${f.audience === 'anak' ? '1' : '2'})\n> `);
    if (au === '1') f.audience = 'anak';
    if (au === '2') f.audience = 'umum';
    console.log('Suara narator (contoh suaranya bisa didengar lewat TES-SUARA.bat):');
    VOICE_CHOICES.forEach((v, i) => console.log(`  ${i + 1} = ${v.name}`));
    const vc = await ask(`(Enter = ${voiceName()})\n> `);
    if (/^[1-9]$/.test(vc) && VOICE_CHOICES[+vc - 1]) f.voice = VOICE_CHOICES[+vc - 1].id;
    const gy = await ask(`Gaya suara? 1 = normal  2 = ceria (lebih tinggi & bersemangat)  (Enter = ${f.pitch === '+0Hz' ? '1' : '2'})\n> `);
    if (gy === '1') Object.assign(f, { pitch: '+0Hz', rate: '-5%' });
    if (gy === '2') Object.assign(f, { pitch: '+6Hz', rate: '+0%' });
    const wm = await ask(`Watermark kecil? (Enter = ${f.watermark || 'tanpa'} | - = hapus)\n> `);
    if (wm) f.watermark = wm === '-' ? '' : wm.slice(0, 40);
    saveF();
  }
  if (!format) format = f.format;

  fs.mkdirSync(MUSIC_DIR, { recursive: true });
  if (!pickMusic()) log(`Info: belum ada musik latar. Taruh file musik (mp3) bebas royalti di: ${MUSIC_DIR}`);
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
