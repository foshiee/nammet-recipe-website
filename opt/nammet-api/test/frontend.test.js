// Run with: npm test
// The front end (var/www/nammet/app.js): amounts and units, reading recipe files, the recipe
// form, the home and recipe pages, and the pieces copied between app.js and the service.
// helpers/load-app.js runs the real file in a pretend browser.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApp } from './helpers/load-app.js';
import { UNITS } from '../import/ingredient.js';
import { IMAGE_RE, validateRecipe } from '../import/validate.js';
import { MAX_PHOTOS } from '../import/index.js';
import { SLUG_RE, slugify } from '../save.js';
import { DEFAULT_APPEARANCE, FONTS, contrastRatio, renderThemeCss } from '../settings.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const example = JSON.parse(await fs.readFile(path.join(repo, 'docs/example-recipe.json'), 'utf8'));

const ui = await loadApp([
  'esc', 'normUnit', 'fmtFraction', 'parseAmount', 'amountText', 'fmtDuration', 'fmtClock',
  'normalizeRecipe', 'recipeToForm', 'formToRecipe', 'slugify', 'renderLookCss', 'contrastRatio',
  'IMAGE_RE', 'SLUG_RE', 'MAX_PAGES'
]);

const listing = (...names) => names.map((name) => ({ name, type: 'file' }));
const site = (recipes, options) => loadApp(['state'], {
  files: {
    'recipes/': listing(...Object.keys(recipes)),
    ...Object.fromEntries(Object.entries(recipes).map(([name, r]) => ['recipes/' + name, r]))
  },
  ...options
});

/* ---------- amounts and units ---------- */

test('amounts are read from numbers and fractions', () => {
  for (const [input, expected] of [[1.5, 1.5], ['2', 2], ['1/2', 0.5], ['1 1/2', 1.5], [0, 0],
    ['', null], [null, null], [undefined, null], ['some', null], ['½', null], [NaN, null]]) {
    assert.equal(ui.parseAmount(input), expected, `parseAmount(${JSON.stringify(input)})`);
  }
});

test('US amounts are shown as fractions', () => {
  for (const [input, expected] of [[0.5, '½'], [1.5, '1\u2009½'], [1 / 3, '⅓'], [3, '3'], [2.99, '3'],
    [0.01, '⅛'], [0, '0'], [0.1 + 0.2 + 0.7, '1']]) {
    assert.equal(ui.fmtFraction(input), expected, `fmtFraction(${input})`);
  }
});

test('ingredient amounts scale and convert', () => {
  const cases = [
    // amount, unit, factor, system, expected
    [1, 'cup', 1, 'us', '1 cup'],
    [1, 'cup', 2, 'us', '2 cups'],
    [1, 'cup', 0.5, 'us', '½ cup'],
    [1, 'cup', 1, 'metric', '240 ml'],
    [5, 'cups', 1, 'metric', '1.18 l'],
    [1, 'Tablespoons', 1, 'metric', '1 tbsp'], // spoons stay spoons
    ['1 1/2', 'tsp.', 2, 'us', '3 tsp'],
    [8, 'oz', 1, 'metric', '230 g'],
    [1, 'fluid ounce', 1, 'us', '1 fl oz'],
    [800, 'g', 1, 'metric', '800 g'],
    [800, 'g', 2, 'metric', '1.6 kg'],
    [7, 'g', 0.5, 'metric', '3.5 g'], // an author's own metric amount isn't rounded away
    [1, 'kg', 1, 'us', '2\u2009¼ lb'],
    [250, 'ml', 1, 'us', '1 cup'],
    [2, 'cloves', 1.5, 'metric', '3 cloves'], // unknown units pass through
    [3, undefined, 1, 'metric', '3'],
    [null, 'to taste', 3, 'us', 'to taste'],
    [null, undefined, 1, 'us', '']
  ];
  for (const [amount, unit, factor, system, expected] of cases) {
    assert.equal(ui.amountText({ amount, unit }, factor, system), expected, `${amount} ${unit} x${factor}, ${system}`);
  }
});

test('times are written out and counted down', () => {
  assert.equal(ui.fmtDuration(900), '15 min');
  assert.equal(ui.fmtDuration(5400), '1 hr 30 min');
  assert.equal(ui.fmtDuration(90), '1 min 30 sec');
  assert.equal(ui.fmtClock(65), '1:05');
  assert.equal(ui.fmtClock(3605), '1:00:05');
});

/* ---------- reading recipe files ---------- */

test('a nearly empty recipe gets sensible defaults', () => {
  const r = ui.normalizeRecipe({}, 'plain-toast.json');
  assert.equal(r.slug, 'plain-toast');
  assert.equal(r.title, 'plain-toast');
  assert.equal(r.servings, 4);
  for (const key of ['tags', 'groups', 'steps', 'notes']) assert.deepEqual(r[key], [], key);
});

