# MediaClip worker

Turns uploaded videos into vertical short clips.

For each queued job it gets the video (from `mediaclip-uploads`, or from YouTube with yt-dlp for imported links,
keeping a copy in `mediaclip-uploads`), transcribes it, asks AI for the best moments,
renders each one as a 1080x1920 clip with burned in captions, uploads the clips and thumbnails to `mediaclip-outputs`,
and records them in the `clips` table. Failed jobs are retried up to 3 times.

## Settings

| Name | What it is |
| - | - |
| `DATABASE_URL` | Neon connection string for the production branch |
| `STORAGE_ENDPOINT` | `https://br-aged-haze-be0f5xb7.storage.c-9.us-east-2.aws.neon.tech` |
| `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY` | From a Neon credential with storage read and write |
| `NEON_AI_GATEWAY_BASE_URL` | `https://br-aged-haze-be0f5xb7-api.ai.c-9.us-east-2.aws.neon.tech` |
| `NEON_AI_GATEWAY_TOKEN` | From the same Neon credential (AI Gateway access) |
| `OPENAI_API_KEY` | Optional. When set, transcription uses OpenAI Whisper for exact word timings |
| `MAX_CLIPS` | Optional, default 5 |
| `YTDLP_EXTRA_ARGS` | Optional, default `--js-runtimes node` |
| `CLIP_MIN_SECONDS`, `CLIP_MAX_SECONDS` | Optional, default 20 and 60 |
| `MODEL_TRANSCRIBE`, `MODEL_CLIPS` | Optional, default `gemini-3-5-flash` |

## Running

- **GitHub Actions (free for testing):** `.github/workflows/worker.yml` checks the queue every 10 minutes and has a
  Run workflow button. Add the settings above as repository secrets.
- **A server later:** build the `Dockerfile`; it runs `node src/worker.mjs --loop`.
- **Tests:** `npm test` (needs FFmpeg).
