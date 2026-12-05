// FFmpeg steps: probe, audio extraction, caption files, and 9:16 clip rendering.
import { spawn } from 'node:child_process';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function run(cmd, args, { timeoutMs = 60 * 60_000, cwd, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd, windowsHide: true });
    let out = '';
    let err = '';
    let partial = '';
    p.stdout.on('data', (d) => {
      if (!onLine) { out += d; return; }
      const lines = (partial + d).split(/\r?\n|\r/);
      partial = lines.pop();
      for (const l of lines) if (l.trim()) onLine(l);
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-8000); });
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} exited ${code}: ${err.split('\n').slice(-6).join(' | ')}`));
    });
  });
}

export async function probe(file) {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', file]);
  const j = JSON.parse(out);
  const video = j.streams.find((s) => s.codec_type === 'video');
  const audio = j.streams.find((s) => s.codec_type === 'audio');
  return {
    duration: Number(j.format?.duration ?? 0),
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
  };
}

// Downloads a YouTube video (up to 1080p) with yt-dlp. Only called for videos the API has confirmed the user owns.
export async function downloadYouTube(url, dir, { onProgress } = {}) {
  const extra = (process.env.YTDLP_EXTRA_ARGS ?? '--js-runtimes node').split(/\s+/).filter(Boolean);
  // YouTube treats its player apps differently; if the default is refused, try the other ones before giving up.
  const clients = [null, 'tv,web_safari', 'mweb', 'web_embedded'];
  let lastErr;
  for (const client of clients) {
    try {
      return await downloadOnce(url, dir, client ? [...extra, '--extractor-args', `youtube:player_client=${client}`] : extra, onProgress);
    } catch (e) {
      lastErr = e;
      if (!/blocked the download/.test(e.message)) throw e;
    }
  }
  throw lastErr;
}

// yt-dlp fetches the picture and the sound as two files; the picture is most of the size, so it counts for 90%.
export function progressParser(onProgress) {
  let part = 0;
  let last = 0;
  return (line) => {
    const m = /^MCPROG\s+([\d.]+)%?\s+(\S+)\s+(\S+)/.exec(line.trim());
    if (!m) return;
    const pct = Number(m[1]);
    if (!Number.isFinite(pct)) return;
    if (pct + 20 < last) part++;
    last = pct;
    const overall = part === 0 ? pct * 0.9 : 90 + Math.min(pct, 100) * 0.1;
    onProgress?.(Math.min(100, overall) / 100, { downloaded: m[2], total: m[3], part });
  };
}

export function formatFor(h) {
  return `bv*[height<=${h}][ext=mp4]+ba[ext=m4a]/bv*[height<=${h}]+ba/b[height<=${h}]/b`;
}

async function downloadOnce(url, dir, extra, onProgress) {
  try {
    await run('yt-dlp', [
      ...extra,
      '--no-playlist', '--newline', '--progress', '--no-part', '--no-mtime', '--restrict-filenames',
      '--progress-template', 'download:MCPROG %(progress._percent_str)s %(progress._downloaded_bytes_str)s %(progress._total_bytes_str,progress._total_bytes_estimate_str)s',
      '-f', formatFor(Number(process.env.YTDLP_MAX_HEIGHT) || 1080),
      '--merge-output-format', 'mp4',
      '-o', path.join(dir, 'source.%(ext)s'),
      url,
    ], { timeoutMs: 3 * 60 * 60_000, onLine: progressParser(onProgress) });
  } catch (e) {
    const msg = String(e.message);
    if (/confirm you.?re not a bot|Sign in to confirm|HTTP Error 429/i.test(msg)) {
      throw new Error('YouTube blocked the download from this server. Try again later, or upload the file instead.');
    }
    if (/Private video|members-only|This video is unavailable|Video unavailable/i.test(msg)) {
      throw new Error('YouTube says this video is unavailable or private.');
    }
    throw new Error(`YouTube download failed: ${msg.slice(0, 300)}`);
  }
  const file = (await readdir(dir)).find((f) => /^source\.(mp4|mkv|webm)$/.test(f));
  if (!file) throw new Error('YouTube download finished but no video file was found');
  return path.join(dir, file);
}

// Mono 16 kHz MP3 in fixed-length chunks, small enough for speech-to-text APIs.
export async function extractAudioChunks(src, dir, chunkSeconds = 600) {
  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-vn', '-ac', '1', '-ar', '16000',
    '-c:a', 'libmp3lame', '-b:a', '32k', '-f', 'segment', '-segment_time', String(chunkSeconds),
    '-reset_timestamps', '1', path.join(dir, 'audio_%03d.mp3'),
  ]);
  const files = (await readdir(dir)).filter((f) => /^audio_\d+\.mp3$/.test(f)).sort();
  const chunks = [];
  let offset = 0;
  for (const f of files) {
    const file = path.join(dir, f);
    const { duration } = await probe(file);
    if (duration >= 1) chunks.push({ file, offset, duration }); // skip the tiny leftover piece segmenting can leave
    offset += duration;
  }
  return chunks;
}

// ---------- Captions ----------
// Words with timings. When the transcript has no word timings, spread each segment's words evenly.
export function wordsFromSegments(segments) {
  const words = [];
  for (const s of segments) {
    if (Array.isArray(s.words) && s.words.length) {
      for (const w of s.words) if (w.word?.trim()) words.push({ word: w.word.trim(), start: w.start, end: w.end });
      continue;
    }
    const parts = String(s.text ?? '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    const span = Math.max(0.01, s.end - s.start);
    const weights = parts.map((p) => Math.max(2, p.length));
    const total = weights.reduce((a, b) => a + b, 0);
    let t = s.start;
    parts.forEach((p, i) => {
      const d = (span * weights[i]) / total;
      words.push({ word: p, start: t, end: t + d });
      t += d;
    });
  }
  return words;
}

// Groups of up to 3 words (or about 18 characters), the short punchy style used on Shorts and Reels.
export function captionGroups(words, { maxWords = 3, maxChars = 18 } = {}) {
  const groups = [];
  let cur = [];
  const flush = () => {
    if (!cur.length) return;
    groups.push({ text: cur.map((w) => w.word).join(' '), start: cur[0].start, end: cur[cur.length - 1].end });
    cur = [];
  };
  for (const w of words) {
    const nextLen = cur.map((x) => x.word).join(' ').length + w.word.length + 1;
    if (cur.length >= maxWords || (cur.length && nextLen > maxChars)) flush();
    cur.push(w);
    if (/[.!?,;:]$/.test(w.word)) flush();
  }
  flush();
  // Close tiny gaps so captions don't flicker between groups.
  for (let i = 0; i < groups.length - 1; i++) {
    if (groups[i + 1].start - groups[i].end < 0.25) groups[i].end = groups[i + 1].start;
  }
  return groups;
}

function assTime(t) {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

function assEscape(text) {
  return text.replace(/\\/g, '\\\\').replace(/[{}]/g, '').replace(/\n/g, ' ');
}

// ASS subtitle file for one clip; times are relative to the clip start.
export function buildAss(words, clipStart, clipEnd, { font = process.platform === 'win32' ? 'Arial' : 'DejaVu Sans' } = {}) {
  const inClip = words
    .filter((w) => w.end > clipStart && w.start < clipEnd)
    .map((w) => ({ word: w.word, start: Math.max(0, w.start - clipStart), end: Math.min(clipEnd, w.end) - clipStart }));
  const groups = captionGroups(inClip);
  const header = [
    '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 1080', 'PlayResY: 1920', 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Cap,${font},84,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,6,2,2,80,80,560,1`,
    '',
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const events = groups.map((g) => `Dialogue: 0,${assTime(g.start)},${assTime(g.end)},Cap,,0,0,0,,${assEscape(g.text.toUpperCase())}`);
  return [...header, ...events, ''].join('\n');
}

