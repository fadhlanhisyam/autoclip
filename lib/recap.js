// Film recap ("alur cerita film"): the AI writes an original narration of the film,
// split into chapters (= parts for short videos), each line pointing to the film
// moment that should be on screen while it is spoken.
// Shared by the server (/api/recap) and the PC worker (film.mjs).

export function fmtTime(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
export const parseTime = (t) =>
  String(t)
    .trim()
    .split(':')
    .reduce((a, v) => a * 60 + Number(v), 0);

// dialogue as compact [start-end] blocks, capped so long films still fit the prompt
export function dialogueText(segments, maxBlock = 20, maxChars = 150000) {
  const blocks = [];
  let cur = null;
  for (const s of segments) {
    const text = String(s.text || '').trim();
    if (!text) continue;
    if (cur && s.end - cur.start <= maxBlock && s.start - cur.end < 4) {
      cur.end = s.end;
      cur.text += ' ' + text;
    } else {
      if (cur) blocks.push(cur);
      cur = { start: s.start, end: s.end, text };
    }
  }
  if (cur) blocks.push(cur);
  let lines = blocks.map((b) => `[${fmtTime(b.start)}] ${b.text}`);
  let total = lines.reduce((a, l) => a + l.length + 1, 0);
  if (total > maxChars) {
    // shorten every block evenly instead of dropping the end of the film
    const ratio = maxChars / total;
    lines = blocks.map((b) => {
      const words = b.text.split(/\s+/);
      return `[${fmtTime(b.start)}] ${words.slice(0, Math.max(4, Math.floor(words.length * ratio))).join(' ')}`;
    });
  }
  return lines.join('\n');
}

export function chapterCount(duration) {
  return Math.max(3, Math.min(12, Math.round(duration / 720))); // ~1 part per 12 film minutes
}

// visual: [{t, desc, kid}] what is on screen at time t (from the frames the AI looked at)
export function timelineText(segments, visual = [], maxChars = 170000) {
  if (!visual.length) return dialogueText(segments, 20, maxChars);
  const vis = visual.map((v) => ({ t: v.t, line: `[${fmtTime(v.t)}] 👁 ${v.desc}${v.kid === false ? ' (NOT for kids)' : ''}` }));
  const dia = dialogueText(segments, 20, Math.max(20000, maxChars - vis.reduce((a, v) => a + v.line.length + 1, 0)))
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const m = /^\[([\d:]+)\]/.exec(line);
      return { t: m ? parseTime(m[1]) : 0, line: line.replace(/^(\[[\d:]+\])/, '$1 💬') };
    });
  return [...vis, ...dia]
    .sort((a, b) => a.t - b.t)
    .map((x) => x.line)
    .join('\n');
}

