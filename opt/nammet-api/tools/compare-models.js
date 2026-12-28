#!/usr/bin/env node
// Imports the same recipes with two or more Claude models and writes the results side by side,
// to help choose a model. Nothing is added to the site and its settings aren't changed.
//
//   node compare-models.js [options] <link | list of links | recipe file | folder>...
//
//   link                 a video, a web page, or a photo or PDF on the web
//   list of links        a text file with one link per line (see compare-*.txt here)
//   recipe file          a photo or PDF
//   folder               every file in it: photos, PDFs, saved web pages, or .txt files with
//                        the text someone would paste
//
//   --out <folder>       where to write the results (default: a new folder in the temp folder)
//   --models <a,b>       default: claude-haiku-5-5,claude-sonnet-5-6
//   --full               always use the video itself, even when the caption has the whole recipe,
//                        and send Claude pages with recipe data, which the site reads without it
//
// Videos follow importVideoUrl() in import/index.js: the caption first, then the video if that
// isn't complete. The rest follow fromSniffed() there. Everything is downloaded once and every
// model gets the same material.
// Unlike the site, a refused request isn't retried on another model (AI_FALLBACKS), so every
// answer comes from the model it's listed under.
// This calls the Anthropic API and costs money: roughly $0.15 a video with the default models,
// and a few cents for anything else.
//
// Needs the service's environment, and the video tools if there are videos. It must run as a user who can read its
// settings. It finds the service in APP_DIR (default /opt/nammet-api).

import { rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_VIDEOS = 10;
const MAX_OTHERS = 40;
const MIN_CAPTION = 60; // as in import/index.js
// Dollars per million tokens: [input, output]. `long` is for prompts over LONG_PROMPT tokens.
const LONG_PROMPT = 100_000;
const PRICES = {
  'claude-haiku-5-5': { usual: [0.1, 0.5], long: [0.5, 2.5] },
  'claude-sonnet-5-6': { usual: [2, 10] }
};

function cost(model, call) {
  const { usual, long } = PRICES[model];
  const [inPrice, outPrice] = long && call.in > LONG_PROMPT ? long : usual;
  return (call.in * inPrice + call.out * outPrice) / 1e6;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

/* ---------- arguments ---------- */

const opts = { models: ['claude-haiku-5-5', 'claude-sonnet-5-6'], full: false, out: '' };
const inputs = [];
const argv = process.argv.slice(2);
while (argv.length) {
  const a = argv.shift();
  if (a === '--full') opts.full = true;
  else if (a === '--out') opts.out = argv.shift() || fail('--out needs a folder.');
  else if (a === '--models') opts.models = (argv.shift() || '').split(',').filter(Boolean);
  else if (a.startsWith('--')) fail(`Unknown option ${a}`);
  else inputs.push(a);
}
if (!inputs.length) fail('Give links, a file of links, recipe files or a folder of them.');
if (!opts.models.length) fail('--models needs at least one model.');
for (const m of opts.models) if (!Object.hasOwn(PRICES, m)) fail(`Unknown model ${m}. Use: ${Object.keys(PRICES).join(', ')}`);

/* ---------- the service's code, with its own throwaway settings ---------- */

// Also holds the videos while they're read, so that everything goes when this ends
const scratch = await fs.mkdtemp(path.join(process.env.VIDEO_TMP_DIR || os.tmpdir(), 'nammet-compare-work-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

// The live settings are only read, for the API key and effort set on the admin page
const liveFile = process.env.SETTINGS_FILE || '/var/lib/nammet/settings.json';
let live = {};
try {
  live = JSON.parse(await fs.readFile(liveFile, 'utf8'));
} catch (e) {
  if (e.code !== 'ENOENT') fail(`Can't read ${liveFile}: ${e.message}`);
}
if (live.apiKey) process.env.ANTHROPIC_API_KEY = live.apiKey; // stays in memory
process.env.SETTINGS_FILE = path.join(scratch, 'settings.json');
process.env.THEME_DIR = scratch;
process.env.VIDEO_TMP_DIR = scratch;
process.env.AI_FALLBACKS = 'false';

const app = path.resolve(process.env.APP_DIR || '/opt/nammet-api');
const load = (file) => import(pathToFileURL(path.join(app, file)).href);
const { config } = await load('config.js');
const { saveAi, keyStatus, MODELS } = await load('settings.js');
const { sniff } = await load('import/index.js');
const { extractJsonLdRecipe, mapJsonLdRecipe } = await load('import/jsonld.js');
const { htmlToText } = await load('import/text.js');
const { validateRecipe } = await load('import/validate.js');
const { fetchUrl } = await load('import/fetch-url.js');
const { parseVideoUrl, resolveVideoLink, readVideoPage } = await load('import/video.js');
const { findTools, readLinkedVideo, stopTools } = await load('import/video-tools.js');
const { extractFromVideo, extractWithClaude } = await load('import/llm.js');

// The tools run in their own process groups, so Ctrl-C doesn't reach them.
// (stopTools is missing from a service older than this script.)
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    stopTools?.();
    process.exit(code);
  });
}

const effort = live.ai?.effort || config.effort;
for (const m of opts.models) if (!MODELS.includes(m)) fail(`The service in ${app} is too old to use ${m}. Update it, or point APP_DIR at a newer copy.`);
if (!keyStatus().set) fail("No Anthropic API key found. Run this with the service's environment.");

/* ---------- what to import ---------- */

// sources: { input, video } for a video link, { input, link } for another link, { input, file }
const sources = [];
const addLink = (input) => sources.push(parseVideoUrl(input) ? { input, video: true } : { input, link: true });
for (const input of inputs) {
  if (/^https?:/i.test(input)) {
    addLink(input);
    continue;
  }
  let buffer;
  try {
    if ((await fs.stat(input)).isDirectory()) {
      const files = (await fs.readdir(input, { withFileTypes: true })).filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name).sort();
      sources.push(...files.map((name) => ({ input: name, file: path.join(input, name) })));
      continue;
    }
    buffer = await fs.readFile(input);
  } catch (e) {
    fail(`Can't read ${input}: ${e.message}`);
  }
  const s = sniff(buffer);
  if (s.kind !== 'text') {
    sources.push({ input: path.basename(input), file: input });
    continue;
  }
  const lines = s.text.split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '').trim()).filter(Boolean);
  if (lines.some((l) => !/^https?:/i.test(l))) fail(`${input} isn't a list of links. To import its text as a recipe, put it in a folder and give that.`);
  lines.forEach(addLink);
}
const videoCount = sources.filter((s) => s.video).length;
if (!sources.length) fail('There was nothing to import.');
if (videoCount > MAX_VIDEOS) fail(`Give at most ${MAX_VIDEOS} videos (found ${videoCount}).`);
if (sources.length - videoCount > MAX_OTHERS) fail(`Give at most ${MAX_OTHERS} photos, PDFs, pages and texts (found ${sources.length - videoCount}).`);
if (videoCount && !(await findTools()).link) fail(`The video tools weren't found in ${config.videoToolsDir}.`);

