import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { fetchLyrics } from './lyrics.js';
import { createJob, getJob, publicJob } from './jobs.js';
import { resolveInput } from './ytdlp.js';
import { searchMovies } from './movies.js';

const TG_MAX_UPLOAD = 49 * 1024 * 1024;
const TRACK_CACHE_TTL = 60 * 60 * 1000;
const TELEGRAM_MSG_LIMIT = 3900;

const trackCache = new Map();
let webAppUrl = String(process.env.PUBLIC_URL || '').replace(/\/+$/, '');

export function telegramEnabled() {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN);
}

export function telegramWebhookSecret() {
  return process.env.TELEGRAM_WEBHOOK_SECRET || '';
}

function apiUrl(method) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  return `https://api.telegram.org/bot${token}/${method}`;
}

async function callTelegram(method, payload, { form = false, timeoutMs = 30000 } = {}) {
  const init = { method: 'POST', signal: AbortSignal.timeout(timeoutMs) };
  if (form) {
    init.body = payload;
  } else {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(payload);
  }
  const res = await fetch(apiUrl(method), init);
  const data = await res.json().catch(() => null);
  if (!data?.ok) {
    throw Object.assign(new Error(data?.description || `Telegram ${method} failed (${res.status})`), {
      description: data?.description || '',
    });
  }
  return data.result;
}

