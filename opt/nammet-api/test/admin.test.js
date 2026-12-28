// Run with: npm test   (no network or API key needed)
// Settings, theme generation and user management, against files in a temp folder.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nammet-admin-'));
process.env.SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.THEME_DIR = path.join(tmp, 'theme');
process.env.USERS_FILE = path.join(tmp, 'users.json');
process.env.ANTHROPIC_API_KEY = 'sk-ant-from-env-0000000000000000wxyz';
delete process.env.MODEL;
delete process.env.EFFORT;

// Imported after the environment is set, because config.js reads it once
const settings = await import('../settings.js');
const auth = await import('../auth.js');

before(async () => {
  await fs.mkdir(process.env.THEME_DIR);
  await settings.loadSettings();
});

after(() => fs.rm(tmp, { recursive: true, force: true }));

const appearance = (changes = {}) => ({ ...structuredClone(settings.DEFAULT_APPEARANCE), ...changes });

test('appearance validation', () => {
  assert.deepEqual(settings.validateAppearance(appearance()), settings.DEFAULT_APPEARANCE);

  const injected = appearance();
  injected.colors.light.bg = '#fff;}body{display:none';
  assert.throws(() => settings.validateAppearance(injected), /colour/);

  assert.throws(() => settings.validateAppearance(appearance({ fonts: { heading: 'Comic Sans', body: 'system-sans' } })), /font/);
  for (const radius of ['3px', '8', 3.5, -1, 25]) {
    assert.throws(() => settings.validateAppearance(appearance({ radius })), /Corner/);
  }
  assert.equal(settings.validateAppearance(appearance({ radius: 0 })).radius, 0);
  assert.equal(settings.validateAppearance(appearance({ radius: 24 })).radius, 24);
  assert.throws(() => settings.validateAppearance(appearance({ siteName: 'x'.repeat(61) })), /site name/);
  assert.throws(() => settings.validateAppearance(appearance({ siteName: '   ' })), /site name/);
  assert.throws(() => settings.validateAppearance(appearance({ favicon: { type: 'emoji', value: 'way too long here' } })), /icon/);
  // An uploaded image can only be kept, not invented
  assert.throws(() => settings.validateAppearance(appearance({ favicon: { type: 'image', file: '../../etc/passwd' } })), /icon/);
});

test('colour themes and contrast', () => {
  for (const [key, theme] of Object.entries(settings.THEMES)) {
    assert.deepEqual(Object.keys(theme.colors.light).sort(), Object.keys(settings.COLORS).sort(), key);
    for (const scheme of ['light', 'dark']) {
      for (const p of settings.CONTRAST.pairs) {
        const ratio = settings.contrastRatio(theme.colors[scheme][p.fg], theme.colors[scheme][p.bg]);
        assert.ok(ratio >= settings.CONTRAST.warn, `${key} ${scheme}: ${p.label} is ${ratio.toFixed(2)}:1`);
      }
    }
    const a = settings.validateAppearance(appearance({ theme: key, colors: structuredClone(theme.colors) }));
    assert.equal(a.theme, key);
  }
  assert.equal(settings.contrastRatio('#000000', '#ffffff').toFixed(1), '21.0');
  assert.throws(() => settings.validateAppearance(appearance({ theme: 'neon' })), /theme/);

  // A tweaked theme keeps its name; an unreadable one can't be saved
  const tweaked = appearance({ theme: 'sage' });
  tweaked.colors.light.accent = '#1d4ed8';
  assert.equal(settings.validateAppearance(tweaked).theme, 'sage');
  const unreadable = appearance();
  unreadable.colors.dark.ink = '#20282c';
  assert.throws(() => settings.validateAppearance(unreadable), /Text on the page in dark mode is too hard to read/);
  assert.equal(settings.validateAppearance(unreadable, undefined, { checkContrast: false }).colors.dark.ink, '#20282c');
});

