import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type Job, type LyricsResult, type ResolveResult, type StatusResult, type Track } from './api';

// ---------------------------------------------------------------------------
// Types & helpers
// ---------------------------------------------------------------------------
interface LyricsState {
  loading: boolean;
  data: LyricsResult | null;
  error?: string | null;
}

type Msg =
  | { id: number; role: 'user'; text: string }
  | { id: number; role: 'bot'; type: 'text'; text: string; tone?: 'error' | 'info' }
  | { id: number; role: 'bot'; type: 'tracks'; tracks: Track[]; note?: string }
  | {
      id: number;
      role: 'bot';
      type: 'job';
      track: Track;
      format: string;
      job: Job | null;
      lyrics: LyricsState | null;
      error?: string | null;
    }
  | { id: number; role: 'bot'; type: 'lyrics'; track: Track; lyrics: LyricsState };

interface SyncedLine {
  time: number;
  text: string;
}

const SUGGESTIONS = ['Blinding Lights', 'Me at the zoo', 'bohemian rhapsody', 'lofi hip hop radio', 'https://www.deezer.com/track/3135556'];

function parseLrc(lrc: string): SyncedLine[] {
  const lines: SyncedLine[] = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!stamps.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, '').trim();
    if (!text) continue;
    for (const m of stamps) {
      const minutes = Number(m[1]);
      const seconds = Number(m[2]);
      const frac = m[3] ? Number(m[3].padEnd(2, '0').slice(0, 2)) / 100 : 0;
      lines.push({ time: minutes * 60 + seconds + frac, text });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

function formatDuration(sec: number | null | undefined): string {
  if (!Number.isFinite(Number(sec)) || Number(sec) <= 0) return '';
  const total = Math.round(Number(sec));
  const m = Math.floor(total / 60);
  return `${m}:${String(total % 60).padStart(2, '0')}`;
}

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Audio + synced lyrics
// ---------------------------------------------------------------------------
function SyncedLyrics({ synced, audioRef }: { synced: string; audioRef: React.RefObject<HTMLAudioElement | null> }) {
  const lines = useMemo(() => parseLrc(synced), [synced]);
  const [active, setActive] = useState(-1);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !lines.length) return;
    const update = () => {
      const t = audio.currentTime;
      let idx = -1;
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].time <= t + 0.15) idx = i;
        else break;
      }
      setActive(idx);
    };
    audio.addEventListener('timeupdate', update);
    audio.addEventListener('seeked', update);
    update();
    return () => {
      audio.removeEventListener('timeupdate', update);
      audio.removeEventListener('seeked', update);
    };
  }, [audioRef, lines]);

  useEffect(() => {
    if (active < 0) return;
    const container = listRef.current;
    const el = container?.querySelector<HTMLElement>(`[data-line="${active}"]`);
    if (container && el) {
      const top = el.offsetTop - container.clientHeight / 2 + el.clientHeight / 2;
      container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    }
  }, [active]);

  const seek = (time: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.currentTime = time;
    void audio.play().catch(() => {});
  };

  return (
    <div className="lyrics-box" ref={listRef}>
      {lines.map((line, i) => (
        <button
          key={`${line.time}-${i}`}
          type="button"
          data-line={i}
          className={`lyric-line ${i === active ? 'active' : ''} ${i < active ? 'past' : ''}`}
          onClick={() => seek(line.time)}
        >
          {line.text}
        </button>
      ))}
    </div>
  );
}

