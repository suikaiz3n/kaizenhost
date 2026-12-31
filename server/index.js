import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchLyrics } from './lib/lyrics.js';
import {
  MAX_DURATION_SECONDS,
  cancelJob,
  cleanupExpired,
  createJob,
  getJob,
  publicJob,
  startCleanupLoop,
} from './lib/jobs.js';
import {
  getTelegramInfo,
  handleTelegramUpdate,
  setTelegramWebhook,
  telegramEnabled,
  telegramWebhookSecret,
} from './lib/telegram.js';
import { isUrl, resolveInput, runProcess, ytdlpVersion } from './lib/ytdlp.js';
import { MOVIE_KINDS, getMovieDetail, pickMovieFile, searchMovies } from './lib/movies.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb' }));

// ---------------------------------------------------------------------------
// Simple in-memory rate limiting (per IP, sliding window)
// ---------------------------------------------------------------------------
const buckets = new Map();
function rateLimit({ windowMs, max }) {
  return (req, res, next) => {
    const key = `${req.ip}|${req.path}`;
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || now - bucket.start > windowMs) {
      bucket = { start: now, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.start + windowMs - now) / 1000)));
      return res.status(429).json({ error: 'Too many requests — slow down a little and try again shortly.' });
    }
    next();
  };
}
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) if (now - bucket.start > 10 * 60 * 1000) buckets.delete(key);
}, 5 * 60 * 1000).unref?.();

const resolveLimit = rateLimit({ windowMs: 60 * 1000, max: 30 });
const downloadLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 20 });
const lyricsLimit = rateLimit({ windowMs: 60 * 1000, max: 40 });
const catalogLimit = rateLimit({ windowMs: 60 * 1000, max: 90 });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function validateMediaUrl(url) {
  if (!isUrl(url)) return 'A valid http(s) media URL is required.';
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return 'That URL could not be parsed.';
  }
  if (isPrivateHost(host)) return 'Local network URLs are not allowed.';
  return null;
}

function safeFileName(name) {
  return String(name || 'download')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'download';
}

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
let ytdlpVersionCache;
let ffmpegVersionCache;

app.get(
  '/api/status',
  asyncRoute(async (_req, res) => {
    if (ytdlpVersionCache === undefined) ytdlpVersionCache = await ytdlpVersion();
    if (ffmpegVersionCache === undefined) {
      const out = await runProcess('ffmpeg', ['-version'], { timeoutMs: 10000 });
      ffmpegVersionCache = out.code === 0 ? out.stdout.split('\n')[0].replace(/^ffmpeg version\s*/i, '').split(' ')[0] : null;
    }
    res.json({
      ok: true,
      ytdlp: ytdlpVersionCache,
      ffmpeg: ffmpegVersionCache,
      limits: { maxDurationSeconds: MAX_DURATION_SECONDS },
      telegram: { enabled: telegramEnabled(), secretProtected: Boolean(telegramWebhookSecret()) },
    });
  }),
);

app.all(
  '/api/resolve',
  resolveLimit,
  asyncRoute(async (req, res) => {
    const input = String(req.body?.input ?? '').trim();
    if (!input) return res.status(400).json({ error: 'Type a song name or paste a link.' });
    if (input.length > 400) return res.status(400).json({ error: 'That input is too long.' });
    if (isUrl(input)) {
      const bad = validateMediaUrl(input);
      if (bad) return res.status(400).json({ error: bad });
    }
    const requested = Number(req.body?.limit);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.round(requested), 1), 16) : 8;
    const result = await resolveInput(input, { limit });
    res.json(result);
  }),
);

app.post(
  '/api/lyrics',
  lyricsLimit,
  asyncRoute(async (req, res) => {
    const { title, artist, album, duration } = req.body || {};
    if (!String(title || '').trim()) return res.status(400).json({ error: 'A track title is required.' });
    const result = await fetchLyrics({ title, artist, album, duration });
    res.json(result);
  }),
);

app.post(
  '/api/download',
  downloadLimit,
  asyncRoute(async (req, res) => {
    const { url, format, title, artist, duration, thumbnail, height } = req.body || {};
    const bad = validateMediaUrl(url);
    if (bad) return res.status(400).json({ error: bad });
    const job = createJob({ url, format, title, artist, duration, thumbnail, height });
    res.status(201).json({ job: publicJob(job) });
  }),
);

// ---- Movies / Series / Anime catalog (Internet Archive) -------------------
app.get(
  '/api/movies/search',
  catalogLimit,
  asyncRoute(async (req, res) => {
    const kind = Object.prototype.hasOwnProperty.call(MOVIE_KINDS, String(req.query.kind || 'all')) ? String(req.query.kind) : 'all';
    const q = String(req.query.q || '').slice(0, 200);
    const limit = Number(req.query.limit);
    res.json(await searchMovies(q, { kind, limit: Number.isFinite(limit) ? limit : 18 }));
  }),
);

