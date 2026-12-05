// Speech to text and clip picking.
// Default: Neon AI Gateway (Gemini), one Neon credential for everything.
// If OPENAI_API_KEY is set, transcription uses OpenAI Whisper instead, for exact word timings.
import { readFile } from 'node:fs/promises';

const env = (k, d) => process.env[k] ?? d;

async function withRetry(fn, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (e.retryable === false || i === tries - 1) break;
      await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
    }
  }
  throw last;
}

async function gemini(model, body) {
  const base = env('NEON_AI_GATEWAY_BASE_URL', '').replace(/\/+$/, '');
  if (!base || !env('NEON_AI_GATEWAY_TOKEN')) throw Object.assign(new Error('NEON_AI_GATEWAY_BASE_URL and NEON_AI_GATEWAY_TOKEN are required'), { retryable: false });
  return withRetry(async () => {
    const res = await fetch(`${base}/gemini/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env('NEON_AI_GATEWAY_TOKEN')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`AI Gateway ${res.status}: ${text.slice(0, 300)}`);
      err.retryable = res.status === 429 || res.status >= 500;
      throw err;
    }
    const j = JSON.parse(text);
    const out = (j.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
    if (!out) throw new Error('AI Gateway returned no text');
    return out;
  });
}

function parseJson(text) {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  return JSON.parse(t);
}

// ---------- Transcription ----------
const SEGMENT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    language: { type: 'STRING' },
    segments: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { start: { type: 'NUMBER' }, end: { type: 'NUMBER' }, text: { type: 'STRING' } },
        required: ['start', 'end', 'text'],
      },
    },
  },
  required: ['segments'],
};

async function transcribeGateway(chunk) {
  const audio = (await readFile(chunk.file)).toString('base64');
  const prompt =
    'Transcribe this audio word for word in the language that is spoken. Do not translate. ' +
    'Split it into segments of one sentence or at most 10 seconds. ' +
    `Times are seconds from the start of this audio, which is ${chunk.duration.toFixed(1)} seconds long. ` +
    'Skip silence and music without words. Return JSON only.';
  const text = await gemini(env('MODEL_TRANSCRIBE', 'gemini-3-5-flash'), {
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/mp3', data: audio } }, { text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: SEGMENT_SCHEMA, temperature: 0 },
  });
  const j = parseJson(text);
  return { language: j.language ?? null, segments: cleanSegments(j.segments ?? [], chunk.duration) };
}

async function transcribeWhisper(chunk) {
  return withRetry(async () => {
    const form = new FormData();
    form.append('file', new Blob([await readFile(chunk.file)], { type: 'audio/mpeg' }), 'audio.mp3');
    form.append('model', 'whisper-1');
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
    form.append('timestamp_granularities[]', 'word');
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: `Bearer ${env('OPENAI_API_KEY')}` }, body: form,
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`OpenAI ${res.status}: ${text.slice(0, 300)}`);
      err.retryable = res.status === 429 || res.status >= 500;
      throw err;
    }
    const j = JSON.parse(text);
    const words = (j.words ?? []).map((w) => ({ word: w.word, start: w.start, end: w.end }));
    const segments = (j.segments ?? []).map((s) => ({
      start: s.start, end: s.end, text: s.text.trim(),
      words: words.filter((w) => w.start >= s.start - 0.05 && w.end <= s.end + 0.05),
    }));
    return { language: j.language ?? null, segments: cleanSegments(segments, chunk.duration) };
  });
}

export function cleanSegments(segments, maxTime) {
  return segments
    .map((s) => ({ ...s, start: Number(s.start), end: Number(s.end), text: String(s.text ?? '').trim() }))
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.text && s.end > s.start && s.start < maxTime + 1)
    .map((s) => ({ ...s, end: Math.min(s.end, maxTime + 0.5) }))
    .sort((a, b) => a.start - b.start);
}

export function transcriber() {
  return env('OPENAI_API_KEY') ? { name: 'openai-whisper', fn: transcribeWhisper } : { name: 'neon-gateway', fn: transcribeGateway };
}

// Transcribes every chunk (a few at a time) and returns one timeline for the whole video.
export async function transcribe(chunks, { onProgress } = {}) {
  const t = transcriber();
  const results = new Array(chunks.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const i = next++;
      results[i] = await t.fn(chunks[i]);
      done++;
      onProgress?.(done / chunks.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, chunks.length) }, worker));
  const segments = [];
  results.forEach((r, i) => {
    const off = chunks[i].offset;
    for (const s of r.segments) {
      segments.push({
        start: s.start + off, end: s.end + off, text: s.text,
        ...(s.words ? { words: s.words.map((w) => ({ ...w, start: w.start + off, end: w.end + off })) } : {}),
      });
    }
  });
  const language = results.find((r) => r.language)?.language ?? null;
  return { backend: t.name, language, segments };
}

// ---------- Clip picking ----------
const CLIP_SCHEMA = {
  type: 'OBJECT',
  properties: {
    clips: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          start: { type: 'NUMBER' },
          end: { type: 'NUMBER' },
          hook: { type: 'STRING' },
          score: { type: 'INTEGER' },
        },
        required: ['title', 'start', 'end', 'score'],
      },
    },
  },
  required: ['clips'],
};

export async function pickClips(segments, duration, opts = {}) {
  const maxClips = Number(opts.maxClips ?? env('MAX_CLIPS', 5));
  const minLen = Number(opts.minLen ?? env('CLIP_MIN_SECONDS', 20));
  const maxLen = Number(opts.maxLen ?? env('CLIP_MAX_SECONDS', 60));
  const lines = segments.map((s) => `[${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.text}`).join('\n');
  const prompt =
    `You pick the best moments from a long video to post as vertical short clips (TikTok, Reels, Shorts).\n` +
    `Pick up to ${maxClips} clips. Each clip must be between ${minLen} and ${maxLen} seconds long, make sense on its own ` +
    `without the rest of the video, start right on a strong opening line, and end on a complete thought. ` +
    `Prefer emotional, surprising, funny, inspiring or very useful moments. Clips must not overlap.\n` +
    `Use the timestamps exactly as they appear in the transcript (seconds). ` +
    `Write the title in the same language as the transcript, under 70 characters. ` +
    `hook is one short sentence on why it works. score is 0 to 100 for how likely it is to do well.\n\n` +
    `Transcript (video is ${duration.toFixed(0)} seconds long):\n${lines}`;
  const text = await gemini(env('MODEL_CLIPS', 'gemini-3-5-flash'), {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: CLIP_SCHEMA, temperature: 0.4 },
  });
  return validateClips(parseJson(text).clips ?? [], segments, duration, { maxClips, minLen, maxLen });
}

// Snaps AI picks onto real sentence boundaries, enforces length, and drops overlaps.
export function validateClips(raw, segments, duration, { maxClips = 5, minLen = 20, maxLen = 60 } = {}) {
  const out = [];
  const sorted = [...raw]
    .map((c) => ({ ...c, start: Number(c.start), end: Number(c.end), score: Math.max(0, Math.min(100, Math.round(Number(c.score) || 0))) }))
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start)
    .sort((a, b) => b.score - a.score);
  for (const c of sorted) {
    // Start at the beginning of the sentence it falls in; end at the end of the sentence it falls in.
    const startSeg = segments.find((s) => s.end > c.start + 0.2) ?? segments[0];
    let start = Math.max(0, Math.min(c.start, startSeg?.start ?? c.start));
    const endSeg = [...segments].reverse().find((s) => s.start < c.end - 0.2);
    let end = Math.max(c.end, endSeg?.end ?? c.end);
    if (end - start > maxLen) {
      const fit = [...segments].reverse().find((s) => s.end <= start + maxLen && s.end - start >= minLen);
      end = fit ? fit.end : start + maxLen;
    }
    if (end - start < minLen) end = Math.min(duration, start + minLen);
    start = Math.max(0, start - 0.15);
    end = Math.min(duration, end + 0.35);
    if (end - start < Math.min(minLen, duration) * 0.8) continue;
    if (out.some((o) => start < o.end && end > o.start)) continue;
    out.push({ title: String(c.title ?? 'Clip').trim().slice(0, 120) || 'Clip', hook: c.hook ? String(c.hook).slice(0, 300) : null, score: c.score, start, end });
    if (out.length >= maxClips) break;
  }
  return out.sort((a, b) => a.start - b.start);
}
