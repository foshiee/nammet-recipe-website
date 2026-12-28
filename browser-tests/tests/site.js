// The `site` fixture: a private copy of the site with the real service running it, for one
// test. Nothing is written to the repo's own recipes, photos or theme.
//
// The page is served with the Content-Security-Policy from the nginx config, which the
// service's dev mode doesn't send, and a test fails if the page breaks that policy or throws.
// The service has no API key, so tests that need Claude answer /api/import themselves.

import { test as base, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUser } from '../../opt/nammet-api/auth.js';

export { expect };

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const www = path.join(repo, 'var/www/nammet');
export const PHOTO = path.join(www, 'photos/example-recipe.jpg'); // 1200x800
export const PASSWORD = 'Browser-test-1';

const conf = await fs.readFile(path.join(repo, 'etc/nginx/conf.d/nginx-nammet.conf'), 'utf8');
const CSP = conf.match(/add_header Content-Security-Policy "([^"]+)"/)[1];

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

// Returns a function that stops the service, and throws its log if it had already stopped by
// itself: a crash can otherwise look like a page that didn't do what the test expected.
async function startServer(env) {
  const server = spawn(process.execPath, ['server.js'], { cwd: path.join(repo, 'opt/nammet-api'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  let stopping = false;
  const closed = new Promise((resolve) => server.once('close', (code, signal) => resolve(code ?? signal)));
  const crashed = closed.then((why) => {
    if (!stopping) throw new Error(`The service stopped by itself (${why}):\n${log}`);
  });
  crashed.catch(() => {}); // reported by whoever awaits it
  const listening = new Promise((resolve) => {
    const read = (chunk) => {
      log += chunk;
      if (log.includes('listening')) resolve();
    };
    server.stdout.on('data', read);
    server.stderr.on('data', read);
  });
  await Promise.race([listening, crashed]);
  return async () => {
    stopping = server.exitCode === null && server.signalCode === null;
    if (stopping) server.kill();
    await crashed;
  };
}

export const test = base.extend({
  // An admin (`admin`) and an importer (`importer`), hashed once for each worker
  usersFile: [async ({}, use) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nammet-users-'));
    const file = path.join(dir, 'users.json');
    for (const role of ['admin', 'importer']) await createUser({ username: role, password: PASSWORD, role }, file);
    await use(file);
    await fs.rm(dir, { recursive: true });
  }, { scope: 'worker' }],

  site: async ({ usersFile }, use) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nammet-browser-'));
    let stop = async () => {};
    try {
      const root = path.join(dir, 'www');
      for (const d of ['recipes', 'photos', 'theme']) await fs.mkdir(path.join(root, d), { recursive: true });
      for (const f of ['index.html', 'app.js', 'style.css', 'fonts', 'recipes/example-recipe.json', 'photos/example-recipe.jpg']) {
        await fs.cp(path.join(www, f), path.join(root, f), { recursive: true });
      }
      await fs.copyFile(usersFile, path.join(dir, 'users.json'));

      const port = await freePort();
      stop = await startServer({
        PATH: process.env.PATH,
        HOST: '127.0.0.1',
        PORT: String(port),
        COOKIE_SECURE: 'false',
        VIDEO_TOOLS: 'false',
        DEV_STATIC_ROOT: root,
        RECIPES_DIR: path.join(root, 'recipes'),
        PHOTOS_DIR: path.join(root, 'photos'),
        THEME_DIR: path.join(root, 'theme'),
        USERS_FILE: path.join(dir, 'users.json'),
        SETTINGS_FILE: path.join(dir, 'settings.json')
      });

      const recipeFile = (slug) => path.join(root, 'recipes', slug + '.json');
      await use({
        url: `http://127.0.0.1:${port}`,
        photos: () => fs.readdir(path.join(root, 'photos')),
        recipe: async (slug) => JSON.parse(await fs.readFile(recipeFile(slug), 'utf8')),
        writeRecipe: (slug, recipe) => fs.writeFile(recipeFile(slug), JSON.stringify(recipe)),
        hasRecipe: (slug) => fs.access(recipeFile(slug)).then(() => true, () => false)
      });
    } finally {
      try {
        await stop();
      } finally {
        await fs.rm(dir, { recursive: true });
      }
    }
  },

  baseURL: async ({ site }, use) => use(site.url),

  page: async ({ page, site }, use) => {
    const problems = [];
    page.on('pageerror', (e) => problems.push(e.message));
    page.on('console', (m) => { if (/content security policy/i.test(m.text())) problems.push(m.text()); });
    await page.route(site.url + '/', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': CSP } });
    });
    await use(page);
    expect(problems, 'errors on the page').toEqual([]);
  }
});

// Opens the site already signed in, without going through the form. For the first page of a
// test: changing only the #/ part of the address later doesn't reload the page.
export async function openAs(page, username, hash = '#/') {
  const res = await page.request.post('/api/login', { headers: { 'X-Requested-With': 'nammet' }, data: { username, password: PASSWORD } });
  expect(res.ok()).toBe(true);
  await page.goto('/' + hash);
  await expect(page.getByText(`Signed in as ${username}`)).toBeVisible();
}

export async function signIn(page, username, password) {
  await page.getByLabel('User name').fill(username);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}
