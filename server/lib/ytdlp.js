import { spawn } from 'node:child_process';

export const YTDLP = process.env.YTDLP_BIN || 'yt-dlp';

/** Shared yt-dlp flags. `--js-runtimes node` enables modern YouTube extraction with Node as JS runtime. */
export const BASE_ARGS = [
  '--no-warnings',
  '--no-playlist',
  '--socket-timeout',
  '25',
  '--js-runtimes',
  'node',
];

export function isUrl(value) {
  try {
    const u = new URL(String(value).trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function runProcess(cmd, args, { timeoutMs = 60000, onLine } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: 1, stdout: '', stderr: String(err?.message || err), spawnError: true });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const buf = { out: '', err: '' };
    const timer = timeoutMs
      ? setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {}
          finish(124);
        }, timeoutMs)
      : null;

    const finish = (code, signal) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (buf.out.trim()) onLine?.(buf.out.trim(), 'stdout');
      if (buf.err.trim()) onLine?.(buf.err.trim(), 'stderr');
      resolve({ code: code ?? (signal ? 1 : 0), stdout, stderr, signal: signal || null });
    };

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (onLine) {
        buf.out += text;
        const lines = buf.out.split(/\r?\n|\r/);
        buf.out = lines.pop() ?? '';
        for (const line of lines) if (line.trim()) onLine(line.trim(), 'stdout');
      }
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (onLine) {
        buf.err += text;
        const lines = buf.err.split(/[\r\n]+/);
        buf.err = lines.pop() ?? '';
        for (const line of lines) if (line.trim()) onLine(line.trim(), 'stderr');
      }
    });
    child.on('error', (err) => {
      stderr += `\n${String(err?.message || err)}`;
      finish(1);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

/** Runs yt-dlp, transparently retrying without --js-runtimes on older builds. */
export async function ytdlp(args, opts = {}) {
  const res = await runProcess(YTDLP, args, opts);
  if (res.code !== 0 && /no such option:\s*--js-runtimes/i.test(res.stderr)) {
    return runProcess(YTDLP, args.filter((a, i, arr) => a !== '--js-runtimes' && arr[i - 1] !== '--js-runtimes'), opts);
  }
  return res;
}

export async function ytdlpVersion() {
  const res = await runProcess(YTDLP, ['--version'], { timeoutMs: 15000 });
  return res.code === 0 ? res.stdout.trim().split('\n').pop() : null;
}

function cleanError(stderr) {
  const lines = String(stderr || '')
    .split('\n')
    .map((l) => l.replace(/^ERROR:\s*/i, '').trim())
    .filter((l) => l && !/^WARNING:/i.test(l));
  const msg = lines.filter((l) => !/^\[?(download|info)/i.test(l)).pop() || lines.pop() || 'Extraction failed';
  return msg.replace(/https?:\/\/\S+/g, '').slice(0, 240);
}

export function stripTrackNoise(title) {
  if (!title) return '';
  return String(title)
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\((?:official|lyrics?|audio|video|hd|hq|mv|visualizer|clip|live|remaster(?:ed)?|explicit|clean|color coded|letra|paroles)[^)]*\)/gi, ' ')
    .replace(/\b(?:official\s+(?:music\s+)?video|official\s+audio|lyric\s+video|music\s+video|audio|visualizer)\b/gi, ' ')
    .replace(/\s*\|\s*.*$/, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function pickThumbnail(info) {
  const thumbs = Array.isArray(info.thumbnails) ? info.thumbnails.filter((t) => t?.url) : [];
  thumbs.sort((a, b) => (b.preference ?? 0) - (a.preference ?? 0) || (a.width ?? 0) - (b.width ?? 0));
  // Prefer a mid-size image that is stable and fast to load.
  const good = thumbs.find((t) => (t.width ?? 0) >= 320 && (t.width ?? 0) <= 720) || thumbs[thumbs.length - 1];
  if (good?.url) return good.url;
  if (info.thumbnail) return info.thumbnail;
  if (info.id && /youtube/i.test(info.extractor || info.extractor_key || '')) {
    return `https://i.ytimg.com/vi/${info.id}/mqdefault.jpg`;
  }
  return null;
}

function mapFullInfo(info, fallbackUrl) {
  const youtube = /youtube/i.test(info.extractor_key || info.extractor || '');
  return {
    id: String(info.id ?? ''),
    url: info.webpage_url || fallbackUrl,
    title: String(info.track || info.title || 'Unknown title').trim(),
    artist: String(info.artist || info.creator || info.uploader || info.channel || '').trim(),
    album: info.album || '',
    duration: Number.isFinite(info.duration) ? Math.round(info.duration) : null,
    thumbnail: pickThumbnail(info) || (youtube && info.id ? `https://i.ytimg.com/vi/${info.id}/mqdefault.jpg` : null),
    extractor: info.extractor_key || info.extractor || '',
    viewCount: info.view_count ?? null,
    isLive: Boolean(info.is_live),
    lyricsQuery: {
      title: stripTrackNoise(info.track || info.title || ''),
      artist: String(info.artist || info.creator || info.uploader || '').trim(),
    },
  };
}

function stripChannelSuffix(name) {
  return String(name || '')
    .replace(/\s+-\s+Topic$/i, '')
    .replace(/VEVO$/i, '')
    .replace(/\bOfficial\b/gi, '')
    .trim();
}

function mapFlatEntry(entry) {
  const id = String(entry.id ?? '');
  const youtube = /youtu/i.test(entry.ie_key || entry.extractor_key || entry.url || '') || /^[\w-]{11}$/.test(id);
  const url =
    entry.webpage_url ||
    (typeof entry.url === 'string' && entry.url.startsWith('http') && !youtube ? entry.url : null) ||
    (youtube ? `https://www.youtube.com/watch?v=${id}` : entry.url);
  const channel = stripChannelSuffix(entry.channel || entry.uploader || entry.creator || '');
  const title = String(entry.title || 'Unknown title').trim();
  return {
    id,
    url,
    title,
    artist: channel,
    album: '',
    duration: Number.isFinite(entry.duration) ? Math.round(entry.duration) : null,
    thumbnail: entry.thumbnail || (youtube ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : null),
    extractor: entry.ie_key || entry.extractor_key || (youtube ? 'Youtube' : ''),
    viewCount: entry.view_count ?? null,
    isLive: entry.duration == null && youtube ? false : Boolean(entry.is_live),
    lyricsQuery: { title: stripTrackNoise(title), artist: channel },
  };
}

/**
 * Resolves a pasted URL or free-text query into normalized track candidates.
 */
export async function resolveInput(raw, { limit = 8 } = {}) {
  const input = String(raw ?? '').trim();
  if (!input) throw Object.assign(new Error('Type a song name or paste a link.'), { status: 400 });
  if (!isUrl(input)) return searchTracks(input, limit);

  try {
    const res = await ytdlp(['-J', ...BASE_ARGS, '--flat-playlist', '--playlist-end', '1', input], { timeoutMs: 90000 });
    if (res.code !== 0) throw new Error(cleanError(res.stderr));
    const info = JSON.parse(res.stdout);
    if (Array.isArray(info.entries) && info.entries.length && !info.formats) {
      const entries = info.entries.filter(Boolean).slice(0, limit).map(mapFlatEntry);
      if (entries.length) return { tracks: entries, kind: 'playlist' };
    }
    const track = mapFullInfo(info, input);
    if (!track.url) track.url = input;
    return { tracks: [track], kind: 'track' };
  } catch (err) {
    const meta = await externalMetadata(input);
    if (meta) {
      const query = `${meta.artist || ''} ${meta.title || ''}`.trim();
      if (query) {
        const found = await searchTracks(query, 5);
        if (found.tracks.length) {
          return {
            ...found,
            note: `Resolved ${meta.source} link → “${meta.artist ? `${meta.artist} — ` : ''}${meta.title}”. Pick a match below.`,
          };
        }
      }
    }
    throw Object.assign(new Error(cleanError(err.message || String(err))), { status: 422 });
  }
}

export async function searchTracks(query, limit = 8) {
  const q = String(query ?? '').trim();
  if (!q) throw Object.assign(new Error('Type a song name to search.'), { status: 400 });
  const res = await ytdlp(['-J', '--flat-playlist', ...BASE_ARGS, `ytsearch${limit}:${q}`], { timeoutMs: 90000 });
  if (res.code !== 0) throw Object.assign(new Error(cleanError(res.stderr)), { status: 502 });
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw Object.assign(new Error('Unexpected search response.'), { status: 502 });
  }
  const entries = (parsed.entries || []).filter(Boolean).map(mapFlatEntry).filter((t) => t.url);
  return { tracks: entries, kind: 'search' };
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'AppJetMediaBot/1.0 (+https://appjet.local)' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

/**
 * Metadata lookup for music-service links yt-dlp cannot stream directly
 * (Spotify, Deezer). Returns { source, title, artist, duration, thumbnail }.
 */
export async function externalMetadata(url) {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return null;
  }

  const deezer = url.match(/deezer\.com\/(?:\w+\/)?track\/(\d+)/);
  if (deezer) {
    const data = await fetchJson(`https://api.deezer.com/track/${deezer[1]}`);
    if (data && data.title) {
      return {
        source: 'Deezer',
        title: data.title,
        artist: data.artist?.name || '',
        album: data.album?.title || '',
        duration: data.duration || null,
        thumbnail: data.album?.cover_medium || null,
      };
    }
  }

  if (host === 'open.spotify.com') {
    const match = url.match(/\/(track|album|playlist)\/([\w]+)/);
    if (match) {
      const [, type, id] = match;
      let title = '';
      let artist = '';
      let thumbnail = null;
      const oembed = await fetchJson(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`);
      if (oembed) {
        title = String(oembed.title || '').replace(/^Spotify Embed:\s*/i, '').trim();
        thumbnail = oembed.thumbnail_url || null;
      }
      if (type === 'track') {
        try {
          const page = await fetch(url, { signal: AbortSignal.timeout(10000) });
          const html = await page.text();
          const desc = html.match(/property="og:description"\s+content="([^"]+)"/i)?.[1] || '';
          const m = desc.match(/Listen to .*? on Spotify\.\s*(.+?)\s*·\s*Song/i);
          if (m) artist = m[1].trim();
        } catch {}
      }
      if (title) {
        return { source: `Spotify ${type}`, title, artist, duration: null, thumbnail };
      }
    }
  }

  return null;
}
