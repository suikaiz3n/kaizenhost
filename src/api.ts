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
