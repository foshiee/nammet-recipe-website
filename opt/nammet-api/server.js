// nammet API: login, recipe import and the admin page for the static recipe site.
// nginx proxies /api/ here; everything else is still served by nginx directly.
//
//   GET  /api/me        -> { user, demo, demoHint, languages, uploadMb, videoUploadMb } (user is null when
//                          signed out; languages and uploadMb only when signed in, videoUploadMb
//                          only when signed in to a site that can read video files)
//   POST /api/login     { username, password } -> { user, languages, uploadMb, videoUploadMb }
//   POST /api/logout
//   POST /api/password  { current, password }   any signed-in user choosing their own password
//
// A user whose password was set by someone else has mustChangePassword: true and gets 403
// from every route below until they've used /api/password.
//
// Importers and admins:
//   POST /api/import    multipart "file" (several for photos of one recipe), or JSON { url } or { text }  -> draft recipe (nothing saved)
//                       "language" (a code from languages) translates it; the next route takes it too
//                       A link to a video gives 202 { job } instead, as it can take minutes
//   POST /api/import/video    multipart "file", a saved video (needs the video tools) -> 202 { job }
//   GET  /api/import/check         -> 204 if this user can import, else 401 or 403.
//   GET  /api/import/video/check   -> the same, and 403 if this site can't read video files.
//                       nginx asks these before it takes in an upload (auth_request)
//   GET  /api/import/job?id=  -> { state: 'running', stage }, { state: 'done', result } or
//                       { state: 'failed', error }; only for whoever started it
//   GET  /api/recipes/file?slug=   -> { recipe, version }, the saved file for editing
//   POST /api/recipes   { slug, recipe, overwrite?, version? }         -> writes recipes/<slug>.json
//                       (with version, 409 { changed: true } if the file has changed since)
//   POST /api/recipes/photo          multipart "slug" + "file" (JPEG)    -> writes photos/, sets "image"
//   POST /api/recipes/photo/delete   { slug }
//
// Admins only:
//   POST /api/recipes/delete       { slug, version? }   removes the recipe and its photo
//                                  (with version, 409 { changed: true } if the file has changed since)
//   GET  /api/admin/settings       -> appearance, Claude settings (never the key itself), options
//   POST /api/admin/appearance     { siteName, favicon, theme, colors, fonts, radius, thumbnails }
//   POST /api/admin/favicon        multipart "file" (PNG, ICO or WebP)
//   POST /api/admin/ai             { model, effort } (null = server default)
//   POST /api/admin/api-key        { key } (empty removes it)
//   POST /api/admin/api-key/test
//   GET  /api/admin/users          -> { users: [{ username, role }] }
//   POST /api/admin/users          { username, password, role }
//   POST /api/admin/users/update   { username, role?, password? }
//   POST /api/admin/users/delete   { username }
//
// With DEMO_MODE on, the routes listed in demo.js give 403 to signed-in users, and imports
// that need Claude are capped (429 once used up).
//
// Every POST must carry the header "X-Requested-With: nammet". Browsers won't
// send a custom header cross-site without a CORS preflight, which this server
// never approves, so this together with SameSite=Strict cookies blocks CSRF.

import http from 'node:http';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import busboy from 'busboy';
import { config } from './config.js';
import * as auth from './auth.js';
import * as settings from './settings.js';
import { importFile, importPhotos, importText, importUrl, importVideoFile, importVideoUrl, isVideoUrl, sniff, ImportError, MAX_PHOTOS } from './import/index.js';
import { LANGUAGES } from './import/languages.js';
import { findTools, makeWorkDir, removeWorkDir } from './import/video-tools.js';
import { testKey, LlmError } from './import/llm.js';
import { validateRecipe } from './import/validate.js';
import { readRecipeFile, saveRecipe, SaveError } from './save.js';
import * as photos from './photos.js';
import { readJob, startJob } from './jobs.js';
import { demoBlocked, checkDemoAiImport, DemoLimitError } from './demo.js';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ---------- helpers ---------- */

function send(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  res.end(data);
}

