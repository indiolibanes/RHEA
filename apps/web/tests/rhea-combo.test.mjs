import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const js = await read('public/rhea-ui/combo.js');
const css = await read('public/rhea-ui/combo.css');
const pages = ['src/pages/rhea/[...preview].astro', 'src/pages/rhea/library/[...entry].astro', 'src/pages/rhea/cloud/[...entry].astro',
  'src/pages/rhea/image-catalog/[...entry].astro', 'src/pages/rhea/acervo/[...entry].astro'];

test('every page with a select (the library keeps its selects in components) loads the themed combobox', async () => {
  for (const path of pages) {
    const source = await read(path);
    assert.match(source, /<link rel="stylesheet" href="\/rhea-ui\/combo\.css" \/>/, path);
    assert.match(source, /<script defer src="\/rhea-ui\/combo\.js"><\/script>/, path);
  }
});

test('the combobox follows the WAI-ARIA select-only pattern', () => {
  for (const wanted of ["'role', 'combobox'", "'aria-haspopup', 'listbox'", "'aria-expanded'", "'aria-controls'", "'role', 'listbox'",
    "'role', 'option'", "'aria-selected'", "'aria-activedescendant'", "'Escape'", "'ArrowDown'", "'Home'", "'End'"]) assert.ok(js.includes(wanted), wanted);
  assert.match(js, /select\.dispatchEvent\(new Event\('change'/);
  assert.match(js, /aria-hidden/);
});

test('the script is CSP-clean: no markup strings, inline styles or eval', () => {
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|setAttribute\('style'|\.style\.cssText/);
});

test('the popup takes every colour from the page tokens, never a fixed white', () => {
  assert.doesNotMatch(css, /#fff\b|#ffffff|\bwhite\b(?!-)|Canvas\b(?!Text)|\bField\b/i);
  const list = css.match(/\.rhea-combo-list \{[^}]+\}/)[0];
  assert.match(list, /background: var\(--color-surface-container-high/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /:focus-visible/);
});

test('the Telegram page fills its primary buttons with Telegram blue, not white', async () => {
  const views = await read('src/rhea/views.css');
  const dark = views.match(/html\[data-rhea-page='telegram'\]:not\(\[data-tone='marfim'\]\) \{[^}]+\}/)[0];
  assert.doesNotMatch(dark, /--telegram-fill(-hover)?: #fff/i);
  assert.match(dark, /--telegram-fill: #3bb7f5/);
});
