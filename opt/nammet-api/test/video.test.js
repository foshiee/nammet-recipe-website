// Run with: npm test   (no network, API key or video tools needed)
// Claude and the platforms are stood in for: a local server plays Anthropic's API, and small
// shell scripts play yt-dlp, ffmpeg and whisper.cpp.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nammet-video-test-'));
const toolsDir = path.join(tmp, 'tools');
const workDir = path.join(tmp, 'work');
await fs.mkdir(toolsDir);
await fs.mkdir(workDir);

const claude = { replies: [], requests: [], broken: 0 };
const api = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    claude.requests.push(JSON.parse(body));
    const text = claude.broken && --claude.broken === 0 ? '{' : JSON.stringify(claude.replies.shift());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'test', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text }] }));
  });
});
await new Promise((resolve) => { api.listen(0, '127.0.0.1', resolve); });

// Before importing: config.js reads the environment once
Object.assign(process.env, {
  ANTHROPIC_API_KEY: 'test-key',
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}`,
  SETTINGS_FILE: path.join(tmp, 'settings.json'),
  VIDEO_TOOLS: 'true',
  VIDEO_TOOLS_DIR: toolsDir,
  VIDEO_TMP_DIR: workDir,
  VIDEO_MAX_MINUTES: '2',
  DEMO_MODE: ''
});
const { parseVideoUrl, objectAfter, readYouTube, readTikTok, readInstagram, subtitleText, VideoError } = await import('../import/video.js');
const { findTools, readLinkedVideo, readUploadedVideo, stopTools } = await import('../import/video-tools.js');
const { importFile, importVideoFile, importVideoUrl, isVideoUrl, sniff } = await import('../import/index.js');
const { startJob, readJob } = await import('../jobs.js');

after(async () => {
  api.close();
  api.closeAllConnections();
  await fs.rm(tmp, { recursive: true, force: true });
});

test('video links', () => {
  const yt = { platform: 'youtube', id: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' };
  for (const u of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s', 'https://youtu.be/dQw4w9WgXcQ?si=abc', 'https://m.youtube.com/shorts/dQw4w9WgXcQ', ' https://www.youtube.com/live/dQw4w9WgXcQ?feature=share ']) {
    assert.deepEqual(parseVideoUrl(u), yt, u);
  }
  assert.deepEqual(parseVideoUrl('https://www.tiktok.com/@some.cook/video/7379386881429163310?lang=en'),
    { platform: 'tiktok', id: '7379386881429163310', url: 'https://www.tiktok.com/@some.cook/video/7379386881429163310' });
  assert.deepEqual(parseVideoUrl('https://vm.tiktok.com/ZMabc123/'), { platform: 'tiktok', short: 'https://vm.tiktok.com/ZMabc123/' });
  assert.deepEqual(parseVideoUrl('https://www.tiktok.com/t/ZTabc123/'), { platform: 'tiktok', short: 'https://www.tiktok.com/t/ZTabc123/' });
  const ig = { platform: 'instagram', id: 'C1sDyWrPhJi', url: 'https://www.instagram.com/reel/C1sDyWrPhJi/' };
  for (const u of ['https://www.instagram.com/reel/C1sDyWrPhJi/?igsh=x', 'https://instagram.com/p/C1sDyWrPhJi', 'https://www.instagram.com/some.cook/reel/C1sDyWrPhJi/', 'https://www.instagram.com/reels/C1sDyWrPhJi/']) {
    assert.deepEqual(parseVideoUrl(u), ig, u);
  }
  assert.deepEqual(parseVideoUrl('https://www.instagram.com/share/reel/BAabc_12'), { platform: 'instagram', short: 'https://www.instagram.com/share/reel/BAabc_12' });
});

test('other addresses are not video links', () => {
  for (const u of ['https://example.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/@channel', 'https://www.youtube.com/watch?v=short', 'https://www.instagram.com/some.cook/',
    'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ', 'https://evil.example/?u=https://youtu.be/dQw4w9WgXcQ', 'https://www.tiktok.com/@cook', 'file:///watch?v=dQw4w9WgXcQ', '--exec=id', 'nonsense', '']) {
    assert.equal(isVideoUrl(u), false, u);
  }
});

test('JSON inside a page', () => {
  assert.deepEqual(objectAfter('var x = {"a":"}\\"{","b":{"c":[1]}};var y', 'var x ='), { a: '}"{', b: { c: [1] } });
  assert.equal(objectAfter('var x = {"a":', 'var x ='), null);
  assert.equal(objectAfter('nothing', 'var x ='), null);
});

test('YouTube page', () => {
  const page = (o) => `<script>var ytInitialPlayerResponse = ${JSON.stringify(o)};var meta = 1;</script>`;
  const v = readYouTube(page({ playabilityStatus: { status: 'OK' }, videoDetails: { title: 'Soup', author: 'A Cook', shortDescription: '2 onions\nFry them.', lengthSeconds: '61', thumbnail: { thumbnails: [{ url: 'https://i/s.jpg', width: 120 }, { url: 'https://i/l.jpg', width: 1280 }] } } }));
  assert.deepEqual(v, { title: 'Soup', author: 'A Cook', caption: '2 onions\nFry them.', seconds: 61, cover: 'https://i/l.jpg', subtitles: '' });
  assert.throws(() => readYouTube(page({ playabilityStatus: { status: 'ERROR', reason: 'This video is unavailable' } })), (e) => e instanceof VideoError && !e.blocked);
  assert.throws(() => readYouTube(page({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: "Sign in to confirm you're not a bot" } })), (e) => e instanceof VideoError && e.blocked);
  assert.throws(() => readYouTube('<html>consent</html>'), (e) => e.blocked);
});

test('TikTok page prefers what was said over translations', () => {
  const page = (detail) => `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.video-detail': detail } })}</script>`;
  const v = readTikTok(page({ statusCode: 0, itemInfo: { itemStruct: { desc: 'Pasta', author: { nickname: 'Cook' }, video: { duration: 33, cover: 'https://c/1', subtitleInfos: [{ Source: 'MT', Url: 'https://s/mt' }, { Source: 'ASR', Url: 'https://s/asr' }] } } } }));
  assert.deepEqual(v, { title: '', author: 'Cook', caption: 'Pasta', seconds: 33, cover: 'https://c/1', subtitles: 'https://s/asr' });
  assert.throws(() => readTikTok(page({ statusCode: 10204 })), (e) => !e.blocked);
  assert.throws(() => readTikTok('<html>verify you are human</html>'), (e) => e.blocked);
});

