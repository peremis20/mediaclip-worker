import { existsSync } from 'node:fs';
// Runs the real pipeline and real FFmpeg on a generated video. Database, storage and AI are in-memory fakes.
import assert from 'node:assert/strict';
import { mkdtemp, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as media from '../src/media.mjs';
import { validateClips, cleanSegments } from '../src/ai.mjs';
import { processJob } from '../src/pipeline.mjs';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'mc-test-'));
const keep = process.env.KEEP_DIR;
let pass = 0;
const t = async (name, fn) => { await fn(); pass++; console.log('ok', name); };

// ---------- Pure logic ----------
const segs = [];
for (let s = 0; s < 170; s += 5) segs.push({ start: s, end: s + 4.6, text: `Sentence number ${s / 5 + 1} says something worth hearing.` });

await t('validateClips snaps to sentences and keeps length', async () => {
  const out = validateClips([{ title: 'A', start: 12.3, end: 47.9, score: 90 }], segs, 180, { minLen: 20, maxLen: 60 });
  assert.equal(out.length, 1);
  assert.ok(Math.abs(out[0].start - 9.85) < 0.01, `start ${out[0].start}`);
  assert.ok(Math.abs(out[0].end - 49.95) < 0.01, `end ${out[0].end}`);
});
await t('validateClips trims too long clips', async () => {
  const [c] = validateClips([{ title: 'Long', start: 0, end: 150, score: 50 }], segs, 180, { minLen: 20, maxLen: 60 });
  assert.ok(c.end - c.start <= 60.6, `len ${c.end - c.start}`);
});
await t('validateClips extends too short clips', async () => {
  const [c] = validateClips([{ title: 'Short', start: 100, end: 104, score: 50 }], segs, 180, { minLen: 20, maxLen: 60 });
  assert.ok(c.end - c.start >= 19.9);
});
await t('validateClips drops overlaps, keeps best, sorts by time', async () => {
  const out = validateClips([
    { title: 'low', start: 30, end: 60, score: 10 },
    { title: 'high', start: 40, end: 70, score: 95 },
    { title: 'other', start: 120, end: 150, score: 50 },
    { title: 'bad', start: 'x', end: 5, score: 99 },
  ], segs, 180, { minLen: 20, maxLen: 60 });
  assert.deepEqual(out.map((c) => c.title), ['high', 'other']);
});
await t('validateClips respects max clips', async () => {
  const raw = [0, 40, 80, 120].map((s, i) => ({ title: `c${i}`, start: s, end: s + 30, score: 50 + i }));
  assert.equal(validateClips(raw, segs, 180, { maxClips: 2 }).length, 2);
});
await t('cleanSegments drops junk', async () => {
  const out = cleanSegments([{ start: 5, end: 2, text: 'x' }, { start: 1, end: 2, text: ' ' }, { start: 'a', end: 3, text: 'y' }, { start: 1, end: 900, text: 'ok' }], 600);
  assert.equal(out.length, 1); assert.equal(out[0].end, 600.5);
});
await t('words spread across a segment', async () => {
  const w = media.wordsFromSegments([{ start: 10, end: 12, text: 'one two three four' }]);
  assert.equal(w.length, 4); assert.equal(w[0].start, 10); assert.ok(Math.abs(w[3].end - 12) < 1e-9);
});
await t('captions: max 3 words, break on punctuation', async () => {
  const w = media.wordsFromSegments([{ start: 0, end: 4, text: 'Hello there. God is good all the time' }]);
  const g = media.captionGroups(w);
  assert.equal(g[0].text, 'Hello there.');
  assert.ok(g.every((x) => x.text.split(' ').length <= 3));
});
await t('ASS times are relative to the clip and braces are stripped', async () => {
  const ass = media.buildAss([{ word: '{bad}', start: 100, end: 100.5 }, { word: 'word', start: 100.5, end: 101 }], 99.5, 120);
  assert.ok(ass.includes('Dialogue: 0,0:00:00.50,0:00:01.50,Cap,,0,0,0,,BAD WORD'), ass);
});

// ---------- Real FFmpeg, full pipeline ----------
const src = path.join(tmp, 'source.mp4');
await media.run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=180',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=180',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', src]);

await t('probe', async () => {
  const p = await media.probe(src);
  assert.equal(p.width, 1280); assert.ok(p.hasAudio); assert.ok(Math.abs(p.duration - 180) < 1);
});
await t('audio chunks add up to the full length', async () => {
  const d = path.join(tmp, 'chunks'); await mkdir(d);
  const chunks = await media.extractAudioChunks(src, d, 60);
  assert.equal(chunks.length, 3);
  assert.ok(Math.abs(chunks[2].offset - 120) < 0.5, `offset ${chunks[2].offset}`);
  assert.ok((await readFile(chunks[0].file)).length < 400_000);
});

