// Optional: gets the words and pictures out of a video itself, for recipes that are only
// spoken or shown on screen. Uses yt-dlp (download), ffmpeg (sound and still frames) and
// whisper.cpp (speech to text, on this machine). install.sh --video-tools or the "-video"
// Docker image puts them in place; without them, links still import from their captions.
//
// Everything a tool reads is untrusted. Each one runs without this service's environment
// (which can hold the API key), with a time limit, in a temporary folder that's deleted
// afterwards. yt-dlp is only ever given an address rebuilt by parseVideoUrl().

import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { subtitleText, VideoError, PLATFORMS } from './video.js';

const MIN = 60_000;
const FRAMES_PER_SECOND = 3;
const MAX_FRAMES = 80; // the API allows 100 images on its smaller models
const FRAME_EDGE = 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const MAX_TRANSCRIPT_CHARS = 60_000;

async function firstExecutable(name, dirs) {
  for (const dir of dirs) {
    const file = path.join(dir, name);
    try {
      await fs.access(file, constants.X_OK);
      return file;
    } catch { /* keep looking */ }
  }
  return null;
}

// Looked up each time, so installing the tools doesn't need a restart
export async function findTools() {
  if (!config.videoTools) return { link: false, upload: false };
  const dirs = [config.videoToolsDir, ...String(process.env.PATH || '').split(path.delimiter).filter(Boolean)];
  const model = path.join(config.videoToolsDir, 'whisper-model.bin');
  const [ytDlp, ffmpeg, ffprobe, whisper, hasModel] = await Promise.all([
    firstExecutable('yt-dlp', dirs), firstExecutable('ffmpeg', dirs), firstExecutable('ffprobe', dirs), firstExecutable('whisper-cli', dirs),
    fs.access(model).then(() => true, () => false)
  ]);
  const upload = !!(ffmpeg && ffprobe && whisper && hasModel);
  return { ytDlp, ffmpeg, ffprobe, whisper, model, upload, link: upload && !!ytDlp };
}

/* ---------- running a tool ---------- */

class ToolError extends Error {}

const running = new Set();
const kill = (child) => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };

// For a command-line script that's interrupted (see tools/compare-models.js)
export const stopTools = () => running.forEach(kill);

function run(file, args, { cwd, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      detached: true, // its own process group, so a time-out also stops anything it started
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, LANG: 'C.UTF-8' }
    });
    if (child.pid) running.add(child);
    try { os.setPriority(child.pid, 10); } catch { /* the site stays responsive without it, just less so */ }
    let out = '';
    let err = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (c) => { if (out.length < MAX_OUTPUT) out += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { err = (err + c).slice(-4000); });
    const timer = setTimeout(() => {
      timedOut = true;
      kill(child);
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(new ToolError(`${path.basename(file)}: ${e.message}`)); });
    child.on('close', (code) => {
      running.delete(child);
      clearTimeout(timer);
      if (timedOut) reject(new ToolError(`${path.basename(file)} took too long`));
      else if (code !== 0) reject(new ToolError(`${path.basename(file)} failed (${code}): ${err.trim().split('\n').slice(-3).join(' | ')}`));
      else resolve(out);
    });
  });
}

// One video at a time: transcribing keeps every core busy
let queue = Promise.resolve();
let queued = 0;
function takeTurn(work, onStage) {
  if (queued) onStage('waiting');
  queued++;
  const turn = queue.then(work).finally(() => { queued--; });
  queue = turn.catch(() => {});
  return turn;
}

export async function makeWorkDir() {
  return fs.mkdtemp(path.join(config.videoTmpDir || os.tmpdir(), 'nammet-video-'));
}

export const removeWorkDir = (dir) => fs.rm(dir, { recursive: true, force: true }).catch((e) => console.error(`couldn't delete ${dir}: ${e.message}`));

