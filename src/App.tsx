import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  api,
  formatBytes,
  formatCount,
  formatDuration,
  type Job,
  type LyricsResult,
  type MovieDetail,
  type MovieItem,
  type MovieSearchResult,
  type ResolveResult,
  type StatusResult,
  type TelegramInfo,
  type Track,
} from './api';

// ---------------------------------------------------------------------------
// Layout config & small helpers
// ---------------------------------------------------------------------------
type Section =
  | 'home'
  | 'music'
  | 'videos'
  | 'movies'
  | 'series'
  | 'anime'
  | 'lyrics'
  | 'downloads'
  | 'telegram'
  | 'help';

const SECTIONS: { id: Section; label: string; icon: string; group: string }[] = [
  { id: 'home', label: 'Home', icon: '🏠', group: 'Discover' },
  { id: 'music', label: 'Music', icon: '🎵', group: 'Media' },
  { id: 'videos', label: 'Videos', icon: '▶️', group: 'Media' },
  { id: 'movies', label: 'Movies', icon: '🎬', group: 'Cinema' },
  { id: 'series', label: 'Series', icon: '📺', group: 'Cinema' },
  { id: 'anime', label: 'Anime', icon: '⛩️', group: 'Cinema' },
  { id: 'lyrics', label: 'Lyrics', icon: '📝', group: 'Toolkit' },
  { id: 'downloads', label: 'Downloads', icon: '📥', group: 'Toolkit' },
  { id: 'telegram', label: 'Telegram', icon: '✈️', group: 'Toolkit' },
  { id: 'help', label: 'Help', icon: '❓', group: 'Toolkit' },
];
const NAV_GROUPS = ['Discover', 'Media', 'Cinema', 'Toolkit'];
const SECTION_IDS = new Set<string>(SECTIONS.map((s) => s.id));
type Seed = { section?: Section; q: string; nonce: number };
const EMPTY_SEED: Seed = { q: '', nonce: 0 };
const JOBS_KEY = 'aura.jobs.v1';

