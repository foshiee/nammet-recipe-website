// Run with: npm test   (no network or API key needed: a local server plays Anthropic's API)

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nammet-language-'));
const requests = [];
let broken = false;
let stop = 'end_turn';
const translation = {
  is_recipe: true, complete: true, title: 'Potato soup', description: null, servings: 4, time: null, tags: ['soup'], source: null,
  ingredient_groups: [{ heading: null, items: [{ amount: '500', unit: 'g', name: 'potatoes', note: null }] }],
  steps: [{ title: null, text: 'Boil the potatoes.', timer_seconds: null }], notes: []
};
const api = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'test', stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: broken ? '{' : JSON.stringify(translation) }] }));
  });
});
await new Promise((resolve) => { api.listen(0, '127.0.0.1', resolve); });
Object.assign(process.env, {
  ANTHROPIC_API_KEY: 'test-key',
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}`,
  SETTINGS_FILE: path.join(tmp, 'settings.json'),
  DEMO_MODE: ''
});
const { importFile, importText, importVideoUrl } = await import('../import/index.js');
const { systemPrompt } = await import('../import/llm.js');
const { declaredLanguage, languageCode, LANGUAGES } = await import('../import/languages.js');

after(async () => {
  api.close();
  api.closeAllConnections();
  await fs.rm(tmp, { recursive: true, force: true });
});

const page = (lang, extra = {}) => Buffer.from(`<!doctype html><html${lang ? ` lang="${lang}"` : ''}><script type="application/ld+json">${JSON.stringify({
  '@type': 'Recipe', name: 'Kartoffelsuppe', url: 'https://example.com/suppe', recipeIngredient: ['500 g Kartoffeln'], recipeInstructions: 'Kartoffeln kochen.', ...extra })}</script></html>`);

async function run(work) {
  requests.length = 0;
  return work();
}

test('language codes and what a page declares', () => {
  assert.equal(languageCode('de-AT'), 'de');
  assert.equal(languageCode('nb_NO'), 'no');
  assert.equal(languageCode('German'), '');
  assert.equal(languageCode(undefined), '');
  assert.equal(declaredLanguage({ inLanguage: 'sv-SE' }, '<html lang="en">'), 'sv');
  assert.equal(declaredLanguage({}, '<HTML class="x" lang=fr>'), 'fr');
  assert.equal(declaredLanguage({}, '<html data-lang="fr">'), '');
});

test('the prompt asks for the chosen language, or keeps the original', () => {
  for (const kind of ['text', 'video']) {
    assert.match(systemPrompt({ kind }), /Keep the source's language.*every step in the language the recipe itself is written or spoken in/);
    const p = systemPrompt({ kind, language: 'fr' });
    assert.match(p, /Write the recipe in French/);
    assert.doesNotMatch(p, /Keep the source's language|written or spoken in/);
  }
  assert.ok(Object.keys(LANGUAGES).every((code) => languageCode(code) === code));
});

test('recipe pages only go to Claude when they need translating', async () => {
  let r = await run(() => importFile(page('de-DE'), {}));
  assert.deepEqual([r.method, r.recipe.title, requests.length], ['jsonld', 'Kartoffelsuppe', 0]);
  r = await run(() => importFile(page('de-DE'), { language: 'de' }));
  assert.deepEqual([r.method, requests.length], ['jsonld', 0]);

  let asked = 0;
  r = await run(() => importFile(page('de-DE'), { language: 'en', beforeClaude: () => { asked++; } }));
  assert.deepEqual([r.method, r.recipe.title, r.slug, requests.length, asked], ['claude', 'Potato soup', 'potato-soup', 1, 1]);
  assert.match(requests[0].system, /Write the recipe in English/);
  assert.match(JSON.stringify(requests[0].messages), /Kartoffeln/);

  r = await run(() => importFile(page(''), { language: 'en' }));
  assert.deepEqual([r.method, requests.length], ['jsonld', 0]);
  assert.ok(r.warnings.some((w) => /doesn't say what language/.test(w)));
});

test('a failed translation keeps the original', async () => {
  broken = true;
  let r = await importFile(page('de'), { language: 'en' });
  broken = false;
  assert.equal(r.recipe.title, 'Kartoffelsuppe');
  assert.ok(r.warnings.some((w) => /wasn't translated/.test(w)));
  r = await importFile(page('de'), { language: 'en', beforeClaude: () => { throw Object.assign(new Error('Used up.'), { status: 429 }); } });
  assert.ok(r.warnings.some((w) => /wasn't translated\. Used up/.test(w)));
});

test("an answer that stopped short of the schema isn't used, even if it parses", async () => {
  stop = 'schema_enforcement_failed';
  try {
    await assert.rejects(importText('Kartoffelsuppe: 500 g Kartoffeln', {}), (e) => e.status === 502 && /couldn't be read/.test(e.message));
  } finally {
    stop = 'end_turn';
  }
});

test('text and videos are translated in the same request', async () => {
  await run(() => importText('Kartoffelsuppe: 500 g Kartoffeln', { language: 'en' }));
  assert.equal(requests.length, 1);
  assert.match(requests[0].system, /Write the recipe in English/);

  const url = 'https://www.instagram.com/reel/C1sDyWrPhJi/';
  const pages = { resolveVideoLink: async (l) => l, readVideoPage: async () => ({ title: '', author: '', caption: 'Kartoffelsuppe. '.repeat(9), seconds: 30, cover: '', transcript: '' }) };
  await run(() => importVideoUrl(url, { language: 'en', pages, tools: { findTools: async () => ({}) } }));
  assert.equal(requests.length, 1);
  assert.match(requests[0].system, /cooking video/);
  assert.match(requests[0].system, /Write the recipe in English/);
});
