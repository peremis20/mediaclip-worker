// One job, start to finish: download, transcribe, pick moments, render 9:16 clips, upload, record.
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import * as media from './media.mjs';
import * as ai from './ai.mjs';

const UPLOAD_BUCKET = process.env.UPLOAD_BUCKET ?? 'mediaclip-uploads';
const OUTPUT_BUCKET = process.env.OUTPUT_BUCKET ?? 'mediaclip-outputs';
const MAX_SECONDS = Number(process.env.MAX_VIDEO_SECONDS ?? 3 * 3600);

// deps: { db, storage, ai?, media?, log? } so tests can swap in fakes.
export async function processJob(job, deps) {
  const { db, storage } = deps;
  const A = deps.ai ?? ai;
  const M = deps.media ?? media;
  const log = deps.log ?? ((...a) => console.log(`[job ${job.id.slice(0, 8)}]`, ...a));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mediaclip-'));
  try {
    const video = await db.video(job.video_id);
    if (!video) throw new Error('Video not found');
    const base = `users/${encodeURIComponent(video.user_id)}/projects/${video.project_id}`;

    let src;
    if (video.source_type === 'youtube' && (!video.storage_key || video.storage_key === 'pending')) {
      // First attempt: fetch from YouTube, then keep a copy in our bucket so a retry doesn't download it again.
      log('downloading from YouTube', video.source_url);
      src = await M.downloadYouTube(video.source_url, dir);
      const key = `${base}/videos/${video.id}/source${path.extname(src)}`;
      await storage.uploadFile(UPLOAD_BUCKET, key, src, 'video/mp4');
      await db.setSource(video.id, key, (await stat(src)).size);
    } else {
      log('downloading', video.storage_key);
      src = path.join(dir, 'source' + (path.extname(video.storage_key) || '.mp4'));
      await storage.download(UPLOAD_BUCKET, video.storage_key, src);
    }
    await db.progress(job.id, 10);

    const info = await M.probe(src);
    log('probed', info);
    if (!info.hasVideo) throw new Error('The file has no video track');
    if (!info.hasAudio) throw new Error('The file has no audio, so there is nothing to transcribe');
    if (info.duration > MAX_SECONDS) throw new Error(`Video is longer than the ${Math.round(MAX_SECONDS / 60)} minute limit`);
    await db.videoInfo(video.id, { duration: info.duration });

    log('extracting audio');
    const chunks = await M.extractAudioChunks(src, dir);
    await db.progress(job.id, 15);

    log(`transcribing ${chunks.length} chunk(s)`);
    const transcript = await A.transcribe(chunks, { onProgress: (f) => db.progress(job.id, 15 + f * 35) });
    if (!transcript.segments.length) throw new Error('No speech was found in the video');
    const transcriptKey = `${base}/videos/${video.id}/transcript.json`;
    await storage.uploadBuffer(OUTPUT_BUCKET, transcriptKey, Buffer.from(JSON.stringify(transcript)), 'application/json');
    await db.videoInfo(video.id, { transcriptKey, language: transcript.language });
    await db.progress(job.id, 52);

    log('picking clips');
    const picks = await A.pickClips(transcript.segments, info.duration);
    log(`picked ${picks.length} clip(s)`);
    await db.progress(job.id, 58);

    await db.clearClips(video.id);
    const words = M.wordsFromSegments(transcript.segments);
    let made = 0;
    for (const [i, c] of picks.entries()) {
      const clipId = randomUUID();
      const assFile = path.join(dir, `clip_${i}.ass`);
      const out = path.join(dir, `clip_${i}.mp4`);
      const thumb = path.join(dir, `clip_${i}.jpg`);
      await M.writeText(assFile, M.buildAss(words, c.start, c.end));
      log(`rendering clip ${i + 1}/${picks.length}: ${c.start.toFixed(1)}-${c.end.toFixed(1)} "${c.title}"`);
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
      await db.progress(job.id, 58 + (40 * made) / picks.length);
    }

    await db.complete(job, made);
    log(`done, ${made} clip(s)`);
    return { clips: made };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
