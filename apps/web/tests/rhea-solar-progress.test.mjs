import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  orbitPoint, proportions, realEccentricity, solarFocus, solarFrame, surfaceLongitude, trueRadii,
} from '../src/rhea/library/solar-progress.mjs';

const near = (a, b, tolerance = 1e-9) => Math.abs(a - b) < tolerance;

for (const trueScale of [false, true]) {
  const name = trueScale ? 'real scales' : 'enlarged scales';
  const eccentricity = trueScale ? realEccentricity : proportions.eccentricity;

  test('0% through 100% traces one Kepler orbit using ' + name, () => {
    const { orbit, view } = proportions;
    const e = eccentricity;
    const first = orbitPoint(0, trueScale);
    const last = orbitPoint(1, trueScale);
    assert.ok(last.every((coordinate, axis) => near(coordinate, first[axis])));
    assert.ok(Math.sign(orbitPoint(.5, trueScale)[0]) !== Math.sign(first[0]));

    const frames = Array.from({ length: 2400 }, (_, i) => {
      const [x, y] = orbitPoint(i / 2400, trueScale);
      return [(x - solarFocus(trueScale)) / orbit, -y / (orbit * view)];
    });
    for (const [x, y] of frames) assert.ok(near((x + e) ** 2 + y ** 2 / (1 - e * e), 1));

    const radii = frames.map(([x, y]) => Math.hypot(x, y));
    assert.ok(near(Math.min(...radii), 1 - e, 1e-5));
    assert.ok(near(Math.max(...radii), 1 + e, 1e-5));
    const areas = frames.map(([x, y], i) => {
      const [nextX, nextY] = frames[(i + 1) % frames.length];
      return x * nextY - y * nextX;
    });
    assert.ok(areas.every(area => area < 0 && near(area, areas[0], 1e-8)));
  });
}

test('Terrestrial features move eastward and keep longitude continuous', () => {
  assert.ok(near(surfaceLongitude(.3 + .1, .1), .3));
  assert.ok(near(surfaceLongitude(.05, .1), .95));
  assert.ok(near(surfaceLongitude(.5, 1), .5));
});

test('the enlarged view fits both bodies and the ellipse inside the viewport', () => {
  const { sun, earth, orbit, eccentricity, view } = proportions;
  const closest = Math.min(...Array.from({ length: 2400 }, (_, i) => {
    const { x, y } = solarFrame(i / 2400, eccentricity);
    return Math.hypot(x * orbit, y * orbit * view);
  }));
  assert.ok(closest > sun + earth + .02);
  assert.ok(orbit + earth < .5);
  assert.ok((orbit * view + earth) * 416 < 160);
  assert.ok(solarFocus(false) + sun * 2.5 < .5);
});

test('the real view uses the measured eccentricity and proportional radii', () => {
  assert.equal(realEccentricity, .0167);
  assert.ok(proportions.eccentricity > realEccentricity);
  assert.ok(near(trueRadii.sun / trueRadii.earth, 109.1979, .001));
  assert.ok(near(proportions.orbit / trueRadii.sun, 215.032, .001));
});
