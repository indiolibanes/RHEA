import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as shaders from '../src/rhea/library/solar-shaders.mjs';

const fragments = ['sunFragment', 'coronaFragment', 'earthFragment', 'cloudFragment', 'airFragment', 'haloFragment'];
// Words GLSL ES 3.00 reserves; a variable named like one fails to compile on some drivers.
const reserved = ['half', 'fixed', 'sample', 'input', 'output', 'filter', 'common', 'partition', 'active', 'superp', 'resource'];

test('every fragment shader writes a colour in the output colour space and avoids reserved words', () => {
  for (const name of fragments) {
    const source = shaders[name];
    assert.match(source, /void main\(\)/, name);
    assert.match(source, /#include <colorspace_fragment>/, name);
    for (const word of reserved) assert.doesNotMatch(source, new RegExp('\\b' + word + '\\b'), name + ' uses ' + word);
  }
});

test('animated shaders declare the clock and the lit ones the shared Sun direction', () => {
  for (const name of ['sunFragment', 'coronaFragment', 'cloudFragment', 'haloFragment']) {
    assert.match(shaders[name], /uniform float time;/, name);
  }
  for (const name of ['earthFragment', 'cloudFragment', 'airFragment']) {
    assert.match(shaders[name], /uniform vec3 towardSun;/, name);
  }
  assert.match(shaders.earthFragment, /uniform sampler2D map;/);
});