test('colourblind themes keep accent and errors apart', () => {
  // Machado, Oliveira & Fernandes (2009) simulation matrices at full severity, for linear RGB
  const SIM = {
    protanopia: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
    deuteranopia: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
    tritanopia: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.303900]]
  };
  // Each theme and the types its note names
  const COLOURBLIND = { 'blue-orange': ['protanopia', 'deuteranopia'], 'teal-crimson': ['tritanopia'] };

  const linear = (hex) => [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const simulate = (rgb, m) => m.map((row) => Math.min(1, Math.max(0, row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2])));
  const lab = ([r, g, b]) => {
    const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
    const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
    const y = f(0.2126 * r + 0.7152 * g + 0.0722 * b);
    const z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
  };
  const deltaE = (a, b) => Math.hypot(...lab(a).map((v, i) => v - lab(b)[i]));

  for (const [key, types] of Object.entries(COLOURBLIND)) {
    assert.ok(settings.THEMES[key].note.toLowerCase().includes(types[0]), key);
    for (const scheme of ['light', 'dark']) {
      const { accent, danger } = settings.THEMES[key].colors[scheme];
      for (const type of types) {
        const d = deltaE(simulate(linear(accent), SIM[type]), simulate(linear(danger), SIM[type]));
        assert.ok(d >= 40, `${key} ${scheme} ${type}: accent and danger are ΔE ${d.toFixed(1)} apart`);
      }
      // Still apart without any colour vision
      const ratio = settings.contrastRatio(accent, danger);
      assert.ok(ratio >= 1.3, `${key} ${scheme}: accent and danger lightness ratio is ${ratio.toFixed(2)}`);
    }
  }
});

