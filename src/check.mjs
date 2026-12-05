// Quick queue check so a scheduled run can stop early when there is nothing to do.
// Prints has_jobs=true|false for GitHub Actions.
import pg from 'pg';
import { jobSources } from './db.mjs';
import { appendFileSync } from 'node:fs';

const client = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true } });
await client.connect();
const { rows } = await client.query(
  `SELECT count(*)::int AS n FROM jobs
   WHERE type = 'process_video' AND attempts < 3
     AND (status = 'queued' OR (status = 'running' AND updated_at < now() - interval '45 minutes'))
     AND ($1::text[] IS NULL OR EXISTS (
           SELECT 1 FROM videos v WHERE v.id = jobs.video_id AND v.source_type = ANY($1::text[])))`,
  [jobSources()],
);
await client.end();
const has = rows[0].n > 0;
console.log(`${rows[0].n} job(s) waiting`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `has_jobs=${has}\n`);
