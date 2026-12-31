# Media Bot — music, video & lyrics

A full-stack media download bot: a chat-style web app (and an optional Telegram bot webhook) that searches songs or resolves links from YouTube, SoundCloud, Deezer, Spotify and more, downloads MP3 / M4A / MP4 files converted with ffmpeg, and fetches synced or plain lyrics from LRCLIB (with lyrics.ovh fallback).

## Features

- **Search or paste a link** — type a song/artist name or paste a YouTube / SoundCloud / Deezer / Spotify URL. Spotify links are matched to real playable results via their public metadata.
- **Audio downloads** — MP3 (320 kbps-ish VBR, metadata tags added) and M4A, converted by ffmpeg.
- **Video downloads** — MP4 at 360p / 720p / 1080p with merged audio, plus an in-browser video player.
- **Lyrics** — synced LRC (live line highlighting while the audio plays) or plain lyrics from LRCLIB; falls back to lyrics.ovh when LRCLIB has no match.
- **Live job progress** — queue (max 2 concurrent jobs), percentage/phase updates, in-page audio/video players and one-click download links.
- **Auto cleanup** — finished downloads are removed after 30 minutes.
- **Telegram bot (optional)** — reply to text messages, inline buttons for MP3 / MP4 / lyrics, sends audio/video files via Telegram (49 MB upload cap).

## Quick start

```bash
npm install
npm run build        # typecheck (tsc) + build the React client into dist/
npm start            # Express server on 0.0.0.0:3000 (build first)
```

Requirements: Node >= 20, `ffmpeg`, and `yt-dlp` on `PATH` (or point `YTDLP_BIN` at it). `python3` is needed to run yt-dlp if installed via pip. The production `Dockerfile` installs all of these on `node:26-alpine`.

Development: `npm run dev` runs Vite on port 5173 and proxies `/api` to `http://127.0.0.1:3000` (run `npm start` alongside).

## Environment variables

All optional — the web app works with none of them set.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port. |
| `HOST` | `0.0.0.0` | Bind address. |
| `DOWNLOADS_DIR` | `./downloads` | Where converted files are stored. |
| `YTDLP_BIN` | `yt-dlp` | Path to the yt-dlp binary. |
| `JOB_TTL_MS` | `1800000` | How long finished downloads are kept (30 min). |
| `JOB_TIMEOUT_MS` | `900000` | Max run time of one download job. |
| `MAX_CONCURRENT_DOWNLOADS` | `2` | Concurrent yt-dlp jobs. |
| `MAX_DURATION_SECONDS` | `3600` | Skip tracks longer than this for download. |
| `PUBLIC_URL` | *(derived)* | Public base URL used when registering the Telegram webhook. |
| `TELEGRAM_BOT_TOKEN` | — | Enables the Telegram bot channel. Without it the Telegram endpoints stay disabled and the web UI is unaffected. |
| `TELEGRAM_WEBHOOK_SECRET` | — | Optional secret checked against `X-Telegram-Bot-Api-Secret-Token` on incoming webhook calls. |

## Enabling the Telegram bot (optional)

1. Create a bot with @BotFather and add `TELEGRAM_BOT_TOKEN` in **Settings → Environment variables** (never store secrets in the repo). Optionally add `TELEGRAM_WEBHOOK_SECRET`.
2. Redeploy so the variable is present.
3. Register the webhook once:

```bash
curl -X POST "https://<your-app-url>/api/telegram/setup" \
  -H 'content-type: application/json' \
  -d '{"publicUrl":"https://<your-app-url>"}'
```

Or call `POST /api/telegram/webhook` with `publicUrl` in the body. After setup, send the bot a song name or link; it replies with results and 🎵 MP3 / 🎬 MP4 / 📝 Lyrics buttons.

## API

| Method & path | Description |
| --- | --- |
| `GET /api/status` | Health + capability status (`ffmpeg` ready, `yt-dlp` version, Telegram enabled). |
| `POST /api/resolve` | Body `{ "input": "<song name or URL>", "limit"?: 1-10 }` → `{ tracks, kind }`. |
| `POST /api/lyrics` | Body `{ "title", "artist"?, "duration"? }` → `{ found, syncedLyrics, plainLyrics, source, instrumental, reason? }`. |
| `POST /api/download` | Body `{ "url", "format": "mp3"\|"m4a"\|"mp4", "height"?: 720, ...metadata }` → `{ job }`. |
| `GET /api/jobs/:id` | Current job state: `status` (`queued`/`downloading`/`done`/`error`), `progress`, `phase`, `fileUrl`, `streamUrl`, `size`, `error`. |
| `GET /api/jobs/:id/file` | Serves the converted file (download / in-page playback). |
| `DELETE /api/jobs/:id` | Cancels and deletes a job. |
| `GET /api/telegram/info` | Telegram channel status (`enabled`, `username`, `webhookUrl`). |
| `POST /api/telegram/setup` | Registers the Telegram webhook for `publicUrl` (requires `TELEGRAM_BOT_TOKEN`). |
| `POST /api/telegram/webhook` | Telegram update endpoint (secret-verified when `TELEGRAM_WEBHOOK_SECRET` is set). |

## Tests

```bash
npm test    # node --test tests/ — real yt-dlp search/resolve/download + LRCLIB lyrics fallbacks + cleanup
```

The suite performs real network calls (yt-dlp search/resolve, a short MP3 download, LRCLIB/lyrics.ovh lyrics lookups) so it needs network access.

## Notes and limitations

- Downloads are stored on the app's writable layer and expire after 30 minutes; nothing is persisted across restarts.
- Only single tracks/videos are processed (`--no-playlist`); playlists are reduced to their first entry.
- Spotify/Deezer URLs are used only to derive search metadata (title/artist); playback comes from a public source resolved by yt-dlp.
- Telegram uploads are capped at 49 MB by the Bot API; oversized videos are skipped with an explanatory message.
- Source availability depends on the upstream sites' terms and yt-dlp's current extractors. Use it only for content you are allowed to download.
