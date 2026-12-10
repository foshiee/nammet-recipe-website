// DEMO_MODE: a public demo hands out a shared admin login, so these routes are turned
// off. They would let a visitor lock others out, add accounts, spend or swap the API
// key, empty the site, or publish their own text and images to everyone else. Imports
// still work, since they only return a draft and save nothing, and the admin page keeps
// appearance changes in the visitor's own browser instead (saveLook in app.js).
// server.js checks this after the CSRF header and gives 401 when signed out, 403 otherwise. tools/add-user.js edits the users file directly, so
// a reset script can still create the demo user.
//
// Imports that go to Claude cost money, so in demo mode they're capped per visitor address
// (IPv6 by /64, which one visitor usually has to themselves) and for the whole site, per
// 24 hours (DEMO_AI_IMPORTS and DEMO_AI_IMPORTS_TOTAL). Imports that don't need Claude are
// never capped.

import { config } from './config.js';

export const DEMO_BLOCKED = new Set([
  'POST /api/password',
  'POST /api/admin/users',
  'POST /api/admin/users/update',
  'POST /api/admin/users/delete',
  'POST /api/admin/api-key',
  'POST /api/admin/ai',
  'POST /api/admin/appearance',
  'POST /api/admin/favicon',
  'POST /api/recipes',
  'POST /api/recipes/photo',
  'POST /api/recipes/photo/delete',
  'POST /api/recipes/delete'
]);

export function demoBlocked(routeKey, demo = config.demo) {
  return demo && DEMO_BLOCKED.has(routeKey);
}

export class DemoLimitError extends Error {
  constructor(message) {
    super(message);
    this.status = 429;
  }
}

const DAY_MS = 24 * 3600 * 1000;
const aiImports = new Map(); // address group or '*' -> [timestamps]

// An IPv6 address's /64, or the address itself
export function addressGroup(ip) {
  ip = String(ip || '');
  if (!ip.includes(':') || /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)) return ip.replace(/^::ffff:/i, '');
  const [head, tail] = ip.split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const full = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return full.slice(0, 4).map((h) => (parseInt(h, 16) || 0).toString(16)).join(':') + '::/64';
}

function recent(key, now) {
  const list = (aiImports.get(key) || []).filter((t) => now - t < DAY_MS);
  if (list.length) aiImports.set(key, list);
  else aiImports.delete(key);
  return list;
}

// Called just before an import goes to Claude. Throws when the demo's allowance is used up,
// otherwise counts the import. Does nothing outside demo mode.
export function checkDemoAiImport(ip, { demo = config.demo, perAddress = config.demoAiImports, total = config.demoAiImportsTotal } = {}) {
  if (!demo) return;
  const still = 'Recipe .json files and web pages with recipe markup still import.';
  if (!perAddress || !total) throw new DemoLimitError(`This demo doesn't read PDFs, photos or plain text with Claude. ${still}`);
  const now = Date.now();
  const key = addressGroup(ip);
  if (recent(key, now).length >= perAddress) throw new DemoLimitError(`You've used this demo's Claude imports for today. ${still}`);
  if (recent('*', now).length >= total) throw new DemoLimitError(`This demo's Claude imports are used up for today. ${still}`);
  for (const k of [key, '*']) aiImports.set(k, [...recent(k, now), now]);
}

// Housekeeping so the map doesn't grow forever
setInterval(() => { for (const k of aiImports.keys()) recent(k, Date.now()); }, 3600 * 1000).unref();
