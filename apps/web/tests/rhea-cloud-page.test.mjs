import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const page = await read('src/pages/rhea/acervo/[...entry].astro');
const css = await read('src/rhea/cloud/cloud.css');
const modules = Object.fromEntries(await Promise.all((await readdir(new URL('../src/rhea/cloud/', import.meta.url)))
  .filter(name => name.endsWith('.mjs')).map(async name => [name, await read('src/rhea/cloud/' + name)])));

test('the catalog exposes only the organized browsing controls', () => {
  const ids = new Set([...page.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  const controller = modules['catalog-browser.mjs'].split('export function mountOrganizedCatalog')[1];
  for (const [, id] of controller.matchAll(/(?<![.\w])get\('([^']+)'\)/g)) assert.ok(ids.has('tc-catalog-' + id), id);
  assert.doesNotMatch(page, /tc-catalog-(?:source|origins)|tc-tab-(?:down|up)/);
  assert.match(page, /<h1[^>]*>.*Nuvem<\/h1>/);
});

test('legacy Nuvem links preserve the query string and fragment', async () => {
  const legacy = await read('src/pages/rhea/cloud/[...entry].astro');
  assert.match(legacy, /location\.replace\('\/rhea\/acervo\/' \+ location\.search \+ location\.hash\)/);
  assert.match(legacy, /href="\/rhea\/acervo\/">Abrir a Nuvem/);
});

test('the page and its modules stay CSP-clean: no inline styles, markup strings, eval or foreign hosts', () => {
  assert.doesNotMatch(page, /\sstyle=/);
  for (const [name, source] of Object.entries(modules)) {
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, name);
    assert.doesNotMatch(source.replace(/\/\/.*$/gm, '').replace(/'http:\/\/www\.w3\.org\/2000\/svg'/g, ''), /https?:\/\//, name);
  }
  assert.match(page, /name="referrer" content="no-referrer"/);
  assert.match(page, /noindex,nofollow/);
});

test('the controls and live status have accessible names', () => {
  assert.match(page, /<label><span>Buscar<\/span><input[^>]*type="search"/);
  assert.match(page, /<label><span>Tópico<\/span><select/);
  assert.match(page, /id="tc-catalog-status" role="status"/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /:focus-visible/);
});

test('no readable text drops below .75rem, the floor the Private enforces', () => {
  const small = [...css.matchAll(/font(?:-size)?:[^;}]*?(?:^|\s)(\.\d+|0\.\d+)rem/g)].filter(match => Number(match[1]) < .75);
  assert.deepEqual(small.map(match => match[0]), []);
});

test('names from Telegram only enter the page as text', () => {
  const view = modules['view.mjs'];
  assert.match(view, /node\.textContent = text/);
  assert.doesNotMatch(view, /innerText\s*=|\.append\(`/);
});

function tokens(theme) {
  const block = css.match(new RegExp(theme === 'dark' ? ":root\\[data-rhea-page='nuvem'\\] \\{([^}]+)\\}" : ":root\\[data-rhea-page='nuvem'\\]\\[data-theme='light'\\] \\{([^}]+)\\}"))[1];
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map(match => [match[1], match[2]]));
}
const rgb = hex => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16));
const luminance = hex => { const [r, g, b] = rgb(hex).map(value => { const x = value / 255; return x <= .03928 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
const ratio = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + .05) / (lo + .05); };
const mix = (a, b, share) => '#' + rgb(a).map((value, index) => Math.round(value * share + rgb(b)[index] * (1 - share)).toString(16).padStart(2, '0')).join('');

for (const theme of ['dark', 'light']) {
  test('text and controls keep their contrast in the ' + theme + ' theme', () => {
    const t = tokens(theme);
    const surfaces = ['color-bg', 'color-surface', 'color-surface-container', 'color-surface-container-high'];
    for (const surface of surfaces) {
      assert.ok(ratio(t['color-text-primary'], t[surface]) >= 4.5, 'primary on ' + surface);
      assert.ok(ratio(t['color-text-muted'], t[surface]) >= 4.5, 'muted on ' + surface);
    }
    assert.ok(ratio(t['tc-ink'], t['tc-blue']) >= 4.5, 'ink on blue');
    assert.ok(ratio(t['tc-ink'], t['tc-blue-hover']) >= 4.5, 'ink on hovered blue');
    assert.ok(ratio(t['color-on-accent-container'], t['color-accent-container']) >= 4.5, 'selected chip');
    assert.ok(ratio(t['color-text-primary'], t['color-accent-container']) >= 4.5, 'selected row');
    assert.ok(ratio(t['tc-danger'], t['color-surface']) >= 4.5, 'danger text');
    assert.ok(ratio(t['tc-danger'], t['tc-danger-fill']) >= 4.5, 'danger on its fill');
    assert.ok(ratio(t['tc-good'], t['color-surface']) >= 4.5, 'done text');
    assert.ok(ratio(t['tc-blue'], t['color-surface']) >= 3, 'blue non-text on surface');
    assert.ok(ratio(t['color-outline'], t['color-surface']) >= 3, 'outline on surface');
    for (const kind of ['image', 'video', 'audio', 'pdf', 'book', 'archive', 'text', 'document', 'code', 'other']) {
      const tile = mix(t['tc-' + kind], t['color-surface-container'], .18);
      assert.ok(ratio(t['tc-' + kind], tile) >= 3, kind + ' glyph on its tile');
    }
  });
}

test('the deployment manifests and headers cover the new files', async () => {
  const headers = await read('public/_headers');
  assert.match(headers, /\/rhea\/cloud\n {2}Cache-Control: no-store/);
  assert.match(headers, /\/rhea\/cloud\/\n {2}Cache-Control: no-store/);
  assert.match(headers, /\/rhea\/acervo\n {2}Cache-Control: no-store/);
  assert.match(headers, /\/rhea\/acervo\/\n {2}Cache-Control: no-store/);
  for (const file of ['Dockerfile', 'Dockerfile.railway']) assert.match(await read('telegram-mtproto/deploy/' + file), /COPY src\/rhea\/cloud\/contract\.mjs \.\/src\/rhea\/cloud\//);
});
