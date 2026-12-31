const IA_ORIGIN = 'https://archive.org';
const UA = 'AppJetAuraMedia/1.0 (+https://appjet.local)';

export const MOVIE_KINDS = {
  all: { label: 'Everything', clause: '' },
  movie: { label: 'Movies', clause: 'AND collection:(feature_films OR feature_films_unsorted OR moviesandfilms)' },
  series: { label: 'Series & TV', clause: 'AND collection:(classic_tv OR classic_tv_unsorted OR television OR tv)' },
  scifi: { label: 'Sci-Fi & Horror', clause: 'AND collection:(SciFi_Horror OR film_scifi OR horror)' },
  silent: { label: 'Silent Era', clause: 'AND collection:(silent_films)' },
  noir: { label: 'Film Noir', clause: 'AND collection:(film_noir)' },
  shorts: { label: 'Shorts', clause: 'AND collection:(short_films)' },
  anime: { label: 'Anime', clause: 'AND (collection:(anime OR anime_manga OR anime_series) OR subject:anime)' },
  "series-anime": { label: 'Anime Series', clause: 'AND subject:(anime series OR anime) AND collection:(classic_tv OR television OR anime OR anime_series OR tv)' },
};

const VIDEO_EXT = /\.(mp4|m4v|mkv|webm|ogv|avi|mpe?g|mov)(\?|$)/i;