// ---------- Rendering ----------
// 1080x1920: the source scaled to fit in the middle, over a blurred, filled copy of itself, with captions on top.
export async function renderClip({ src, out, start, end, assFile, hasAudio = true }) {
  const dur = Math.max(0.5, end - start);
  // ffmpeg runs inside the caption file's folder so the filter only sees a plain file name (no Windows drive letter to escape).
  const assPath = path.basename(assFile).replace(/'/g, "\\'");
  const filter =
    '[0:v]split=2[bg][fg];' +
    '[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=20:2,eq=brightness=-0.08[bgb];' +
    '[fg]scale=1080:1920:force_original_aspect_ratio=decrease[fgs];' +
    `[bgb][fgs]overlay=(W-w)/2:(H-h)/2,fps=30,format=yuv420p,ass='${assPath}'[v]`;
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y', '-ss', start.toFixed(3), '-i', src, '-t', dur.toFixed(3),
    '-filter_complex', filter, '-map', '[v]',
  ];
  if (hasAudio) args.push('-map', '0:a:0', '-c:a', 'aac', '-b:a', '128k', '-ac', '2');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-movflags', '+faststart', out);
  await run('ffmpeg', args, { cwd: path.dirname(assFile) });
}

export async function thumbnail(clipFile, out) {
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', '1', '-i', clipFile, '-frames:v', '1', '-vf', 'scale=540:960', '-q:v', '4', out]);
}

export async function writeText(file, text) {
  await writeFile(file, text, 'utf8');
}