function LyricsPanel({
  lyrics,
  audioRef,
}: {
  lyrics: LyricsState | null;
  audioRef?: React.RefObject<HTMLAudioElement | null>;
}) {
  if (!lyrics) return null;
  if (lyrics.loading) return <div className="lyrics-status">Fetching lyrics…</div>;
  if (lyrics.error) return <div className="lyrics-status error">Lyrics unavailable: {lyrics.error}</div>;
  const data = lyrics.data;
  if (!data) return null;
  if (!data.found) return <div className="lyrics-status">{data.reason || 'No lyrics found for this track.'}</div>;
  if (data.instrumental && !data.syncedLyrics && !data.plainLyrics) {
    return <div className="lyrics-status">🎼 Instrumental track — no lyrics.</div>;
  }
  return (
    <div className="lyrics-panel">
      <div className="lyrics-head">
        <span className="lyrics-badge">📝 {data.syncedLyrics ? 'Synced lyrics' : 'Lyrics'}</span>
        <span className="lyrics-source">{data.source}</span>
      </div>
      {data.syncedLyrics && audioRef ? (
        <SyncedLyrics synced={data.syncedLyrics} audioRef={audioRef} />
      ) : (
        <pre className="lyrics-plain">{data.plainLyrics || data.syncedLyrics}</pre>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Track card
// ---------------------------------------------------------------------------
function TrackCard({
  track,
  index,
  disabled,
  onDownload,
  onLyrics,
}: {
  track: Track;
  index: number;
  disabled: boolean;
  onDownload: (track: Track, format: string, height?: number) => void;
  onLyrics: (track: Track) => void;
}) {
  const [height, setHeight] = useState(720);
  const dur = formatDuration(track.duration);
  return (
    <div className="track-card" data-testid="track-card">
      <div className="track-thumb">
        {track.thumbnail ? (
          <img src={track.thumbnail} alt="" loading="lazy" />
        ) : (
          <span className="track-thumb-fallback">🎵</span>
        )}
        <span className="track-index">{index + 1}</span>
      </div>
      <div className="track-body">
        <div className="track-title" title={track.title}>
          {track.title}
        </div>
        <div className="track-meta">
          {track.artist || 'Unknown artist'}
          {dur ? ` · ${dur}` : ''}
        </div>
        <div className="track-actions">
          <button type="button" className="btn primary" disabled={disabled} onClick={() => onDownload(track, 'mp3')}>
            🎵 MP3
          </button>
          <button type="button" className="btn" disabled={disabled} onClick={() => onDownload(track, 'm4a')}>
            🎧 M4A
          </button>
          <button type="button" className="btn" disabled={disabled} onClick={() => onDownload(track, 'mp4', height)}>
            🎬 MP4
          </button>
          <select
            className="quality-select"
            value={height}
            onChange={(e) => setHeight(Number(e.target.value))}
            aria-label="Video quality"
          >
            <option value={360}>360p</option>
            <option value={720}>720p</option>
            <option value={1080}>1080p</option>
          </select>
          <button type="button" className="btn ghost" disabled={disabled} onClick={() => onLyrics(track)}>
            📝 Lyrics
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Job message (progress + player + lyrics)
// ---------------------------------------------------------------------------
function JobMessage({ msg, onLyrics }: { msg: Extract<Msg, { type: 'job' }>; onLyrics: (track: Track) => void }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const { job, track, format, lyrics, error } = msg;

  if (error) {
    return <div className="bot-bubble error">⚠️ {error}</div>;
  }
  if (!job) {
    return (
      <div className="job-card">
        <div className="job-head">
          <span className="job-title">⏳ Starting {format.toUpperCase()} job…</span>
        </div>
        <div className="progress-track">
          <div className="progress-fill indeterminate" />
        </div>
      </div>
    );
  }

  const isActive = job.status === 'queued' || job.status === 'downloading';
  const label = isActive ? `${job.phase || 'Working'} · ${job.progress}%` : job.status === 'done' ? '✅ Ready' : '⚠️ Failed';

  return (
    <div className="job-card" data-testid="job-card">
      <div className="job-head">
        <img className="job-thumb" src={job.thumbnail || track.thumbnail || ''} alt="" />
        <div className="job-info">
          <div className="job-title">{job.title}</div>
          <div className="job-sub">
            {job.artist || 'Unknown artist'} · {job.format.toUpperCase()}
            {job.size ? ` · ${formatBytes(job.size)}` : ''}
          </div>
          <div className={`job-status ${job.status}`}>{label}</div>
        </div>
      </div>

      {isActive && (
        <div className="progress-track" role="progressbar" aria-valuenow={job.progress} aria-valuemin={0} aria-valuemax={100}>
          <div className="progress-fill" style={{ width: `${Math.max(4, job.progress)}%` }} />
        </div>
      )}

      {job.status === 'error' && <div className="job-error">⚠️ {job.error || 'Download failed.'}</div>}

      {job.status === 'done' && job.fileUrl && (
        <div className="job-result">
          {job.kind === 'audio' ? (
            <audio ref={audioRef} className="player" controls preload="metadata" src={job.streamUrl || job.fileUrl} />
          ) : (
            <video className="player video" controls preload="metadata" src={job.streamUrl || job.fileUrl} />
          )}
          <div className="job-result-actions">
            <a className="btn download" href={job.fileUrl} download>
              ⬇️ Download {job.ext.toUpperCase()}
            </a>
            {job.kind === 'audio' && (
              <button type="button" className="btn ghost" onClick={() => onLyrics(track)}>
                📝 Lyrics
              </button>
            )}
          </div>
          {job.kind === 'audio' && lyrics && <LyricsPanel lyrics={lyrics} audioRef={audioRef} />}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
let idCounter = 1;
const nextId = () => idCounter++;

export default function App() {
  const [messages, setMessages] = useState<Msg[]>([
    {
      id: 0,
      role: 'bot',
      type: 'text',
      text:
        '🎧 Hi! I am your media bot. Type a song name or paste a link (YouTube, SoundCloud, Deezer, Spotify…) and I will fetch MP3, M4A, MP4 or lyrics for you.',
    },
  ]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusResult | null>(null);
  const [telegram, setTelegram] = useState<{ enabled: boolean; username?: string; webhookUrl?: string | null } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    api<StatusResult>('/api/status')
      .then(setStatus)
      .catch(() => setStatus(null));
    api<{ enabled: boolean; username?: string; webhookUrl?: string | null }>('/api/telegram/info')
      .then(setTelegram)
      .catch(() => setTelegram({ enabled: false }));
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [messages]);

  const push = useCallback((msg: Msg) => {
    if (!mountedRef.current) return;
    setMessages((prev) => [...prev, msg]);
  }, []);

  const update = useCallback((id: number, patch: (m: Msg) => Msg) => {
    if (!mountedRef.current) return;
    setMessages((prev) => prev.map((m) => (m.id === id ? patch(m) : m)));
  }, []);

  const handleSubmit = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || busy) return;
      push({ id: nextId(), role: 'user', text });
      setInput('');
      setBusy(true);
      try {
        const res = await api<ResolveResult>('/api/resolve', { method: 'POST', body: { input: text } });
        if (!res.tracks.length) {
          push({ id: nextId(), role: 'bot', type: 'text', text: '🔎 No results found. Try another spelling or paste a direct link.' });
        } else {
          push({ id: nextId(), role: 'bot', type: 'tracks', tracks: res.tracks.slice(0, 8), note: res.note });
        }
      } catch (err) {
        push({ id: nextId(), role: 'bot', type: 'text', tone: 'error', text: `⚠️ ${(err as Error).message}` });
      } finally {
        setBusy(false);
      }
    },
    [busy, push],
  );

  const loadLyrics = useCallback(async (track: Track): Promise<LyricsResult | null> => {
    try {
      return await api<LyricsResult>('/api/lyrics', {
        method: 'POST',
        body: {
          title: track.lyricsQuery?.title || track.title,
          artist: track.lyricsQuery?.artist || track.artist,
          duration: track.duration,
        },
      });
    } catch {
      return null;
    }
  }, []);

  const handleLyrics = useCallback(
    async (track: Track) => {
      const id = nextId();
      push({ id, role: 'bot', type: 'lyrics', track, lyrics: { loading: true, data: null } });
      const data = await loadLyrics(track);
      update(id, (m) =>
        m.role === 'bot' && m.type === 'lyrics'
          ? { ...m, lyrics: { loading: false, data: data ?? { found: false, reason: 'Lyrics service unreachable.' } } }
          : m,
      );
    },
    [loadLyrics, push, update],
  );

  const handleDownload = useCallback(
    async (track: Track, format: string, height?: number) => {
      const id = nextId();
      push({ id, role: 'bot', type: 'job', track, format, job: null, lyrics: null });
      let job: Job;
      try {
        const created = await api<{ job: Job }>('/api/download', {
          method: 'POST',
          body: {
            url: track.url,
            format,
            title: track.lyricsQuery?.title || track.title,
            artist: track.artist,
            duration: track.duration,
            thumbnail: track.thumbnail,
            height,
          },
        });
        job = created.job;
      } catch (err) {
        update(id, (m) => (m.role === 'bot' && m.type === 'job' ? { ...m, error: (err as Error).message } : m));
        return;
      }
      update(id, (m) => (m.role === 'bot' && m.type === 'job' ? { ...m, job } : m));

      const deadline = Date.now() + 5 * 60 * 1000;
      let finished: Job | null = null;
      while (Date.now() < deadline && mountedRef.current) {
        await sleep(900);
        try {
          const latest = await api<{ job: Job }>(`/api/jobs/${job.id}`);
          finished = latest.job;
        } catch (err) {
          update(id, (m) => (m.role === 'bot' && m.type === 'job' ? { ...m, error: (err as Error).message } : m));
          return;
        }
        update(id, (m) => (m.role === 'bot' && m.type === 'job' ? { ...m, job: finished } : m));
        if (finished.status === 'done' || finished.status === 'error') break;
      }
      if (!finished) return;
      if (finished.status !== 'done') return;

      if (finished.kind === 'audio') {
        update(id, (m) =>
          m.role === 'bot' && m.type === 'job' ? { ...m, lyrics: { loading: true, data: null } } : m,
        );
        const lyricsData = await loadLyrics(track);
        update(id, (m) =>
          m.role === 'bot' && m.type === 'job'
            ? {
                ...m,
                lyrics: lyricsData
                  ? { loading: false, data: lyricsData }
                  : { loading: false, data: null, error: 'Lyrics service unreachable.' },
              }
            : m,
        );
      }
    },
    [loadLyrics, push, update],
  );

  const botCount = messages.filter((m) => m.role === 'bot').length;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot">🎧</span>
          <div>
            <h1>Media Bot</h1>
            <p>music · video · lyrics</p>
          </div>
        </div>
        <div className="chips">
          <span className={`chip ${status?.ytdlp ? 'ok' : 'warn'}`} title="yt-dlp extractor">
            yt-dlp {status?.ytdlp || 'unavailable'}
          </span>
          <span className={`chip ${status?.ffmpeg ? 'ok' : 'warn'}`} title="ffmpeg converter">
            ffmpeg {status?.ffmpeg ? 'ready' : 'missing'}
          </span>
          <span className={`chip ${telegram?.enabled ? 'ok' : ''}`} title="Telegram webhook bot">
            {telegram?.enabled ? `Telegram @${telegram.username || 'bot'}` : 'Telegram optional'}
          </span>
        </div>
      </header>

      <main className="chat" ref={scrollRef}>
        <div className="chat-inner">
          {messages.map((msg) => {
            if (msg.role === 'user') {
              return (
                <div className="row user" key={msg.id}>
                  <div className="user-bubble">{msg.text}</div>
                </div>
              );
            }
            if (msg.type === 'text') {
              return (
                <div className="row bot" key={msg.id}>
                  <div className={`bot-bubble ${msg.tone === 'error' ? 'error' : ''}`}>{msg.text}</div>
                </div>
              );
            }
            if (msg.type === 'tracks') {
              return (
                <div className="row bot" key={msg.id}>
                  <div className="bot-panel">
                    {msg.note && <div className="note">{msg.note}</div>}
                    <div className="tracks">
                      {msg.tracks.map((track, i) => (
                        <TrackCard
                          key={`${track.id}-${i}`}
                          track={track}
                          index={i}
                          disabled={!track.url}
                          onDownload={handleDownload}
                          onLyrics={handleLyrics}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              );
            }
            if (msg.type === 'job') {
              return (
                <div className="row bot" key={msg.id}>
                  <JobMessage msg={msg} onLyrics={handleLyrics} />
                </div>
              );
            }
            return (
              <div className="row bot" key={msg.id}>
                <div className="bot-panel lyrics-panel-wrap">
                  <div className="lyrics-track-title">
                    📝 {msg.lyrics.data?.title || msg.track.lyricsQuery?.title || msg.track.title}
                    {(msg.lyrics.data?.artist || msg.track.artist) ? ` — ${msg.lyrics.data?.artist || msg.track.artist}` : ''}
                  </div>
                  <LyricsPanel lyrics={msg.lyrics} />
                </div>
              </div>
            );
          })}
          {busy && (
            <div className="row bot">
              <div className="bot-bubble typing">
                <span />
                <span />
                <span />
              </div>
            </div>
          )}
        </div>
      </main>

      <footer className="composer">
        {botCount <= 1 && (
          <div className="suggestions">
            {SUGGESTIONS.map((s) => (
              <button key={s} type="button" className="suggestion" onClick={() => handleSubmit(s)}>
                {s.length > 34 ? `${s.slice(0, 33)}…` : s}
              </button>
            ))}
          </div>
        )}
        <form
          className="composer-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit(input);
          }}
        >
          <input
            className="composer-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Paste a YouTube / SoundCloud / Deezer / Spotify link or type a song name…"
            aria-label="Song name or link"
            autoFocus
          />
          <button type="submit" className="btn send" disabled={busy || !input.trim()}>
            Send
          </button>
        </form>
        <div className="composer-hint">
          Downloads are kept for 30 minutes. Telegram: set <code>TELEGRAM_BOT_TOKEN</code> to enable the bot webhook.
        </div>
      </footer>
    </div>
  );
}