test('the different ways to write a recipe come out the same shape', () => {
  const r = ui.normalizeRecipe({
    title: 'Soup',
    servings: '2',
    tags: [' Quick ', '', 'VEGAN'],
    notes: 'Freezes well.',
    ingredients: ['salt', { amount: 1, name: 'onion' }, { group: 'Top', items: ['herbs'] }, 'pepper'],
    steps: ['Chop.', { title: 'Cook', text: 'Simmer.', timer: '60' }, { text: 'Rest.', timer: -5 }]
  }, 'soup.json');
  assert.equal(r.servings, 2);
  assert.deepEqual(r.tags, ['quick', 'vegan']);
  assert.deepEqual(r.notes, ['Freezes well.']);
  assert.deepEqual(r.groups.map((g) => [g.name, g.items.map((i) => i.name)]),
    [['', ['salt', 'onion']], ['Top', ['herbs']], ['', ['pepper']]]);
  assert.deepEqual(r.steps.map((s) => s.timer), [0, 60, 0]);
  assert.match(r.search, /soup.*vegan.*onion.*herbs/);
});

test("only photos in the site's own folder are shown", () => {
  const image = (value) => ui.normalizeRecipe({ image: value }, 'a.json').image;
  assert.equal(image('photos/soup-1a2b.jpg'), 'photos/soup-1a2b.jpg');
  for (const bad of ['https://example.com/a.jpg', 'photos/../secret.jpg', 'photos/a.svg', 'photos/a.jpg" onerror="x', 7]) {
    assert.equal(image(bad), '', String(bad));
  }
});

/* ---------- the recipe form ---------- */

test('opening a recipe in the form and saving it changes nothing', () => {
  assert.deepEqual(ui.formToRecipe(ui.recipeToForm(example)), {
    ...example,
    // An empty amount is left out, which means the same as null
    ingredients: example.ingredients.map((e) => (typeof e === 'string' ? { name: e }
      : e.items ? { ...e, items: e.items.map(({ amount, ...it }) => (amount === null ? it : { amount, ...it })) } : e))
  });
});

test('the form keeps fields it has no box for, and drops empty rows', () => {
  const form = ui.recipeToForm({ title: 'Soup', image: 'photos/soup.jpg', rating: 5 });
  form.groups[0].items.push({ amount: ' 1/2 ', unit: 'cup', name: ' peas ', note: '' });
  form.steps.push({ title: '', text: '  ', minutes: '' }, { title: '', text: 'Boil.', minutes: '1.5' });
  form.notes.push('');
  assert.deepEqual(ui.formToRecipe(form), {
    title: 'Soup',
    image: 'photos/soup.jpg',
    ingredients: [{ amount: '1/2', unit: 'cup', name: 'peas' }],
    steps: [{ text: 'Boil.', timer: 90 }],
    rating: 5
  });
});

/* ---------- pages ---------- */