const tooLong = () => new VideoError(`Videos can be up to ${config.videoMaxMinutes} minutes long.`);
const isTooLong = (seconds) => seconds > config.videoMaxMinutes * 60 + 1;

/* ---------- steps ---------- */

async function download(tools, link, dir, seconds) {
  const maxSeconds = config.videoMaxMinutes * 60;
  // Small on-screen text needs 720p. Long videos make do with 480p to stay under the size limit.
  const height = seconds > 600 ? 480 : 720;
  const args = [
    '--ignore-config', '--no-playlist', '--no-progress', '--no-warnings', '--no-cache-dir', '--ignore-errors',
    '--use-extractors', 'youtube,tiktok,instagram',
    '--js-runtimes', `node:${process.execPath}`,
    '--ffmpeg-location', tools.ffmpeg,
    '--socket-timeout', '20', '--retries', '3',
    '--match-filters', `duration<=?${maxSeconds} & !is_live`,
    '--max-filesize', `${config.maxVideoBytes}`,
    '--format', 'bv*+ba/b', '--format-sort', `res:${height},+size`,
    '--write-info-json', '--write-subs', '--write-auto-subs', '--sub-langs', '.*-orig,en', '--sub-format', 'vtt',
    '--paths', dir, '--output', 'video.%(ext)s',
    '--', link.url
  ];
  let failure = '';
  let output = '';
  try {
    output = await run(tools.ytDlp, args, { cwd: dir, timeoutMs: 6 * MIN });
  } catch (e) {
    if (!(e instanceof ToolError)) throw e;
    failure = e.message; // a missing subtitle also counts as a failure, so see what arrived
  }
  const files = await fs.readdir(dir);
  let info = {};
  try {
    info = JSON.parse(await fs.readFile(path.join(dir, 'video.info.json'), 'utf8'));
  } catch { /* not written */ }
  const video = files.find((f) => /^video\.(mp4|webm|mkv|mov|m4v|3gp)$/.test(f));
  if (!video) {
    // Skipped by --match-filters, which isn't a failure and writes no files
    if (output.includes('does not pass filter')) throw new VideoError(`Videos can be up to ${config.videoMaxMinutes} minutes long, and live streams can't be imported.`);
    console.error(`video download failed for ${link.url}: ${failure || 'no file'}`);
    throw new VideoError(`${PLATFORMS[link.platform]} wouldn't let this site download the video.`, { blocked: true });
  }
  const sub = files.find((f) => /-orig\.vtt$/.test(f)) || files.find((f) => /\.vtt$/.test(f));
  return {
    file: path.join(dir, video),
    subtitles: sub ? subtitleText(await fs.readFile(path.join(dir, sub), 'utf8')) : '',
    title: String(info.title || ''),
    caption: String(info.description || '').slice(0, 20_000),
    cover: String(info.thumbnail || '')
  };
}

// Only local files, so a crafted video can't make ffmpeg fetch anything
const LOCAL_ONLY = ['-protocol_whitelist', 'file'];