function parseHash(): Section {
  const h = window.location.hash.replace(/^#\/?/, '').split('?')[0];
  return SECTION_IDS.has(h) ? (h as Section) : 'home';
}

function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

function clock(sec: number): string {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function youtubeId(url: string): string | null {
  const m = String(url).match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

function parseLrc(lrc: string): { time: number; text: string }[] {
  const out: { time: number; text: string }[] = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const tags = [...raw.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!tags.length) continue;
    const text = raw.replace(/\[[^\]]+\]/g, '').trim();
    for (const t of tags) {
      const frac = t[3] ? Number(`0.${t[3]}`) : 0;
      out.push({ time: Number(t[1]) * 60 + Number(t[2]) + frac, text });
    }
  }
  return out.sort((a, b) => a.time - b.time);
}

function shortDesc(text: string, max = 520): string {
  const clean = String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

type Toast = { id: number; text: string; tone: 'ok' | 'error' };
type PlayerState = {
  jobId: string;
  title: string;
  subtitle: string;
  thumbnail: string | null;
  autoplay: boolean;
  nonce: number;
};
type DownloadTrackFn = (track: Track, format: 'mp3' | 'm4a' | 'mp4', height?: number) => Promise<Job | null>;
type CopyFn = (text: string, label: string) => void;

// ---------------------------------------------------------------------------
// Lyrics
// ---------------------------------------------------------------------------
function LyricsBlock({ data }: { data: LyricsResult }) {
  if (!data.found) {
    return (
      <div className="error-box">
        No lyrics found{data.reason ? ` — ${data.reason}` : ''}. Try adding the artist name.
      </div>
    );
  }
  const synced = data.syncedLyrics ? parseLrc(data.syncedLyrics) : [];
  return (
    <>
      <div className="lyrics-meta">
        {data.source ? <span className="source-badge">{data.source}</span> : null}
        <span>{data.syncedLyrics ? 'Synced' : 'Plain'}</span>
        {data.title ? <span>· {data.title}</span> : null}
        {data.artist ? <span>— {data.artist}</span> : null}
        {data.duration ? <span>· {formatDuration(data.duration)}</span> : null}
      </div>
      {data.instrumental ? (
        <p className="lyrics-text">🎼 Instrumental track — no lyrics.</p>
      ) : synced.length > 0 ? (
        <div className="lyrics-lines">
          {synced.map((line, i) => (
            <div className="lyric-line" key={i}>
              <span className="lyric-stamp">{clock(line.time)}</span>
              <span>{line.text || '♪'}</span>
            </div>
          ))}
        </div>
      ) : (
        <p className="lyrics-text">{data.plainLyrics || 'No lyrics text returned.'}</p>
      )}
    </>
  );
}

function plainTextOf(data: LyricsResult | null): string {
  if (!data) return '';
  if (data.plainLyrics) return data.plainLyrics;
  if (data.syncedLyrics) {
    return parseLrc(data.syncedLyrics)
      .map((l) => l.text)
      .join('\n');
  }
  return '';
}

function LyricsModal({ track, onClose, onCopy }: { track: Track; onClose: () => void; onCopy: CopyFn }) {
  const [data, setData] = useState<LyricsResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErr(null);
    setData(null);
    api<LyricsResult>('/api/lyrics', {
      method: 'POST',
      body: {
        title: track.lyricsQuery?.title || track.title,
        artist: track.lyricsQuery?.artist || track.artist,
        duration: track.duration || undefined,
      },
    })
      .then((r) => {
        if (!cancelled) setData(r);
      })
      .catch((e) => {
        if (!cancelled) setErr(msg(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [track]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onClose]);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-label="Lyrics">
        <button className="modal-close" onClick={onClose} aria-label="Close lyrics">
          ✕
        </button>
        <div className="movie-body">
          <h2 className="movie-title">📝 {track.title}</h2>
          <div className="meta-row">
            <span>{track.artist || 'Unknown artist'}</span>
            {track.duration ? <span>· {formatDuration(track.duration)}</span> : null}
          </div>
          {loading ? (
            <div className="lyrics-loading">
              <span className="spinner" /> Looking up lyrics…
            </div>
          ) : err ? (
            <div className="error-box">{err}</div>
          ) : data ? (
            <>
              <LyricsBlock data={data} />
              {plainTextOf(data) ? (
                <div className="modal-actions">
                  <button className="btn" onClick={() => onCopy(plainTextOf(data), 'Lyrics')}>
                    ⧉ Copy lyrics
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Movie / Series / Anime catalog (Internet Archive)
// ---------------------------------------------------------------------------
type CatalogKind = 'movies' | 'series' | 'anime';
type CatalogCfg = {
  noun: string;
  searchKind: string;
  blurb: string;
  example: string;
  rails: { title: string; kind: string; q?: string }[];
};

const CATALOG: Record<CatalogKind, CatalogCfg> = {
  movies: {
    noun: 'movies',
    searchKind: 'movie',
    blurb:
      'Netflix-style cinema rows with posters, details and one-tap downloads — public-domain and openly licensed films from the Internet Archive.',
    example: 'Nosferatu, Metropolis, Charlie Chaplin',
    rails: [
      { title: '🔥 Popular Movies', kind: 'movie' },
      { title: '👽 Sci-Fi & Horror', kind: 'scifi' },
      { title: '🕵️ Film Noir', kind: 'noir' },
      { title: '🎞️ Silent Classics', kind: 'silent' },
      { title: '⚡ Short Films', kind: 'shorts' },
    ],
  },
  series: {
    noun: 'series',
    searchKind: 'series',
    blurb:
      'Binge-worthy public-domain TV: episodic series and classic shows with poster art, episode files and direct downloads.',
    example: 'Dragnet, The Twilight Zone, Sherlock Holmes',
    rails: [
      { title: '📺 Binge-Worthy Series', kind: 'series' },
      { title: '📼 Classic TV', kind: 'series', q: 'classic tv' },
      { title: '🚀 Sci-Fi Series', kind: 'series', q: 'science fiction' },
      { title: '🗡️ Crime & Drama', kind: 'series', q: 'crime drama' },
    ],
  },
  anime: {
    noun: 'anime',
    searchKind: 'anime',
    blurb:
      'Openly licensed anime films, shorts and series — posters, details and instant downloads from the Internet Archive.',
    example: 'Astro Boy, anime action, anime movie',
    rails: [
      { title: '🌸 Popular Anime', kind: 'anime' },
      { title: '🎬 Anime Movies', kind: 'anime', q: 'anime movie' },
      { title: '📺 Anime Series', kind: 'series-anime' },
      { title: '⚔️ Action Anime', kind: 'anime', q: 'action' },
    ],
  },
};

function Poster({ item, onOpen }: { item: MovieItem; onOpen: (id: string) => void }) {
  return (
    <button className="poster" onClick={() => onOpen(item.id)} title={item.title}>
      {item.thumbnail ? <img className="poster-img" src={item.thumbnail} alt="" loading="lazy" decoding="async" /> : null}
      <div className="poster-noise" />
      <span className="poster-cta">▶</span>
      <div className="poster-info">
        <span className="poster-title">{item.title}</span>
        <span className="poster-sub">
          {[item.year ? String(item.year) : '', item.creator, item.downloads ? `${formatCount(item.downloads)} views` : '']
            .filter(Boolean)
            .join(' · ') || 'Internet Archive'}
        </span>
      </div>
    </button>
  );
}

function MovieModal({
  identifier,
  onClose,
  onDownload,
  onGoDownloads,
}: {
  identifier: string;
  onClose: () => void;
  onDownload: (detail: MovieDetail, file: string, audio: boolean) => Promise<void>;
  onGoDownloads: () => void;
}) {
  const [detail, setDetail] = useState<MovieDetail | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [fileIdx, setFileIdx] = useState(0);
  const [busy, setBusy] = useState<'video' | 'audio' | null>(null);
  const [started, setStarted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setDetail(null);
    setLoadErr(null);
    setActionErr(null);
    setStarted(false);
    setFileIdx(0);
    api<MovieDetail>(`/api/movies/${encodeURIComponent(identifier)}`)
      .then((d) => {
        if (!cancelled) setDetail(d);
      })
      .catch((e) => {
        if (!cancelled) setLoadErr(msg(e));
      });
    return () => {
      cancelled = true;
    };
  }, [identifier]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onClose]);

  const files = detail?.files ?? [];
  const selected = files.length ? files[Math.min(fileIdx, files.length - 1)] : undefined;

  const run = async (kind: 'video' | 'audio') => {
    if (!detail || !selected || busy) return;
    setBusy(kind);
    setActionErr(null);
    try {
      await onDownload(detail, selected.name, kind === 'audio');
      setStarted(true);
    } catch (e) {
      setActionErr(msg(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-label={detail ? detail.title : 'Title details'}>
        <button className="modal-close" onClick={onClose} aria-label="Close details">
          ✕
        </button>

        {loadErr ? (
          <div className="movie-body">
            <div className="error-box">{loadErr}</div>
            <div className="modal-actions">
              <button className="btn" onClick={onClose}>
                Close
              </button>
            </div>
          </div>
        ) : !detail ? (
          <div className="movie-body">
            <div className="skeleton" style={{ height: 190, borderRadius: 16 }} />
            <div className="skeleton" style={{ height: 28, width: '62%' }} />
            <div className="skeleton" style={{ height: 14, width: '42%' }} />
            <div className="skeleton" style={{ height: 84 }} />
          </div>
        ) : (
          <>
            <div className="movie-hero">
              {detail.thumbnail ? <img src={detail.thumbnail} alt="" /> : null}
            </div>
            <div className="movie-body">
              <h2 className="movie-title">{detail.title}</h2>
              <div className="meta-row">
                {detail.year ? <span className="tag">{String(detail.year)}</span> : null}
                <span className="tag">{detail.kind === 'series' ? 'Series' : 'Movie'}</span>
                {detail.duration ? <span>{formatDuration(detail.duration)}</span> : null}
                {detail.creator ? <span>· {detail.creator}</span> : null}
              </div>
              {detail.description ? <p className="desc">{shortDesc(detail.description)}</p> : null}

              <div className="files">
                {files.length ? (
                  <>
                    <div className="files-label">Choose download quality</div>
                    <div className="file-chips">
                      {files.slice(0, 10).map((f, i) => (
                        <button
                          key={f.name}
                          className={cx('file-chip', i === Math.min(fileIdx, files.length - 1) && 'active')}
                          onClick={() => setFileIdx(i)}
                          title={f.name}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>
                  </>
                ) : (
                  <div className="error-box">No downloadable video file listed for this item.</div>
                )}
              </div>

              {actionErr ? <div className="error-box">{actionErr}</div> : null}

              <div className="modal-actions">
                <button
                  className="btn primary"
                  onClick={() => void run('video')}
                  disabled={!selected || busy !== null}
                >
                  {busy === 'video' ? <span className="spinner" /> : '⬇'} Download video
                </button>
                <button
                  className="btn"
                  onClick={() => void run('audio')}
                  disabled={!selected || busy !== null || detail.kind === 'series'}
                  title={detail.kind === 'series' ? 'Convert an episode to MP3 instead' : 'Convert to MP3 audio'}
                >
                  {busy === 'audio' ? <span className="spinner" /> : '🎵'} Convert to MP3
                </button>
                <a className="btn ghost" href={detail.pageUrl} target="_blank" rel="noreferrer">
                  ↗ Archive.org page
                </a>
              </div>

              {started ? (
                <div className="modal-note">
                  ✅ Download started — track progress or save the file in Downloads.
                  <button className="btn ghost sm" onClick={onGoDownloads}>
                    Open Downloads →
                  </button>
                </div>
              ) : null}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Catalog({
  kind,
  seed,
  onOpen,
}: {
  kind: CatalogKind;
  seed: { q: string; nonce: number };
  onOpen: (id: string) => void;
}) {
  const cfg = CATALOG[kind];
  const [input, setInput] = useState(seed.q);
  const [submitted, setSubmitted] = useState(seed.q);
  const [retry, setRetry] = useState(0);
  const [results, setResults] = useState<MovieSearchResult | null>(null);
  const [resLoading, setResLoading] = useState(false);
  const [resErr, setResErr] = useState<string | null>(null);
  const [rails, setRails] = useState<
    { key: string; title: string; loading: boolean; items: MovieItem[]; error: string | null }[]
  >([]);
  const railCache = useRef(new Map<string, MovieItem[]>());

  useEffect(() => {
    if (seed.nonce) {
      setInput(seed.q);
      setSubmitted(seed.q);
    }
  }, [seed.nonce, seed.q]);

  // Search results
  useEffect(() => {
    let cancelled = false;
    if (!submitted) {
      setResults(null);
      setResErr(null);
      setResLoading(false);
      return;
    }
    setResLoading(true);
    setResErr(null);
    api<MovieSearchResult>(
      `/api/movies/search?kind=${encodeURIComponent(cfg.searchKind)}&q=${encodeURIComponent(submitted)}&limit=18`,
    )
      .then((r) => {
        if (!cancelled) setResults(r);
      })
      .catch((e) => {
        if (!cancelled) {
          setResErr(msg(e));
          setResults(null);
        }
      })
      .finally(() => {
        if (!cancelled) setResLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [submitted, cfg.searchKind, retry]);

  // Browse rails (when there is no search query)
  useEffect(() => {
    if (submitted) return;
    let cancelled = false;
    setRails(
      cfg.rails.map((r) => ({
        key: `${r.kind}|${r.q || ''}`,
        title: r.title,
        loading: true,
        items: [],
        error: null,
      })),
    );
    for (const r of cfg.rails) {
      const key = `${r.kind}|${r.q || ''}`;
      const cached = railCache.current.get(key);
      if (cached) {
        setRails((prev) => prev.map((x) => (x.key === key ? { ...x, loading: false, items: cached } : x)));
        continue;
      }
      api<MovieSearchResult>(
        `/api/movies/search?kind=${encodeURIComponent(r.kind)}&q=${encodeURIComponent(r.q || '')}&limit=14`,
      )
        .then((res) => {
          railCache.current.set(key, res.items);
          if (!cancelled) {
            setRails((prev) => prev.map((x) => (x.key === key ? { ...x, loading: false, items: res.items } : x)));
          }
        })
        .catch((e) => {
          if (!cancelled) {
            setRails((prev) =>
              prev.map((x) => (x.key === key ? { ...x, loading: false, error: msg(e) } : x)),
            );
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [submitted, cfg, retry]);

  const hero = useMemo(() => rails.find((r) => r.items.length > 0)?.items[0] ?? null, [rails]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const q = input.trim();
    setSubmitted(q);
    setRetry((n) => n + 1);
  };

  return (
    <section className="section">
      <div className="section-head">
        <div>
          <h1 className="section-title">
            {kind === 'movies' ? '🎬 Movies' : kind === 'series' ? '📺 Series & TV' : '⛩️ Anime'}{' '}
            <span className="section-source">· Internet Archive</span>
          </h1>
          <p className="section-sub">{cfg.blurb}</p>
        </div>
      </div>

      <form className="cat-search" onSubmit={submit}>
        <input
          className="input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={`Search ${cfg.noun}… e.g. ${cfg.example}`}
          aria-label={`Search ${cfg.noun}`}
        />
        <button className="btn primary" type="submit">
          🔍 Search
        </button>
        {submitted ? (
          <button
            type="button"
            className="btn ghost"
            onClick={() => {
              setInput('');
              setSubmitted('');
              setResults(null);
            }}
          >
            Clear
          </button>
        ) : null}
      </form>

      {submitted ? (
        <>
          {resLoading ? (
            <div className="cat-grid">
              {Array.from({ length: 12 }).map((_, i) => (
                <div className="skeleton poster-skeleton" key={i} />
              ))}
            </div>
          ) : resErr ? (
            <div className="error-box">
              {resErr}{' '}
              <button className="btn ghost sm" onClick={() => setRetry((n) => n + 1)}>
                Retry
              </button>
            </div>
          ) : results && results.items.length ? (
            <>
              <div className="rail-head">
                <span className="rail-title">
                  Results for “{results.query}” <span className="rail-count">{results.items.length} titles</span>
                </span>
              </div>
              <div className="cat-grid">
                {results.items.map((item) => (
                  <Poster key={item.id} item={item} onOpen={onOpen} />
                ))}
              </div>
            </>
          ) : (
            <div className="empty">
              <span className="empty-icon">🎞️</span>
              Nothing found for “{submitted}”. Try a shorter title or clear the search to browse rows.
            </div>
          )}
        </>
      ) : (
        <>
          {hero ? (
            <div className="cat-hero">
              {hero.thumbnail ? <img className="hero-img" src={hero.thumbnail} alt="" /> : null}
              <div className="hero-overlay" />
              <div className="hero-content">
                <span className="hero-kicker">
                  {kind === 'movies' ? 'Featured film' : kind === 'series' ? 'Featured series' : 'Featured anime'}
                </span>
                <h2 className="hero-title">{hero.title}</h2>
                <div className="hero-meta">
                  {hero.year ? <span className="tag">{String(hero.year)}</span> : null}
                  <span className="tag">{hero.kind === 'series' ? 'Series' : 'Movie'}</span>
                  {hero.runtime ? <span>{String(hero.runtime)} min</span> : null}
                  {hero.creator ? <span>· {hero.creator}</span> : null}
                  {hero.downloads ? <span>· {formatCount(hero.downloads)} views</span> : null}
                </div>
                {hero.description ? <p className="hero-desc">{shortDesc(hero.description, 260)}</p> : null}
                <div className="hero-actions">
                  <button className="btn primary lg" onClick={() => onOpen(hero.id)}>
                    ▶ Watch &amp; Download
                  </button>
                  <a className="btn ghost lg" href={hero.pageUrl} target="_blank" rel="noreferrer">
                    ↗ Archive page
                  </a>
                </div>
              </div>
            </div>
          ) : null}

          <div className="cat-rows">
            {rails.map((rail) => {
              if (!rail.loading && !rail.error && rail.items.length === 0) return null;
              return (
                <div className="rail" key={rail.key}>
                  <div className="rail-head">
                    <span className="rail-title">{rail.title}</span>
                  </div>
                  {rail.error ? (
                    <div className="error-box">
                      {rail.error}{' '}
                      <button className="btn ghost sm" onClick={() => setRetry((n) => n + 1)}>
                        Retry
                      </button>
                    </div>
                  ) : (
                    <div className="rail-scroll">
                      {rail.loading
                        ? Array.from({ length: 7 }).map((_, i) => (
                            <div className="skeleton poster-skeleton" key={i} />
                          ))
                        : rail.items.map((item) => <Poster key={item.id} item={item} onOpen={onOpen} />)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Music (Spotify-style)
// ---------------------------------------------------------------------------
const MUSIC_CHIPS = [
  'lofi chill mix',
  'aesthetic pop',
  'The Weeknd',
  'Arijit Singh',
  'Taylor Swift',
  'Daft Punk',
  'Bad Bunny',
  'classical piano',
  'phonk',
  '90s Bollywood',
];

function MusicSection({
  seed,
  onPlay,
  onDownload,
  onLyrics,
  onGo,
  nowPlayingTitle,
}: {
  seed: { q: string; nonce: number };
  onPlay: (t: Track) => void;
  onDownload: DownloadTrackFn;
  onLyrics: (t: Track) => void;
  onGo: (section: Section, q?: string) => void;
  nowPlayingTitle: string | null;
}) {
  const [input, setInput] = useState(seed.q);
  const [submitted, setSubmitted] = useState(seed.q || 'lofi chill mix');
  const [nonce, setNonce] = useState(0);
  const [res, setRes] = useState<ResolveResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (seed.nonce) {
      setInput(seed.q);
      setSubmitted(seed.q || 'lofi chill mix');
    }
  }, [seed.nonce, seed.q]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErr(null);
    api<ResolveResult>('/api/resolve', { method: 'POST', body: { input: submitted, limit: 14 } })
      .then((r) => {
        if (!cancelled) setRes(r);
      })
      .catch((e) => {
        if (!cancelled) {
          setErr(msg(e));
          setRes(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [submitted, nonce]);

  const search = (q: string) => {
    const clean = q.trim();
    if (!clean) return;
    setInput(clean);
    setSubmitted(clean);
    setNonce((n) => n + 1);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    search(input);
  };

  const dl = async (t: Track, fmt: 'mp3' | 'm4a' | 'mp4') => {
    if (busy) return;
    const k = `${t.id}|${fmt}`;
    setBusy(k);
    try {
      await onDownload(t, fmt);
    } finally {
      setBusy(null);
    }
  };

  const tracks = res?.tracks ?? [];

  return (
    <section className="section">
      <div className="section-head music-head">
        <div>
          <h1 className="section-title">
            🎵 Spotify-style <span className="section-source">Music</span>
          </h1>
          <p className="section-sub">Search any song, stream a preview, grab MP3/MP4 or pull up synced lyrics.</p>
        </div>
      </div>

      <form className="cat-search" onSubmit={submit}>
        <input
          className="input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Song, artist or paste a link (YouTube, SoundCloud, Spotify, …)"
          aria-label="Search music"
        />
        <button className="btn primary" type="submit" disabled={loading}>
          {loading ? <span className="spinner" /> : '🔍'} Search
        </button>
      </form>

      <div className="chips">
        {MUSIC_CHIPS.map((c) => (
          <button
            key={c}
            className={cx('chip', submitted === c && 'active')}
            onClick={() => search(c)}
            type="button"
          >
            {c}
          </button>
        ))}
      </div>

      {err ? (
        <div className="error-box">
          {err}{' '}
          <button className="btn ghost sm" onClick={() => setNonce((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="track-rows">
          {Array.from({ length: 8 }).map((_, i) => (
            <div className="skeleton-row" key={i}>
              <div className="skeleton" style={{ width: 56, height: 56, borderRadius: 12, flexShrink: 0 }} />
              <div style={{ flex: 1, display: 'grid', gap: 8 }}>
                <div className="skeleton" style={{ height: 14, width: `${38 + (i % 4) * 12}%` }} />
                <div className="skeleton" style={{ height: 11, width: `${24 + (i % 3) * 10}%` }} />
              </div>
              <div className="skeleton" style={{ width: 128, height: 32, borderRadius: 10 }} />
            </div>
          ))}
        </div>
      ) : tracks.length ? (
        <>
          <div className="rail-head">
            <span className="rail-title">
              Results for “{res?.kind === 'playlist' ? 'playlist' : submitted}”
              <span className="rail-count">{tracks.length} tracks</span>
            </span>
            {res?.note ? <span className="muted small">{res.note}</span> : null}
          </div>
          <div className="track-rows">
            {tracks.map((t, i) => {
              const isCurrent = nowPlayingTitle === t.title;
              return (
                <div className={cx('row', isCurrent && 'playing')} key={`${t.id}-${i}`}>
                  <span className="row-idx">{isCurrent ? '♫' : i + 1}</span>
                  <button
                    className="track-art"
                    onClick={() => onPlay(t)}
                    aria-label={`Play ${t.title}`}
                    title="Stream preview (M4A)"
                  >
                    {t.thumbnail ? <img src={t.thumbnail} alt="" loading="lazy" /> : <span>🎵</span>}
                    <span className="play-fab">▶</span>
                  </button>
                  <div className="track-info">
                    <div className="track-title">{t.title}</div>
                    <div className="track-meta">
                      {[t.artist, t.album, formatDuration(t.duration), t.extractor].filter(Boolean).join(' · ') ||
                        'Unknown artist'}
                    </div>
                  </div>
                  <div className="track-actions">
                    <button
                      className="btn primary sm"
                      onClick={() => void dl(t, 'mp3')}
                      disabled={busy !== null}
                      title="Download MP3"
                    >
                      {busy === `${t.id}|mp3` ? <span className="spinner" /> : 'MP3'}
                    </button>
                    <button
                      className="btn sm"
                      onClick={() => void dl(t, 'mp4')}
                      disabled={busy !== null}
                      title="Download MP4 video"
                    >
                      {busy === `${t.id}|mp4` ? <span className="spinner" /> : 'MP4'}
                    </button>
                    <button
                      className="btn ghost sm hide-mobile"
                      onClick={() => void dl(t, 'm4a')}
                      disabled={busy !== null}
                      title="Audio-only M4A (fast, streams instantly)"
                    >
                      {busy === `${t.id}|m4a` ? <span className="spinner" /> : 'M4A'}
                    </button>
                    <button
                      className="icon-btn"
                      onClick={() => onLyrics(t)}
                      title="Lyrics"
                      aria-label={`Lyrics for ${t.title}`}
                    >
                      📝
                    </button>
                    <button
                      className="icon-btn hide-mobile"
                      onClick={() => onGo('videos', `${t.artist} ${t.title}`.trim())}
                      title="Find video"
                      aria-label={`Find video for ${t.title}`}
                    >
                      📺
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      ) : !err ? (
        <div className="empty">
          <span className="empty-icon">🎧</span>
          No tracks found. Try another spelling or paste a direct link.
        </div>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Videos (YouTube-style)
// ---------------------------------------------------------------------------
function VideosSection({
  seed,
  onDownload,
  onGo,
}: {
  seed: { q: string; nonce: number };
  onDownload: DownloadTrackFn;
  onGo: (section: Section, q?: string) => void;
}) {
  const [input, setInput] = useState(seed.q);
  const [submitted, setSubmitted] = useState(seed.q || 'lofi hip hop radio');
  const [nonce, setNonce] = useState(0);
  const [res, setRes] = useState<ResolveResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [watch, setWatch] = useState<Track | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    if (seed.nonce) {
      setInput(seed.q);
      setSubmitted(seed.q || 'lofi hip hop radio');
    }
  }, [seed.nonce, seed.q]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErr(null);
    api<ResolveResult>('/api/resolve', { method: 'POST', body: { input: submitted, limit: 16 } })
      .then((r) => {
        if (!cancelled) setRes(r);
      })
      .catch((e) => {
        if (!cancelled) {
          setErr(msg(e));
          setRes(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [submitted, nonce]);

  const search = (q: string) => {
    const clean = q.trim();
    if (!clean) return;
    setInput(clean);
    setSubmitted(clean);
    setWatch(null);
    setNonce((n) => n + 1);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    search(input);
  };

  const dl = async (t: Track, fmt: 'mp3' | 'm4a' | 'mp4', height?: number) => {
    if (busyKey) return;
    const k = [t.id, fmt, height ?? ''].join('|');
    setBusyKey(k);
    try {
      await onDownload(t, fmt, height);
    } finally {
      setBusyKey(null);
    }
  };

  const tracks = res?.tracks ?? [];

  if (watch) {
    const yt = youtubeId(watch.url) || (watch.extractor === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(watch.id) ? watch.id : null);
    const others = tracks.filter((t) => t.id !== watch.id);
    return (
      <section className="section">
        <button className="btn ghost sm watch-back" onClick={() => setWatch(null)}>
          ← Back to videos
        </button>
        <div className="v-watch">
          <div className="player-frame">
            {yt ? (
              <iframe
                className="yt-frame"
                src={`https://www.youtube-nocookie.com/embed/${yt}?rel=0&modestbranding=1`}
                title={watch.title}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                allowFullScreen
              />
            ) : watch.thumbnail ? (
              <img src={watch.thumbnail} alt={watch.title} />
            ) : (
              <div className="empty">
                <span className="empty-icon">▶</span>No inline preview for this source — download it below.
              </div>
            )}
          </div>
          <h2 className="v-watch-title">{watch.title}</h2>
          <div className="v-meta">
            {[watch.artist, formatDuration(watch.duration), watch.extractor].filter(Boolean).join(' · ')}
          </div>
          <div className="watch-downloads glass">
            <div className="watch-downloads-title">⬇ Download this video</div>
            <div className="watch-actions">
              <button className="btn primary" onClick={() => void dl(watch, 'mp4', 720)} disabled={busyKey !== null}>
                {busyKey === `${watch.id}|mp4|720` ? <span className="spinner" /> : '🎬'} MP4 720p
              </button>
              <button className="btn" onClick={() => void dl(watch, 'mp4', 1080)} disabled={busyKey !== null}>
                {busyKey === `${watch.id}|mp4|1080` ? <span className="spinner" /> : '🎬'} MP4 1080p
              </button>
              <button className="btn" onClick={() => void dl(watch, 'mp4', 360)} disabled={busyKey !== null}>
                {busyKey === `${watch.id}|mp4|360` ? <span className="spinner" /> : '🎬'} MP4 360p
              </button>
              <button className="btn" onClick={() => void dl(watch, 'mp3')} disabled={busyKey !== null}>
                {busyKey === `${watch.id}|mp3` ? <span className="spinner" /> : '🎵'} MP3 audio
              </button>
              <button className="btn ghost" onClick={() => void dl(watch, 'm4a')} disabled={busyKey !== null}>
                {busyKey === `${watch.id}|m4a` ? <span className="spinner" /> : '⚡'} Instant M4A
              </button>
              <button className="btn ghost" onClick={() => onGo('downloads')}>
                📥 Downloads
              </button>
              <a className="btn ghost" href={watch.url} target="_blank" rel="noreferrer">
                ↗ Open on {watch.extractor || 'source'}
              </a>
            </div>
          </div>
          {others.length > 0 ? (
            <div className="side-list">
              <div className="side-list-title">Up next</div>
              {others.map((o, i) => (
                <button
                  className="side-item"
                  key={`${o.id}-${i}`}
                  onClick={() => {
                    setWatch(o);
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                >
                  {o.thumbnail ? <img src={o.thumbnail} alt="" loading="lazy" /> : <span className="dl-art">▶</span>}
                  <span>
                    <b>{o.title}</b>
                    <small>{[o.artist, formatDuration(o.duration)].filter(Boolean).join(' · ')}</small>
                  </span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </section>
    );
  }

  return (
    <section className="section">
      <div className="section-head videos-head">
        <div>
          <h1 className="section-title">
            ▶️ YouTube-style <span className="section-source">Videos</span>
          </h1>
          <p className="section-sub">Watch inline, then pick your quality — 360p, 720p, 1080p or audio only.</p>
        </div>
      </div>

      <form className="cat-search" onSubmit={submit}>
        <input
          className="input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Search videos or paste a YouTube / video link"
          aria-label="Search videos"
        />
        <button className="btn primary" type="submit" disabled={loading}>
          {loading ? <span className="spinner" /> : '🔍'} Search
        </button>
      </form>

      {err ? (
        <div className="error-box">
          {err}{' '}
          <button className="btn ghost sm" onClick={() => setNonce((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="v-grid">
          {Array.from({ length: 9 }).map((_, i) => (
            <div key={i} className="skeleton" style={{ height: 230, borderRadius: 18 }} />
          ))}
        </div>
      ) : tracks.length ? (
        <div className="v-grid">
          {tracks.map((t, i) => (
            <button
              className="v-card"
              key={`${t.id}-${i}`}
              onClick={() => {
                setWatch(t);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
            >
              <div className="v-thumb">
                {t.thumbnail ? <img src={t.thumbnail} alt="" loading="lazy" /> : <span>▶</span>}
                <span className="v-play">▶</span>
                <span className="v-duration">{formatDuration(t.duration) || 'video'}</span>
              </div>
              <div className="v-info">
                <div className="v-title">{t.title}</div>
                {t.artist ? <div className="v-channel">{t.artist}</div> : null}
                <div className="v-meta">
                  {[t.extractor, formatDuration(t.duration)].filter(Boolean).join(' · ') || 'video'}
                </div>
              </div>
            </button>
          ))}
        </div>
      ) : !err ? (
        <div className="empty">
          <span className="empty-icon">🎬</span>
          No videos found. Try another search.
        </div>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Lyrics section
// ---------------------------------------------------------------------------
function LyricsSection({ seed }: { seed: { q: string; nonce: number } }) {
  const [title, setTitle] = useState(seed.q);
  const [artist, setArtist] = useState('');
  const [data, setData] = useState<LyricsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (seed.nonce) setTitle(seed.q);
  }, [seed.nonce, seed.q]);

  const search = async (t: string, a: string) => {
    if (!t.trim()) {
      setErr('Type a song title first.');
      return;
    }
    setLoading(true);
    setErr(null);
    setData(null);
    try {
      setData(await api<LyricsResult>('/api/lyrics', { method: 'POST', body: { title: t.trim(), artist: a.trim() } }));
    } catch (e) {
      setErr(msg(e));
    } finally {
      setLoading(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await search(title, artist);
  };

  const examples = ['Blinding Lights', 'Shape of You', 'Bohemian Rhapsody', 'Tum Hi Ho', 'See You Again'];

  return (
    <section className="section">
      <div className="section-head">
        <div>
          <h1 className="section-title">
            📝 <span className="section-source">Lyrics</span>
          </h1>
          <p className="section-sub">Find synced and plain lyrics from LRCLIB and lyrics.ovh.</p>
        </div>
      </div>

      <form className="lyrics-form glass" onSubmit={submit}>
        <input
          className="input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Song title (e.g. Blinding Lights)"
          aria-label="Song title"
        />
        <input
          className="input"
          value={artist}
          onChange={(e) => setArtist(e.target.value)}
          placeholder="Artist (optional)"
          aria-label="Artist"
        />
        <button className="btn primary" type="submit" disabled={loading}>
          {loading ? <span className="spinner" /> : '🔍'} Find lyrics
        </button>
      </form>

      <div className="chips">
        {examples.map((ex) => (
          <button
            key={ex}
            className="chip"
            type="button"
            onClick={() => {
              setTitle(ex);
              setArtist('');
              void search(ex, '');
            }}
          >
            {ex}
          </button>
        ))}
      </div>

      {err ? <div className="error-box">{err}</div> : null}
      {loading ? (
        <div className="empty">
          <span className="spinner" /> Looking up lyrics…
        </div>
      ) : null}

      {data ? (
        <div className="glass panel lyrics-card">
          <LyricsBlock data={data} />
          {data.found && plainTextOf(data) ? (
            <div className="modal-actions">
              <button
                className="btn ghost sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(plainTextOf(data)).catch(() => undefined);
                }}
              >
                ⧉ Copy lyrics
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------
function DownloadsSection({
  jobs,
  onCancel,
  onRemove,
  onClearDone,
  onPlayJob,
  onGo,
}: {
  jobs: Job[];
  onCancel: (id: string) => Promise<void>;
  onRemove: (id: string) => void;
  onClearDone: () => void;
  onPlayJob: (job: Job) => void;
  onGo: (section: Section, q?: string) => void;
}) {
  const active = jobs.filter((j) => j.status === 'queued' || j.status === 'downloading');
  const done = jobs.filter((j) => j.status === 'done');
  const failed = jobs.filter((j) => j.status === 'error');

  const item = (j: Job) => {
    const pct = Math.max(4, Math.min(100, Math.round(j.progress || 0)));
    return (
      <div className="dl-item" key={j.id}>
        <div className="dl-art">
          {j.thumbnail ? <img src={j.thumbnail} alt="" loading="lazy" /> : <span>{j.kind === 'video' ? '🎬' : '🎵'}</span>}
        </div>
        <div className="dl-info">
          <b>{j.artist ? `${j.artist} — ${j.title}` : j.title}</b>
          <span className="muted">
            {[
              j.format.toUpperCase(),
              j.ext ? j.ext.toUpperCase() : '',
              formatBytes(j.size),
              j.status === 'done'
                ? 'Ready'
                : j.status === 'error'
                  ? 'Failed'
                  : `${j.phase || j.status} ${pct}%`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {j.status === 'downloading' || j.status === 'queued' ? (
            <div className="bar">
              <div className="bar-fill" style={{ width: `${pct}%` }} />
            </div>
          ) : null}
          {j.status === 'error' && j.error ? (
            <span style={{ color: 'var(--err)', fontSize: 12.5 }}>{j.error}</span>
          ) : null}
        </div>
        <div className="dl-actions">
          {j.status === 'done' && j.fileUrl ? (
            <a className="btn primary sm" href={j.fileUrl} download>
              ⬇ Save
            </a>
          ) : null}
          {j.status === 'done' && j.streamUrl ? (
            j.kind === 'audio' ? (
              <button className="btn sm" onClick={() => onPlayJob(j)}>
                ▶ Play
              </button>
            ) : (
              <a className="btn sm" href={j.streamUrl} target="_blank" rel="noreferrer">
                ▶ Play
              </a>
            )
          ) : null}
          {j.status === 'done' && j.kind === 'audio' && j.fileUrl ? (
            <button className="btn ghost sm hide-mobile" onClick={() => onPlayJob(j)}>
              🎧 Now playing
            </button>
          ) : null}
          {j.status === 'queued' || j.status === 'downloading' ? (
            <button className="btn ghost sm" onClick={() => void onCancel(j.id)}>
              Cancel
            </button>
          ) : null}
          <button
            className="icon-btn"
            title="Remove from list"
            aria-label={`Remove ${j.title} from list`}
            onClick={() => onRemove(j.id)}
          >
            ✕
          </button>
        </div>
      </div>
    );
  };

  return (
    <section className="section">
      <div className="section-head">
        <div>
          <h1 className="section-title">
            📥 <span className="section-source">Downloads</span>
          </h1>
          <p className="section-sub">
            {active.length} running · {done.length} ready · {failed.length} failed — finished files stay for a while,
            then expire.
          </p>
        </div>
        {done.length + failed.length > 0 ? (
          <button className="btn ghost sm" onClick={onClearDone}>
            Clear finished
          </button>
        ) : null}
      </div>

      {jobs.length === 0 ? (
        <div className="empty">
          <span className="empty-icon">📭</span>
          Nothing here yet — download a song, video, movie or series episode and it will appear here with live
          progress.
          <div className="empty-actions">
            <button className="btn primary sm" onClick={() => onGo('music')}>
              🎵 Browse music
            </button>
            <button className="btn sm" onClick={() => onGo('movies')}>
              🎬 Browse movies
            </button>
            <button className="btn sm" onClick={() => onGo('series')}>
              📺 Browse series
            </button>
          </div>
        </div>
      ) : (
        <>
          {active.length > 0 ? (
            <div className="dl-group">
              <div className="dl-group-title">⏳ In progress</div>
              <div className="dl-list">{active.map(item)}</div>
            </div>
          ) : null}
          {done.length > 0 ? (
            <div className="dl-group">
              <div className="dl-group-title">✅ Ready to save</div>
              <div className="dl-list">{done.map(item)}</div>
            </div>
          ) : null}
          {failed.length > 0 ? (
            <div className="dl-group">
              <div className="dl-group-title">⚠️ Failed</div>
              <div className="dl-list">{failed.map(item)}</div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Telegram bot panel
// ---------------------------------------------------------------------------
function TelegramPanel({
  info,
  busy,
  onRefresh,
  onSetup,
  onCopy,
}: {
  info: TelegramInfo | null;
  busy: boolean;
  onRefresh: () => Promise<void>;
  onSetup: (publicUrl: string) => Promise<void>;
  onCopy: CopyFn;
}) {
  const origin = window.location.origin;
  const live = Boolean(info?.enabled && info.username && !info.error);

  return (
    <section className="section">
      <div className="section-head">
        <div>
          <h1 className="section-title">
            ✈️ Telegram <span className="section-source">Bot</span>
          </h1>
          <p className="section-sub">
            The same engine works inside Telegram — send a song name, link, movie, series or anime query and get
            buttons back.
          </p>
        </div>
        <button className="btn ghost sm" onClick={() => void onRefresh()} disabled={busy}>
          ↻ Refresh status
        </button>
      </div>

      <div className={cx('tg-status glass', live ? 'is-live' : 'is-offline')}>
        <span className={cx('dot', live ? 'on' : 'off')} />
        <div>
          <b>{live ? `Bot is live${info?.username ? ` — @${info.username}` : ''}` : info?.enabled ? 'Bot token found — Telegram API error' : 'Bot is not connected yet'}</b>
          <div className="muted small">
            {live
              ? 'Message the bot on Telegram or press the button below to open it.'
              : info?.error
                ? info.error
                : 'Save TELEGRAM_BOT_TOKEN in Settings → Environment variables, then refresh here.'}
          </div>
        </div>
      </div>

      {live ? (
        <div className="tg-hero-actions">
          {info?.botUrl ? (
            <a className="btn primary lg" href={info.botUrl} target="_blank" rel="noreferrer">
              ✈️ Open @{info.username} in Telegram
            </a>
          ) : null}
          <button className="btn lg" onClick={() => visited()} type="button">
            📤 Copy bot link
          </button>
        </div>
      ) : null}

      <div className="glass panel">
        <div className="panel-head">
          <h3>Connection details</h3>
          {live ? (
            <button
              className={cx('mini-pill', info?.webhookUrl ? 'on' : 'off')}
              type="button"
              onClick={() => (live && info?.botUrl ? visited() : undefined)}
            >
              {info?.webhookUrl ? 'Webhook registered' : 'Webhook not registered'}
            </button>
          ) : null}
        </div>
        <div className="kv">
          <div>
            <span>Bot token</span>
            <b>{info?.enabled ? 'Configured ✓' : 'Missing — add TELEGRAM_BOT_TOKEN'}</b>
          </div>
          <div>
            <span>Bot username</span>
            <b>{info?.username ? `@${info.username}` : '—'}</b>
          </div>
          <div>
            <span>Webhook URL</span>
            <b className="mono">{info?.webhookUrl || '—'}</b>
          </div>
          <div>
            <span>Web app URL used by the bot</span>
            <b className="mono">{info?.webAppUrl || '—'}</b>
          </div>
          <div>
            <span>Pending updates</span>
            <b>{info?.pendingUpdates ?? 0}</b>
          </div>
          <div>
            <span>Secret protected</span>
            <b>{info?.secretProtected ? 'Yes — TELEGRAM_WEBHOOK_SECRET set' : 'No (optional)'}</b>
          </div>
          <div>
            <span>This web app origin</span>
            <b className="mono">{origin}</b>
          </div>
        </div>
        <div className="modal-actions">
          <button
            className="btn primary"
            onClick={() => void onSetup(origin)}
            disabled={busy || !info?.enabled || Boolean(info?.error)}
            title={info?.enabled ? 'Point the Telegram webhook at this deployed web app' : 'Add TELEGRAM_BOT_TOKEN first'}
          >
            {busy ? <span className="spinner" /> : '🔗'} Register / refresh webhook for this web app
          </button>
          <button
            className="btn ghost"
            onClick={() => onCopy(info?.botUrl || info?.webhookUrl || origin, 'Telegram link')}
            disabled={!info?.botUrl && !info?.webhookUrl}
          >
            ⧉ Copy bot link
          </button>
          <button
            className="btn ghost"
            onClick={() => onCopy(`${origin}/api/telegram/webhook`, 'Webhook URL')}
          >
            ⧉ Copy webhook URL
          </button>
        </div>
      </div>

      <div className="feature-grid">
        <div className="feature">
          <span className="feature-icon">🔎</span>
          <b>Search anything</b>
          <span>Song names, links, and now /movies, /series and /anime queries right in the chat.</span>
        </div>
        <div className="feature">
          <span className="feature-icon">🎛️</span>
          <b>Inline buttons</b>
          <span>Pick MP3, MP4 or lyrics from buttons under every result.</span>
        </div>
        <div className="feature">
          <span className="feature-icon">🌐</span>
          <b>Cross-linked</b>
          <span>/start and /app point back to this web app; this page points to the bot.</span>
        </div>
        <div className="feature">
          <span className="feature-icon">📎</span>
          <b>49 MB upload limit</b>
          <span>Telegram caps bot uploads at 49 MB; longer files are delivered as fast links.</span>
        </div>
      </div>

      {!info?.enabled ? (
        <div className="glass panel">
          <div className="panel-head">
            <h3>Finish going live</h3>
            <span className="mini-pill off">Step by step</span>
          </div>
          <ol className="steps">
            <li>
              Open <b>Settings → Environment variables</b> for this branch.
            </li>
            <li>
              Add <code className="mono">TELEGRAM_BOT_TOKEN</code> with the token from @BotFather.
            </li>
            <li>
              Optional: add <code className="mono">TELEGRAM_WEBHOOK_SECRET</code> for signed webhook calls.
            </li>
            <li>Redeploy / restart the app so the server picks up the token.</li>
            <li>Come back here, press “Refresh status”, then “Register / refresh webhook for this web app”.</li>
          </ol>
        </div>
      ) : null}
    </section>
  );
}

function visited() {
  /* placeholder replaced below */
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------
function HelpSection({ onGo }: { onGo: (section: Section, q?: string) => void }) {
  return (
    <section className="section">
      <div className="section-head">
        <div>
          <h1 className="section-title">
            ❓ <span className="section-source">Help</span>
          </h1>
          <p className="section-sub">Everything the hub can do, in one screen.</p>
        </div>
      </div>

      <div className="glass panel">
        <div className="panel-head">
          <h3>How it works</h3>
        </div>
        <ol className="steps">
          <li>
            <b>Music 🎵</b> — search or paste a link, press ▶ to stream a preview, or grab MP3 / MP4 / M4A. The player
            bar at the bottom keeps playing while you browse.
          </li>
          <li>
            <b>Videos ▶️</b> — search or paste a link, open the watch page, then download 360p / 720p / 1080p or audio.
          </li>
          <li>
            <b>Movies 🎬 / Series 📺 / Anime ⛩️</b> — cinematic rows from the Internet Archive; open a title to pick a
            quality and download, or convert an episode to MP3.
          </li>
          <li>
            <b>Lyrics 📝</b> — synced and plain lyrics for any song, with a one-tap copy button.
          </li>
          <li>
            <b>Downloads 📥</b> — live progress bars, play buttons and save links for everything you started.
          </li>
          <li>
            <b>Telegram ✈️</b> — link the bot in one tap and use the same engine from chat.
          </li>
        </ol>
      </div>

      <div className="feature-grid">
        <button className="feature feature-btn" onClick={() => onGo('music')}>
          <span className="feature-icon">🎵</span>
          <b>Open Music</b>
          <span>Spotify-style player &amp; rows</span>
        </button>
        <button className="feature feature-btn" onClick={() => onGo('videos')}>
          <span className="feature-icon">▶️</span>
          <b>Open Videos</b>
          <span>YouTube-style watch page</span>
        </button>
        <button className="feature feature-btn" onClick={() => onGo('movies')}>
          <span className="feature-icon">🎬</span>
          <b>Open Movies</b>
          <span>Netflix-style cinema rows</span>
        </button>
        <button className="feature feature-btn" onClick={() => onGo('series')}>
          <span className="feature-icon">📺</span>
          <b>Open Series</b>
          <span>Classic TV &amp; episodes</span>
        </button>
        <button className="feature feature-btn" onClick={() => onGo('anime')}>
          <span className="feature-icon">⛩️</span>
          <b>Open Anime</b>
          <span>Anime films &amp; series</span>
        </button>
        <button className="feature feature-btn" onClick={() => onGo('telegram')}>
          <span className="feature-icon">✈️</span>
          <b>Telegram Bot</b>
          <span>Link &amp; webhook setup</span>
        </button>
      </div>

      <div className="glass panel">
        <div className="panel-head">
          <h3>Good to know</h3>
        </div>
        <div className="kv">
          <div>
            <span>Supported links</span>
            <b>YouTube, SoundCloud, Deezer, Spotify, Vimeo and hundreds more via yt-dlp</b>
          </div>
          <div>
            <span>Cinema catalog</span>
            <b>Public-domain and openly licensed titles from the Internet Archive</b>
          </div>
          <div>
            <span>Files</span>
            <b>Processed on the server with ffmpeg; finished files expire after a while</b>
          </div>
          <div>
            <span>Phone friendly</span>
            <b>Bottom navigation, big touch targets and a mini player</b>
          </div>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------
const HOME_TILES: { id: Section; icon: string; title: string; text: string; a: string; b: string }[] = [
  { id: 'music', icon: '🎵', title: 'Music', text: 'Spotify-style rows, instant preview & MP3', a: '#22c55e', b: '#0ea5e9' },
  { id: 'videos', icon: '▶️', title: 'Videos', text: 'YouTube-style watch page & quality picks', a: '#ef4444', b: '#f97316' },
  { id: 'movies', icon: '🎬', title: 'Movies', text: 'Netflix-style posters & downloads', a: '#a855f7', b: '#6366f1' },
  { id: 'series', icon: '📺', title: 'Series & TV', text: 'Classic shows, full episodes', a: '#f43f5e', b: '#8b5cf6' },
  { id: 'anime', icon: '⛩️', title: 'Anime', text: 'Anime films, shorts & series', a: '#ec4899', b: '#f59e0b' },
  { id: 'lyrics', icon: '📝', title: 'Lyrics', text: 'Synced & plain lyrics, one-tap copy', a: '#06b6d4', b: '#3b82f6' },
  { id: 'downloads', icon: '📥', title: 'Downloads', text: 'Live progress, play & save files', a: '#f59e0b', b: '#ef4444' },
  { id: 'telegram', icon: '✈️', title: 'Telegram Bot', text: 'All-in-one bot on Telegram', a: '#0ea5e9', b: '#6366f1' },
];

const HOME_SEGS: { id: Section; label: string; icon: string; placeholder: string }[] = [
  { id: 'music', label: 'Music', icon: '🎵', placeholder: 'a song, artist or link…' },
  { id: 'videos', label: 'Videos', icon: '▶️', placeholder: 'a video or YouTube link…' },
  { id: 'movies', label: 'Movies', icon: '🎬', placeholder: 'a movie title…' },
  { id: 'series', label: 'Series', icon: '📺', placeholder: 'a series title…' },
  { id: 'anime', label: 'Anime', icon: '⛩️', placeholder: 'an anime title…' },
];

function Home({
  status,
  tg,
  jobs,
  activeCount,
  onGo,
  onRefresh,
}: {
  status: StatusResult | null;
  tg: TelegramInfo | null;
  jobs: Job[];
  activeCount: number;
  onGo: (section: Section, q?: string) => void;
  onRefresh: () => void;
}) {
  const [seg, setSeg] = useState<Section>('music');
  const [q, setQ] = useState('');
  const segCfg = HOME_SEGS.find((s) => s.id === seg) || HOME_SEGS[0];
  const recent = jobs.slice(0, 4);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    onGo(seg, q.trim());
  };

  return (
    <section className="section">
      <div className="home-hero">
        <span className="hero-badge">✨ All-in-one media hub</span>
        <h1 className="hero-title">
          Aura-filled <span className="gradient-text">music, videos, movies &amp; anime</span> in one place.
        </h1>
        <p className="hero-sub">
          A Spotify-style player, a YouTube-style watch page and Netflix-style cinema rows — powered by yt-dlp,
          ffmpeg, LRCLIB and the Internet Archive, with a Telegram bot on the side.
        </p>

        <form className="home-search" onSubmit={submit}>
          <div className="seg" role="tablist" aria-label="Search category">
            {HOME_SEGS.map((s) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={seg === s.id}
                className={cx('seg-btn', seg === s.id && 'active')}
                onClick={() => setSeg(s.id)}
              >
                {s.icon} {s.label}
              </button>
            ))}
          </div>
          <div className="home-search-row">
            <input
              className="input"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={`Search ${segCfg.label.toLowerCase()} — ${segCfg.placeholder}`}
              aria-label="Search everything"
            />
            <button className="btn primary lg" type="submit">
              🔍 Search
            </button>
          </div>
        </form>
      </div>

      <div className="home-tiles">
        {HOME_TILES.map((t) => (
          <button
            key={t.id}
            className="tile"
            onClick={() => onGo(t.id)}
            style={{ background: `linear-gradient(140deg, ${t.a}2b, rgba(18,22,40,.72) 56%, ${t.b}22)` }}
          >
            <span className="tile-icon" style={{ background: `linear-gradient(135deg, ${t.a}, ${t.b})` }}>
              {t.icon}
            </span>
            <b>{t.title}</b>
            <span>{t.id === 'telegram' && tg?.enabled && tg.username ? `Live: @${tg.username}` : t.text}</span>
          </button>
        ))}
      </div>

      <div className="home-cols">
        <div className="glass panel">
          <div className="panel-head">
            <h3>System status</h3>
            <button className="btn ghost sm" onClick={onRefresh}>
              ↻ Refresh
            </button>
          </div>
          <div className="kv">
            <div>
              <span>Music &amp; video engine</span>
              <b className={cx(status ? (status.ytdlp ? 'ok-text' : 'bad-text') : 'muted')}>
                {status ? (status.ytdlp ? `yt-dlp ${status.ytdlp}` : 'Unavailable') : 'Checking…'}
              </b>
            </div>
            <div>
              <span>Audio converter</span>
              <b className={cx(status ? (status.ffmpeg ? 'ok-text' : 'bad-text') : 'muted')}>
                {status ? (status.ffmpeg ? `ffmpeg ${status.ffmpeg}` : 'Unavailable') : 'Checking…'}
              </b>
            </div>
            <div>
              <span>Cinema catalog</span>
              <b className={cx(status?.ok ? 'ok-text' : 'muted')}>
                {status?.ok ? 'Internet Archive connected' : status ? 'Offline' : 'Checking…'}
              </b>
            </div>
            <div>
              <span>Telegram bot</span>
              <b>
                {tg?.enabled && tg.username && !tg.error ? (
                  <span className="ok-text">Live — @{tg.username}</span>
                ) : (
                  <span className="muted">{tg?.enabled ? 'Token set — check webhook' : 'Not configured'}</span>
                )}{' '}
                <button className="link-btn" onClick={() => onGo('telegram')}>
                  {tg?.enabled && tg.username ? 'Open →' : 'Setup →'}
                </button>
              </b>
            </div>
            <div>
              <span>Active downloads</span>
              <b>
                {activeCount} running{' '}
                <button className="link-btn" onClick={() => onGo('downloads')}>
                  View →
                </button>
              </b>
            </div>
          </div>
        </div>

        <div className="glass panel">
          <div className="panel-head">
            <h3>Recent downloads</h3>
            {jobs.length > 0 ? (
              <button className="link-btn" onClick={() => onGo('downloads')}>
                View all →
              </button>
            ) : null}
          </div>
          {recent.length === 0 ? (
            <div className="empty">
              <span className="empty-icon">📭</span>
              Nothing downloaded yet — start with a song, video or movie.
            </div>
          ) : (
            <div className="recent-list">
              {recent.map((j) => (
                <button className="recent-item" key={j.id} onClick={() => onGo('downloads')}>
                  {j.thumbnail ? (
                    <img src={j.thumbnail} alt="" loading="lazy" />
                  ) : (
                    <span className="dl-art">{j.kind === 'video' ? '🎬' : '🎵'}</span>
                  )}
                  <span>
                    <b>{j.title}</b>
                    <small>
                      {[
                        j.artist,
                        j.format.toUpperCase(),
                        j.status === 'done'
                          ? formatBytes(j.size) || 'Ready'
                          : j.status === 'error'
                            ? 'Failed'
                            : `${Math.round(j.progress || 0)}%`,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Persistent bottom player
// ---------------------------------------------------------------------------
function PlayerBar({ job, meta, onClose }: { job: Job | null; meta: PlayerState; onClose: () => void }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [dur, setDur] = useState(0);
  const src = job && job.status === 'done' ? job.streamUrl : null;

  useEffect(() => {
    const a = audioRef.current;
    if (!a || !src) return;
    setTime(0);
    setDur(0);
    a.load();
    const p = a.play();
    if (p) void p.catch(() => setPlaying(false));
  }, [src, meta.nonce]);

  const toggle = () => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) void a.play().catch(() => undefined);
    else a.pause();
  };

  const failed = job?.status === 'error';
  const pct = Math.round(job?.progress || 0);

  return (
    <div className="player" role="region" aria-label="Now playing">
      <div className="player-art">
        {meta.thumbnail ? <img src={meta.thumbnail} alt="" /> : <span>{job?.kind === 'video' ? '🎬' : '🎵'}</span>}
      </div>
      <div className="player-info">
        <b>{job?.title || meta.title}</b>
        <span>
          {src
            ? [job?.artist || meta.subtitle, job?.format ? job.format.toUpperCase() : ''].filter(Boolean).join(' · ')
            : failed
              ? job?.error || 'Download failed'
              : `${job?.phase || 'Preparing preview'} · ${pct}%`}
        </span>
      </div>
      <div className="player-controls">
        {src ? (
          <>
            <button className="player-btn" onClick={toggle} aria-label={playing ? 'Pause' : 'Play'}>
              {playing ? '⏸' : '▶'}
            </button>
            <input
              className="player-range"
              type="range"
              min={0}
              max={dur || 0}
              step={0.1}
              value={Math.min(time, dur || time)}
              onChange={(e) => {
                const v = Number(e.target.value);
                setTime(v);
                if (audioRef.current) audioRef.current.currentTime = v;
              }}
              aria-label="Seek"
            />
            <span className="player-time">
              {clock(time)} / {clock(dur)}
            </span>
          </>
        ) : (
          <>
            {!failed ? <span className="spinner" /> : null}
            <span className="player-time">{failed ? 'Playback unavailable' : `Streaming preview… ${pct}%`}</span>
          </>
        )}
      </div>
      {job?.fileUrl ? (
        <a className="player-btn ghost" href={job.fileUrl} download aria-label="Download file" title="Download">
          ⬇
        </a>
      ) : null}
      <button className="player-btn ghost player-close" onClick={onClose} aria-label="Close player">
        ✕
      </button>
      <audio
        ref={audioRef}
        src={src ?? undefined}
        preload="metadata"
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d)) setDur(d);
        }}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d)) setDur(d);
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setTime(0);
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// App shell
// ---------------------------------------------------------------------------
export default function App() {
  const [section, setSection] = useState<Section>(() => parseHash());
  const [seed, setSeed] = useState<Seed>(EMPTY_SEED);
  const [status, setStatus] = useState<StatusResult | null>(null);
  const [tg, setTg] = useState<TelegramInfo | null>(null);
  const [tgBusy, setTgBusy] = useState(false);
  const [jobs, setJobs] = useState<Record<string, Job>>({});
  const [player, setPlayer] = useState<PlayerState | null>(null);
  const [movieId, setMovieId] = useState<string | null>(null);
  const [lyricsTrack, setLyricsTrack] = useState<Track | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastSeq = useRef(0);
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const playJobsRef = useRef<Record<string, string>>({});

  const notify = useCallback((text: string, tone: 'ok' | 'error' = 'ok') => {
    const id = ++toastSeq.current;
    setToasts((prev) => [...prev.slice(-2), { id, text, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4200);
  }, []);

  const navigate = useCallback((s: Section) => {
    setSeed(EMPTY_SEED);
    setSection(s);
    if (window.location.hash.slice(1) !== s) window.location.hash = s;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  const onGo = useCallback((s: Section, q?: string) => {
    setSeed(q !== undefined ? { section: s, q, nonce: Date.now() } : EMPTY_SEED);
    setSection(s);
    if (window.location.hash.slice(1) !== s) window.location.hash = s;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  useEffect(() => {
    const on = () => setSection(parseHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  const loadTelegram = useCallback(async () => {
    try {
      setTg(await api<TelegramInfo>('/api/telegram/info'));
    } catch (e) {
      setTg({ enabled: false, error: msg(e) });
    }
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await api<StatusResult>('/api/status'));
    } catch {
      setStatus({
        ok: false,
        ytdlp: null,
        ffmpeg: null,
        limits: { maxDurationSeconds: 0 },
        telegram: { enabled: false, secretProtected: false },
      });
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    void loadTelegram();
  }, [loadStatus, loadTelegram]);

  // Restore saved job ids
  useEffect(() => {
    let ids: unknown = [];
    try {
      ids = JSON.parse(localStorage.getItem(JOBS_KEY) || '[]');
    } catch {
      ids = [];
    }
    if (!Array.isArray(ids)) return;
    const clean = ids.filter((x): x is string => typeof x === 'string').slice(0, 30);
    if (!clean.length) return;
    Promise.all(
      clean.map((id) =>
        api<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}`)
          .then((r) => r.job)
          .catch(() => null),
      ),
    ).then((list) => {
      const fresh = list.filter((j): j is Job => Boolean(j));
      if (!fresh.length) return;
      setJobs((prev) => {
        const next = { ...prev };
        for (const j of fresh) if (!next[j.id]) next[j.id] = j;
        return next;
      });
    });
  }, []);

  // Poll active jobs
  useEffect(() => {
    const t = window.setInterval(() => {
      const ids = Object.values(jobsRef.current)
        .filter((j) => j.status === 'queued' || j.status === 'downloading')
        .map((j) => j.id);
      if (!ids.length) return;
      Promise.all(
        ids.map((id) =>
          api<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}`)
            .then((r) => r.job)
            .catch(() => null),
        ),
      ).then((list) => {
        const fresh = list.filter((j): j is Job => Boolean(j));
        if (!fresh.length) return;
        setJobs((prev) => {
          const next = { ...prev };
          for (const j of fresh) next[j.id] = j;
          return next;
        });
      });
    }, 1200);
    return () => window.clearInterval(t);
  }, []);

  // Persist job ids
  useEffect(() => {
    try {
      const ids = Object.values(jobs)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 40)
        .map((j) => j.id);
      localStorage.setItem(JOBS_KEY, JSON.stringify(ids));
    } catch {
      /* storage unavailable */
    }
  }, [jobs]);

  const upsertJob = useCallback((job: Job) => {
    setJobs((prev) => ({ ...prev, [job.id]: job }));
  }, []);

  const startDownload: DownloadTrackFn = useCallback(
    async (track, format, height) => {
      try {
        const body: Record<string, unknown> = {
          url: track.url,
          format,
          title: track.title,
          artist: track.artist,
          album: track.album,
          duration: track.duration,
          thumbnail: track.thumbnail,
          extractor: track.extractor,
        };
        if (height) body.height = height;
        const r = await api<{ job: Job }>('/api/download', { method: 'POST', body });
        upsertJob(r.job);
        notify(`⬇ ${format.toUpperCase()}${height ? ` ${height}p` : ''} started — ${track.title}`, 'ok');
        return r.job;
      } catch (e) {
        notify(msg(e), 'error');
        return null;
      }
    },
    [notify, upsertJob],
  );

  const downloadMovie = useCallback(
    async (detail: MovieDetail, file: string, audio: boolean) => {
      const r = await api<{ job: Job }>('/api/movies/download', {
        method: 'POST',
        body: { identifier: detail.identifier, file, audio },
      });
      upsertJob(r.job);
      notify(audio ? `🎵 Converting audio — ${detail.title}` : `⬇ Downloading — ${detail.title}`, 'ok');
    },
    [notify, upsertJob],
  );

  const playTrack = useCallback(
    async (track: Track) => {
      const key = track.url || track.id;
      const existingId = playJobsRef.current[key];
      const existing = existingId ? jobsRef.current[existingId] : null;
      if (existing && existing.status !== 'error') {
        setPlayer({
          jobId: existing.id,
          title: track.title,
          subtitle: track.artist || 'Unknown artist',
          thumbnail: track.thumbnail,
          autoplay: true,
          nonce: Date.now(),
        });
        return;
      }
      const job = await startDownload(track, 'm4a');
      if (!job) return;
      playJobsRef.current[key] = job.id;
      setPlayer({
        jobId: job.id,
        title: track.title,
        subtitle: track.artist || 'Unknown artist',
        thumbnail: track.thumbnail,
        autoplay: true,
        nonce: Date.now(),
      });
    },
    [startDownload],
  );

  const playJob = useCallback((job: Job) => {
    setPlayer({
      jobId: job.id,
      title: job.title,
      subtitle: job.artist || job.format.toUpperCase(),
      thumbnail: job.thumbnail,
      autoplay: true,
      nonce: Date.now(),
    });
  }, []);

  const cancelById = useCallback(
    async (id: string) => {
      try {
        await api(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
        const r = await api<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}`).catch(() => null);
        if (r) upsertJob(r.job);
        notify('Download cancelled', 'ok');
      } catch (e) {
        notify(msg(e), 'error');
      }
    },
    [notify, upsertJob],
  );

  const removeJob = useCallback((id: string) => {
    setJobs((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setPlayer((p) => (p && p.jobId === id ? null : p));
  }, []);

  const clearDone = useCallback(() => {
    setJobs((prev) => {
      const next: Record<string, Job> = {};
      for (const [id, j] of Object.entries(prev)) {
        if (j.status === 'queued' || j.status === 'downloading') next[id] = j;
      }
      return next;
    });
    setPlayer((p) => (p && jobsRef.current[p.jobId] && jobsRef.current[p.jobId].status !== 'downloading' && jobsRef.current[p.jobId].status !== 'queued' ? null : p));
  }, []);

  const copy: CopyFn = useCallback(
    (text: string, label: string) => {
      if (!text) return;
      try {
        void navigator.clipboard
          .writeText(text)
          .then(() => notify(`${label} copied ⧉`, 'ok'))
          .catch(() => notify('Copy failed — select and copy manually', 'error'));
      } catch {
        notify('Copy failed — select and copy manually', 'error');
      }
    },
    [notify],
  );

  const setupWebhook = useCallback(
    async (publicUrl: string) => {
      setTgBusy(true);
      try {
        await api('/api/telegram/setup', { method: 'POST', body: { publicUrl } });
        notify('Telegram webhook registered — bot is live ✈️', 'ok');
      } catch (e) {
        notify(msg(e), 'error');
      } finally {
        setTgBusy(false);
        await loadTelegram();
      }
    },
    [loadTelegram, notify],
  );

  const sortedJobs = useMemo(
    () => Object.values(jobs).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
    [jobs],
  );
  const activeCount = useMemo(
    () => sortedJobs.filter((j) => j.status === 'queued' || j.status === 'downloading').length,
    [sortedJobs],
  );

  const seedFor = (s: Section) => (seed.section === s ? seed : EMPTY_SEED);
  const tgName = tg && tg.enabled && !tg.error ? tg.username ?? null : null;
  const tgLive = Boolean(tgName);
  const playerJob = player ? jobs[player.jobId] ?? null : null;
  const sectionMeta = SECTIONS.find((s) => s.id === section);

  return (
    <div className="app" data-theme={section}>
      <div className="aura-bg" aria-hidden="true">
        <div className="blob blob-a" />
        <div className="blob blob-b" />
        <div className="blob blob-c" />
      </div>
      <div className="grid-overlay" aria-hidden="true" />

      <aside className="sidebar">
        <div className="logo">
          <span className="logo-mark">✦</span>
          <span>
            <b>Aura</b>
            <small>Media Hub</small>
          </span>
        </div>
        <nav className="nav" aria-label="Main navigation">
          {NAV_GROUPS.map((group) => (
            <div key={group} className="nav-group">
              <div className="nav-group-label">{group}</div>
              {SECTIONS.filter((s) => s.group === group).map((s) => (
                <button
                  key={s.id}
                  className={cx('nav-item', section === s.id && 'active')}
                  onClick={() => navigate(s.id)}
                  aria-current={section === s.id ? 'page' : undefined}
                >
                  <span className="nav-icon">{s.icon}</span>
                  <span>{s.label}</span>
                  {s.id === 'downloads' && activeCount > 0 ? <span className="nav-badge">{activeCount}</span> : null}
                  {s.id === 'telegram' && tgLive ? <span className="nav-badge live">live</span> : null}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="side-foot">
          <div className="dot-line">
            <span className={cx('dot', status?.ok && 'on')} /> {status ? (status.ok ? 'Engine online' : 'Engine offline') : 'Connecting…'}
          </div>
          <div className="dot-line">
            <span className={cx('dot', tgLive && 'on')} /> {tgName ? `Bot live · @${tgName}` : 'Telegram bot not configured'}
          </div>
        </div>
      </aside>

      <div className="main-wrap">
        <header className="topbar">
          <div className="mobile-brand">
            <span className="logo-mark">✦</span> Aura Hub
          </div>
          <nav className="mobile-nav" aria-label="Quick navigation">
            {SECTIONS.map((s) => (
              <button
                key={s.id}
                className={cx('mobile-chip', section === s.id && 'active')}
                onClick={() => navigate(s.id)}
              >
                {s.icon} {s.label}
                {s.id === 'downloads' && activeCount > 0 ? <span className="mobile-badge">{activeCount}</span> : null}
              </button>
            ))}
          </nav>
          <div className="topbar-spacer" />
          <div className="top-status">
            <span className="pill">
              <span className={cx('dot', status?.ok && 'on')} /> {status?.ok ? 'Engine online' : 'Checking…'}
            </span>
            <button className="pill pill-btn" onClick={() => navigate('telegram')}>
              {tgName ? `✈️ @${tgName} · live` : '✈️ Telegram bot'}
            </button>
            <span className="pill current-pill">{sectionMeta?.icon} {sectionMeta?.label}</span>
          </div>
        </header>

        <main className="main" key={section}>
          {section === 'home' && (
            <Home
              status={status}
              tg={tg}
              jobs={sortedJobs}
              activeCount={activeCount}
              onGo={onGo}
              onRefresh={() => {
                void loadStatus();
                void loadTelegram();
              }}
            />
          )}
          {section === 'music' && (
            <MusicSection
              seed={seedFor('music')}
              onPlay={(t) => void playTrack(t)}
              onDownload={startDownload}
              onLyrics={(t) => setLyricsTrack(t)}
              onGo={onGo}
              nowPlayingTitle={player?.title ?? null}
            />
          )}
          {section === 'videos' && (
            <VideosSection seed={seedFor('videos')} onDownload={startDownload} onGo={onGo} />
          )}
          {(section === 'movies' || section === 'series' || section === 'anime') && (
            <Catalog kind={section} seed={seedFor(section)} onOpen={(id) => setMovieId(id)} />
          )}
          {section === 'lyrics' && <LyricsSection seed={seedFor('lyrics')} />}
          {section === 'downloads' && (
            <DownloadsSection
              jobs={sortedJobs}
              onCancel={cancelById}
              onRemove={removeJob}
              onClearDone={clearDone}
              onPlayJob={playJob}
              onGo={onGo}
            />
          )}
          {section === 'telegram' && (
            <TelegramPanel
              info={tg}
              busy={tgBusy}
              onRefresh={loadTelegram}
              onSetup={setupWebhook}
              onCopy={copy}
            />
          )}
          {section === 'help' && <HelpSection onGo={onGo} />}
        </main>
      </div>

      {player && playerJob ? <PlayerBar job={playerJob} meta={player} onClose={() => setPlayer(null)} /> : null}
      {player && !playerJob ? (
        <PlayerBar job={null} meta={player} onClose={() => setPlayer(null)} />
      ) : null}

      {movieId ? (
        <MovieModal
          identifier={movieId}
          onClose={() => setMovieId(null)}
          onDownload={downloadMovie}
          onGoDownloads={() => {
            setMovieId(null);
            navigate('downloads');
          }}
        />
      ) : null}

      {lyricsTrack ? (
        <LyricsModal track={lyricsTrack} onClose={() => setLyricsTrack(null)} onCopy={copy} />
      ) : null}

      <div className="toast-wrap" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={cx('toast', t.tone)}>
            <span>{t.tone === 'ok' ? '✅' : '⚠️'}</span>
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
