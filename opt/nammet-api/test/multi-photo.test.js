// Run with: npm test   (no network or API key needed: a local server plays Anthropic's API)
// Importing several photos of one recipe, over HTTP: server.js runs as a child process with
// its files in a temp folder.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nammet-photos-'));
const requests = [];
let separate = false;
const answer = () => ({
  is_recipe: true, separate_recipes: separate, title: 'Fish pie', description: null, servings: 4, time: null, tags: ['fish'], source: null,
  ingredient_groups: [{ heading: null, items: [{ amount: '500', unit: 'g', name: 'cod', note: null }] }],
  steps: [{ title: null, text: 'Bake the pie.', timer_seconds: null }], notes: []
});
const claude = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'test', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: JSON.stringify(answer()) }] }));
  });
});
await new Promise((resolve) => { claude.listen(0, '127.0.0.1', resolve); });

const port = 40000 + Math.floor(Math.random() * 20000);
const env = {
  ...process.env,
  DEMO_MODE: 'true', // so the allowance can be counted
  DEMO_AI_IMPORTS: '4',
  DEMO_AI_IMPORTS_TOTAL: '100',
  HOST: '127.0.0.1',
  PORT: String(port),
  COOKIE_SECURE: 'false',
  USERS_FILE: path.join(tmp, 'users.json'),
  SETTINGS_FILE: path.join(tmp, 'settings.json'),
  THEME_DIR: path.join(tmp, 'theme'),
  RECIPES_DIR: path.join(tmp, 'recipes'),
  PHOTOS_DIR: path.join(tmp, 'photos'),
  ANTHROPIC_API_KEY: 'test-key',
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${claude.address().port}`,
  MAX_UPLOAD_MB: '1',
  DEV_STATIC_ROOT: ''
};
process.env.USERS_FILE = env.USERS_FILE;
const auth = await import('../auth.js');

const PASSWORD = 'Photo-pass-1234';
let server;
let cookie;

// Only the first bytes matter here: nothing decodes the photo
const jpeg = (text, size = 40) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(text), Buffer.alloc(size)]);
const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.from('page')]);

async function importAll(files, fields = {}) {
  requests.length = 0;
  const form = new FormData();
  files.forEach((f, i) => form.append('file', new Blob([f]), `page-${i + 1}.jpg`));
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  const res = await fetch(`http://127.0.0.1:${port}/api/import`, { method: 'POST', headers: { 'X-Requested-With': 'nammet', Cookie: cookie }, body: form, signal: AbortSignal.timeout(10_000) });
  return { status: res.status, body: await res.json() };
}

// An upload whose body stops partway through the file. With `missing` bytes still promised,
// the connection is dropped once the service has started reading; with none, it's answered.
function cutOff(missing = 0) {
  const body = '--X\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\nabc';
  return new Promise((resolve, reject) => {
    let answer = '';
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`POST /api/import HTTP/1.1\r\nHost: localhost\r\nX-Requested-With: nammet\r\nCookie: ${cookie}\r\nContent-Type: multipart/form-data; boundary=X\r\nContent-Length: ${body.length + missing}\r\nConnection: close\r\n\r\n${body}`);
      if (missing) setTimeout(() => socket.destroy(), 100);
    });
    socket.setTimeout(5000, () => socket.destroy(new Error('no answer')));
    socket.on('data', (c) => { answer += c; });
    socket.on('error', reject);
    socket.on('close', () => resolve(answer));
  });
}

before(async () => {
  for (const dir of ['theme', 'recipes', 'photos']) await fs.mkdir(path.join(tmp, dir));
  await auth.createUser({ username: 'ann', password: PASSWORD, role: 'importer' });
  server = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const res = await fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', headers: { 'X-Requested-With': 'nammet', 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'ann', password: PASSWORD }) });
  cookie = res.headers.get('set-cookie').split(';')[0];
});

after(async () => {
  server?.kill();
  claude.close();
  claude.closeAllConnections();
  await fs.rm(tmp, { recursive: true, force: true });
});

test('uploads that are refused never reach Claude', async () => {
  const cases = [
    [[jpeg('a'), Buffer.from('%PDF-1.7')], 415, /Only photos can be imported together/],
    [[jpeg('a'), Buffer.from('\0\0\0\x18ftypheic', 'latin1')], 415, /Photo 2 is a HEIC photo/],
    [Array(7).fill(jpeg('a')), 413, /Up to 6 photos/],
    [[jpeg('a', 600_000), jpeg('b', 600_000)], 413, /under 1 MB in total/],
    [[jpeg('a', 1_200_000)], 413, /under 1 MB\.$/]
  ];
  for (const [files, status, message] of cases) {
    const res = await importAll(files);
    assert.equal(res.status, status);
    assert.match(res.body.error, message);
    assert.equal(requests.length, 0);
  }
});

test('several photos make one request, labelled and in order', async () => {
  const { status, body } = await importAll([jpeg('one'), png, jpeg('three')], { language: 'fr' });
  assert.equal(status, 200);
  assert.deepEqual([body.method, body.recipe.title, body.slug, body.warnings], ['claude', 'Fish pie', 'fish-pie', []]);
  assert.equal(requests.length, 1);
  const [{ system, messages: [{ content }], output_config: { format } }] = requests;
  assert.deepEqual(content.map((c) => c.text || c.source.media_type), ['Photo 1:', 'image/jpeg', 'Photo 2:', 'image/png', 'Photo 3:', 'image/jpeg', 'Convert the recipe in these 3 photos.']);
  assert.deepEqual([content[1], content[3], content[5]].map((c) => Buffer.from(c.source.data, 'base64')), [jpeg('one'), png, jpeg('three')]);
  assert.match(system, /several photos of the same recipe/);
  assert.match(system, /Write the recipe in French/);
  assert.ok(format.schema.required.includes('separate_recipes'));
});

test('photos of different recipes come back with a warning', async () => {
  separate = true;
  const { body } = await importAll([jpeg('one'), jpeg('two')]);
  separate = false;
  assert.ok(body.warnings.some((w) => /different recipes/.test(w)));
});

test('one photo is asked about as before, and each import counts once in the demo', async () => {
  const { status } = await importAll([jpeg('one')]);
  assert.equal(status, 200);
  assert.deepEqual(requests[0].messages[0].content.map((c) => c.type), ['image', 'text']);
  assert.doesNotMatch(requests[0].system, /several photos/);

  // The fourth import of the four allowed, though six photos were sent before it
  assert.equal((await importAll([jpeg('one'), jpeg('two')])).status, 200);
  assert.equal((await importAll([jpeg('one'), jpeg('two')])).status, 429);
  assert.equal(requests.length, 0);
});

test('an upload cut off partway is refused, and the service keeps running', async () => {
  assert.match(await cutOff(), /^HTTP\/1\.1 400 [^]*The upload could not be read/);
  assert.equal(server.exitCode, null);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/me`)).status, 200);
});

test("abandoned uploads don't keep their import places", async () => {
  for (let i = 0; i < 4; i++) await cutOff(1000); // MAX_IMPORTS in server.js
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  const { status, body } = await importAll([Buffer.from('{"title":"Toast","ingredients":[{"name":"bread"}],"steps":["Toast it."]}')]);
  assert.equal(status, 200, body.error);
});
