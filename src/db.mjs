// Job queue on Postgres. Several workers can run at once: FOR UPDATE SKIP LOCKED hands each job to one worker.
import pg from 'pg';

const STALE_MINUTES = 45; // a running job with no progress for this long is assumed dead and retried
const MAX_ATTEMPTS = 3;

export function jobSources(value = process.env.JOB_SOURCES) {
  const list = String(value ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  return list.length ? list : null;
}

export function createDb(connectionString = process.env.DATABASE_URL) {
  const pool = new pg.Pool({ connectionString, max: 3, ssl: { rejectUnauthorized: true } });
  const q = async (sql, params = []) => (await pool.query(sql, params)).rows;

  return {
    close: () => pool.end(),

    // JOB_SOURCES limits which videos this worker takes, e.g. "upload" on GitHub (YouTube blocks its servers).
    async claimJob(sources = jobSources()) {
      const rows = await q(
        `UPDATE jobs SET status = 'running', progress = 1, error = NULL, detail = 'Starting', attempts = attempts + 1,
                started_at = now(), updated_at = now()
         WHERE id = (
           SELECT id FROM jobs
           WHERE type = 'process_video'
             AND (status = 'queued'
                  OR (status = 'running' AND updated_at < now() - interval '${STALE_MINUTES} minutes'))
             AND attempts < ${MAX_ATTEMPTS}
             AND ($1::text[] IS NULL OR EXISTS (
                   SELECT 1 FROM videos v WHERE v.id = jobs.video_id AND v.source_type = ANY($1::text[])))
           ORDER BY created_at
           FOR UPDATE SKIP LOCKED
           LIMIT 1)
         RETURNING *`,
        [sources],
      );
      return rows[0] ?? null;
    },

    // detail is the plain words shown under the progress bar, e.g. "Downloading from YouTube: 34%".
    async progress(jobId, pct, detail) {
      await q('UPDATE jobs SET progress = $1, detail = COALESCE($2, detail), updated_at = now() WHERE id = $3',
        [Math.max(1, Math.min(99, Math.round(pct))), detail ?? null, jobId]);
    },

    async video(videoId) {
      const rows = await q(
        'SELECT v.*, p.user_id FROM videos v JOIN projects p ON p.id = v.project_id WHERE v.id = $1',
        [videoId],
      );
      return rows[0] ?? null;
    },

    async setSource(videoId, storageKey, sizeBytes) {
      await q(`UPDATE videos SET storage_key = $1, size_bytes = $2, content_type = 'video/mp4' WHERE id = $3`, [storageKey, sizeBytes, videoId]);
    },

    async videoInfo(videoId, { duration, transcriptKey, language }) {
      await q(
        `UPDATE videos SET status = 'processing',
           duration_seconds = COALESCE($1, duration_seconds),
           transcript_key = COALESCE($2, transcript_key),
           language = COALESCE($3, language)
         WHERE id = $4`,
        [duration == null ? null : Math.round(duration), transcriptKey ?? null, language ?? null, videoId],
      );
    },

    // A retry starts clean: clips from an earlier failed attempt on this video are replaced.
    async clearClips(videoId) {
      await q('DELETE FROM clips WHERE video_id = $1', [videoId]);
    },

    async addClip(c) {
      await q(
        `INSERT INTO clips (id, project_id, video_id, title, description, score, storage_key, thumbnail_key,
                            start_seconds, end_seconds, transcript_text, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'ready')`,
        [c.id, c.projectId, c.videoId, c.title, c.description, c.score, c.storageKey, c.thumbnailKey,
          Math.floor(c.start), Math.ceil(c.end), c.transcriptText],
      );
    },

    async complete(job, clipCount) {
      await q(`UPDATE jobs SET status = 'completed', progress = 100, error = NULL, detail = NULL, finished_at = now(), updated_at = now() WHERE id = $1`, [job.id]);
      await q(`UPDATE videos SET status = 'processed' WHERE id = $1`, [job.video_id]);
      await q(
        `UPDATE projects SET status = $1 WHERE id = $2
           AND NOT EXISTS (SELECT 1 FROM jobs WHERE project_id = $2 AND status IN ('queued','running') AND id <> $3)`,
        [clipCount > 0 ? 'ready' : 'no_clips', job.project_id, job.id],
      );
    },

    // Retries up to MAX_ATTEMPTS, then marks the job, video and project as failed.
    async fail(job, message) {
      const final = job.attempts >= MAX_ATTEMPTS;
      await q(
        `UPDATE jobs SET status = $1::varchar, error = $2::text, updated_at = now(),
                finished_at = CASE WHEN $1::varchar = 'failed' THEN now() END
         WHERE id = $3::uuid`,
        [final ? 'failed' : 'queued', String(message).slice(0, 1000), job.id],
      );
      if (final) {
        await q(`UPDATE videos SET status = 'failed' WHERE id = $1`, [job.video_id]);
        await q(`UPDATE projects SET status = 'failed' WHERE id = $1`, [job.project_id]);
      }
      return final;
    },
  };
}