export function buildRecapPrompt({ title, segments, duration, chapters, notes = '', language = 'id', partSeconds = 90, visual = [], audience = 'umum' }) {
  const kids = audience === 'anak';
  const lang =
    language === 'en'
      ? 'English'
      : kids
        ? 'Bahasa Indonesia untuk ANAK-ANAK (7–12 tahun): kalimat pendek, kata-kata sederhana, hangat dan ceria seperti kakak pendongeng'
        : 'Bahasa Indonesia (santai tapi rapi, gaya narator channel "alur cerita film" Indonesia)';
  const n = chapters || chapterCount(duration);
  // the AI voice reads about 2.2 words per second; leave room for the part's hook and closing line
  // ~2 words per second, plus short pauses between lines, the part's hook and its closing line
  const words = Math.round((partSeconds - 14) * 1.8);
  return `You are a talented storyteller who writes ORIGINAL narration scripts for film recap videos ("alur cerita film"). The voice-over will be read by an AI voice; the film's own audio is muted under it.

FILM: ${title || '(unknown title — infer from the dialogue)'}
FILM LENGTH: ${fmtTime(duration)} (${Math.round(duration)} seconds)

Write the whole story of the film in your OWN words, in ${lang}, in chronological order, split into exactly ${n} chapters. Each chapter becomes one short video (part), so each chapter must:
- be ${Math.round(words * 0.9)}–${words} words of narration in total, NEVER more (STRICT: each part video must last at most ${partSeconds} seconds when read aloud slowly),
- have a "hook": ONE short, intriguing sentence used to open that part (a teaser, not a summary),
- end at a moment of tension or curiosity so viewers want the next part (except the last chapter, which ends the story).

Style rules:
- Third person, present tense, vivid and easy to follow ("Seorang pria bernama ... terbangun di ..."). Explain who characters are and why things matter. Use character names from the dialogue.
- Narrate what the viewer SEES at that moment: each beat describes the scenes shown during its time range, in the same order, so picture and words match.${
    kids
      ? `
- AUDIENCE: CHILDREN. Tell it like a warm storyteller ("Teman-teman, coba tebak apa yang terjadi..."). No swearing, no gore, no detailed violence, no romance/sexual content, nothing terrifying: soften those parts ("mereka bertarung", "dia terluka") and keep it hopeful. Point beats only at footage that is suitable for children (avoid frames marked NOT for kids). The last chapter may end with a short, gentle lesson (pesan moral).`
      : ''
  }
- Do NOT copy dialogue lines word for word; retell. No timestamps, no "di menit ke-...", no emojis inside narration.
- Write numbers and abbreviations the way they should be spoken.
- Each beat is 1–3 sentences (10–45 words).

Every beat points to the film footage to show while it is read: "start" = when the first thing the beat talks about appears on screen, "end" = when the last thing it talks about is over. Keep ranges tight (usually 5–40 seconds) and exact: use the 👁 (what is on screen) and 💬 (dialogue) timestamps below. Beats must move forward through the film.

You may also add a few ORIGINAL-AUDIO beats: {"t":"asli","start":..,"end":..} = 2–5 seconds where the film's own sound plays with no narration (a powerful line, a scream, an explosion). At most 2 per chapter and never two in a row. Point them at a real dialogue timestamp.

Also write "intro" (1–2 sentences opening the full-length video, e.g. introducing the film without spoilers) and "outro" (1–2 sentences closing the full-length video).
${notes ? `\nExtra instructions from the user: ${notes}\n` : ''}
Respond with ONLY valid JSON, no markdown, exactly in this shape:
{"title":"film title","intro":"...","outro":"...","chapters":[{"hook":"...","beats":[{"t":"vo","text":"...","start":12.5,"end":30.0},{"t":"asli","start":95.0,"end":98.5}]}]}

FILM TIMELINE (timestamps = minutes:seconds or hours:minutes:seconds into the film; 👁 = what is on screen, 💬 = dialogue):
${segments.length || visual.length ? timelineText(segments, visual) : '(no transcript available — rely on what you know about this film and spread the beats evenly over the running time)'}`;
}

// Parse + clean the AI answer: times clamped to the film, moving forward,
// original-audio beats short and not back to back.
export function parseRecap(text, duration) {
  let raw = String(text || '').trim();
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = raw.indexOf('{');
  const b = raw.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('AI tidak mengembalikan naskah (JSON) yang valid');
  const data = JSON.parse(raw.slice(a, b + 1));
  const D = duration || Infinity;
  const clampT = (v) => Math.max(0, Math.min(D - 1, Number(v) || 0));
  const chapters = [];
  for (const ch of data.chapters || []) {
    const beats = [];
    for (const bt of ch.beats || []) {
      const t = bt.t === 'asli' ? 'asli' : 'vo';
      let start = clampT(bt.start);
      let end = clampT(bt.end);
      if (end < start) [start, end] = [end, start];
      if (t === 'asli') {
        if (beats.at(-1)?.t === 'asli') continue;
        end = Math.min(Math.max(end, start + 2), start + 5);
        beats.push({ t, start: +start.toFixed(2), end: +Math.min(end, D).toFixed(2) });
      } else {
        const txt = String(bt.text || '').replace(/\s+/g, ' ').trim();
        if (!txt) continue;
        beats.push({ t, text: txt, start: +start.toFixed(2), end: +Math.max(end, start + 1).toFixed(2) });
      }
    }
    while (beats.length && beats[0].t === 'asli') beats.shift();
    if (beats.some((x) => x.t === 'vo')) chapters.push({ hook: String(ch.hook || '').trim(), beats });
  }
  if (!chapters.length) throw new Error('Naskah dari AI kosong');
  return {
    title: String(data.title || '').trim(),
    intro: String(data.intro || '').trim(),
    outro: String(data.outro || '').trim(),
    chapters,
  };
}