test('the home page lists recipes, and says which files are broken', async () => {
  const page = await site({ 'b.json': { title: 'Beans' }, 'a.json': { title: 'Apple pie' }, 'bad.json': '{ "title": ' });
  assert.ok(page.app.innerHTML.includes('2 recipes'));
  assert.match(page.html('list'), /#\/r\/a"[\s\S]*Apple pie[\s\S]*#\/r\/b"[\s\S]*Beans/);
  assert.match(page.app.innerHTML, /couldn't be read[\s\S]*bad\.json/);
});

test('recipes load from index.json when there is no folder listing', async () => {
  const page = await loadApp([], { files: { 'recipes/index.json': ['soup', 'index.json'], 'recipes/soup.json': { title: 'Soup' } } });
  assert.match(page.html('list'), /Soup/);
  assert.ok(page.app.innerHTML.includes('1 recipe<'));

  const broken = await loadApp([], { files: {} });
  assert.match(broken.app.innerHTML, /Couldn't load the recipe list/);
});

test('search and tags narrow the list', async () => {
  const page = await site({
    'soup.json': { title: 'Soup', tags: ['quick'], ingredients: ['red lentils'] },
    'cake.json': { title: 'Cake', tags: ['sweet'], ingredients: ['red food colouring'] }
  });
  const shown = () => [...page.html('list').matchAll(/row-title">([^<]+)/g)].map((m) => m[1]);
  assert.deepEqual(shown(), ['Cake', 'Soup']);
  page.type({ id: 'search', value: 'LENTILS red' }); // any order, ingredients too
  assert.deepEqual(shown(), ['Soup']);
  page.click({ action: 'tag', tag: 'sweet' });
  assert.deepEqual(shown(), []);
  assert.match(page.html('empty'), /Nothing matches/);
  page.click({ action: 'clear' });
  assert.deepEqual(shown(), ['Cake', 'Soup']);
});

test('servings and units change the ingredients, and only units are remembered', async () => {
  const page = await site({ 'example.json': example }, { hash: '#/r/example' });
  const amounts = () => [...page.html('ingredients').matchAll(/class="amt">([^<]*)/g)].map((m) => m[1]);
  assert.equal(page.document.title, 'Garlic Tomato Spaghetti | Nammet Recipes');
  assert.deepEqual(amounts(), ['3 tbsp', '', '4', '1\u2009¾ lb', '½ tsp', 'to taste', '14\u2009⅛ oz', '1 cup', '1 handful']);

  page.click({ action: 'units', units: 'metric' });
  for (let i = 0; i < 4; i++) page.click({ action: 'serv-inc' });
  assert.equal(page.html('serv'), '8');
  assert.deepEqual(amounts(), ['6 tbsp', '', '8', '1.6 kg', '1 tsp', 'to taste', '800 g', '470 ml', '2 handful']);
  assert.equal(page.store.get('recipes:units'), 'metric');

  for (let i = 0; i < 20; i++) page.click({ action: 'serv-dec' });
  assert.equal(page.html('serv'), '1');

  page.go('#/');
  page.go('#/r/example');
  assert.equal(page.state.servings, 4);
  assert.equal(page.state.units, 'metric');
});

test('a timer counts down, rings until dismissed, and stops when you leave', async () => {
  const page = await site({ 'example.json': example }, { hash: '#/r/example' });
  assert.match(page.app.innerHTML, /Start 15 min timer/);
  page.click({ action: 'timer-start', i: '1' });
  assert.match(page.timerSlot(1), /15:00/);
  page.advance(899);
  assert.match(page.timerSlot(1), /timer running/);
  page.advance(1);
  assert.match(page.timerSlot(1), /Time's up/);
  assert.equal(page.intervals.size, 1, 'only the alarm is still going');
  page.click({ action: 'timer-stop', i: '1' });
  assert.match(page.timerSlot(1), /Start 15 min timer/);
  assert.equal(page.intervals.size, 0);

  page.click({ action: 'timer-start', i: '2' });
  page.go('#/');
  assert.equal(page.intervals.size, 0, 'nothing ticks after leaving the recipe');
});

test('text from a recipe file is never treated as HTML', async () => {
  const bad = '"><img src=x onerror=alert(1)>';
  const evil = {
    title: bad, description: bad, time: bad, tags: [bad], source: 'https://example.com/' + bad,
    ingredients: [{ amount: null, unit: bad, name: bad, note: bad }, { group: bad, items: [{ amount: 1, unit: bad, name: bad }] }],
    steps: [bad, { title: bad, text: bad }], notes: [bad]
  };
  const page = await site({ 'evil.json': evil });
  const check = (...parts) => {
    for (const html of parts) {
      assert.ok(html.includes('&lt;img'), 'the text is shown');
      assert.ok(!html.includes('<img'), 'and escaped');
    }
  };
  check(page.html('list'), page.html('tags'));
  page.go('#/r/evil');
  check(page.app.innerHTML, page.html('ingredients'));
});

test("a recipe that doesn't exist gets a message", async () => {
  const page = await site({ 'a.json': { title: 'A' } }, { hash: '#/r/%E0%A4%A' }); // not valid encoding either
  assert.match(page.app.innerHTML, /That recipe doesn't exist/);
});

/* ---------- copies that must match the service ---------- */

test('app.js knows every unit spelling the service does', () => {
  for (const [spelling, unit] of Object.entries(UNITS)) {
    assert.equal(ui.normUnit(spelling), ui.normUnit(unit), `"${spelling}" is missing from ALIASES in app.js`);
  }
});

test('file names, photo names and limits match the service', () => {
  for (const title of ['Crème Brûlée', "Nan's Mac & Cheese!", '  --Soup--  ', 'x'.repeat(79) + ' yz', '寿司', '']) {
    assert.equal(ui.slugify(title), slugify(title), title);
  }
  assert.equal(String(ui.IMAGE_RE), String(IMAGE_RE));
  assert.equal(String(ui.SLUG_RE), String(SLUG_RE));
  assert.equal(ui.MAX_PAGES, MAX_PHOTOS);
});

test("a demo visitor's look and the contrast check match the service", () => {
  const rules = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
  assert.equal(rules(ui.renderLookCss(DEFAULT_APPEARANCE, FONTS)), rules(renderThemeCss(DEFAULT_APPEARANCE)));
  for (const [a, b] of [['#000000', '#ffffff'], ['#b23218', '#fcfaf4'], ['#777777', '#777777']]) {
    assert.ok(Math.abs(ui.contrastRatio(a, b) - contrastRatio(a, b)) < 1e-9, `${a} on ${b}`);
  }
});

test('the example recipe is valid, and its two copies are the same', async () => {
  const served = await fs.readFile(path.join(repo, 'var/www/nammet/recipes/example-recipe.json'), 'utf8');
  assert.deepEqual(JSON.parse(served), example);
  assert.deepEqual(validateRecipe(example).errors, []);
});