// Fakes
const store = new Map();
const storage = {
  async download(bucket, key, file) { await copyFile(store.get(`${bucket}/${key}`), file); },
  async uploadFile(bucket, key, file) { const p = path.join(tmp, 'store', key.replace(/\//g, '_')); await mkdir(path.dirname(p), { recursive: true }); await copyFile(file, p); store.set(`${bucket}/${key}`, p); },
  async uploadBuffer(bucket, key, buf) { const p = path.join(tmp, 'store', key.replace(/\//g, '_')); await mkdir(path.dirname(p), { recursive: true }); await writeFile(p, buf); store.set(`${bucket}/${key}`, p); },
};
store.set('mediaclip-uploads/users/u1/projects/p1/videos/v1/source.mp4', src);
const calls = { progress: [], clips: [], cleared: 0, completed: null, info: [] };
const db = {
  async video() { return { id: 'v1', project_id: 'p1', user_id: 'u1', storage_key: 'users/u1/projects/p1/videos/v1/source.mp4' }; },
  async progress(_id, p) { calls.progress.push(p); },
  async videoInfo(_id, i) { calls.info.push(i); },
  async clearClips() { calls.cleared++; },
  async addClip(c) { calls.clips.push(c); },
  async complete(_job, n) { calls.completed = n; },
};
const fakeAi = {
  async transcribe(chunks, { onProgress }) {
    assert.equal(chunks.length, 1); onProgress(1);
    return { backend: 'fake', language: 'en', segments: segs };
  },
  async pickClips(segments, duration) {
    return validateClips([
      { title: 'The big moment', start: 20, end: 45, score: 88, hook: 'Strong start' },
      { title: 'Second one', start: 100, end: 130, score: 70 },
    ], segments, duration);
  },
};

await t('full pipeline renders, uploads and records clips', async () => {
  const r = await processJob({ id: '00000000-aaaa-bbbb-cccc-000000000001', video_id: 'v1', project_id: 'p1' }, { db, storage, ai: fakeAi, log: () => {} });
  assert.equal(r.clips, 2); assert.equal(calls.completed, 2); assert.equal(calls.cleared, 1);
  assert.ok(store.has('mediaclip-outputs/users/u1/projects/p1/videos/v1/transcript.json'));
  assert.equal(calls.info.find((i) => i.transcriptKey)?.language, 'en');
  for (const c of calls.clips) {
    assert.ok(store.has(`mediaclip-outputs/${c.storageKey}`)); assert.ok(store.has(`mediaclip-outputs/${c.thumbnailKey}`));
    const p = await media.probe(store.get(`mediaclip-outputs/${c.storageKey}`));
    assert.equal(p.width, 1080); assert.equal(p.height, 1920); assert.ok(p.hasAudio);
    assert.ok(Math.abs(p.duration - (c.end - c.start)) < 0.5, `duration ${p.duration} vs ${c.end - c.start}`);
    assert.ok(c.transcriptText.includes('Sentence'));
  }
  assert.equal(calls.clips[0].title, 'The big moment'); assert.equal(calls.clips[0].description, 'Strong start');
  assert.ok(calls.progress.every((p, i) => i === 0 || p >= calls.progress[i - 1]), 'progress only goes up');
  if (keep) {
    await mkdir(keep, { recursive: true });
    await copyFile(store.get(`mediaclip-outputs/${calls.clips[0].storageKey}`), path.join(keep, 'clip.mp4'));
    await media.run('ffmpeg', ['-loglevel', 'error', '-y', '-ss', '3', '-i', path.join(keep, 'clip.mp4'), '-frames:v', '1', path.join(keep, 'frame.png')]);
  }
});

await t('no audio track gives a clear error', async () => {
  const silent = path.join(tmp, 'silent.mp4');
  await media.run('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:duration=5', '-c:v', 'libx264', '-preset', 'ultrafast', silent]);
  store.set('mediaclip-uploads/users/u1/projects/p1/videos/v1/source.mp4', silent);
  await assert.rejects(processJob({ id: '00000000-aaaa-bbbb-cccc-000000000002', video_id: 'v1', project_id: 'p1' }, { db, storage, ai: fakeAi, log: () => {} }), /no audio/);
});

// ---------- YouTube source ----------
await t('YouTube job downloads, keeps a copy, then clips', async () => {
  const sourceCalls = [];
  const ytDb = {
    ...db,
    async video() { return { id: 'v2', project_id: 'p1', user_id: 'u1', source_type: 'youtube', source_url: 'https://www.youtube.com/watch?v=AAAAAAAAAAA', storage_key: 'pending' }; },
    async setSource(id, key, size) { sourceCalls.push({ id, key, size }); },
  };
  calls.clips = []; calls.completed = null;
  let downloads = 0;
  const fakeMedia = { ...media, async downloadYouTube(url, dir) { downloads++; assert.ok(url.includes('AAAAAAAAAAA')); const f = path.join(dir, 'source.mp4'); await copyFile(src, f); return f; } };
  const r = await processJob({ id: '00000000-aaaa-bbbb-cccc-000000000003', video_id: 'v2', project_id: 'p1' }, { db: ytDb, storage, ai: fakeAi, media: fakeMedia, log: () => {} });
  assert.equal(downloads, 1); assert.equal(r.clips, 2);
  assert.equal(sourceCalls[0].key, 'users/u1/projects/p1/videos/v2/source.mp4'); assert.ok(sourceCalls[0].size > 1000);
  assert.ok(store.has('mediaclip-uploads/users/u1/projects/p1/videos/v2/source.mp4'), 'copy kept in uploads bucket');
});

await t('YouTube retry uses the saved copy, not YouTube', async () => {
  const ytDb = { ...db, async video() { return { id: 'v2', project_id: 'p1', user_id: 'u1', source_type: 'youtube', source_url: 'x', storage_key: 'users/u1/projects/p1/videos/v2/source.mp4' }; } };
  const fakeMedia = { ...media, async downloadYouTube() { throw new Error('should not be called'); } };
  const r = await processJob({ id: '00000000-aaaa-bbbb-cccc-000000000004', video_id: 'v2', project_id: 'p1' }, { db: ytDb, storage, ai: fakeAi, media: fakeMedia, log: () => {} });
  assert.equal(r.clips, 2);
});

await t('YouTube on a PC keeps the file locally, no upload, reuses it on retry', async () => {
  const cache = path.join(tmp, 'cache');
  const ytDb = { ...db,
    async video() { return { id: 'v3', project_id: 'p1', user_id: 'u1', source_type: 'youtube', source_url: 'https://youtu.be/AAAAAAAAAAA', storage_key: 'pending' }; },
    async setSource() { throw new Error('should not upload a copy'); } };
  let downloads = 0;
  const fakeMedia = { ...media, async downloadYouTube(url, dir) { downloads++; const f = path.join(dir, 'source.mp4'); await copyFile(src, f); return f; } };
  const failingAi = { ...fakeAi, async pickClips() { throw new Error('boom'); } };
  await assert.rejects(processJob({ id: '00000000-aaaa-bbbb-cccc-000000000005', video_id: 'v3', project_id: 'p1' }, { db: ytDb, storage, ai: failingAi, media: fakeMedia, log: () => {}, sourceCacheDir: cache }), /boom/);
  assert.ok(existsSync(path.join(cache, 'v3', 'done')), 'kept for the retry');
  const r = await processJob({ id: '00000000-aaaa-bbbb-cccc-000000000006', video_id: 'v3', project_id: 'p1' }, { db: ytDb, storage, ai: fakeAi, media: fakeMedia, log: () => {}, sourceCacheDir: cache });
  assert.equal(downloads, 1); assert.equal(r.clips, 2);
  assert.ok(!existsSync(path.join(cache, 'v3')), 'cleaned up after success');
});

await t('yt-dlp: bot block gives a clear message; success finds the file', async () => {
  const bin = path.join(tmp, 'bin'); await mkdir(bin);
  const fake = path.join(bin, 'yt-dlp');
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    await writeFile(fake, '#!/bin/sh\necho "ERROR: [youtube] AAAAAAAAAAA: Sign in to confirm you\'re not a bot" >&2\nexit 1\n', { mode: 0o755 });
    const d1 = path.join(tmp, 'yt1'); await mkdir(d1);
    await assert.rejects(media.downloadYouTube('https://youtu.be/AAAAAAAAAAA', d1), /blocked the download/);
    await writeFile(fake, `#!/bin/sh\nfor a in "$@"; do last="$a"; prev2="$prev"; prev="$a"; done\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done\ncp "${src}" "$(echo "$out" | sed 's/%(ext)s/mp4/')"\n`, { mode: 0o755 });
    const d2 = path.join(tmp, 'yt2'); await mkdir(d2);
    const f = await media.downloadYouTube('https://youtu.be/AAAAAAAAAAA', d2);
    assert.equal(path.basename(f), 'source.mp4');
  } finally { process.env.PATH = oldPath; }
});

console.log(`\nALL ${pass} TESTS PASSED`);

{
  const seen = [];
  const parse = media.progressParser((f, i) => seen.push([Math.round(f * 100), i.total]));
  for (const l of ['[youtube] x', 'MCPROG  10.0% 10MiB 100MiB', 'MCPROG 100.0% 100MiB 100MiB', 'MCPROG   5.0% 1MiB 9MiB', 'MCPROG 100% 9MiB 9MiB', 'MCPROG N/A NA NA']) parse(l);
  assert.deepEqual(seen, [[9, '100MiB'], [90, '100MiB'], [91, '9MiB'], [100, '9MiB']]);
  console.log('ok download progress reads both yt-dlp files');
}