function trimLrc(text = '') {
  let out = String(text);
  while (out.length > TELEGRAM_MSG_LIMIT) out = out.slice(0, TELEGRAM_MSG_LIMIT);
  return out;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatDuration(sec) {
  if (!Number.isFinite(Number(sec)) || sec <= 0) return '';
  const s = Math.round(Number(sec));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

function cacheTrack(track) {
  const now = Date.now();
  for (const [key, entry] of trackCache) {
    if (now - entry.at > TRACK_CACHE_TTL) trackCache.delete(key);
  }
  const key = randomUUID().replace(/-/g, '').slice(0, 10);
  trackCache.set(key, { track, at: now });
  if (trackCache.size > 500) {
    const oldest = [...trackCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) trackCache.delete(oldest[0]);
  }
  return key;
}

function keyboardForTracks(tracks) {
  const rows = tracks.slice(0, 6).map((track) => {
    const key = cacheTrack(track);
    const label = `${track.title}`.length > 28 ? `${track.title.slice(0, 27)}…` : track.title;
    return [
      { text: `🎵 MP3 · ${label}`, callback_data: `a:${key}` },
      { text: '🎬 MP4', callback_data: `v:${key}` },
      { text: '📝', callback_data: `l:${key}` },
    ];
  });
  return { inline_keyboard: rows };
}

const HELP_TEXT = [
  '🎧 <b>Media Bot — all-in-one downloader</b>',
  '',
  'Send me a song name or paste a link (YouTube, SoundCloud, Deezer, Spotify, …).',
  'I will reply with results and buttons:',
  '• 🎵 <b>MP3</b> — audio converted with ffmpeg',
  '• 🎬 <b>MP4</b> — merged video',
  '• 📝 <b>Lyrics</b> — synced or plain lyrics from LRCLIB / lyrics.ovh',
  '',
  'Commands:',
  '• /movies &lt;title&gt; — search movies on Internet Archive',
  '• /series &lt;title&gt; — search classic TV series',
  '• /anime &lt;title&gt; — search anime titles',
  '• /app — open the full web app (Spotify-style music, YouTube-style video, Netflix-style movies)',
  '',
  'Telegram uploads are limited to 49 MB, so long videos may be skipped.',
].join('\n');

function webKeyboard() {
  if (!webAppUrl) return undefined;
  return { inline_keyboard: [[{ text: '🌐 Open Media Hub web app', url: webAppUrl }]] };
}

async function sendCatalog(chatId, kind, query) {
  const label = kind === 'series' ? 'TV series' : kind === 'anime' ? 'anime' : 'movies';
  if (!query) {
    await callTelegram('sendMessage', { chat_id: chatId, text: `Usage: /${kind} <title> — e.g. /${kind} dracula`, reply_markup: webKeyboard() });
    return;
  }
  const kindKey = kind === 'series' ? 'series' : kind === 'anime' ? 'anime' : 'movie';
  let result;
  try {
    result = await searchMovies(query, { kind: kindKey, limit: 6 });
  } catch (err) {
    await callTelegram('sendMessage', { chat_id: chatId, text: `⚠️ ${err.message || 'Catalog search failed.'}` });
    return;
  }
  if (!result.items.length) {
    await callTelegram('sendMessage', { chat_id: chatId, text: `No ${label} found for “${query}”. Try another search.`, reply_markup: webKeyboard() });
    return;
  }
  const lines = result.items.map((it, i) => {
    const meta = [it.year, it.creator].filter(Boolean).join(' · ');
    return `${i + 1}. <a href="${it.pageUrl}"><b>${escapeHtml(it.title)}</b></a>${meta ? `\n   <i>${escapeHtml(meta)}</i>` : ''}`;
  });
  await callTelegram('sendMessage', {
    chat_id: chatId,
    text: trimLrc(`🎬 <b>${label} results for “${escapeHtml(query)}”</b>\n\n${lines.join('\n')}\n\nOpen the web app to stream-preview and download in top quality:`),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: webKeyboard(),
  });
}

async function handleTextMessage(message) {
  const chatId = message.chat.id;
  const text = String(message.text || '').trim();
  if (!text) return;
  if (text === '/start' || text === '/help') {
    await callTelegram('sendMessage', { chat_id: chatId, text: HELP_TEXT, parse_mode: 'HTML', reply_markup: webKeyboard() });
    return;
  }
  if (text === '/app' || text === '/web') {
    const msg = webAppUrl ? `🌐 Open the full web app: ${webAppUrl}` : 'Open the web app link from the app dashboard.';
    await callTelegram('sendMessage', { chat_id: chatId, text: msg, reply_markup: webKeyboard() });
    return;
  }
  if (/^\/(movies|series|anime)(?:\s|@|$)/i.test(text)) {
    const [, cmd] = text.match(/^\/(movies|series|anime)/i);
    const query = text.replace(/^\/(movies|series|anime)(?:@\S+)?\s*/i, '').trim();
    await sendCatalog(chatId, cmd.toLowerCase() === 'movies' ? 'movie' : cmd.toLowerCase(), query);
    return;
  }
  if (text.startsWith('/')) {
    await callTelegram('sendMessage', { chat_id: chatId, text: 'Send a song name or a link — try /help for details.', reply_markup: webKeyboard() });
    return;
  }

  let result;
  try {
    result = await resolveInput(text, { limit: 6 });
  } catch (err) {
    await callTelegram('sendMessage', { chat_id: chatId, text: `⚠️ ${err.message || 'Could not resolve that input.'}` });
    return;
  }
  const tracks = result.tracks.filter((t) => t.url).slice(0, 6);
  if (!tracks.length) {
    await callTelegram('sendMessage', { chat_id: chatId, text: 'No results found. Try a different spelling or another link.' });
    return;
  }

  const lines = tracks.map((t, i) => {
    const dur = formatDuration(t.duration);
    return `${i + 1}. <b>${escapeHtml(t.title)}</b>${t.artist ? ` — ${escapeHtml(t.artist)}` : ''}${dur ? ` (${dur})` : ''}`;
  });
  const intro = result.notes || result.note;
  const body = `${intro ? `${escapeHtml(intro)}\n\n` : ''}Pick a track and a format:`;
  const listText = `${body}\n\n${lines.join('\n')}`;
  await callTelegram('sendMessage', {
    chat_id: chatId,
    text: trimLrc(listText),
    parse_mode: 'HTML',
    reply_markup: keyboardForTracks(tracks),
  });
  // Send the cover of the top result when available for a nicer preview.
  if (tracks[0].thumbnail) {
    await callTelegram('sendPhoto', { chat_id: chatId, photo: tracks[0].thumbnail }).catch(() => {});
  }
}

async function waitForJob(jobId, { timeoutMs = 8 * 60 * 1000 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const job = getJob(jobId);
    if (!job) return null;
    if (job.status === 'done' || job.status === 'error') return publicJob(job);
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}

async function sendJobToChat(chatId, track, format) {
  const notice = await callTelegram('sendMessage', {
    chat_id: chatId,
    text: `⏳ Preparing ${format.toUpperCase()} · ${escapeHtml(track.title)}`,
    parse_mode: 'HTML',
  });
  let job;
  try {
    job = createJob({
      url: track.url,
      format,
      title: track.lyricsQuery?.title || track.title,
      artist: track.artist,
      duration: track.duration,
      thumbnail: track.thumbnail,
      height: 720,
      maxFilesizeBytes: TG_MAX_UPLOAD,
    });
  } catch (err) {
    await callTelegram('sendMessage', { chat_id: chatId, text: `⚠️ ${err.message}` });
    return;
  }
  const done = await waitForJob(job.id);
  const cleanupNotice = () =>
    callTelegram('deleteMessage', { chat_id: chatId, message_id: notice.message_id }).catch(() => {});

  if (!done || done.status !== 'done' || !done.fileUrl) {
    await cleanupNotice();
    const reason = done?.error || 'Download took too long or failed.';
    const hint = /file is larger|too large/i.test(reason) ? ' (over the 49 MB Telegram upload limit)' : '';
    await callTelegram('sendMessage', { chat_id: chatId, text: `⚠️ ${reason}${hint}` });
    return;
  }

  const full = getJob(job.id);
  const buffer = fs.readFileSync(full.filePath);
  const blob = new Blob([buffer], { type: done.mime || 'application/octet-stream' });

  try {
    if (format === 'mp4') {
      const form = new FormData();
      form.set('chat_id', String(chatId));
      form.set('video', blob, `${done.title || 'video'}.mp4`);
      form.set('caption', `🎬 ${done.title}${done.artist ? ` — ${done.artist}` : ''}`.slice(0, 1000));
      form.set('supports_streaming', 'true');
      await callTelegram('sendVideo', form, { form: true, timeoutMs: 180000 });
    } else {
      const form = new FormData();
      form.set('chat_id', String(chatId));
      form.set('audio', blob, `${done.title || 'audio'}.${done.ext}`);
      form.set('title', done.title || 'audio');
      if (done.artist) form.set('performer', done.artist);
      form.set('caption', `🎵 ${done.title}${done.artist ? ` — ${done.artist}` : ''}`.slice(0, 1000));
      await callTelegram('sendAudio', form, { form: true, timeoutMs: 180000 });
    }
  } catch (err) {
    if (/too big|too large/i.test(err.description || err.message)) {
      await callTelegram('sendMessage', { chat_id: chatId, text: '⚠️ File exceeds the 49 MB Telegram bot upload limit.' });
    } else {
      await callTelegram('sendMessage', { chat_id: chatId, text: `⚠️ Upload failed: ${err.description || err.message}` });
    }
  } finally {
    await cleanupNotice();
  }
}

async function sendLyricsToChat(chatId, track) {
  await callTelegram('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  const lyrics = await fetchLyrics({
    title: track.lyricsQuery?.title || track.title,
    artist: track.lyricsQuery?.artist || track.artist,
    duration: track.duration,
  });
  if (!lyrics.found) {
    await callTelegram('sendMessage', { chat_id: chatId, text: `📝 No lyrics found for “${track.title}”.` });
    return;
  }
  const header = `📝 <b>${escapeHtml(lyrics.title)}</b>${lyrics.artist ? ` — ${escapeHtml(lyrics.artist)}` : ''}\n<i>${lyrics.syncedLyrics ? 'synced' : 'plain'} lyrics · ${escapeHtml(lyrics.source)}</i>\n\n`;
  const body = lyrics.instrumental ? '(instrumental)' : lyrics.plainLyrics || lyrics.syncedLyrics || '';
  const text = trimLrc(header + escapeHtml(body));
  await callTelegram('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true });
}

async function handleCallbackQuery(query) {
  const chatId = query.message?.chat?.id ?? query.from?.id;
  const data = String(query.data || '');
  await callTelegram('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
  if (!chatId) return;
  const [action, key] = data.split(':');
  const entry = trackCache.get(key);
  if (!entry) {
    await callTelegram('sendMessage', { chat_id: chatId, text: 'This selection expired. Send the song name again.' });
    return;
  }
  const track = entry.track;
  if (action === 'l') return sendLyricsToChat(chatId, track);
  if (action === 'a') return sendJobToChat(chatId, track, 'mp3');
  if (action === 'v') return sendJobToChat(chatId, track, 'mp4');
  await callTelegram('sendMessage', { chat_id: chatId, text: 'Unknown action.' });
}

export async function handleTelegramUpdate(update) {
  if (update?.message?.text) return handleTextMessage(update.message);
  if (update?.callback_query) return handleCallbackQuery(update.callback_query);
}

export async function setTelegramWebhook(publicUrl) {
  const base = String(publicUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw new Error('A public http(s) URL is required.');
  const payload = {
    url: `${base}/api/telegram/webhook`,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  };
  const secret = telegramWebhookSecret();
  if (secret) payload.secret_token = secret;
  const result = await callTelegram('setWebhook', payload);
  webAppUrl = base;
  const commands = [
    { command: 'start', description: 'Start the bot · web app link' },
    { command: 'movies', description: 'Search movies' },
    { command: 'series', description: 'Search TV series' },
    { command: 'anime', description: 'Search anime' },
    { command: 'app', description: 'Open the web app' },
    { command: 'help', description: 'How to use the bot' },
  ];
  await callTelegram('setMyCommands', { commands }).catch(() => {});
  return { ok: Boolean(result), url: payload.url, secretProtected: Boolean(secret) };
}

export async function getTelegramInfo() {
  if (!telegramEnabled()) return { enabled: false };
  try {
    const me = await callTelegram('getMe', {});
    const hook = await callTelegram('getWebhookInfo', {});
    return {
      enabled: true,
      username: me.username,
      botUrl: me.username ? `https://t.me/${me.username}` : null,
      webAppUrl: webAppUrl || null,
      webhookUrl: hook.url || null,
      pendingUpdates: hook.pending_update_count ?? 0,
      secretProtected: Boolean(telegramWebhookSecret()),
    };
  } catch (err) {
    return { enabled: true, error: err.message };
  }
}