test('theme css and favicon', () => {
  const css = settings.renderThemeCss(settings.DEFAULT_APPEARANCE);
  assert.match(css, /--accent: #b23218;/);
  assert.match(css, /prefers-color-scheme: dark[\s\S]*:root:not\(\[data-theme="light"\]\) \{[^}]*--accent: #ee7b5e;/);
  assert.match(css, /:root\[data-theme="dark"\] \{[^}]*--accent: #ee7b5e;/);
  assert.match(css, /--font-heading: Besley,/);
  assert.match(css, /--highlight: #f3cd4f;/);
  assert.match(css, /--radius: 2px;/);

  const svg = settings.renderEmojiFavicon('<&">');
  assert.ok(!svg.includes('<&">'));
  assert.match(svg, /&#60;&#38;&#34;&#62;/);
  // A letter or two becomes a tile in the accent colour
  const tile = settings.renderEmojiFavicon('N', { accent: '#b23218', 'on-accent': '#fcfaf4' });
  assert.match(tile, /<rect[^>]*fill="#b23218"/);
  assert.match(tile, /fill="#fcfaf4">N<\/text>/);
});

test('favicon sniffing', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  assert.equal(settings.sniffImage(png), 'png');
  assert.equal(settings.sniffImage(Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), Buffer.alloc(8)])), 'webp');
  assert.throws(() => settings.sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')), /PNG, ICO or WebP/);
  assert.throws(() => settings.sniffImage(Buffer.concat([png, Buffer.alloc(settings.MAX_FAVICON_BYTES)])), /under/);
});

test('saving appearance writes the public theme files', async () => {
  await settings.saveAppearance(appearance({ siteName: 'Our Kitchen', favicon: { type: 'emoji', value: '🥕' }, radius: 14 }));
  const site = JSON.parse(await fs.readFile(path.join(process.env.THEME_DIR, 'site.json'), 'utf8'));
  assert.equal(site.name, 'Our Kitchen');
  assert.match(site.favicon, /^theme\/favicon\.svg\?v=[0-9a-f]+$/);
  assert.equal(site.thumbnails, false);
  assert.match(await fs.readFile(path.join(process.env.THEME_DIR, 'theme.css'), 'utf8'), /--radius: 14px;/);
  assert.match(await fs.readFile(path.join(process.env.THEME_DIR, 'favicon.svg'), 'utf8'), /🥕/);

  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  await settings.saveFaviconImage(png);
  const files = await fs.readdir(process.env.THEME_DIR);
  assert.ok(files.includes('favicon.png') && !files.includes('favicon.svg'));
  assert.deepEqual(settings.appearance().favicon, { type: 'image', file: 'favicon.png' });

  const saved = JSON.parse(await fs.readFile(process.env.SETTINGS_FILE, 'utf8'));
  assert.equal(saved.appearance.siteName, 'Our Kitchen');

  // Home-page photos: off unless switched on, and only a real true turns them on
  await settings.saveAppearance({ ...settings.appearance(), thumbnails: true });
  assert.equal(JSON.parse(await fs.readFile(path.join(process.env.THEME_DIR, 'site.json'), 'utf8')).thumbnails, true);
  assert.equal(settings.validateAppearance(appearance({ thumbnails: 'yes' })).thumbnails, false);
});

test('a corner style saved before the slider still loads', async () => {
  const saved = JSON.parse(await fs.readFile(process.env.SETTINGS_FILE, 'utf8'));
  saved.appearance.radius = 'subtle';
  // Saved before themes and the contrast check existed
  delete saved.appearance.theme;
  saved.appearance.colors.light.muted = '#c0c0c0';
  // Saved before the highlighter colours existed
  delete saved.appearance.colors.light.highlight;
  delete saved.appearance.colors.dark['line-strong'];
  await fs.writeFile(process.env.SETTINGS_FILE, JSON.stringify(saved));
  await settings.loadSettings();
  assert.equal(settings.appearance().radius, 4);
  assert.equal(settings.appearance().siteName, 'Our Kitchen');
  assert.equal(settings.appearance().theme, 'paper');
  assert.equal(settings.appearance().colors.light.muted, '#c0c0c0');
  assert.equal(settings.appearance().colors.light.highlight, settings.THEMES.paper.colors.light.highlight);
  assert.equal(settings.appearance().colors.dark['line-strong'], settings.THEMES.paper.colors.dark['line-strong']);
});

test('claude settings: admin page overrides the environment', async () => {
  assert.equal(settings.aiConfig().apiKey, process.env.ANTHROPIC_API_KEY);
  assert.deepEqual(settings.keyStatus(), { set: true, source: 'env', last4: 'wxyz' });

  await settings.saveApiKey('sk-ant-from-admin-111111111111111abcd');
  assert.equal(settings.aiConfig().apiKey, 'sk-ant-from-admin-111111111111111abcd');
  assert.deepEqual(settings.keyStatus(), { set: true, source: 'admin', last4: 'abcd' });
  assert.throws(() => settings.saveApiKey('has spaces in it, not a key'), /API key/);

  await settings.saveApiKey('');
  assert.equal(settings.keyStatus().source, 'env');

  assert.equal(settings.aiConfig().model, 'claude-haiku-5-5');
  await settings.saveAi({ model: 'claude-sonnet-5-6', effort: null });
  assert.equal(settings.aiConfig().model, 'claude-sonnet-5-6');
  assert.equal(settings.aiConfig().effort, 'medium');
  assert.equal(settings.aiConfig().fallbacks, true);
  await settings.saveAi({ model: 'claude-haiku-5-5', effort: null });
  assert.equal(settings.aiConfig().fallbacks, false);
  assert.throws(() => settings.validateAi({ model: 'gpt-4' }), /model/);

  // A saved model that's no longer offered moves to the closest one and keeps the effort
  const saved = JSON.parse(await fs.readFile(process.env.SETTINGS_FILE, 'utf8'));
  for (const model of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5-6']) {
    saved.ai = { model, effort: 'high' };
    await fs.writeFile(process.env.SETTINGS_FILE, JSON.stringify(saved));
    await settings.loadSettings();
    assert.equal(settings.aiConfig().model, 'claude-sonnet-5-6');
    assert.equal(settings.aiConfig().effort, 'high');
  }
});

test('user management and roles', async () => {
  await auth.createUser({ username: 'Boss', password: 'Correct horse battery 1!', role: 'admin' });
  await auth.createUser({ username: 'cook', password: 'Correct horse battery 1!', role: 'importer' });
  assert.deepEqual(await auth.listUsers(), [
    { username: 'boss', role: 'admin', mustChangePassword: false },
    { username: 'cook', role: 'importer', mustChangePassword: false }
  ]);

  await assert.rejects(auth.createUser({ username: 'cook', password: 'Correct horse battery 1!', role: 'importer' }), /already/);
  await assert.rejects(auth.createUser({ username: 'new', password: 'short', role: 'importer' }), /at least/);
  await assert.rejects(auth.createUser({ username: 'new', password: 'Correct horse battery 1!', role: 'owner' }), /Role/);

  // Never leave the site without an admin
  await assert.rejects(auth.updateUser('boss', { role: 'importer' }), /only admin/);
  await assert.rejects(auth.deleteUser('boss'), /only admin/);

  const session = await auth.login('cook', 'Correct horse battery 1!', '127.0.0.1');
  assert.equal(session.user.role, 'importer');
  await auth.updateUser('cook', { role: 'admin' });
  assert.equal(auth.getSession(session.token).role, 'admin', 'role changes apply to open sessions');
  await auth.updateUser('boss', { role: 'importer' });

  await auth.updateUser('cook', { password: 'Another long password 2!' });
  assert.equal(auth.getSession(session.token), null, 'a password reset signs the user out');

  await auth.deleteUser('boss');
  assert.deepEqual(await auth.listUsers(), [{ username: 'cook', role: 'admin', mustChangePassword: false }]);

  // A user without a role is an importer; an unknown role can't sign in
  const raw = await auth.readUsers();
  raw.push({ ...raw[0], username: 'norole', role: undefined }, { ...raw[0], username: 'odd', role: 'owner' });
  await auth.writeUsers(raw);
  assert.equal((await auth.login('norole', 'Another long password 2!', '127.0.0.2')).user.role, 'importer');
  assert.equal((await auth.login('odd', 'Another long password 2!', '127.0.0.3')).error, 'invalid');
});

test('password rules', () => {
  assert.equal(auth.passwordProblem('Abcdefgh123!'), '');
  assert.equal(auth.passwordProblem('Ünïcödé-Pässwörd-9'), '');
  for (const weak of ['Abcdefg123!', 'abcdefgh123!', 'ABCDEFGH123!', 'Abcdefghijk!', 'Abcdefgh1234', 'Abcdefgh 123', null]) {
    assert.match(auth.passwordProblem(weak), /at least 12 characters/, String(weak));
  }
});

test('temporary passwords', async () => {
  const flagged = async (name) => (await auth.listUsers()).find((u) => u.username === name).mustChangePassword;

  await auth.createUser({ username: 'temp', password: 'Set by the admin 3!', role: 'importer', temporary: true });
  assert.equal(await flagged('temp'), true);
  const first = await auth.login('temp', 'Set by the admin 3!', '10.0.0.1');
  const other = await auth.login('temp', 'Set by the admin 3!', '10.0.0.1');
  assert.equal(first.user.mustChangePassword, true);
  assert.equal(auth.getSession(first.token).mustChangePassword, true);

  await assert.rejects(auth.changePassword('temp', 'not the password', 'My very own password 4!', '10.0.0.1', first.token), /current password/);
  await assert.rejects(auth.changePassword('temp', 'Set by the admin 3!', 'Set by the admin 3!', '10.0.0.1', first.token), /different/);
  await assert.rejects(auth.changePassword('temp', 'Set by the admin 3!', 'short', '10.0.0.1', first.token), /at least/);

  const changed = await auth.changePassword('temp', 'Set by the admin 3!', 'My very own password 4!', '10.0.0.1', first.token);
  assert.equal(changed.user.mustChangePassword, false);
  assert.equal(await flagged('temp'), false);
  assert.equal(auth.getSession(first.token).mustChangePassword, false, 'the session that changed it carries on');
  assert.equal(auth.getSession(other.token), null, 'other sessions are signed out');
  assert.equal((await auth.login('temp', 'My very own password 4!', '10.0.0.1')).user.mustChangePassword, false);

  // An admin reset is temporary only when asked; a role change leaves the flag alone
  await auth.updateUser('temp', { password: 'Reset by the admin 5!', temporary: true });
  assert.equal(await flagged('temp'), true);
  await auth.updateUser('temp', { role: 'admin' });
  assert.equal(await flagged('temp'), true);
  await auth.updateUser('temp', { password: 'Reset by themselves 6!' });
  assert.equal(await flagged('temp'), false);

  // Wrong current passwords count towards the sign-in limit
  for (let i = 0; i < 5; i++) {
    await assert.rejects(auth.changePassword('temp', 'wrong guess', 'My very own password 4!', '10.0.0.2'), /current password/);
  }
  assert.equal((await auth.changePassword('temp', 'Reset by themselves 6!', 'My very own password 4!', '10.0.0.2')).error, 'rate');
});

test('sign-in limits hold against a burst and only lock out the guesser', async () => {
  await auth.createUser({ username: 'burst', password: 'The real password 7!', role: 'importer' });

  // Attempts sent together are counted before their passwords are checked
  const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => auth.login('burst', `guess ${i}`, '10.9.0.1')));
  assert.equal(burst.filter((r) => r.error === 'invalid').length, 5);
  assert.equal(burst.filter((r) => r.error === 'rate').length, 15);
  assert.equal((await auth.login('burst', 'The real password 7!', '10.9.0.1')).error, 'rate', 'the guessing address stays locked out');

  // The real user, somewhere else, can still sign in, and that clears the count
  const ok = await auth.login('burst', 'The real password 7!', '10.9.0.2');
  assert.ok(ok.token);
  assert.equal(auth.isRateLimited('10.9.0.2', 'burst'), false);

  // One address can't run through many user names either
  for (let i = 0; i < 10; i++) await auth.login(`nobody${i}`, 'wrong', '10.9.0.3');
  assert.equal((await auth.login('burst', 'The real password 7!', '10.9.0.3')).error, 'rate');
});

