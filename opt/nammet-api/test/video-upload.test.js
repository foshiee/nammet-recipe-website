// Run with: npm test   (no network, API key or video tools needed)
// The video upload and job routes, over HTTP: server.js runs as a child process with its
// files in a temp folder, and shell scripts play the video tools.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nammet-upload-'));
const toolsDir = path.join(tmp, 'tools');
const workDir = path.join(tmp, 'work');
const hold = path.join(tmp, 'hold'); // while this exists, the stand-in ffprobe waits
const port = 40000 + Math.floor(Math.random() * 20000);
const env = {
  ...process.env,
  DEMO_MODE: '',
  HOST: '127.0.0.1',
  PORT: String(port),
  COOKIE_SECURE: 'false',
  USERS_FILE: path.join(tmp, 'users.json'),
  SETTINGS_FILE: path.join(tmp, 'settings.json'),
  THEME_DIR: path.join(tmp, 'theme'),
  RECIPES_DIR: path.join(tmp, 'recipes'),
  PHOTOS_DIR: path.join(tmp, 'photos'),
  ANTHROPIC_API_KEY: 'test-key', // never used: every video here fails before Claude is asked
  VIDEO_TOOLS: 'true',
  VIDEO_TOOLS_DIR: toolsDir,
  VIDEO_TMP_DIR: workDir,
  MAX_UPLOAD_MB: '3',
  MAX_VIDEO_UPLOAD_MB: '2',
  DEV_STATIC_ROOT: ''
};
process.env.USERS_FILE = env.USERS_FILE;
const auth = await import('../auth.js');

const base = `http://127.0.0.1:${port}/api/`;
const PASSWORD = 'Video-pass-1234';
const cookies = {};
let server;

const call = (user, route, options = {}) => fetch(base + route, {
  signal: AbortSignal.timeout(10_000), ...options,
  headers: { 'X-Requested-With': 'nammet', ...(user ? { Cookie: cookies[user] } : {}), ...options.headers }
});
const post = (user, route, body) => call(user, route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function video(bytes) {
  const b = Buffer.alloc(bytes);
  b.write('\0\0\0\x18ftypisom', 0, 'latin1');
  return b;
}
function upload(user, buffer = video(1000)) {
  const form = new FormData();
  form.append('file', new Blob([buffer]), 'dinner.mp4');
  return call(user, 'import/video', { method: 'POST', body: form });
}

async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => { setTimeout(r, 50); });
  }
  assert.fail(`timed out: ${what}`);
}
const workDirIsEmpty = () => until(async () => !(await fs.readdir(workDir)).length, 'temporary folders are deleted');
const plainImport = () => post('ann', 'import', { text: JSON.stringify({ title: 'Soup', ingredients: [{ name: 'water' }], steps: ['Boil.'] }) });