// User-supplied text for a log line: control characters (which could start a fake line)
// become "?", and it's cut short.
function logText(s, max = 200) {
  const t = String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?');
  return t.length > max ? t.slice(0, max) + '…' : t;
}

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function clientIp(req) {
  const remote = req.socket.remoteAddress || '';
  const forwarded = req.headers['x-real-ip'];
  return forwarded && config.trustedProxies.includes(remote) ? String(forwarded) : remote;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'The request is too large.'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit = 1024 * 1024) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Expected JSON.');
  try {
    return JSON.parse((await readBody(req, limit)).toString('utf8') || '{}');
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, 'The request body is not valid JSON.');
  }
}

// -> { files: [{ buffer, filename }], fields }, with maxBytes covering all the files together
function readUploads(req, { maxBytes = config.maxUploadBytes, maxFiles = 1 } = {}) {
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = busboy({ headers: req.headers, limits: { files: maxFiles, fileSize: maxBytes, fields: 5, fieldSize: 64 * 1024 } });
    } catch {
      return reject(new HttpError(400, 'The upload could not be read.'));
    }
    const files = [];
    let seen = 0;
    let total = 0;
    let tooBig = false;
    let tooMany = false;
    const fields = {};
    const failed = () => reject(new HttpError(400, 'The upload could not be read.'));
    bb.on('field', (name, value) => { fields[name] = value; });
    bb.on('file', (name, stream, info) => {
      seen++;
      let chunks = [];
      stream.on('data', (c) => {
        total += c.length;
        if (total > maxBytes) {
          tooBig = true;
          chunks = [];
          files.length = 0;
        }
        if (!tooBig) chunks.push(c);
      });
      stream.on('limit', () => { tooBig = true; });
      stream.on('error', failed); // cut off partway: without this, Node would exit
      stream.on('end', () => { files.push({ buffer: Buffer.concat(chunks), filename: info.filename }); });
    });
    bb.on('filesLimit', () => { tooMany = true; });
    bb.on('error', failed);
    // Busboy would wait forever for the rest, and the import would keep its place
    req.on('aborted', () => bb.destroy(new Error('aborted')));
    bb.on('close', () => {
      if (tooMany && maxFiles > 1) return reject(new HttpError(413, `Up to ${maxFiles} photos can be imported together.`));
      if (tooBig) {
        const size = maxBytes < 1048576 ? `${Math.round(maxBytes / 1024)} KB` : `${Math.round(maxBytes / 1048576)} MB`;
        return reject(new HttpError(413, `Files must be under ${size}${seen > 1 ? ' in total' : ''}.`));
      }
      if (!files.length) return reject(new HttpError(400, 'No file was uploaded.'));
      resolve({ files, fields });
    });
    req.pipe(bb);
  });
}

async function readUpload(req, maxBytes) {
  const { files: [file], fields } = await readUploads(req, { maxBytes });
  return { ...file, fields };
}

// Videos are too big to hold in memory, so this one goes straight to `target`
function saveUpload(req, target, maxBytes) {
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = busboy({ headers: req.headers, limits: { files: 1, fileSize: maxBytes, fields: 5, fieldSize: 1024 } });
    } catch {
      return reject(new HttpError(400, 'The upload could not be read.'));
    }
    let saving = null;
    let name = '';
    let language = '';
    let tooBig = false;
    let parseFailed = false;
    bb.on('field', (field, value) => { if (field === 'language') language = value; });
    bb.on('file', (field, stream, info) => {
      name = info.filename || '';
      stream.on('limit', () => { tooBig = true; });
      saving = pipeline(stream, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
      // Busboy waits forever for a file nobody is reading any more, so 'close' never comes
      saving.catch((e) => {
        if (parseFailed) return; // already answered
        console.error('video upload:', e);
        req.unpipe(bb);
        req.resume(); // read the rest, so the browser gets the answer
        reject(new HttpError(507, "The server couldn't save the video. Its disk may be full."));
      });
    });
    bb.on('error', () => {
      parseFailed = true;
      reject(new HttpError(400, 'The upload could not be read.'));
    });
    req.on('aborted', () => bb.destroy(new Error('aborted')));
    bb.on('close', async () => {
      try {
        if (!saving) throw new HttpError(400, 'No file was uploaded.');
        await saving;
        if (tooBig) throw new HttpError(413, `Videos must be under ${Math.round(maxBytes / 1048576)} MB.`);
        resolve({ name, language });
      } catch (e) {
        reject(e);
      }
    });
    req.pipe(bb);
  });
}

function currentUser(req) {
  return auth.getSession(cookies(req)[auth.COOKIE]);
}

