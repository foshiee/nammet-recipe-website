// Runs the site's app.js in Node, with just enough of a pretend browser for the home and
// recipe pages. app.js is one closed function, so the loader adds a line at its end that
// hands out the internals a test asks for; the file on disk isn't changed.
//
// The pretend page keeps the HTML the app writes and finds elements by looking for their id
// or data attributes in it. It has no layout, focus, dialogs or canvas: those need a browser.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../var/www/nammet/app.js');
const SOURCE = fs.readFileSync(FILE, 'utf8');
const END = /\}\)\(\);\s*$/;

class El {
  #html = '';
  constructor(onHtml = () => {}) {
    this.onHtml = onHtml;
    this.listeners = {};
    this.dataset = {};
    this.style = []; // iterable, like a real one
    this.attrs = {};
  }
  get innerHTML() { return this.#html; }
  set innerHTML(v) { this.#html = String(v); this.onHtml(); }
  get textContent() { return this.#html; }
  set textContent(v) { this.#html = String(v); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  querySelectorAll() { return []; }
  focus() {}
}

// files: what fetch() finds, as { 'recipes/': [...], 'recipes/a.json': {...} }. A string is
// sent as it is, and anything missing is a 404.
export async function loadApp(names, { files = { 'recipes/': [] }, hash = '', prefs = {} } = {}) {
  if (!END.test(SOURCE)) throw new Error("app.js no longer ends with })(); so load-app.js can't reach inside it");

  const store = new Map(Object.entries(prefs).map(([k, v]) => ['recipes:' + k, v]));
  const intervals = new Map();
  const clock = { now: 1_000_000 };
  let nextId = 1;

  let made = new Map(); // elements inside #app, forgotten when it's redrawn
  const app = new El(() => { made = new Map(); });
  const fixed = { app, 'account-foot': new El(), 'theme-toggle': new El(), favicon: new El() };
  const find = (...attrs) => {
    const key = attrs.join();
    if (made.has(key)) return made.get(key);
    const html = [app, ...made.values()].map((e) => e.innerHTML);
    if (!html.some((h) => attrs.every((a) => h.includes(a)))) return null;
    made.set(key, new El());
    return made.get(key);
  };
  app.querySelector = (sel) => find(...[...sel.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]));

  const document = {
    title: '',
    documentElement: new El(),
    addEventListener() {},
    getElementById: (id) => fixed[id] || find(`id="${id}"`)
  };
  const window = { scrollTo() {}, matchMedia: () => ({ matches: false }), listeners: {} };
  window.addEventListener = (type, fn) => { window.listeners[type] = fn; };
  const location = { hash };

  const globals = {
    document, window, location,
    navigator: {},
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    },
    fetch: async (url) => (Object.hasOwn(files, url)
      ? new Response(typeof files[url] === 'string' ? files[url] : JSON.stringify(files[url]))
      : new Response('Not found', { status: 404 })),
    setInterval: (fn) => { intervals.set(nextId, fn); return nextId++; },
    clearInterval: (id) => intervals.delete(id),
    Date: { now: () => clock.now }
  };

  const internals = {};
  const code = SOURCE.replace(END, () => `Object.assign(__internals, { ${names.join(', ')} });\n})();`);
  vm.compileFunction(code, [...Object.keys(globals), '__internals'], { filename: FILE })(...Object.values(globals), internals);

  // The first page is drawn once the recipes are in, and the footer once api/me has answered
  for (let i = 0; !app.innerHTML || !fixed['account-foot'].innerHTML; i++) {
    if (i > 500) throw new Error('app.js never finished loading');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }

  return {
    ...internals,
    app,
    document,
    store,
    intervals,
    html: (id) => { const el = document.getElementById(id); return el && el.innerHTML; },
    timerSlot: (i) => app.querySelector(`[data-timer-slot="${i}"]`).innerHTML,
    // A click on a button with these data attributes, through the app's delegated listener
    click(dataset) {
      const el = new El();
      el.dataset = dataset;
      el.closest = () => el;
      for (const fn of app.listeners.click) fn({ target: el, preventDefault() {} });
    },
    type(target) { for (const fn of app.listeners.input) fn({ target: { dataset: {}, ...target } }); },
    go(to) { location.hash = to; window.listeners.hashchange(); },
    // Moves the clock on and runs whatever is ticking once
    advance(seconds) { clock.now += seconds * 1000; for (const fn of [...intervals.values()]) fn(); }
  };
}
