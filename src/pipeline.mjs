// One job, start to finish: download, transcribe, pick moments, render 9:16 clips, upload, record.
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import * as media from './media.mjs';
import * as ai from './ai.mjs';

const UPLOAD_BUCKET = process.env.UPLOAD_BUCKET ?? 'mediaclip-uploads';
const OUTPUT_BUCKET = process.env.OUTPUT_BUCKET ?? 'mediaclip-outputs';
// When set (the Windows worker sets it), YouTube downloads are kept on this computer for retries
// instead of being uploaded to storage, which is slow on home internet.
const MAX_SECONDS = Number(process.env.MAX_VIDEO_SECONDS ?? 3 * 3600);

// deps: { db, storage, ai?, media?, log? } so tests can swap in fakes.
export async function processJob(job, deps) {
  const { db, storage } = deps;
  const A = deps.ai ?? ai;
  const M = deps.media ?? media;
  const log = deps.log ?? ((...a) => console.log(`[job ${job.id.slice(0, 8)}]`, ...a));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mediaclip-'));
  // One place for progress: prints a line in the worker window and updates the bar on the dashboard.
  // Frequent updates (download percent) are throttled to one every few seconds.
  let lastSave = 0;
  let lastLine = '';
  const step = async (pct, detail, { frequent = false } = {}) => {
    const now = Date.now();
    if (frequent && now - lastSave < 4000) return;
    lastSave = now;
    if (detail !== lastLine) { log(`${Math.round(pct)}% ${detail}`); lastLine = detail; }
    try { await db.progress(job.id, pct, detail); } catch (e) { log('progress update failed:', e.message); }
  };
  try {
    const video = await db.video(job.video_id);
    if (!video) throw new Error('Video not found');
    const base = `users/${encodeURIComponent(video.user_id)}/projects/${video.project_id}`;

    let src;
    let cacheDir = null;
    const fromYouTube = video.source_type === 'youtube' && (!video.storage_key || video.storage_key === 'pending');
    const cacheRoot = deps.sourceCacheDir ?? process.env.SOURCE_CACHE_DIR;
    if (fromYouTube && cacheRoot) {
      cacheDir = path.join(cacheRoot, video.id);
      const cached = existsSync(path.join(cacheDir, 'done'))
        ? (await readdir(cacheDir)).find((f) => /^source\.(mp4|mkv|webm)$/.test(f)) : null;
      if (cached) {
        src = path.join(cacheDir, cached);
        await step(7, 'Using the copy already downloaded on this computer');
      } else {
        await rm(cacheDir, { recursive: true, force: true });
        await mkdir(cacheDir, { recursive: true });
        await step(1, 'Downloading from YouTube');
        src = await M.downloadYouTube(video.source_url, cacheDir, {
          onProgress: (f, i) => step(1 + f * 8, `Downloading from YouTube: ${Math.floor(f * 100)}%${i?.total && i.total !== 'NA' ? ` of ${i.total}` : ''}`, { frequent: true }),
        });
        await writeFile(path.join(cacheDir, 'done'), new Date().toISOString());
      }
    } else if (fromYouTube) {
      // First attempt: fetch from YouTube, then keep a copy in our bucket so a retry doesn't download it again.
      await step(1, 'Downloading from YouTube');
      src = await M.downloadYouTube(video.source_url, dir, {
        onProgress: (f, i) => step(1 + f * 6, `Downloading from YouTube: ${Math.floor(f * 100)}%${i?.total && i.total !== 'NA' ? ` of ${i.total}` : ''}`, { frequent: true }),
      });
      const key = `${base}/videos/${video.id}/source${path.extname(src)}`;
      await step(7, 'Saving a copy to MediaClip storage');
      await storage.uploadFile(UPLOAD_BUCKET, key, src, 'video/mp4', {
        onProgress: (f) => step(7 + f * 3, `Saving a copy to MediaClip storage: ${Math.floor(f * 100)}%`, { frequent: true }),
      });
      await db.setSource(video.id, key, (await stat(src)).size);
    } else {
      await step(2, 'Getting your video');
      src = path.join(dir, 'source' + (path.extname(video.storage_key) || '.mp4'));
      await storage.download(UPLOAD_BUCKET, video.storage_key, src);
    }
    await step(10, 'Checking the video');

    const info = await M.probe(src);
    log('probed', info);
    if (!info.hasVideo) throw new Error('The file has no video track');
    if (!info.hasAudio) throw new Error('The file has no audio, so there is nothing to transcribe');
    if (info.duration > MAX_SECONDS) throw new Error(`Video is longer than the ${Math.round(MAX_SECONDS / 60)} minute limit`);
    await db.videoInfo(video.id, { duration: info.duration });

    await step(12, 'Pulling out the audio');
    const chunks = await M.extractAudioChunks(src, dir);
    await step(15, 'Writing the transcript');

    log(`transcribing ${chunks.length} chunk(s)`);
    const transcript = await A.transcribe(chunks, { onProgress: (f) => step(15 + f * 35, `Writing the transcript: ${Math.floor(f * 100)}%`) });
    if (!transcript.segments.length) throw new Error('No speech was found in the video');
    const transcriptKey = `${base}/videos/${video.id}/transcript.json`;
    await storage.uploadBuffer(OUTPUT_BUCKET, transcriptKey, Buffer.from(JSON.stringify(transcript)), 'application/json');
    await db.videoInfo(video.id, { transcriptKey, language: transcript.language });
    await step(52, 'Picking the best moments');
    const picks = await A.pickClips(transcript.segments, info.duration);
    await step(58, `Found ${picks.length} moment${picks.length === 1 ? '' : 's'}, making clips`);

    await db.clearClips(video.id);
    const words = M.wordsFromSegments(transcript.segments);
    let made = 0;
    for (const [i, c] of picks.entries()) {
      const clipId = randomUUID();
      const assFile = path.join(dir, `clip_${i}.ass`);
      const out = path.join(dir, `clip_${i}.mp4`);
      const thumb = path.join(dir, `clip_${i}.jpg`);
      await M.writeText(assFile, M.buildAss(words, c.start, c.end));
      await step(58 + (40 * i) / picks.length, `Making clip ${i + 1} of ${picks.length}: ${c.title}`);
      await M.renderClip({ src, out, start: c.start, end: c.end, assFile, hasAudio: info.hasAudio });
      await M.thumbnail(out, thumb);
      const storageKey = `${base}/clips/${clipId}.mp4`;
      const thumbnailKey = `${base}/clips/${clipId}.jpg`;
      await storage.uploadFile(OUTPUT_BUCKET, storageKey, out, 'video/mp4');
      await storage.uploadFile(OUTPUT_BUCKET, thumbnailKey, thumb, 'image/jpeg');
      const text = transcript.segments.filter((s) => s.end > c.start && s.start < c.end).map((s) => s.text).join(' ');
      await db.addClip({
        id: clipId, projectId: video.project_id, videoId: video.id, title: c.title, description: c.hook,
        score: c.score, storageKey, thumbnailKey, start: c.start, end: c.end, transcriptText: text.slice(0, 5000),
      });
      made++;
    }

    await db.complete(job, made);
    if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
    log(`done, ${made} clip(s)`);
    return { clips: made };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