function requireRole(req, ...roles) {
  const s = currentUser(req);
  if (!s) throw new HttpError(401, 'Please sign in.');
  if (s.mustChangePassword) throw new HttpError(403, 'Choose a new password first.');
  if (!roles.includes(s.role)) throw new HttpError(403, roles.length === 1 ? 'Admins only.' : "Your account can't do that.");
  return s;
}

const requireImporter = (req) => requireRole(req, 'admin', 'importer');
const requireAdmin = (req) => requireRole(req, 'admin');

function adminSettings() {
  return {
    appearance: settings.appearance(),
    defaults: settings.DEFAULT_APPEARANCE,
    ai: { ...settings.aiSettings(), key: settings.keyStatus() },
    options: {
      colors: settings.COLORS,
      themes: settings.THEMES,
      contrast: settings.CONTRAST,
      fonts: settings.FONTS,
      radius: settings.RADIUS,
      models: settings.MODELS,
      efforts: settings.EFFORTS,
      roles: auth.ROLES
    }
  };
}

// For signed-in users: the languages imports can be translated into, the largest file they can
// upload, and the largest video this site can read, left out without the video tools
async function importSupport() {
  const languages = Object.entries(LANGUAGES).map(([code, name]) => ({ code, name }));
  const uploadMb = config.maxUploadBytes / 1048576;
  return { languages, uploadMb, ...((await findTools()).upload ? { videoUploadMb: Math.round(config.maxVideoBytes / 1048576) } : {}) };
}

// The language an import asked for, or '' to keep the recipe's own
function chosenLanguage(value) {
  if (!value) return '';
  if (!Object.hasOwn(LANGUAGES, value)) throw new HttpError(400, "Recipes can't be translated into that language.");
  return value;
}

/* ---------- routes ---------- */

let importsRunning = 0;
const MAX_IMPORTS = 4;

// Videos are counted apart: they can take many minutes, mostly waiting for their turn,
// and shouldn't keep quick imports out
let videosRunning = 0;
const MAX_VIDEOS = 4;

function takeVideoPlace() {
  if (videosRunning >= MAX_VIDEOS) throw new HttpError(503, 'Several videos are already being imported. Try again in a few minutes.');
  videosRunning++;
}

// Runs a video import in the background and answers with its id. The caller has taken a
// place with takeVideoPlace(); it's given back, and `cleanUp` runs, once the job is finished.
function sendVideoJob(res, user, what, work, cleanUp = () => {}) {
  const { id, done } = startJob(user.username, async (onStage) => {
    const result = await work(onStage);
    console.log(`import by ${user.username}: ${what} -> ${result.method}`);
    return result;
  }, (e) => {
    if (e instanceof ImportError || e instanceof DemoLimitError) return e.message;
    console.error(`video import by ${user.username}: ${what}:`, e);
    return 'Something went wrong on the server.';
  });
  done.finally(async () => {
    videosRunning--;
    await cleanUp();
  });
  send(res, 202, { job: id });
}

