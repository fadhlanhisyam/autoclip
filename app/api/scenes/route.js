import { checkPassword } from '@/lib/auth';
import { askGeminiVision } from '@/lib/llm';

export const runtime = 'nodejs';
export const maxDuration = 300;

const fmt = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = s % 60;
  return `${h ? h + ':' + String(m).padStart(2, '0') : m}:${String(x).padStart(2, '0')}`;
};

// POST { sheets: [{ b64, times: [seconds per cell, reading order] }] }
// -> { frames: [{ t, desc, kid }] }  (what is visible on screen at each time)
export async function POST(req) {
  const denied = checkPassword(req);
  if (denied) return denied;
  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: 'Body bukan JSON' }, { status: 400 });
  }
  const sheets = (Array.isArray(body.sheets) ? body.sheets : []).slice(0, 8).filter((s) => s?.b64 && Array.isArray(s.times));
  if (!sheets.length) return Response.json({ error: 'Tidak ada gambar' }, { status: 400 });

  const lines = sheets.map((s, i) => `Image ${i + 1}: ${s.times.length} frames, in reading order (left to right, top to bottom), at ${s.times.map(fmt).join(', ')}`);
  const prompt = `You are helping write a film recap. Each image is a grid of film frames; every frame also shows its timestamp in the corner.
${lines.join('\n')}

For EVERY frame, describe in English, max 15 words, what is visible: who (appearance, so the same character can be recognised later), what they do, where, mood.
Also mark "kid": false if the frame shows gore, blood, nudity/sexual content, or a frightening/very violent moment that is not suitable for children; otherwise true.

Respond with ONLY JSON: {"frames":[{"t":"m:ss","desc":"...","kid":true}]} with one entry per frame, same order.`;
  try {
    const { text, provider } = await askGeminiVision(
      prompt,
      sheets.map((s) => ({ b64: s.b64 })),
    );
    const raw = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const data = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    const all = sheets.flatMap((s) => s.times);
    const frames = (data.frames || []).slice(0, all.length).map((fr, i) => ({ t: all[i], desc: String(fr.desc || '').slice(0, 160), kid: fr.kid !== false }));
    return Response.json({ frames, provider });
  } catch (e) {
    return Response.json({ error: String(e.message || e), quota: !!e.quota }, { status: e.quota ? 429 : 502 });
  }
}
