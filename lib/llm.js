// Free LLM helpers for API routes: Gemini free tier first, Groq as fallback.
// (The highlights route keeps its own copy; this one is used by /api/recap.)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RETRY = new Set([429, 500, 502, 503, 504]);

async function fetchT(url, opts, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(1000, ms));
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

// budgetMs: total time we may spend; keeps the function under Vercel's limit
export async function askLLM(prompt, { budgetMs = 270000, temperature = 0.4, maxTokens = 32000 } = {}) {
  const deadline = Date.now() + budgetMs;
  const left = () => deadline - Date.now();
  const errors = [];

  if (process.env.GEMINI_API_KEY) {
    const models = [process.env.GEMINI_MODEL, 'gemini-flash-latest', 'gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite'].filter(
      (m, i, a) => m && a.indexOf(m) === i,
    );
    for (const model of models) {
      if (left() < 40000) break;
      try {
        const res = await fetchT(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: { temperature, maxOutputTokens: maxTokens, responseMimeType: 'application/json' },
            }),
          },
          Math.min(200000, left() - 30000),
        );
        if (res.ok) {
          const data = await res.json();
          const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
          if (text) return { text, provider: `gemini (${model})` };
          errors.push(`${model}: kosong`);
          continue;
        }
        errors.push(`${model} ${res.status}`);
        if (!RETRY.has(res.status) && res.status !== 404) break;
        await sleep(1500);
      } catch (e) {
        errors.push(`${model}: ${e.name === 'AbortError' ? 'timeout' : e.message}`);
      }
    }
  }

  if (process.env.GROQ_API_KEY && left() > 15000) {
    try {
      const mres = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` } });
      const ids = ((await mres.json()).data || []).filter((m) => m.active !== false).map((m) => m.id);
      const model =
        process.env.GROQ_LLM_MODEL ||
        ['llama-4-scout', 'llama-4-maverick', 'gpt-oss-120b', 'kimi-k2', 'qwen3', 'llama'].map((p) => ids.find((id) => id.includes(p) && !/guard|whisper/.test(id))).find(Boolean);
      const res = await fetchT(
        'https://api.groq.com/openai/v1/chat/completions',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
          body: JSON.stringify({ model, temperature, max_tokens: 8000, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: prompt }] }),
        },
        left() - 5000,
      );
      if (res.ok) {
        const data = await res.json();
        const text = data.choices?.[0]?.message?.content || '';
        if (text) return { text, provider: `groq (${model})` };
      }
      errors.push(`groq ${res.status}${res.status === 413 || res.status === 429 ? ' (teks terlalu panjang untuk batas gratis)' : ''}`);
    } catch (e) {
      errors.push(`groq: ${e.message}`);
    }
  }
  throw new Error(`AI sedang sibuk / gagal (${errors.join(', ') || 'tidak ada API key'}). Coba lagi beberapa menit lagi.`);
}

// Gemini with pictures (free tier). images: [{ mime, b64 }]
export async function askGeminiVision(prompt, images, { budgetMs = 240000, temperature = 0.2, maxTokens = 16000 } = {}) {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY belum diisi');
  const deadline = Date.now() + budgetMs;
  const left = () => deadline - Date.now();
  const models = [process.env.GEMINI_VISION_MODEL, process.env.GEMINI_MODEL, 'gemini-flash-latest', 'gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite'].filter(
    (m, i, a) => m && a.indexOf(m) === i,
  );
  const errors = [];
  const parts = [{ text: prompt }, ...images.map((im) => ({ inline_data: { mime_type: im.mime || 'image/jpeg', data: im.b64 } }))];
  for (const model of models) {
    if (left() < 20000) break;
    try {
      const res = await fetchT(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature, maxOutputTokens: maxTokens, responseMimeType: 'application/json' },
          }),
        },
        Math.min(150000, left() - 10000),
      );
      if (res.ok) {
        const data = await res.json();
        const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
        if (text) return { text, provider: `gemini (${model})` };
        errors.push(`${model}: kosong`);
        continue;
      }
      errors.push(`${model} ${res.status}`);
      if (!RETRY.has(res.status) && res.status !== 404) break;
      await sleep(2000);
    } catch (e) {
      errors.push(`${model}: ${e.name === 'AbortError' ? 'timeout' : e.message}`);
    }
  }
  const quota = errors.some((e) => / 429/.test(e));
  throw Object.assign(new Error(`Gemini (gambar) gagal: ${errors.join(', ')}`), { quota });
}
