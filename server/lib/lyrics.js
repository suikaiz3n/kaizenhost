import { stripTrackNoise } from './ytdlp.js';

const LRCLIB_API = 'https://lrclib.net/api';

async function getJson(url) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'AppJetMediaBot/1.0 (+https://appjet.local)',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function normalize(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\((?:feat|ft|with)\.?[^)]*\)/g, ' ')
    .replace(/\b(?:feat|ft)\b\.?\s+.*$/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function artistVariants(artist) {
  const raw = String(artist || '').trim();
  if (!raw) return [];
  const parts = raw.split(/\s*(?:&|,|\bfeat\b|\bft\.?\b|\bx\b|\band\b)\s*/i).map((p) => p.trim()).filter(Boolean);
  const out = new Set([raw]);
  if (parts.length) {
    out.add(parts[0]);
    out.add(parts.join(' '));
    for (const p of parts) out.add(p);
  }
  return [...out].filter(Boolean).slice(0, 4);
}

function artistMatches(candidateArtist, wantedArtists) {
  const cand = normalize(candidateArtist);
  if (!cand) return false;
  const candTight = cand.replace(/\s+/g, '');
  return wantedArtists.some((w) => {
    const n = normalize(w);
    if (!n) return false;
    return cand.includes(n) || n.includes(cand) || candTight.includes(n.replace(/\s+/g, '')) || n.replace(/\s+/g, '').includes(candTight);
  });
}

function scoreCandidate(cand, { titleNorm, wantedArtists, duration }) {
  let score = 0;
  const candTitle = normalize(cand.trackName || cand.name);
  if (titleNorm && candTitle) {
    if (candTitle === titleNorm) score += 4;
    else if (candTitle.includes(titleNorm) || titleNorm.includes(candTitle)) score += 2;
  }
  if (artistMatches(cand.artistName, wantedArtists)) score += 4;
  if (duration && cand.duration && Math.abs(Number(cand.duration) - Number(duration)) <= 3) score += 3;
  if (cand.syncedLyrics) score += 2;
  else if (cand.plainLyrics) score += 1;
  return score;
}

function toResult(row, source) {
  const synced = typeof row.syncedLyrics === 'string' && row.syncedLyrics.trim() ? row.syncedLyrics.trim() : null;
  const plain =
    (typeof row.plainLyrics === 'string' && row.plainLyrics.trim() ? row.plainLyrics.trim() : null) ||
    (synced ? synced.replace(/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g, '').replace(/\n{3,}/g, '\n\n').trim() : null);
  return {
    found: true,
    source,
    id: row.id ?? null,
    title: row.trackName || row.name || '',
    artist: row.artistName || '',
    album: row.albumName || '',
    duration: row.duration ?? null,
    instrumental: Boolean(row.instrumental),
    syncedLyrics: synced,
    plainLyrics: plain,
  };
}

/**
 * Looks a track up on LRCLIB (exact match, then scored search) with a lyrics.ovh fallback.
 */
export async function fetchLyrics({ title, artist, album, duration } = {}) {
  const cleanTitle = stripTrackNoise(title || '');
  const cleanArtist = String(artist || '').trim();
  const titleNorm = normalize(cleanTitle);
  if (!titleNorm) return { found: false, reason: 'No track title to search lyrics for.' };

  const wantedArtists = artistVariants(cleanArtist);
  const titles = [...new Set([cleanTitle, String(title || '').trim(), cleanTitle.replace(/\s*\(?(?:feat|ft)\.?.*$/i, '').trim()].filter(Boolean))];

  // 1) exact LRCLIB /get with artist + track (+ duration when known)
  if (wantedArtists.length) {
    for (const t of titles.slice(0, 2)) {
      for (const a of wantedArtists.slice(0, 2)) {
        const params = new URLSearchParams({ artist_name: a, track_name: t });
        if (album) params.set('album_name', String(album));
        if (Number.isFinite(duration) && duration > 0) params.set('duration', String(Math.round(duration)));
        const exact = await getJson(`${LRCLIB_API}/get?${params}`);
        if (exact && (exact.syncedLyrics || exact.plainLyrics)) {
          return toResult(exact, 'lrclib.get');
        }
      }
    }
  }

  // 2) LRCLIB search, scored
  const searches = [];
  if (cleanArtist) searches.push(`${cleanArtist} ${cleanTitle}`);
  searches.push(cleanTitle);
  if (cleanArtist) searches.push(cleanArtist.replace(/[^\p{L}\p{N} ]/gu, '').slice(0, 60));

  for (const q of [...new Set(searches)].slice(0, 3)) {
    if (!q.trim()) continue;
    const list = await getJson(`${LRCLIB_API}/search?q=${encodeURIComponent(q)}`);
    if (!Array.isArray(list) || !list.length) continue;
    let best = null;
    let bestScore = 0;
    for (const row of list.slice(0, 40)) {
      if (!row.syncedLyrics && !row.plainLyrics) continue;
      const s = scoreCandidate(row, { titleNorm, wantedArtists, duration });
      if (s > bestScore) {
        best = row;
        bestScore = s;
      }
    }
    if (best && bestScore >= (wantedArtists.length ? 4 : 3)) {
      return toResult(best, 'lrclib.search');
    }
  }

  // 3) lyrics.ovh fallback (plain text only)
  if (cleanArtist) {
    const ovh = await getJson(
      `https://api.lyrics.ovh/v1/${encodeURIComponent(cleanArtist)}/${encodeURIComponent(cleanTitle)}`,
    );
    if (ovh && typeof ovh.lyrics === 'string' && ovh.lyrics.trim().length > 20) {
      return {
        found: true,
        source: 'lyrics.ovh',
        id: null,
        title: cleanTitle,
        artist: cleanArtist,
        album: album || '',
        duration: duration ?? null,
        instrumental: false,
        syncedLyrics: null,
        plainLyrics: ovh.lyrics.replace(/\r/g, '').trim(),
      };
    }
  }

  return { found: false, reason: 'No lyrics found for this track.' };
}