test('Instagram embed page', () => {
  const html = '<img class="EmbeddedMediaImage" alt="x" src="https://cdn/a.jpg?x=1&amp;y=2"><div class="Caption"><a class="CaptionUsername" href="#">some.cook</a><br /><br />Tuna &amp; lemon<br />1 can <a href="#">#tuna</a><div class="CaptionComments"><a>View all comments</a></div></div>';
  assert.deepEqual(readInstagram(html), { title: '', author: 'some.cook', caption: 'Tuna & lemon\n1 can #tuna', seconds: 0, cover: 'https://cdn/a.jpg?x=1&y=2', subtitles: '' });
  assert.throws(() => readInstagram('<html>Log in</html>'), (e) => e.blocked);
});

test('subtitles to text', () => {
  assert.equal(subtitleText('WEBVTT\nKind: captions\n\n1\n00:00:00.000 --> 00:00:01.000 align:start\nFry the <c>onions</c>\n\n00:00:01.000 --> 00:00:02.000\nFry the onions\nuntil soft &amp; golden\n'), 'Fry the onions\nuntil soft & golden');
  const tiktok = { utterances: [{ text: 'bring this to a boil ', start_time: 10320, text_color: '#FFFFFFFF' }, { text: 'add the pasta\nand stir' }, { text: 'and stir' }, null, { start_time: 5 }] };
  assert.equal(subtitleText(JSON.stringify(tiktok)), 'bring this to a boil\nadd the pasta\nand stir');
  assert.equal(subtitleText('{"utterances":[]}'), '');
  assert.equal(subtitleText('{sizzling}\nFry the onions'), '{sizzling}\nFry the onions');
});