/* ---------- running ---------- */

// llm.js logs the tokens of each call; pick them up from there
async function ask(model, read) {
  await saveAi({ model, effort });
  const calls = [];
  const log = console.log;
  console.log = (line) => {
    const m = /^claude: model=(\S+) in=(\d+) out=(\d+)/.exec(line);
    if (m) calls.push({ model: m[1], in: Number(m[2]), out: Number(m[3]) });
  };
  const started = Date.now();
  let answer;
  try {
    answer = await read();
  } catch (e) {
    answer = { recipe: null, complete: false, error: e.message };
  } finally {
    console.log = log;
  }
  const dollars = calls.reduce((sum, c) => sum + cost(model, c), 0);
  return { ...answer, calls, dollars, seconds: (Date.now() - started) / 1000 };
}

const items = (r) => (r ? r.ingredients.flatMap((i) => (i.items ? i.items : [i])) : []);
const hasAmount = (i) => i.amount !== undefined && i.amount !== null; // "to taste" isn't one
const show = (i) => [i.amount, i.unit, i.name, i.note && `(${i.note})`].filter((v) => v !== undefined && v !== null && v !== '').join(' ');
const stepText = (s) => (typeof s === 'string' ? s : [s.title && `${s.title}:`, s.text, s.timer && `[${s.timer}s]`].filter(Boolean).join(' '));

const out = path.resolve(opts.out || await fs.mkdtemp(path.join(os.tmpdir(), 'nammet-compare-')));
await fs.mkdir(out, { recursive: true });
const results = [];
const save = () => fs.writeFile(path.join(out, 'results.json'), JSON.stringify({ effort, full: opts.full, results }, null, 2));

