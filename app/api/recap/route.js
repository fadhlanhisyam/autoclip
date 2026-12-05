import { checkPassword } from '@/lib/auth';
import { askLLM } from '@/lib/llm';
import { buildRecapPrompt, parseRecap } from '@/lib/recap';

export const runtime = 'nodejs';
export const maxDuration = 300;

// POST { title, segments, duration, chapters?, notes?, language? } -> recap script
export async function POST(req) {
  const denied = checkPassword(req);
  if (denied) return denied;
  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: 'Body bukan JSON' }, { status: 400 });
  }
  const duration = Number(body.duration) || 0;
  if (!duration) return Response.json({ error: 'Durasi film kosong' }, { status: 400 });
  const segments = (Array.isArray(body.segments) ? body.segments : [])
    .filter((s) => Number.isFinite(s?.start) && s?.text)
    .map((s) => ({ start: s.start, end: Number(s.end) || s.start, text: String(s.text).slice(0, 400) }));
  const prompt = buildRecapPrompt({
    title: String(body.title || '').slice(0, 150),
    segments,
    duration,
    chapters: Math.min(15, Math.max(1, Number(body.chapters) || 0)) || undefined,
    notes: String(body.notes || '').slice(0, 800),
    language: body.language === 'en' ? 'en' : 'id',
    partSeconds: Math.min(180, Math.max(30, Number(body.partSeconds) || 90)),
    audience: body.audience === 'anak' ? 'anak' : 'umum',
    visual: (Array.isArray(body.visual) ? body.visual : [])
      .filter((v) => Number.isFinite(v?.t) && v?.desc)
      .slice(0, 1500)
      .map((v) => ({ t: v.t, desc: String(v.desc).slice(0, 160), kid: v.kid !== false })),
  });
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { text, provider } = await askLLM(prompt, { temperature: 0.7, budgetMs: attempt ? 120000 : 160000 });
      const recap = parseRecap(text, duration);
      return Response.json({ ...recap, provider });
    } catch (e) {
      lastErr = e;
    }
  }
  return Response.json({ error: String(lastErr?.message || lastErr) }, { status: 502 });
}
