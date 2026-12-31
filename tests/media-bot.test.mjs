import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Use an isolated downloads directory so tests never touch dev artifacts.
const tmpDownloads = fs.mkdtempSync(path.join(os.tmpdir(), 'media-bot-test-'));
process.env.DOWNLOADS_DIR = tmpDownloads;

const { resolveInput, searchTracks } = await import('../server/lib/ytdlp.js');
const { fetchLyrics } = await import('../server/lib/lyrics.js');
const { createJob, getJob, cleanupExpired } = await import('../server/lib/jobs.js');

test('search finds real tracks for a text query', async () => {
  const res = await searchTracks('Me at the zoo', 3);
  assert.ok(res.tracks.length > 0, 'expected search results');
  const top = res.tracks[0];
  assert.match(top.url, /^https:\/\//);
  assert.ok(top.title.length > 0);
  assert.ok(top.duration > 0, 'expected a duration for a YouTube result');
  assert.deepEqual(res.kind, 'search');
});

test('resolve handles a direct video URL', async () => {
  const res = await resolveInput('https://www.youtube.com/watch?v=jNQXAC9IVRw');
  assert.equal(res.kind, 'track');
  assert.equal(res.tracks.length, 1);
  assert.match(res.tracks[0].title, /me at the zoo/i);
  assert.ok(res.tracks[0].duration > 0);
  assert.ok(res.tracks[0].lyricsQuery.title.length > 0);
});

test('resolve handles a Deezer link through metadata fallback', async () => {
  const res = await resolveInput('https://www.deezer.com/track/3135556');
  assert.ok(res.tracks.length > 0, 'expected YouTube matches for the Deezer track');
  assert.match(res.note || '', /Deezer/i);
  assert.match(res.tracks[0].url, /^https:\/\//);
});

test('lyrics lookup returns synced lyrics from LRCLIB', async () => {
  const lyrics = await fetchLyrics({ title: 'Blinding Lights', artist: 'The Weeknd', duration: 200 });
  assert.equal(lyrics.found, true);
  assert.equal(lyrics.source.startsWith('lrclib'), true, `unexpected source ${lyrics.source}`);
  assert.ok(lyrics.syncedLyrics && lyrics.syncedLyrics.includes('[00:'), 'expected LRC timestamps');
  assert.ok(lyrics.plainLyrics.length > 50);
});

test('lyrics lookup reports not found instead of throwing', async () => {
  const lyrics = await fetchLyrics({ title: 'zzzzqqqq nonexistent song xyz', artist: 'nobody at all' });
  assert.equal(lyrics.found, false);
  assert.ok(lyrics.reason);
});

test('download job produces a playable mp3 file', { timeout: 240000 }, async () => {
  const job = createJob({
    url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
    format: 'mp3',
    title: 'Me at the zoo',
    artist: 'jawed',
    duration: 19,
  });
  assert.ok(job.id);

  const deadline = Date.now() + 180000;
  let latest = getJob(job.id);
  while (Date.now() < deadline && latest.status !== 'done' && latest.status !== 'error') {
    await new Promise((r) => setTimeout(r, 1500));
    latest = getJob(job.id);
  }

  assert.equal(latest.status, 'done', `job failed: ${latest.error}`);
  assert.equal(latest.progress, 100);
  assert.ok(latest.filePath && fs.existsSync(latest.filePath), 'expected an output file');
  const size = fs.statSync(latest.filePath).size;
  assert.ok(size > 20000, `expected audio bytes, got ${size}`);
  assert.equal(latest.ext, 'mp3');
  assert.equal(latest.mime, 'audio/mpeg');
  // MP3 frames start with an ID3 header or a sync word.
  const head = fs.readFileSync(latest.filePath).subarray(0, 3);
  assert.ok(head.toString('latin1').startsWith('ID3') || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0), 'not an mp3 file');
});

test('download job rejects unsupported formats and bad URLs', () => {
  assert.throws(() => createJob({ url: 'not-a-url', format: 'mp3' }), /valid media URL/);
  assert.throws(() => createJob({ url: 'https://example.com/x', format: 'flac' }), /Unsupported format/);
  assert.throws(
    () => createJob({ url: 'https://example.com/x', format: 'mp3', duration: 999999 }),
    /longer than/,
  );
});

test('cleanupExpired removes finished jobs and their files', async () => {
  const job = createJob({ url: 'https://example.com/x.mp3', format: 'mp3', title: 'x' });
  const internal = getJob(job.id);
  internal.status = 'error';
  internal.error = 'nope';
  internal.completedAt = Date.now() - 60 * 60 * 1000;
  fs.writeFileSync(path.join(tmpDownloads, `${job.id}.mp3`), 'x');
  internal.filePath = path.join(tmpDownloads, `${job.id}.mp3`);
  cleanupExpired();
  assert.equal(getJob(job.id), null);
  assert.equal(fs.existsSync(internal.filePath), false);
});
