import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const css = readFileSync(new URL('../src/rhea/views.css', import.meta.url), 'utf8');

// Reads the token blocks: selector -> { token: value }.
function blocks() {
  const found = new Map();
  for (const match of css.matchAll(/^(html\[data-rhea-page=[^{]+)\{([^}]*)\}/gm)) {
    const tokens = {};
    for (const line of match[2].matchAll(/(--[\w-]+):\s*([^;]+);/g)) tokens[line[1]] = line[2].trim();
    found.set(match[1].trim(), tokens);
  }
  return found;
}

function rgb(value) {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  assert.ok(hex, `expected a hex colour, got ${value}`);
  let digits = hex[1];
  if (digits.length === 3) digits = [...digits].map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16));
}

function luminance([r, g, b]) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// The glass draws the surface at 74% over the page, so the worst case for text on a card is that blend.
function blend(top, bottom, alpha) {
  return top.map((v, i) => Math.round(v * alpha + bottom[i] * (1 - alpha)));
}

const pages = blocks();

test('every page defines a dark and a light tone', () => {
  assert.deepEqual([...pages.keys()].length, 8);
  for (const selector of pages.keys()) assert.match(selector, /data-rhea-page='(telegram|mega|iris|gdrive)'/);
});

for (const [selector, tokens] of blocks()) {
  const bg = rgb(tokens['--color-bg']);
  const surface = rgb(tokens['--color-surface']);
  const glass = blend(surface, bg, 0.74);
  const dark = selector.includes(':not([data-tone=');

  test(`${selector}: text and details keep 4.5:1 on the page, the surface and the glass`, () => {
    for (const ground of [bg, surface, glass]) {
      for (const name of ['--color-text-primary', '--color-text-heading', '--color-text-muted', '--color-accent']) {
        const value = ratio(rgb(tokens[name]), ground);
        assert.ok(value >= 4.5, `${name} on ${ground}: ${value.toFixed(2)}`);
      }
    }
  });

  test(`${selector}: primary buttons keep 4.5:1 for text on the accent`, () => {
    for (const [fg, base] of [['--color-on-accent', '--color-accent'], ['--color-on-accent', '--color-accent-hover'], ['--color-on-accent-container', '--color-accent-container']]) {
      const value = ratio(rgb(tokens[fg]), rgb(tokens[base]));
      assert.ok(value >= 4.5, `${fg} on ${base}: ${value.toFixed(2)}`);
    }
  });

  test(`${selector}: borders are visible against the surface`, () => {
    const value = ratio(rgb(tokens['--color-outline']), glass);
    assert.ok(value >= 3, `outline: ${value.toFixed(2)}`);
  });

  test(`${selector}: ${dark ? 'white' : 'deep'} details`, () => {
    if (dark && selector.includes("'telegram'")) {
      // Telegram keeps one signal colour (its blue) on an ink ground instead of white details on a blue ground.
      assert.equal(rgb(tokens['--color-accent']).join(), '91,188,240');
      assert.equal(rgb(tokens['--color-text-heading']).join(), '255,255,255');
    } else if (dark) {
      assert.equal(rgb(tokens['--color-accent']).join(), '255,255,255');
      assert.equal(rgb(tokens['--color-text-heading']).join(), '255,255,255');
    } else {
      assert.ok(luminance(rgb(tokens['--color-accent'])) < 0.12);
      assert.equal(rgb(tokens['--color-on-accent']).join(), '255,255,255');
    }
  });
}

test('the translucent glass of the RHEA is kept on every page', () => {
  assert.match(css, /color-mix\(in srgb, var\(--color-surface\) 74%, transparent\)/);
  assert.match(css, /backdrop-filter: blur\(10px\)/);
  assert.match(css, /prefers-reduced-transparency: reduce/);
});

test('no text size below the 12px floor is declared', () => {
  for (const [, size] of css.matchAll(/font-size:\s*([\d.]+)rem/g)) assert.ok(Number(size) >= 0.75, size);
});

// The Drive page keeps the three colours of the logo as fills, and a readable ink for each on both tones.
for (const [selector, tokens] of pages) {
  if (!selector.includes('gdrive')) continue;
  test(`${selector}: the logo colours are exact and their inks stay readable`, () => {
    assert.deepEqual([tokens['--gd-blue'], tokens['--gd-green'], tokens['--gd-yellow']], ['#4285f4', '#34a853', '#fbbc04']);
    const bg = rgb(tokens['--color-bg']);
    const surface = rgb(tokens['--color-surface']);
    for (const name of ['--gd-blue-ink', '--gd-green-ink', '--gd-yellow-ink']) {
      for (const ground of [bg, surface, blend(surface, bg, 0.74), rgb(tokens['--color-surface-container-high'])]) {
        const value = ratio(rgb(tokens[name]), ground);
        assert.ok(value >= 4.5, `${name}: ${value.toFixed(2)}`);
      }
    }
  });
}