// ---------- NASKAH.txt: a script the user can read and edit before rendering ----------
//   # JUDUL: ...
//   # INTRO: ...            (full-length video only)
//   === PART 1 ===
//   HOOK: ...
//   [1:02-1:15] narration text
//   [ASLI 1:20-1:23]
//   # OUTRO: ...
export function recapToText(r) {
  const out = [
    '# NASKAH RECAP — boleh diedit, lalu simpan (Ctrl+S) dan kembali ke CMD.',
    '# [mulai-selesai] = bagian film yang tampil saat kalimat dibacakan.',
    '# [ASLI mulai-selesai] = suara asli film diputar sebentar (2-5 detik). Hapus barisnya kalau tidak mau.',
    `# JUDUL: ${r.title}`,
    `# INTRO: ${r.intro}`,
    '',
  ];
  r.chapters.forEach((ch, i) => {
    out.push(`=== PART ${i + 1} ===`, `HOOK: ${ch.hook}`);
    for (const b of ch.beats) {
      out.push(b.t === 'asli' ? `[ASLI ${fmtTime(b.start)}-${fmtTime(b.end)}]` : `[${fmtTime(b.start)}-${fmtTime(b.end)}] ${b.text}`);
    }
    out.push('');
  });
  out.push(`# OUTRO: ${r.outro}`);
  return out.join('\r\n') + '\r\n';
}

export function textToRecap(text, fallback = {}) {
  const r = { title: fallback.title || '', intro: '', outro: '', chapters: [] };
  let ch = null;
  for (const line0 of String(text).split(/\r?\n/)) {
    const line = line0.trim();
    if (!line) continue;
    let m;
    if ((m = /^#\s*JUDUL:\s*(.*)$/i.exec(line))) r.title = m[1].trim() || r.title;
    else if ((m = /^#\s*INTRO:\s*(.*)$/i.exec(line))) r.intro = m[1].trim();
    else if ((m = /^#\s*OUTRO:\s*(.*)$/i.exec(line))) r.outro = m[1].trim();
    else if (line.startsWith('#')) continue;
    else if (/^===\s*PART/i.test(line)) r.chapters.push((ch = { hook: '', beats: [] }));
    else if ((m = /^HOOK:\s*(.*)$/i.exec(line)) && ch) ch.hook = m[1].trim();
    else if ((m = /^\[ASLI\s+([\d:.]+)\s*-\s*([\d:.]+)\]/i.exec(line)) && ch) ch.beats.push({ t: 'asli', start: parseTime(m[1]), end: parseTime(m[2]) });
    else if ((m = /^\[([\d:.]+)\s*-\s*([\d:.]+)\]\s*(.+)$/.exec(line)) && ch) ch.beats.push({ t: 'vo', text: m[3].trim(), start: parseTime(m[1]), end: parseTime(m[2]) });
    else if (ch && ch.beats.length && ch.beats.at(-1).t === 'vo') ch.beats.at(-1).text += ' ' + line; // wrapped line
  }
  r.chapters = r.chapters.filter((c) => c.beats.some((b) => b.t === 'vo'));
  if (!r.chapters.length) throw new Error('NASKAH.txt tidak berisi kalimat narasi');
  return r;
}