/* ---------- the tools ---------- */

const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(40)]);
const script = (name, body) => fs.writeFile(path.join(toolsDir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
const probeSays = (seconds, streams = '{"codec_type":"video"},{"codec_type":"audio"}') => script('ffprobe', `echo '{"format":{"duration":"${seconds}"},"streams":[${streams}]}'`);

const reply = (over) => ({
  is_recipe: true, complete: true, title: 'Onion soup', description: null, servings: 2, time: null, tags: [], source: null,
  ingredient_groups: [{ heading: null, items: [{ amount: '2', unit: null, name: 'onions', note: null }, { amount: null, unit: null, name: 'butter', note: null }, { amount: null, unit: 'to taste', name: 'salt', note: null }] }],
  steps: [{ title: null, text: 'Fry the onions.', timer_seconds: null }], notes: [], ...over
});

async function importUpload(opts) {
  const dir = await fs.mkdtemp(path.join(workDir, 'up-'));
  const file = path.join(dir, 'upload');
  await fs.writeFile(file, mp4);
  try { return await importVideoFile(file, dir, opts); } finally { await fs.rm(dir, { recursive: true }); }
}

before(async () => {
  await fs.writeFile(path.join(toolsDir, 'whisper-model.bin'), 'model');
  await script('yt-dlp', 'exit 1');
  // Writes its last argument: two frames for a %02d name, otherwise the sound
  await script('ffmpeg', 'for a; do last=$a; done\ncase "$last" in *%02d*) d=${last%/*}; printf jpg1 > "$d/frame-01.jpg"; printf jpg2 > "$d/frame-02.jpg" ;; *) printf wav > "$last" ;; esac');
  await script('whisper-cli', 'echo " Fry two onions. key=${ANTHROPIC_API_KEY:-unset}"');
  await probeSays(30);
});

test('video files are recognised, and refused by the ordinary upload', async () => {
  assert.equal(sniff(mp4).kind, 'video');
  assert.equal(sniff(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0])).kind, 'video');
  await assert.rejects(importFile(mp4), /can't read video files/);
});

test('the tools are found, and each part is needed', async () => {
  let t = await findTools();
  assert.equal(t.upload && t.link, true);
  await fs.rename(path.join(toolsDir, 'whisper-model.bin'), path.join(toolsDir, 'x'));
  t = await findTools();
  assert.equal(t.upload || t.link, false);
  await fs.rename(path.join(toolsDir, 'x'), path.join(toolsDir, 'whisper-model.bin'));
});

test('an uploaded video is transcribed and sent with its frames', async () => {
  claude.replies = [reply()];
  claude.requests = [];
  const stages = [];
  const r = await importUpload({ onStage: (s) => stages.push(s) });
  assert.equal(r.recipe.title, 'Onion soup');
  assert.equal(r.method, 'claude');
  assert.deepEqual(r.warnings.filter((w) => /amounts were found/.test(w)), ["No amounts were found for: butter. Check the video in case they're shown on screen."]);
  const content = claude.requests[0].messages[0].content;
  assert.match(content[0].text, /<transcript>\nFry two onions\./);
  assert.match(content[0].text, /key=unset/, 'the tools must not see the API key');
  assert.deepEqual(content.filter((b) => b.type === 'image').map((b) => Buffer.from(b.source.data, 'base64').toString()), ['jpg1', 'jpg2']);
  assert.equal(stages.at(-1), 'converting');
});

test('stills are close enough together to catch a caption shown for 0.4 seconds', async () => {
  await fs.rename(path.join(toolsDir, 'ffmpeg'), path.join(toolsDir, 'ffmpeg-usual'));
  await script('ffmpeg', `echo "$@" >> '${tmp}/ffmpeg.log'\nexec "$(dirname "$0")/ffmpeg-usual" "$@"`);
  const framesFor = async (seconds) => {
    await fs.writeFile(path.join(tmp, 'ffmpeg.log'), '');
    await probeSays(seconds);
    claude.replies = [reply()];
    await importUpload();
    const [, fps, count] = (await fs.readFile(path.join(tmp, 'ffmpeg.log'), 'utf8')).match(/fps=([\d.]+).*-frames:v (\d+)/);
    return { gap: 1 / fps, count: Number(count) };
  };
  try {
    assert.ok((await framesFor(18.87)).gap < 0.4);
    assert.equal((await framesFor(110)).count, 80);
  } finally {
    await fs.rename(path.join(toolsDir, 'ffmpeg-usual'), path.join(toolsDir, 'ffmpeg'));
    await probeSays(30);
  }
});

test('incomplete recipes are kept but flagged, and non-recipes refused', async () => {
  claude.replies = [reply({ complete: false }), reply({ is_recipe: false })];
  assert.ok((await importUpload()).warnings.some((w) => /looks incomplete/.test(w)));
  await assert.rejects(importUpload(), /doesn't seem to be a recipe/);
});

test('long, silent-failing and unreadable videos', async () => {
  await probeSays(121 + 60);
  await assert.rejects(importUpload(), /up to 2 minutes/);
  await probeSays(30, '{"codec_type":"audio"}');
  await assert.rejects(importUpload(), /doesn't seem to be a video/);
  await script('ffprobe', 'exit 1');
  await assert.rejects(importUpload(), /couldn't be read/);
  await probeSays(30);

  await script('whisper-cli', 'exit 1');
  claude.replies = [reply()];
  assert.ok((await importUpload()).warnings.some((w) => /couldn't be transcribed/.test(w)));
  await script('whisper-cli', 'echo ok');
});

test('one video at a time, and a failure does not block the next', async () => {
  const dir = await fs.mkdtemp(path.join(workDir, 'q-'));
  await fs.writeFile(path.join(dir, 'upload'), mp4);
  await script('ffprobe', 'sleep 0.3; exit 1');
  const stages = [];
  const first = readUploadedVideo(path.join(dir, 'upload'), dir);
  const second = readUploadedVideo(path.join(dir, 'upload'), dir, { onStage: (s) => stages.push(s) });
  await assert.rejects(first);
  await assert.rejects(second);
  assert.deepEqual(stages, ['waiting', 'listening']);
  await probeSays(30);
});

test('stopping the tools also stops what they started', async () => {
  const dir = await fs.mkdtemp(path.join(workDir, 's-'));
  await fs.writeFile(path.join(dir, 'upload'), mp4);
  await script('ffprobe', 'sleep 30 & echo $! > pid.new; mv pid.new pid; wait');
  const reading = assert.rejects(readUploadedVideo(path.join(dir, 'upload'), dir), /couldn't be read/);
  let pid;
  while (!pid) {
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    pid = Number(await fs.readFile(path.join(dir, 'pid'), 'utf8').catch(() => 0));
  }
  stopTools();
  await reading; // only once every process holding the output has gone, so well before 30 seconds
  await probeSays(30);
});

test('a linked video over the limit is refused for its length, not as a failed download', async () => {
  const link = parseVideoUrl('https://youtu.be/dQw4w9WgXcQ');
  const tooLong = (e) => e instanceof VideoError && !e.blocked && /up to 2 minutes/.test(e.message);
  await script('yt-dlp', 'touch "$0.ran"; echo "[download] Dinner does not pass filter (duration<=?120 & !is_live), skipping .."');
  await assert.rejects(readLinkedVideo(link, { seconds: 600 }), tooLong);
  await assert.rejects(fs.access(path.join(toolsDir, 'yt-dlp.ran')), 'a known length needs no download');
  await assert.rejects(readLinkedVideo(link), tooLong);
  await script('yt-dlp', 'exit 1');
  await assert.rejects(readLinkedVideo(link), (e) => e.blocked);
});

/* ---------- links: caption first, then the video itself ---------- */

const LINK = 'https://www.instagram.com/reel/C1sDyWrPhJi/';
const longCaption = 'Onion soup. 2 onions, butter and salt. Fry the onions until they are soft and golden.';
const pages = (page) => ({
  resolveVideoLink: async (l) => l,
  readVideoPage: async () => { if (page instanceof Error) throw page; return { title: '', author: '', caption: longCaption, seconds: 30, cover: '', transcript: '', ...page }; }
});
const tools = (video) => ({
  used: 0,
  findTools: async () => ({ link: !!video, upload: !!video }),
  async readLinkedVideo() { this.used++; if (video instanceof Error) throw video; return { transcript: 'said', frames: [Buffer.from('f')], seconds: 30, warning: '', title: '', caption: 'from the video', cover: '', ...video }; }
});
const blocked = () => new VideoError("Instagram wouldn't let this site open the video.", { blocked: true });

test('a complete caption is enough: the video is not downloaded', async () => {
  claude.replies = [reply()];
  const t = tools({});
  const r = await importVideoUrl(LINK, { pages: pages({}), tools: t });
  assert.equal(r.recipe.source, LINK);
  assert.equal(t.used, 0);
});

test('an incomplete caption is filled in from the video', async () => {
  claude.replies = [reply({ complete: false, steps: [] }), reply()];
  claude.requests = [];
  const r = await importVideoUrl(LINK, { pages: pages({}), tools: tools({}) });
  assert.equal(r.recipe.steps.length, 1);
  assert.match(claude.requests[1].messages[0].content[0].text, /<caption>\nOnion soup[^]*<transcript>\nsaid/);
});

test('a short caption goes straight to the video, for one Claude call', async () => {
  claude.replies = [reply()];
  claude.requests = [];
  await importVideoUrl(LINK, { pages: pages({ caption: 'Yum!' }), tools: tools({}) });
  assert.equal(claude.requests.length, 1);
});

test('without the tools, an incomplete caption is still offered for review', async () => {
  claude.replies = [reply({ complete: false, steps: [] })];
  const r = await importVideoUrl(LINK, { pages: pages({}), tools: tools(null) });
  assert.equal(r.recipe.title, 'Onion soup');
  assert.equal(r.recipe.steps.length, 0);
});

test('a blocked link says what to do next', async () => {
  await assert.rejects(importVideoUrl(LINK, { pages: pages(blocked()), tools: tools(null) }), /wouldn't let this site open the video\. You can paste its caption/);
  await assert.rejects(importVideoUrl(LINK, { pages: pages(blocked()), tools: tools(blocked()) }), /save the video to your device and import it/);
  claude.replies = [reply()]; // the page is refused but the download works
  assert.equal((await importVideoUrl(LINK, { pages: pages(blocked()), tools: tools({}) })).recipe.title, 'Onion soup');
});

test('a failed download keeps what the caption gave, and says so', async () => {
  claude.replies = [reply({ complete: false })];
  const r = await importVideoUrl(LINK, { pages: pages({}), tools: tools(blocked()) });
  assert.ok(r.warnings.some((w) => /comes from the caption only/.test(w)));
});

test('if Claude fails on the second pass, the first draft is kept', async () => {
  claude.replies = [reply({ complete: false }), 'not a recipe'];
  claude.broken = 2; // which reply arrives as unreadable text
  const r = await importVideoUrl(LINK, { pages: pages({}), tools: tools({}) });
  claude.broken = 0;
  assert.equal(r.recipe.title, 'Onion soup');
  assert.ok(r.warnings.some((w) => /couldn't be read.*comes from the caption only/.test(w)));
});

test('jobs report progress to their owner only', async () => {
  let release;
  const { id, done } = startJob('ann', async (onStage) => {
    onStage('downloading');
    await new Promise((resolve) => { release = resolve; });
    return { title: 'x' };
  }, String);
  await new Promise(setImmediate);
  assert.deepEqual(readJob(id, 'ann'), { state: 'running', stage: 'downloading' });
  assert.equal(readJob(id, 'bob'), null);
  assert.equal(readJob('nope', 'ann'), null);
  release();
  await done;
  assert.deepEqual(readJob(id, 'ann'), { state: 'done', result: { title: 'x' } });
  const failed = startJob('ann', async () => { throw new Error('secret'); }, () => 'safe text');
  await failed.done;
  assert.deepEqual(readJob(failed.id, 'ann'), { state: 'failed', error: 'safe text' });
});