const routes = {
  'GET /api/me': async (req, res) => {
    const s = currentUser(req);
    send(res, 200, { user: s ? auth.publicUser(s) : null, demo: config.demo, demoHint: config.demoHint, ...(s ? await importSupport() : {}) });
  },

  'POST /api/login': async (req, res) => {
    const { username, password } = await readJson(req, 16 * 1024);
    const result = await auth.login(username, password, clientIp(req));
    if (result.error === 'rate') throw new HttpError(429, 'Too many failed sign-in attempts. Wait 15 minutes and try again.');
    if (result.error) throw new HttpError(401, 'Wrong user name or password.');
    console.log(`login ok: ${result.user.username} from ${clientIp(req)}`);
    send(res, 200, { user: result.user, ...await importSupport() }, { 'Set-Cookie': auth.sessionCookie(result.token) });
  },

  'POST /api/logout': async (req, res) => {
    auth.logout(cookies(req)[auth.COOKIE]);
    send(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() });
  },

  'POST /api/password': async (req, res) => {
    const s = currentUser(req);
    if (!s) throw new HttpError(401, 'Please sign in.');
    const { current, password } = await readJson(req, 16 * 1024);
    const result = await auth.changePassword(s.username, current, password, clientIp(req), cookies(req)[auth.COOKIE]);
    if (result.error === 'rate') throw new HttpError(429, 'Too many failed attempts. Wait 15 minutes and try again.');
    console.log(`password changed: ${s.username} from ${clientIp(req)}`);
    send(res, 200, { user: result.user });
  },

  'POST /api/import': async (req, res) => {
    const user = requireImporter(req);
    if (importsRunning >= MAX_IMPORTS) throw new HttpError(503, 'Several imports are already running. Try again in a moment.');
    importsRunning++;
    const ip = clientIp(req);
    const opts = { beforeClaude: () => checkDemoAiImport(ip) };
    try {
      let result;
      let what;
      if (/^multipart\/form-data\b/i.test(req.headers['content-type'] || '')) {
        // One file of any kind, or several photos of the same recipe
        const { files, fields } = await readUploads(req, { maxFiles: MAX_PHOTOS });
        opts.language = chosenLanguage(fields.language);
        if (files.length > 1) {
          what = `${files.length} photos (${files.reduce((n, f) => n + f.buffer.length, 0)} bytes)`;
          result = await importPhotos(files.map((f) => f.buffer), opts);
        } else {
          const [file] = files;
          what = `file ${file.filename ? logText(file.filename) : '(unnamed)'} (${file.buffer.length} bytes)`;
          result = await importFile(file.buffer, opts);
        }
      } else {
        const body = await readJson(req, config.maxUploadBytes);
        opts.language = chosenLanguage(body.language);
        if (body.url && isVideoUrl(body.url)) {
          takeVideoPlace();
          return sendVideoJob(res, user, `video ${logText(body.url)}`, (onStage) => importVideoUrl(body.url, { ...opts, onStage }));
        }
        if (body.url) {
          what = `url ${logText(body.url)}`;
          result = await importUrl(body.url, config.maxFetchBytes, opts);
        } else {
          what = `text (${String(body.text || '').length} chars)`;
          result = await importText(body.text, opts);
        }
      }
      console.log(`import by ${user.username}: ${what} -> ${result.method}`);
      send(res, 200, result);
    } finally {
      importsRunning--;
    }
  },

  // nginx asks this before it stores any upload but a video. Each upload route still checks
  // the user itself, and the admin ones check for an admin.
  'GET /api/import/check': async (req, res) => {
    requireImporter(req);
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
  },

  // auth_request only understands 401 and 403, so missing tools are a 403 here
  'GET /api/import/video/check': async (req, res) => {
    requireImporter(req);
    if (!(await findTools()).upload) throw new HttpError(403, "This site can't read video files.");
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
  },

  // Checks the user again: nginx isn't always in front (DEV_STATIC_ROOT, or an older config)
  'POST /api/import/video': async (req, res) => {
    const user = requireImporter(req);
    if (!/^multipart\/form-data\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Expected a file upload.');
    if (!(await findTools()).upload) throw new HttpError(415, "This site can't read video files. Paste the video's caption instead, or import a screenshot of the recipe.");
    takeVideoPlace();
    const ip = clientIp(req);
    let dir = null;
    let started = false;
    try {
      dir = await makeWorkDir();
      const file = path.join(dir, 'upload');
      const upload = await saveUpload(req, file, config.maxVideoBytes);
      const { name } = upload;
      const language = chosenLanguage(upload.language);
      const handle = await fs.open(file);
      const { buffer } = await handle.read(Buffer.alloc(64), 0, 64, 0).finally(() => handle.close());
      if (sniff(buffer).kind !== 'video') throw new HttpError(415, "That file isn't a video this site can read. Use MP4, MOV or WebM.");
      sendVideoJob(res, user, `video file ${name ? logText(name) : '(unnamed)'}`,
        (onStage) => importVideoFile(file, dir, { beforeClaude: () => checkDemoAiImport(ip), onStage, language }), () => removeWorkDir(dir));
      started = true;
    } finally {
      if (!started) {
        videosRunning--;
        if (dir) await removeWorkDir(dir);
      }
    }
  },

  'GET /api/import/job': async (req, res) => {
    const user = requireImporter(req);
    const job = readJob(new URL(req.url, 'http://x').searchParams.get('id') || '', user.username);
    if (!job) throw new HttpError(410, 'That import is no longer running. Please start it again.');
    send(res, 200, job);
  },

  'GET /api/recipes/file': async (req, res) => {
    requireImporter(req);
    const slug = new URL(req.url, 'http://x').searchParams.get('slug') || '';
    send(res, 200, await readRecipeFile(slug));
  },

  'POST /api/recipes': async (req, res) => {
    const user = requireImporter(req);
    const { slug, recipe, overwrite, version } = await readJson(req, 512 * 1024);
    const v = validateRecipe(recipe);
    if (v.errors.length) return send(res, 422, { error: 'The recipe has problems that need fixing first.', errors: v.errors, warnings: v.warnings });
    const saved = overwrite === true
      ? await photos.replaceRecipe(slug, v.recipe, typeof version === 'string' ? version : undefined)
      : await saveRecipe(slug, v.recipe);
    console.log(`saved by ${user.username}: ${saved.file}${overwrite ? ' (replaced)' : ''}`);
    send(res, 201, { ...saved, warnings: v.warnings });
  },

  'POST /api/recipes/photo': async (req, res) => {
    const user = requireImporter(req);
    if (!/^multipart\/form-data\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Expected a file upload.');
    const file = await readUpload(req, photos.MAX_PHOTO_BYTES);
    const slug = String(file.fields.slug || '');
    const result = await photos.setPhoto(slug, file.buffer);
    console.log(`photo by ${user.username}: ${result.image} for ${slug} (${file.buffer.length} bytes)`);
    send(res, 200, result);
  },

  'POST /api/recipes/photo/delete': async (req, res) => {
    const user = requireImporter(req);
    const { slug } = await readJson(req, 16 * 1024);
    const result = await photos.removePhoto(String(slug || ''));
    console.log(`photo removed by ${user.username}: ${slug}`);
    send(res, 200, result);
  },

  'POST /api/recipes/delete': async (req, res) => {
    const user = requireAdmin(req);
    const { slug, version } = await readJson(req, 16 * 1024);
    const result = await photos.deleteRecipe(String(slug || ''), typeof version === 'string' ? version : undefined);
    console.log(`recipe deleted by ${user.username}: ${result.slug}`);
    send(res, 200, result);
  },

  /* ---------- admin ---------- */

  'GET /api/admin/settings': async (req, res) => {
    requireAdmin(req);
    send(res, 200, adminSettings());
  },

  'POST /api/admin/appearance': async (req, res) => {
    const user = requireAdmin(req);
    await settings.saveAppearance(await readJson(req, 64 * 1024));
    console.log(`admin ${user.username}: changed the appearance`);
    send(res, 200, adminSettings());
  },

  'POST /api/admin/favicon': async (req, res) => {
    const user = requireAdmin(req);
    if (!/^multipart\/form-data\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Expected a file upload.');
    const file = await readUpload(req, settings.MAX_FAVICON_BYTES);
    await settings.saveFaviconImage(file.buffer);
    console.log(`admin ${user.username}: uploaded a site icon (${file.buffer.length} bytes)`);
    send(res, 200, adminSettings());
  },

  'POST /api/admin/ai': async (req, res) => {
    const user = requireAdmin(req);
    await settings.saveAi(await readJson(req, 16 * 1024));
    const { model, effort } = settings.aiConfig();
    console.log(`admin ${user.username}: Claude imports now use ${model} at ${effort} effort`);
    send(res, 200, adminSettings());
  },

  // Write-only: the key is never sent back, and never logged.
  'POST /api/admin/api-key': async (req, res) => {
    const user = requireAdmin(req);
    const { key } = await readJson(req, 16 * 1024);
    await settings.saveApiKey(key);
    console.log(`admin ${user.username}: ${key ? 'set' : 'removed'} the Anthropic API key`);
    send(res, 200, adminSettings());
  },

  'POST /api/admin/api-key/test': async (req, res) => {
    requireAdmin(req);
    await testKey();
    send(res, 200, { ok: true });
  },

  'GET /api/admin/users': async (req, res) => {
    requireAdmin(req);
    send(res, 200, { users: await auth.listUsers() });
  },

  'POST /api/admin/users': async (req, res) => {
    const user = requireAdmin(req);
    const { username, password, role } = await readJson(req, 16 * 1024);
    const created = await auth.createUser({ username, password, role, temporary: true });
    console.log(`admin ${user.username}: added ${created.username} (${created.role})`);
    send(res, 201, { users: await auth.listUsers() });
  },

  'POST /api/admin/users/update': async (req, res) => {
    const user = requireAdmin(req);
    const { username, role, password } = await readJson(req, 16 * 1024);
    const changes = {};
    if (role !== undefined) changes.role = role;
    if (password !== undefined) changes.password = password;
    const what = Object.keys(changes).join(' and ');
    if (!what) throw new HttpError(400, 'Nothing to change.');
    // A password set for someone else is temporary: they choose their own at next sign-in.
    // Resetting your own keeps you signed in here but signs out your other sessions.
    if (password !== undefined) changes.temporary = username !== user.username;
    await auth.updateUser(String(username || ''), changes, { keepToken: cookies(req)[auth.COOKIE] });
    console.log(`admin ${user.username}: changed ${what} for ${username}`);
    send(res, 200, { users: await auth.listUsers() });
  },

  'POST /api/admin/users/delete': async (req, res) => {
    const user = requireAdmin(req);
    const { username } = await readJson(req, 16 * 1024);
    if (username === user.username) throw new HttpError(409, "You can't remove your own account.");
    await auth.deleteUser(String(username || ''));
    console.log(`admin ${user.username}: removed ${username}`);
    send(res, 200, { users: await auth.listUsers() });
  }
};

/* ---------- local testing: serve the static site too ---------- */

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2' };

async function serveStatic(req, res) {
  const root = path.resolve(config.devStaticRoot);
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(root, urlPath);
  if (file !== root && !file.startsWith(root + path.sep)) return send(res, 404, { error: 'Not found' });
  try {
    const stat = await fs.stat(file);
    if (stat.isDirectory()) {
      if (urlPath.replace(/\/$/, '').endsWith('/recipes')) {
        // Emulates nginx "autoindex_format json" for the recipe folder
        const entries = await fs.readdir(file, { withFileTypes: true });
        return send(res, 200, entries.filter((e) => !e.name.startsWith('.')).map((e) => ({ name: e.name, type: e.isDirectory() ? 'directory' : 'file' })));
      }
      return serveStatic({ ...req, url: urlPath.replace(/\/?$/, '/index.html') }, res);
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(await fs.readFile(file));
  } catch {
    send(res, 404, { error: 'Not found' });
  }
}

/* ---------- server ---------- */

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://x').pathname;
  try {
    if (!pathname.startsWith('/api/')) {
      if (config.devStaticRoot && req.method === 'GET') return await serveStatic(req, res);
      throw new HttpError(404, 'Not found.');
    }
    const handler = routes[`${req.method} ${pathname}`];
    if (!handler) throw new HttpError(404, 'Not found.');
    if (req.method === 'POST' && req.headers['x-requested-with'] !== 'nammet') throw new HttpError(403, 'Missing request header.');
    if (demoBlocked(`${req.method} ${pathname}`)) {
      if (!currentUser(req)) throw new HttpError(401, 'Please sign in.');
      throw new HttpError(403, 'Disabled in the demo.');
    }
    await handler(req, res);
  } catch (e) {
    const known = [HttpError, ImportError, SaveError, LlmError, settings.SettingsError, auth.UserError, photos.PhotoError, DemoLimitError];
    const status = known.some((k) => e instanceof k) ? e.status : 500;
    if (status === 500) console.error(`${req.method} ${pathname}:`, e);
    if (!res.headersSent) send(res, status, status === 500 ? { error: 'Something went wrong on the server.' } : { error: e.message, ...e.data });
  }
});

await settings.loadSettings();

server.requestTimeout = 120_000;
server.listen(config.port, config.host, () => {
  console.log(`nammet-api listening on http://${config.host}:${config.port}`);
  console.log(`recipes: ${path.resolve(config.recipesDir)}  photos: ${path.resolve(config.photosDir)}  users: ${path.resolve(config.usersFile)}`);
  console.log(`settings: ${path.resolve(config.settingsFile)}  theme: ${path.resolve(config.themeDir)}`);
  if (config.demo) console.log('Demo mode: recipes, photos, the appearance, users, passwords, the API key and the model are read-only.');
  if (config.devStaticRoot) console.log(`dev mode: also serving ${path.resolve(config.devStaticRoot)}`);
  if (!settings.keyStatus().set) console.log('No Anthropic API key is set: PDF, photo and plain-text imports are disabled until one is added.');
});
