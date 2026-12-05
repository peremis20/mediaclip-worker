// MediaClip video worker.
//   node src/worker.mjs --until-empty   process queued jobs, exit when none are left (GitHub Actions)
//   node src/worker.mjs --loop          keep polling forever (your own PC, a paid server or container)
import { createDb } from './db.mjs';
import { createStorage } from './storage.mjs';
import { processJob } from './pipeline.mjs';
import { transcriber } from './ai.mjs';
import { loadSettings } from './env.mjs';

if (process.env.MEDIACLIP_SETTINGS) loadSettings(process.env.MEDIACLIP_SETTINGS);

const args = new Set(process.argv.slice(2));
const loop = args.has('--loop');
const maxMinutes = Number(process.env.MAX_RUN_MINUTES ?? 300);
const pollSeconds = Number(process.env.POLL_SECONDS ?? 15);

for (const k of ['DATABASE_URL', 'STORAGE_ENDPOINT', 'STORAGE_ACCESS_KEY_ID', 'STORAGE_SECRET_ACCESS_KEY', 'NEON_AI_GATEWAY_BASE_URL', 'NEON_AI_GATEWAY_TOKEN']) {
  if (!process.env[k]) { console.error(`Missing setting: ${k}`); process.exit(1); }
}

const db = createDb();
const storage = createStorage();
const startedAt = Date.now();
let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

console.log(`MediaClip worker started (${loop ? 'loop' : 'until empty'}), transcription: ${transcriber().name}, sources: ${process.env.JOB_SOURCES || 'all'}`);
if (loop) console.log('Waiting for jobs. Leave this window open. Press Ctrl+C to stop.');
let processed = 0;
try {
  while (!stopping) {
    if (maxMinutes > 0 && Date.now() - startedAt > maxMinutes * 60_000) { console.log('Time budget used up, stopping'); break; }
    const job = await db.claimJob();
    if (!job) {
      if (!loop) break;
      await new Promise((r) => setTimeout(r, pollSeconds * 1000));
      continue;
    }
    console.log(`Claimed job ${job.id} (attempt ${job.attempts})`);
    try {
      await processJob(job, { db, storage });
      processed++;
    } catch (err) {
      console.error(`Job ${job.id} failed:`, err?.stack ?? err);
      const final = await db.fail(job, err?.message ?? String(err));
      console.log(final ? 'Marked as failed' : 'Put back in the queue for another try');
    }
  }
} finally {
  await db.close();
}
console.log(`Worker finished, ${processed} job(s) processed`);