before(async () => {
  for (const dir of ['tools', 'work', 'theme', 'recipes', 'photos']) await fs.mkdir(path.join(tmp, dir));
  await fs.writeFile(path.join(toolsDir, 'whisper-model.bin'), 'model');
  for (const name of ['ffmpeg', 'whisper-cli']) await fs.writeFile(path.join(toolsDir, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await fs.writeFile(path.join(toolsDir, 'ffprobe'), `#!/bin/sh\nwhile [ -e '${hold}' ]; do sleep 0.05; done\nexit 1\n`, { mode: 0o755 });
  for (const username of ['ann', 'bob']) await auth.createUser({ username, password: PASSWORD, role: 'importer' });
  await auth.createUser({ username: 'new', password: PASSWORD, role: 'importer', temporary: true });

  // No file over 1 MB can be written, which stands in for a full disk
  server = spawn('bash', ['-c', "trap '' XFSZ; ulimit -f 1024; exec \"$0\" server.js", process.execPath], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server didn't start:\n${log}`)), 10_000);
    const read = (c) => {
      log += c;
      if (log.includes('listening')) { clearTimeout(timer); resolve(); }
    };
    server.stdout.on('data', read);
    server.stderr.on('data', read);
    server.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited (${code}):\n${log}`)); });
  });
  for (const username of ['ann', 'bob', 'new']) {
    const res = await post(null, 'login', { username, password: PASSWORD });
    assert.equal(res.status, 200);
    cookies[username] = res.headers.get('set-cookie').split(';')[0];
  }
});

after(async () => {
  await fs.rm(hold, { force: true });
  server?.kill();
  await fs.rm(tmp, { recursive: true, force: true });
});

test('uploads need a signed-in user and a real video under the limit', async () => {
  assert.equal((await upload(null)).status, 401);
  assert.equal((await upload('ann', Buffer.from('just text'))).status, 415);
  const empty = new FormData();
  empty.append('note', 'no file');
  assert.equal((await call('ann', 'import/video', { method: 'POST', body: empty })).status, 400);
  await workDirIsEmpty();
});

test('an unknown language is refused', async () => {
  assert.equal((await post('ann', 'import', { text: 'Soup', language: 'xx' })).status, 400);
  assert.equal((await post('ann', 'import', { text: 'Soup', language: 'constructor' })).status, 400);
  const form = new FormData();
  form.append('language', 'xx');
  form.append('file', new Blob([video(1000)]), 'dinner.mp4');
  assert.equal((await call('ann', 'import/video', { method: 'POST', body: form })).status, 400);
  assert.ok((await (await call('ann', 'me')).json()).languages.some((l) => l.code === 'en'));
  await workDirIsEmpty();
});

test('the check nginx makes before taking in a file', async () => {
  assert.equal((await call(null, 'import/check')).status, 401);
  assert.equal((await call('ann', 'import/check')).status, 204);
  assert.equal((await call('new', 'import/check')).status, 403, 'a temporary password');
});

test('MAX_UPLOAD_MB sets the limit, and the browser is told what it is', async () => {
  const recipe = JSON.stringify({ title: 'Soup', ingredients: [{ name: 'water' }], steps: ['Boil.'] });
  const send = async (mb) => {
    const form = new FormData();
    form.append('file', new Blob([recipe.padEnd(mb * 1024 * 1024)]), 'soup.json');
    return call('ann', 'import', { method: 'POST', body: form });
  };
  assert.equal((await (await call('ann', 'me')).json()).uploadMb, 3);
  assert.equal((await (await call(null, 'me')).json()).uploadMb, undefined);
  assert.equal((await send(2.9)).status, 200);
  const res = await send(3.1);
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, 'Files must be under 3 MB.');
});

test('the check nginx makes before taking in a video', async () => {
  const check = async (user) => (await call(user, 'import/video/check')).status;
  assert.equal(await check(null), 401);
  assert.equal(await check('ann'), 204);
  const model = path.join(toolsDir, 'whisper-model.bin');
  await fs.rename(model, `${model}-away`);
  try {
    assert.equal(await check('ann'), 403, 'no video tools');
  } finally {
    await fs.rename(`${model}-away`, model);
  }
});

// More failures than there are places, so any that aren't given back show up as a 503
test('a video that cannot be saved gets an answer, and gives its place back', async () => {
  for (let i = 0; i < 5; i++) {
    const res = await upload('ann', video(1.9 * 1024 * 1024));
    assert.equal(res.status, 507);
    assert.match((await res.json()).error, /couldn't save the video/);
  }
  await workDirIsEmpty();
  assert.equal((await plainImport()).status, 200);
});

test('failing to make the temporary folder gives the place back', async () => {
  await fs.rename(workDir, `${workDir}-away`);
  try {
    for (let i = 0; i < 5; i++) assert.equal((await upload('ann')).status, 500);
  } finally {
    await fs.rename(`${workDir}-away`, workDir);
  }
});

test('videos have their own limit, and their jobs belong to whoever started them', async () => {
  await fs.writeFile(hold, '');
  const jobs = [];
  for (let i = 0; i < 4; i++) {
    const res = await upload('ann');
    assert.equal(res.status, 202);
    jobs.push((await res.json()).job);
  }
  assert.equal((await upload('ann')).status, 503);
  assert.equal((await post('ann', 'import', { url: 'https://youtu.be/dQw4w9WgXcQ' })).status, 503);
  assert.equal((await plainImport()).status, 200, 'other imports still run');

  assert.equal((await (await call('ann', `import/job?id=${jobs[0]}`)).json()).state, 'running');
  assert.equal((await call('bob', `import/job?id=${jobs[0]}`)).status, 410);
  assert.equal((await call(null, `import/job?id=${jobs[0]}`)).status, 401);

  await fs.rm(hold);
  for (const id of jobs) {
    let job;
    await until(async () => { job = await (await call('ann', `import/job?id=${id}`)).json(); return job.state !== 'running'; }, 'the job finishes');
    assert.deepEqual(job, { state: 'failed', error: "That video couldn't be read. It may be damaged or in an unusual format." });
  }
  await workDirIsEmpty();
  assert.equal((await upload('ann')).status, 202, 'finished jobs give their places back');
});
