import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BASE_ARGS, YTDLP, isUrl } from './ytdlp.js';

export const DOWNLOADS_DIR = process.env.DOWNLOADS_DIR
  ? path.resolve(process.env.DOWNLOADS_DIR)
  : path.resolve(process.cwd(), 'downloads');

export const MAX_DURATION_SECONDS = Number(process.env.MAX_DURATION_SECONDS || 7200);
const MAX_CONCURRENT = Math.max(1, Number(process.env.MAX_CONCURRENT_DOWNLOADS || 2));
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS || 12 * 60 * 1000);
const JOB_TTL_MS = Number(process.env.JOB_TTL_MS || 30 * 60 * 1000);
const CLEANUP_INTERVAL_MS = 60 * 1000;

const MIME = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  mov: 'video/quicktime',
  mpeg: 'video/mpeg',
  mpg: 'video/mpeg',
  ogv: 'video/ogg',
  opus: 'audio/ogg',
};

const FORMATS = {
  mp3: {
    kind: 'audio',
    ext: 'mp3',
    args: ['-f', 'bestaudio/best', '--extract-audio', '--audio-format', 'mp3', '--audio-quality', '0'],
  },
  m4a: {
    kind: 'audio',
    ext: 'm4a',
    args: ['-f', 'bestaudio[ext=m4a]/bestaudio/best', '--extract-audio', '--audio-format', 'm4a', '--audio-quality', '0'],
  },
  mp4: { kind: 'video', ext: 'mp4', args: [] },
  // Direct media files (e.g. Internet Archive movies) — skip re-encoding and keep the source file.
  original: { kind: 'video', ext: 'mp4', args: ['-f', 'best/bestvideo+bestaudio'] },
};

export function videoFormatArgs(height) {
  const h = Math.min(Math.max(Number(height) || 720, 240), 2160);
  return [
    '-f',
    `bv*[ext=mp4][height<=${h}]+ba[ext=m4a]/b[ext=mp4][height<=${h}]/bv*[height<=${h}]+ba/b[height<=${h}]/b`,
    '--merge-output-format',
    'mp4',
    '--remux-video',
    'mp4',
  ];
}

const jobs = new Map();
const queue = [];
let running = 0;
let cleanupTimer = null;

function ensureDir() {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

export function getJob(id) {
  return jobs.get(id) || null;
}

export function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    status: job.status,
    progress: job.progress,
    phase: job.phase,
    format: job.format,
    kind: job.kind,
    title: job.title,
    artist: job.artist,
    duration: job.duration,
    thumbnail: job.thumbnail,
    filename: job.filename,
    size: job.size,
    ext: job.ext,
    mime: job.mime,
    fileUrl: job.status === 'done' ? `/api/jobs/${job.id}/file` : null,
    streamUrl: job.status === 'done' ? `/api/jobs/${job.id}/file?inline=1` : null,
    error: job.error || null,
    createdAt: job.createdAt,
    completedAt: job.completedAt || null,
  };
}

export function createJob({ url, format = 'mp3', title, artist, duration, thumbnail, height, maxFilesizeBytes, sourceId } = {}) {
  if (!isUrl(url)) throw Object.assign(new Error('A valid media URL is required.'), { status: 400 });
  const fmt = FORMATS[format];
  if (!fmt) throw Object.assign(new Error(`Unsupported format “${format}”. Use mp3, m4a, mp4 or original.`), { status: 400 });
  if (Number.isFinite(Number(duration)) && Number(duration) > MAX_DURATION_SECONDS) {
    throw Object.assign(
      new Error(`Track is longer than the ${Math.round(MAX_DURATION_SECONDS / 60)} minute limit.`),
      { status: 413 },
    );
  }

  ensureDir();
  const id = randomUUID().replace(/-/g, '').slice(0, 16);
  const job = {
    id,
    status: 'queued',
    progress: 0,
    phase: 'Queued',
    format,
    kind: fmt.kind,
    url,
    title: String(title || 'Unknown title').slice(0, 200),
    artist: String(artist || '').slice(0, 120),
    duration: Number.isFinite(Number(duration)) ? Math.round(Number(duration)) : null,
    thumbnail: thumbnail || null,
    ext: fmt.ext,
    mime: MIME[fmt.ext],
    filename: null,
    filePath: null,
    size: null,
    error: null,
    height: format === 'mp4' ? Math.min(Math.max(Number(height) || 720, 240), 2160) : null,
    maxFilesizeBytes: maxFilesizeBytes || null,
    sourceId: sourceId || null,
    createdAt: Date.now(),
    completedAt: null,
    child: null,
  };
  jobs.set(id, job);
  queue.push(job);
  setImmediate(pump);
  return job;
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    if (!job || job.status !== 'queued') continue;
    start(job);
  }
}

function buildArgs(job) {
  const fmt = FORMATS[job.format];
  const formatArgs = job.format === 'mp4' ? videoFormatArgs(job.height) : fmt.args;
  const args = [
    ...BASE_ARGS,
    '--newline',
    '--no-part',
    '--no-mtime',
    '--retries',
    '3',
    ...formatArgs,
    '-o',
    path.join(DOWNLOADS_DIR, `${job.id}.%(ext)s`),
  ];
  if (job.format !== 'original') args.push('--add-metadata');
  if (job.maxFilesizeBytes) args.push('--max-filesize', String(job.maxFilesizeBytes));
  args.push(job.url);
  return args;
}