async function probe(tools, file, dir) {
  let data;
  try {
    data = JSON.parse(await run(tools.ffprobe, ['-v', 'error', ...LOCAL_ONLY, '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file], { cwd: dir, timeoutMs: MIN }));
  } catch (e) {
    if (e instanceof ToolError || e instanceof SyntaxError) throw new VideoError("That video couldn't be read. It may be damaged or in an unusual format.");
    throw e;
  }
  const types = (data.streams || []).map((s) => s.codec_type);
  const seconds = Number(data.format && data.format.duration) || 0;
  if (!seconds || !types.includes('video')) throw new VideoError("That file doesn't seem to be a video.");
  if (isTooLong(seconds)) throw tooLong();
  return { seconds, sound: types.includes('audio') };
}

// Three stills a second, or evenly spaced in a longer video. Fast-cut videos show an ingredient's
// name for as little as 0.4 seconds, often in small white text on a pale picture, so the stills are
// frequent, big enough to read, and sharpened (unsharp), which puts a darker edge around the text.
// (Scene detection can't pick them: cuts between shots of one pan score no higher than a moving hand.)
async function grabFrames(tools, file, dir, seconds) {
  const count = Math.min(MAX_FRAMES, Math.max(4, Math.ceil(seconds * FRAMES_PER_SECOND)));
  await run(tools.ffmpeg, ['-v', 'error', '-nostdin', ...LOCAL_ONLY, '-i', file, '-an', '-sn',
    '-vf', `fps=${(count / seconds).toFixed(5)},scale=${FRAME_EDGE}:${FRAME_EDGE}:force_original_aspect_ratio=decrease,unsharp=13:13:2`,
    '-frames:v', String(count), '-q:v', '3', path.join(dir, 'frame-%02d.jpg')], { cwd: dir, timeoutMs: 5 * MIN });
  const names = (await fs.readdir(dir)).filter((f) => /^frame-\d+\.jpg$/.test(f)).sort();
  return Promise.all(names.map((f) => fs.readFile(path.join(dir, f))));
}

async function transcribe(tools, file, dir) {
  const wav = path.join(dir, 'sound.wav');
  await run(tools.ffmpeg, ['-v', 'error', '-nostdin', ...LOCAL_ONLY, '-i', file, '-vn', '-sn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], { cwd: dir, timeoutMs: 3 * MIN });
  const threads = Math.max(1, Math.min(8, os.availableParallelism()));
  const text = await run(tools.whisper, ['-m', tools.model, '-f', wav, '-l', 'auto', '-t', String(threads), '-np', '-nt'], { cwd: dir, timeoutMs: config.videoTranscribeMinutes * MIN });
  return subtitleText(text).slice(0, MAX_TRANSCRIPT_CHARS);
}

async function readVideoFile(tools, file, dir, subtitles, onStage) {
  const { seconds, sound } = await probe(tools, file, dir);
  const frames = await grabFrames(tools, file, dir, seconds).catch((e) => {
    if (!(e instanceof ToolError)) throw e;
    console.error(`video frames: ${e.message}`);
    return [];
  });
  let transcript = subtitles;
  let warning = '';
  if (!transcript && sound) {
    onStage('listening');
    try {
      transcript = await transcribe(tools, file, dir);
    } catch (e) {
      if (!(e instanceof ToolError)) throw e;
      console.error(`video sound: ${e.message}`);
      warning = "The speech in the video couldn't be transcribed, so this comes from its caption and pictures only.";
    }
  }
  if (!transcript && !frames.length) throw new VideoError("That video couldn't be read. It may be damaged or in an unusual format.");
  return { transcript, frames, seconds, warning };
}

// Both return { transcript, frames: [JPEG buffers], warning }; the first adds
// { title, caption, cover } from the platform. Throws VideoError.
// seconds: the length given on the video's page, if known, to refuse a long one straight away
export async function readLinkedVideo(link, { onStage = () => {}, transcript = '', seconds = 0 } = {}) {
  if (isTooLong(seconds)) throw tooLong();
  const tools = await findTools();
  if (!tools.link) throw new VideoError("This site doesn't have the video tools installed.");
  return takeTurn(async () => {
    const dir = await makeWorkDir();
    try {
      onStage('downloading');
      const { file, subtitles, ...info } = await download(tools, link, dir, seconds);
      return { ...info, ...await readVideoFile(tools, file, dir, transcript || subtitles, onStage) };
    } finally {
      await removeWorkDir(dir);
    }
  }, onStage);
}

// file: already saved in `dir`, which the caller made and deletes
export async function readUploadedVideo(file, dir, { onStage = () => {} } = {}) {
  const tools = await findTools();
  if (!tools.upload) throw new VideoError("This site can't read video files.");
  return takeTurn(() => {
    onStage('listening');
    return readVideoFile(tools, file, dir, '', onStage);
  }, onStage);
}
