// Run with: npm test
// The nginx config's Content-Security-Policy allows index.html's inline scripts by their
// hashes. Editing one of those scripts without updating its hash would stop it running,
// so this checks the two files agree.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => fs.readFile(path.join(repo, p), 'utf8');

test("the nginx CSP allows exactly index.html's inline scripts", async () => {
  const html = await read('var/www/nammet/index.html');
  const conf = await read('etc/nginx/conf.d/nginx-nammet.conf');

  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`);
  assert.ok(inline.length > 0, 'index.html has inline scripts');

  const csp = conf.match(/add_header Content-Security-Policy "([^"]+)"/);
  assert.ok(csp, 'nginx sets a Content-Security-Policy');
  const scriptSrc = csp[1].split(';').map((d) => d.trim().split(/\s+/)).find((d) => d[0] === 'script-src');
  assert.ok(scriptSrc, 'the policy has a script-src');
  const hashes = scriptSrc.filter((s) => s.startsWith("'sha256-"));

  assert.deepEqual(hashes.sort(), inline.sort(), 'update the hashes in nginx-nammet.conf to match index.html');
  assert.ok(!scriptSrc.includes("'unsafe-inline'") && !scriptSrc.includes("'unsafe-eval'"));
});