test('an uploaded icon survives losing the theme folder', async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 7)]);
  const inTheme = (f) => path.join(process.env.THEME_DIR, f);
  const readSite = async () => JSON.parse(await fs.readFile(inTheme('site.json'), 'utf8'));
  const readSaved = async () => JSON.parse(await fs.readFile(process.env.SETTINGS_FILE, 'utf8'));
  // What a new Docker container starts with: the saved settings and an empty theme folder
  const emptyTheme = async () => {
    await fs.rm(process.env.THEME_DIR, { recursive: true });
    await fs.mkdir(process.env.THEME_DIR);
  };

  await settings.saveAppearance(appearance({ siteName: 'Icon Kitchen' }));
  await settings.saveFaviconImage(png);
  await emptyTheme();
  await settings.loadSettings();
  assert.deepEqual(await fs.readFile(inTheme('favicon.png')), png);
  assert.equal((await readSite()).name, 'Icon Kitchen');
  await fs.access(inTheme('theme.css'));
  await settings.saveAppearance(settings.appearance());
  // The image itself isn't sent to the admin page with the appearance
  assert.deepEqual(settings.appearance().favicon, { type: 'image', file: 'favicon.png' });

  // An icon uploaded before images were kept in the settings file is copied into it
  const old = await readSaved();
  delete old.icon;
  await fs.writeFile(process.env.SETTINGS_FILE, JSON.stringify(old));
  await settings.loadSettings();
  assert.equal((await readSaved()).icon, png.toString('base64'));
  await emptyTheme();
  await settings.loadSettings();
  assert.deepEqual(await fs.readFile(inTheme('favicon.png')), png);

  // If the image is already gone, the icon goes back to the default and the rest is kept
  await fs.writeFile(process.env.SETTINGS_FILE, JSON.stringify(old));
  await emptyTheme();
  await settings.loadSettings();
  assert.equal((await readSite()).name, 'Icon Kitchen');
  assert.match((await readSite()).favicon, /^theme\/favicon\.svg/);
  assert.deepEqual(settings.appearance().favicon, settings.DEFAULT_APPEARANCE.favicon);
  await settings.saveAppearance(settings.appearance());

  // Going back to an emoji drops the stored image
  await settings.saveFaviconImage(png);
  await settings.saveAppearance(appearance());
  assert.equal((await readSaved()).icon, null);
});