app.get(
  '/api/movies/:id',
  catalogLimit,
  asyncRoute(async (req, res) => {
    res.json(await getMovieDetail(req.params.id));
  }),
);

app.post(
  '/api/movies/download',
  downloadLimit,
  asyncRoute(async (req, res) => {
    const { identifier, file, audio } = req.body || {};
    const detail = await getMovieDetail(identifier);
    if (audio) {
      const picked = pickMovieFile(detail, file);
      if (!picked) return res.status(404).json({ error: 'This archive item has no video file to convert.' });
      const job = createJob({
        url: picked.url,
        format: 'mp3',
        title: detail.title,
        artist: detail.creator,
        duration: picked.length || detail.duration,
        thumbnail: detail.thumbnail,
      });
      return res.status(201).json({ job: publicJob(job), file: picked });
    }
    const picked = pickMovieFile(detail, file);
    if (!picked) return res.status(404).json({ error: 'This archive item has no downloadable video file.' });
    const job = createJob({
      url: picked.url,
      format: 'original',
      title: detail.title,
      artist: detail.creator,
      duration: picked.length || detail.duration,
      thumbnail: detail.thumbnail,
    });
    res.status(201).json({ job: publicJob(job), file: picked });
  }),
);

app.get('/api/jobs/:id', (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found or expired.' });
  res.json({ job: publicJob(job) });
});

app.delete('/api/jobs/:id', (req, res) => {
  const ok = cancelJob(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Job not found.' });
  res.json({ ok: true });
});

app.get('/api/jobs/:id/file', (req, res) => {
  const job = getJob(req.params.id);
  if (!job || job.status !== 'done' || !job.filePath || !fs.existsSync(job.filePath)) {
    return res.status(404).json({ error: 'File not found or expired.' });
  }
  const inline = req.query.inline === '1';
  const name = `${safeFileName(job.artist ? `${job.artist} - ${job.title}` : job.title)}.${job.ext}`;
  res.setHeader('Content-Type', job.mime || 'application/octet-stream');
  res.setHeader('Content-Length', String(job.size || fs.statSync(job.filePath).size));
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('Cache-Control', 'private, max-age=600');
  res.sendFile(job.filePath);
});

// ---- Telegram integration -------------------------------------------------
app.get(
  '/api/telegram/info',
  asyncRoute(async (_req, res) => {
    res.json(await getTelegramInfo());
  }),
);

app.post(
  '/api/telegram/setup',
  asyncRoute(async (req, res) => {
    if (!telegramEnabled()) {
      return res.status(400).json({ error: 'Set TELEGRAM_BOT_TOKEN in Settings → Environment variables first.' });
    }
    const publicUrl = String(req.body?.publicUrl || process.env.PUBLIC_URL || '').trim();
    if (!publicUrl) return res.status(400).json({ error: 'publicUrl is required.' });
    const result = await setTelegramWebhook(publicUrl);
    res.json(result);
  }),
);

app.post('/api/telegram/webhook', (req, res) => {
  const secret = telegramWebhookSecret();
  if (secret && req.get('x-telegram-bot-api-secret-token') !== secret) {
    return res.status(401).json({ error: 'Invalid Telegram secret token.' });
  }
  // Acknowledge immediately; Telegram retries on non-2xx and we do slow work async.
  res.json({ ok: true });
  handleTelegramUpdate(req.body).catch((err) => {
    console.error('[telegram] update failed:', err?.message || err);
  });
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'Unknown API endpoint.' }));

// ---------------------------------------------------------------------------
// Static client (built by Vite)
// ---------------------------------------------------------------------------
if (fs.existsSync(DIST)) {
  app.use(express.static(DIST, { index: false, maxAge: '1h' }));
  app.get('/{*splat}', (req, res, next) => {
    if (req.method !== 'GET') return next();
    res.sendFile(path.join(DIST, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.type('text/plain').send('Client bundle not built yet. Run "npm run build" and restart.');
  });
}

// ---------------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------------
app.use((err, _req, res, _next) => {
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error('[server] error:', err?.message || err);
  res.status(status).json({ error: err?.message || 'Something went wrong.' });
});

startCleanupLoop();
setInterval(cleanupExpired, 5 * 60 * 1000).unref?.();

const server = app.listen(PORT, HOST, () => {
  console.log(`Media Bot listening on http://${HOST}:${PORT}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

export { app, server };
