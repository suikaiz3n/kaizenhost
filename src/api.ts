export interface Track {
  id: string;
  url: string;
  title: string;
  artist: string;
  album?: string;
  duration: number | null;
  thumbnail: string | null;
  extractor?: string;
  lyricsQuery?: { title: string; artist: string };
}

export interface ResolveResult {
  tracks: Track[];
  kind: 'track' | 'search' | 'playlist';
  note?: string;
}

export type JobStatus = 'queued' | 'downloading' | 'done' | 'error';

export interface Job {
  id: string;
  status: JobStatus;
  progress: number;
  phase: string;
  format: string;
  kind: 'audio' | 'video';
  title: string;
  artist: string;
  duration: number | null;
  thumbnail: string | null;
  filename: string | null;
  size: number | null;
  ext: string;
  mime: string;
  fileUrl: string | null;
  streamUrl: string | null;
  error: string | null;
  createdAt: number;
  completedAt: number | null;
}

export interface LyricsResult {
  found: boolean;
  source?: string;
  id?: number | null;
  title?: string;
  artist?: string;
  album?: string;
  duration?: number | null;
  instrumental?: boolean;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
  reason?: string;
}

export interface StatusResult {
  ok: boolean;
  ytdlp: string | null;
  ffmpeg: string | null;
  limits: { maxDurationSeconds: number };
  telegram: { enabled: boolean; secretProtected: boolean };
}

export interface MovieItem {
  id: string;
  title: string;
  year: string | number | null;
  creator: string;
  description: string;
  downloads: number;
  runtime: string | number | null;
  thumbnail: string;
  pageUrl: string;
  collections: string[];
  kind: 'movie' | 'series';
}

export interface MovieSearchResult {
  query: string;
  kind: string;
  total: number;
  items: MovieItem[];
}

export interface MovieFile {
  name: string;
  format: string;
  ext: string;
  size: number | null;
  width: number | null;
  height: number | null;
  length: number | null;
  url: string;
  label: string;
}

export interface MovieDetail {
  identifier: string;
  title: string;
  creator: string;
  description: string;
  year: string | number | null;
  duration: number | null;
  thumbnail: string;
  pageUrl: string;
  collections: string[];
  kind: 'movie' | 'series';
  files: MovieFile[];
}

export interface TelegramInfo {
  enabled: boolean;
  username?: string;
  botUrl?: string | null;
  webAppUrl?: string | null;
  webhookUrl?: string | null;
  pendingUpdates?: number;
  secretProtected?: boolean;
  error?: string;
}

export async function api<T>(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(path, {
    method: options.method || 'GET',
    headers: options.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    const message = (data as { error?: string } | null)?.error || `Request failed (${res.status})`;
    throw new Error(message);
  }
  return data as T;
}

export function formatDuration(sec: number | null | undefined): string {
  if (!Number.isFinite(Number(sec)) || Number(sec) <= 0) return '';
  const s = Math.round(Number(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatCount(n: number | null | undefined): string {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(v);
}