async function compareVideo(input, dir, result) {
  const link = await resolveVideoLink(parseVideoUrl(input));
  result.url = link.url;
  let info = null;
  try {
    info = await readVideoPage(link);
  } catch (e) {
    console.log(`  page: ${e.message}`);
  }
  const material = { url: link.url, ...info };

  if (!opts.full && info && (info.caption.length >= MIN_CAPTION || info.transcript)) {
    const stage = [info.caption && 'caption', info.transcript && 'subtitles'].filter(Boolean).join(' and ');
    for (const model of opts.models) {
      console.log(`  ${model}: ${stage}`);
      result.models[model].passes.push({ stage, type: 'video, caption only', ...await ask(model, () => extractFromVideo(material)) });
    }
  }

  // Kept so the answers can be checked against what the models were given
  const keep = async () => {
    const { frames = [], ...words } = material;
    result.title = words.title || (words.caption || '').split('\n')[0].slice(0, 80);
    await fs.writeFile(path.join(dir, 'source.json'), JSON.stringify(words, null, 2));
    for (const [i, f] of frames.entries()) await fs.writeFile(path.join(dir, `frame-${String(i + 1).padStart(2, '0')}.jpg`), f);
  };
  await keep();

  // As on the site, an error on the first pass ends the import
  const pending = opts.models.filter((m) => !result.models[m].passes.some((p) => p.complete || p.error));
  if (pending.length) {
    console.log('  downloading and transcribing (this can take a few minutes)');
    const { warning, seconds, ...seen } = await readLinkedVideo(link, { transcript: material.transcript, seconds: material.seconds });
    for (const [k, v] of Object.entries(seen)) if (v && !(material[k] && material[k].length)) material[k] = v;
    result.frames = material.frames.length;
    result.length = Math.round(seconds);
    if (warning) result.warning = warning;
    await keep();
    for (const model of pending) {
      console.log(`  ${model}: ${material.frames.length} frames and transcript`);
      result.models[model].passes.push({ stage: 'video', type: 'video', ...await ask(model, () => extractFromVideo(material)) });
    }
  }
}

const TYPES = { pdf: 'PDF', image: 'photo', html: 'web page', text: 'text' };
const EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' };

async function compareOther(source, dir, result) {
  let buffer;
  let url;
  if (source.link) {
    const page = await fetchUrl(source.input, { maxBytes: config.maxFetchBytes });
    ({ buffer } = page);
    url = result.url = page.finalUrl;
  } else {
    buffer = await fs.readFile(source.file);
    if (buffer.length > config.maxUploadBytes) throw new Error('This file is over the site\'s upload limit.');
  }
  const s = sniff(buffer);
  const type = TYPES[s.kind];
  if (!type) throw new Error(`The site doesn't send this kind of file to Claude (${s.kind}).`);
  const text = s.kind === 'html' ? htmlToText(s.text) : s.text;
  await fs.writeFile(path.join(dir, `source.${s.kind === 'pdf' ? 'pdf' : EXTENSIONS[s.mediaType] || 'txt'}`), text ?? buffer);

  const data = s.kind === 'html' && extractJsonLdRecipe(s.text);
  if (data) {
    result.reference = validateRecipe(mapJsonLdRecipe(data, url)).recipe;
    if (!opts.full) {
      result.note = 'has recipe data, so the site reads it without Claude (--full sends it anyway)';
      console.log(`  ${result.note}`);
      return;
    }
  }
  const material = { kind: s.kind, buffer, mediaType: s.mediaType, text, url };
  for (const model of opts.models) {
    console.log(`  ${model}: ${type}`);
    // `complete` here only means there's something to cook from: Claude isn't asked, as it is for videos
    const read = async () => {
      const recipe = await extractWithClaude(material);
      return { recipe, complete: recipe.ingredients.length > 0 && recipe.steps.length > 0 };
    };
    result.models[model].passes.push({ stage: type, type, ...await ask(model, read) });
  }
}

