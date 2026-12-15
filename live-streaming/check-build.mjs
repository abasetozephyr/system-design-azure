import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';

const prefixes = ['/', '/system-design-azure/'];
const home = await readFile('dist/index.html', 'utf8');
const page = await readFile('dist/live-streaming/index.html', 'utf8');
const link = home.match(/href="([^"]*live-streaming\/)"/)?.[1];
assert.ok(link, 'Root index must link to the lab');
const assetUrls = [...page.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
assert.ok(assetUrls.some((x) => x.endsWith('.js')), 'Built lab needs a JavaScript entry');
assert.ok(assetUrls.some((x) => x.endsWith('.css')), 'Built lab needs a stylesheet');
for (const prefix of prefixes) {
  const origin = 'https://example.test';
  const url = new URL(link, origin + prefix);
  assert.equal(url.pathname, prefix + 'live-streaming/');
  for (const asset of assetUrls) {
    const resolved = new URL(asset, url);
    assert.equal(resolved.origin, origin);
    assert.ok(resolved.pathname.startsWith(prefix + 'assets/'), `${asset} escapes ${prefix}assets/`);
    assert.ok((await stat(`dist/${resolved.pathname.slice(prefix.length)}`)).isFile());
  }
  console.log(`Lab entry and assets resolve under ${prefix}`);
}