function start(job) {
  running += 1;
  job.status = 'downloading';
  job.phase = 'Starting';
  job.progress = 1;

  let stderrTail = [];
  let settled = false;
  const finish = (fn) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    job.child = null;
    running = Math.max(0, running - 1);
    try {
      fn();
    } finally {
      pump();
    }
  };

  let child;
  try {
    child = spawn(YTDLP, buildArgs(job), { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    finish(() => {
      job.status = 'error';
      job.error = String(err?.message || err);
      job.completedAt = Date.now();
    });
    return;
  }
  job.child = child;

  const timer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {}
    finish(() => {
      job.status = 'error';
      job.error = 'Download timed out. Try a shorter track or lower video quality.';
      job.completedAt = Date.now();
    });
  }, JOB_TIMEOUT_MS);

  const handleLine = (line) => {
    if (!line) return;
    if (/--js-runtimes/i.test(line) && /no such option/i.test(line)) return;
    const pct = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
    if (pct) {
      const value = Math.min(100, Number(pct[1]));
      job.progress = Math.max(job.progress, job.kind === 'audio' ? Math.round(value * 0.85) : Math.round(value * 0.9));
      job.phase = 'Downloading';
      return;
    }
    if (/^\[(ExtractAudio|Merger|ffmpeg|VideoConvertor|Fixup)/i.test(line)) {
      job.phase = job.kind === 'audio' ? 'Converting to audio' : 'Merging video';
      job.progress = Math.max(job.progress, 94);
      return;
    }
    if (/^\[(youtube|info|generic|soundcloud)/i.test(line)) {
      job.phase = 'Resolving stream';
      return;
    }
    if (/^\[download\] Destination:/i.test(line)) {
      job.phase = 'Downloading';
    }
  };

  const pipeLines = (stream, onLine) => {
    let buf = '';
    stream.on('data', (chunk) => {
      buf += chunk.toString();
      const parts = buf.split(/\r?\n|\r/);
      buf = parts.pop() ?? '';
      for (const part of parts) onLine(part.trim());
    });
    stream.on('end', () => {
      if (buf.trim()) onLine(buf.trim());
    });
  };

  pipeLines(child.stdout, handleLine);
  pipeLines(child.stderr, (line) => {
    if (!line) return;
    handleLine(line);
    if (/^ERROR:/i.test(line) || /unable to|not available|failed|private|sign in|confirm you.re not a bot/i.test(line)) {
      stderrTail.push(line.replace(/^ERROR:\s*/i, ''));
      if (stderrTail.length > 6) stderrTail.shift();
    }
  });

  child.on('error', (err) => {
    finish(() => {
      job.status = 'error';
      job.error = `Could not start yt-dlp: ${err?.message || err}`;
      job.completedAt = Date.now();
    });
  });

  child.on('close', (code) => {
    finish(() => {
      if (code !== 0 && code !== null) {
        job.status = 'error';
        job.error = (stderrTail.pop() || 'Download failed. The source may be blocked or region restricted.').slice(0, 240);
        job.completedAt = Date.now();
        return;
      }
      let files = [];
      try {
        files = fs
          .readdirSync(DOWNLOADS_DIR)
          .filter((f) => f.startsWith(`${job.id}.`))
          .map((f) => {
            const full = path.join(DOWNLOADS_DIR, f);
            const stat = fs.statSync(full);
            return { f, full, size: stat.size, ext: path.extname(f).slice(1).toLowerCase() };
          })
          .filter((x) => x.size > 0)
          .sort((a, b) => b.size - a.size);
      } catch {}
      const produced = files.find((x) => x.ext === job.ext) || files[0];
      if (!produced) {
        job.status = 'error';
        job.error = 'The source produced no media file (it may be unsupported or blocked).';
        job.completedAt = Date.now();
        return;
      }
      job.status = 'done';
      job.progress = 100;
      job.phase = 'Ready';
      job.filename = produced.f;
      job.filePath = produced.full;
      job.size = produced.size;
      job.ext = produced.ext;
      job.mime = MIME[produced.ext] || 'application/octet-stream';
      job.completedAt = Date.now();
    });
  });
}

export function cleanupExpired() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    const finished = job.status === 'done' || job.status === 'error';
    if (!finished) continue;
    const at = job.completedAt || job.createdAt;
    if (now - at < JOB_TTL_MS) continue;
    if (job.filePath) {
      try {
        fs.unlinkSync(job.filePath);
      } catch {}
    }
    jobs.delete(id);
  }
}

export function startCleanupLoop() {
  if (cleanupTimer) return;
  ensureDir();
  cleanupTimer = setInterval(cleanupExpired, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref?.();
}

export function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.child) {
    try {
      job.child.kill('SIGKILL');
    } catch {}
  }
  job.status = 'error';
  job.error = 'Cancelled';
  job.completedAt = Date.now();
  return true;
}