for (const [n, source] of sources.entries()) {
  const { input } = source;
  const dir = path.join(out, `import-${String(n + 1).padStart(2, '0')}`);
  await fs.mkdir(dir, { recursive: true });
  console.log(`\n[${n + 1}/${sources.length}] ${input}`);
  const result = { input, url: '', title: '', error: '', models: Object.fromEntries(opts.models.map((m) => [m, { passes: [] }])) };
  results.push(result);
  try {
    await (source.video ? compareVideo(input, dir, result) : compareOther(source, dir, result));
  } catch (e) {
    result.error = e.message;
    console.log(`  failed: ${e.message}`);
  }
  for (const m of Object.values(result.models)) {
    // As the site does: the last answer with a recipe in it
    const best = [...m.passes].reverse().find((p) => p.recipe) || m.passes.at(-1) || {};
    Object.assign(m, { recipe: best.recipe || null, complete: !!best.complete, type: m.passes.at(-1)?.type || '', dollars: m.passes.reduce((s, p) => s + p.dollars, 0) });
  }
  await save();
}

/* ---------- report ---------- */

const money = (d) => `$${d.toFixed(4)}`;
const cell = (s) => String(s).replace(/\|/g, '/').replace(/\s+/g, ' ');
const md = ['# Model comparison', '', `Effort: ${effort}. ${opts.full ? 'Always used the video, and sent Claude pages with recipe data.' : 'Videos: caption first, then the video if needed.'}`, '',
  '| Import | Model | Used | Complete | Ingredients | With amounts | Steps | Tokens in / out | Cost |', '|---|---|---|---|---|---|---|---|---|'];
for (const [n, r] of results.entries()) {
  if (r.note) md.push(`| ${n + 1} | | ${r.note} | | | | | | |`);
  if (r.error) md.push(`| ${n + 1} | | failed: ${cell(r.error)} | | | | | | |`);
  for (const [model, m] of Object.entries(r.models)) {
    if (!m.passes.length) continue;
    const calls = m.passes.flatMap((p) => p.calls);
    const sum = (k) => calls.reduce((s, c) => s + c[k], 0);
    const errors = m.passes.filter((p) => p.error).map((p) => ` (error: ${cell(p.error)})`).join('');
    md.push(`| ${n + 1} | ${model} | ${m.passes.map((p) => p.stage).join(' + ')}${errors} | ${m.complete ? 'yes' : 'no'} | ${items(m.recipe).length} | ${items(m.recipe).filter(hasAmount).length} | ${m.recipe ? m.recipe.steps.length : 0} | ${sum('in')} / ${sum('out')} | ${money(m.dollars)} |`);
  }
}
md.push('');
for (const model of opts.models) md.push(`- ${model}: ${money(results.reduce((s, r) => s + (r.models[model]?.dollars || 0), 0))} in total`);
// What one import costs. Failed ones are left out unless Claude was paid for them.
md.push('', '| Type | Model | Imports | Average cost | Highest | For $5 |', '|---|---|---|---|---|---|');
const priced = results.flatMap((r) => Object.entries(r.models).map(([model, m]) => ({ model, ...m }))).filter((m) => m.dollars > 0);
for (const type of [...new Set(priced.map((m) => m.type))].sort()) {
  for (const model of opts.models) {
    const costs = priced.filter((m) => m.type === type && m.model === model).map((m) => m.dollars);
    if (!costs.length) continue;
    const average = costs.reduce((s, d) => s + d, 0) / costs.length;
    md.push(`| ${type} | ${model} | ${costs.length} | ${money(average)} | ${money(Math.max(...costs))} | ${Math.floor(5 / average)} |`);
  }
}
const summary = md.slice(4).join('\n');
for (const [n, r] of results.entries()) {
  md.push('', `## ${n + 1}. ${r.title || r.input}`, '', r.url || r.input, '');
  const answers = Object.entries(r.models).filter(([, m]) => m.passes.length).map(([model, m]) => [model, m.recipe]);
  if (r.reference) answers.unshift(["The page's own recipe data", r.reference]);
  for (const [heading, recipe] of answers) {
    md.push(`### ${heading}`, '');
    if (!recipe) { md.push('No recipe.', ''); continue; }
    md.push(`**${recipe.title}**, servings: ${recipe.servings ?? 'not stated'}, time: ${recipe.time ?? 'not stated'}`, '');
    md.push(...items(recipe).map((i) => `- ${show(i)}`), '');
    md.push(...recipe.steps.map((s, i) => `${i + 1}. ${stepText(s)}`), '');
    if (recipe.notes) md.push(...[recipe.notes].flat().map((note) => `> ${cell(note)}`), '');
  }
}
await fs.writeFile(path.join(out, 'report.md'), md.join('\n') + '\n');
console.log(`\n${summary}\n\nResults: ${out}`);