function cleanText(value, max = 320) {
  const raw = Array.isArray(value) ? value.join(' ') : String(value ?? '');
  const text = raw
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function sanitizeQuery(q) {
  return String(q ?? '')
    .replace(/[\\+/!(){}[\]^"~*?:|&<>]/g, ' ')
    .replace(/\b(?:AND|OR|NOT|TO)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function toArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function parseLength(length) {
  if (length == null || length === '') return null;
  if (typeof length === 'number') return Number.isFinite(length) ? Math.round(length) : null;
  const raw = String(length).trim();
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  }
  const parts = raw.split(':').map(Number);
  if (parts.length >= 2 && parts.every((p) => Number.isFinite(p))) {
    return Math.round(parts.reduce((acc, p) => acc * 60 + p, 0));
  }
  return null;
}

function cleanCollection(value) {
  const raw = toArray(value).filter(Boolean).map((c) => c.toLowerCase());
  const series = raw.some((c) => /classic_tv|television|^tv$|tv_/.test(c));
  return { collections: raw, kind: series ? 'series' : 'movie' };
}

async function fetchJson(url, timeoutMs = 15000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw Object.assign(new Error(`Archive.org responded with ${res.status}.`), { status: 502 });
  }
  return res.json();
}

export async function searchMovies(rawQuery, { kind = 'all', limit = 18 } = {}) {
  const q = sanitizeQuery(rawQuery);
  const safeKind = Object.prototype.hasOwnProperty.call(MOVIE_KINDS, kind) ? kind : 'all';
  const rows = Math.min(Math.max(Number(limit) || 18, 1), 24);
  const parts = ['mediatype:movies'];
  if (q) parts.push(`(${q})`);
  const clause = MOVIE_KINDS[safeKind].clause;
  if (clause) parts.push(clause.replace(/^AND\s+/, ''));
  parts.push('NOT collection:(fav-* OR software OR audio)');
  if (!q && (safeKind === 'anime' || safeKind === 'series-anime')) {
    parts.push('AND (format:(MPEG4 OR h.264 OR "h.264 IA" OR Matroska OR WebM OR "Ogg Video" OR "MPEG4"))');
  }

  const params = new URLSearchParams();
  params.set('q', parts.join(' AND '));
  for (const field of ['identifier', 'title', 'year', 'creator', 'description', 'downloads', 'collection', 'runtime']) {
    params.append('fl[]', field);
  }
  params.set('sort[]', q ? 'downloads desc' : 'downloads desc');
  params.set('rows', String(rows));
  params.set('page', '1');
  params.set('output', 'json');

  let data;
  try {
    data = await fetchJson(`${IA_ORIGIN}/advancedsearch.php?${params.toString()}`, 18000);
  } catch (err) {
    throw Object.assign(new Error(err?.name === 'TimeoutError' ? 'Archive.org search timed out.' : err?.message || 'Archive.org search failed.'), {
      status: 502,
    });
  }
  const docs = Array.isArray(data?.response?.docs) ? data.response.docs : [];
  const items = docs
    .filter((doc) => doc?.identifier && doc?.title)
    .map((doc) => {
      const identifier = String(doc.identifier);
      const { collections, kind: itemKind } = cleanCollection(doc.collection);
      return {
        id: identifier,
        title: cleanText(doc.title, 140),
        year: doc.year ?? null,
        creator: cleanText(doc.creator, 80) || 'Internet Archive',
        description: cleanText(doc.description, 260),
        downloads: Number(doc.downloads) || 0,
        runtime: doc.runtime || null,
        thumbnail: `${IA_ORIGIN}/services/img/${encodeURIComponent(identifier)}`,
        pageUrl: `${IA_ORIGIN}/details/${encodeURIComponent(identifier)}`,
        collections,
        kind: itemKind,
      };
    });

  return {
    query: q,
    kind: safeKind,
    total: Number(data?.response?.numFound) || items.length,
    items,
  };
}

export async function getMovieDetail(identifier) {
  const id = String(identifier ?? '').trim();
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(id)) {
    throw Object.assign(new Error('Invalid archive identifier.'), { status: 400 });
  }
  let data;
  try {
    data = await fetchJson(`${IA_ORIGIN}/metadata/${encodeURIComponent(id)}`, 18000);
  } catch (err) {
    throw Object.assign(new Error(err?.name === 'TimeoutError' ? 'Archive.org lookup timed out.' : err?.message || 'Archive.org lookup failed.'), {
      status: err?.status === 400 ? 400 : 502,
    });
  }
  const meta = data?.metadata || {};
  const rawFiles = Array.isArray(data?.files) ? data.files : [];
  const files = rawFiles
    .filter((f) => f?.name && VIDEO_EXT.test(f.name))
    .map((f) => {
      const name = String(f.name);
      const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
      const height = Number(f.height) || null;
      const width = Number(f.width) || null;
      const size = Number(f.size) || null;
      const length = parseLength(f.length ?? f.runtime);
      return {
        name,
        format: String(f.format || ext || 'video'),
        ext,
        size,
        width,
        height,
        length,
        url: `${IA_ORIGIN}/download/${encodeURIComponent(id)}/${name.split('/').map(encodeURIComponent).join('/')}`,
        label: [height ? `${height}p` : '', formatBytes(size), ext ? ext.toUpperCase() : ''].filter(Boolean).join(' · ') || name,
      };
    })
    .sort((a, b) => {
      const aMp4 = a.ext === 'mp4' ? 1 : 0;
      const bMp4 = b.ext === 'mp4' ? 1 : 0;
      if (aMp4 !== bMp4) return bMp4 - aMp4;
      const aScore = (a.height || 0) * 10000 + Math.round(Math.log10(Math.max(a.size || 1, 1)));
      const bScore = (b.height || 0) * 10000 + Math.round(Math.log10(Math.max(b.size || 1, 1)));
      return bScore - aScore;
    })
    .slice(0, 14);

  const directLength = files.find((f) => f.length)?.length || parseLength(meta.runtime ?? meta.length) || null;
  const { collections, kind } = cleanCollection(meta.collection);
  return {
    identifier: id,
    title: cleanText(meta.title || id, 160),
    creator: cleanText(meta.creator || meta.director, 100) || 'Internet Archive',
    description: cleanText(meta.description, 900),
    year: meta.year ?? meta.date ?? null,
    duration: directLength,
    thumbnail: `${IA_ORIGIN}/services/img/${encodeURIComponent(id)}`,
    pageUrl: `${IA_ORIGIN}/details/${encodeURIComponent(id)}`,
    collections,
    kind,
    files,
  };
}

export function pickMovieFile(detail, requestedName) {
  if (!detail?.files?.length) return null;
  if (requestedName) {
    const exact = detail.files.find((f) => f.name === requestedName);
    if (exact) return exact;
  }
  return detail.files.find((f) => f.ext === 'mp4') || detail.files[0] || null;
}

/** Builds a yt-dlp-compatible track object for an archive item (used by the Telegram bot). */
export async function movieToTrack(identifier) {
  const detail = await getMovieDetail(identifier);
  const file = pickMovieFile(detail);
  if (!file) throw Object.assign(new Error('This archive item has no downloadable video file.'), { status: 404 });
  return {
    id: detail.identifier,
    url: file.url,
    title: detail.title,
    artist: detail.creator,
    album: String(detail.year || ''),
    duration: detail.duration,
    thumbnail: detail.thumbnail,
    extractor: 'Internet Archive',
    kind: 'movie',
    archiveId: detail.identifier,
    fileExt: file.ext,
    fileHeight: file.height,
  };
}
