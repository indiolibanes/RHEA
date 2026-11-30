import assert from 'node:assert/strict';
import { test } from 'node:test';
import { day, orbitPoint, proportions, solarFrame, surfaceLongitude, sunX, trueRadii, year } from '../src/rhea/library/solar-progress.mjs';

const near = (a, b, tolerance = 1e-9) => Math.abs(a - b) < tolerance;
const distance = frame => Math.hypot(frame.x, frame.y);

test('Earth rotation repeats independently of its orbit around the Sun', () => {
  const initial = solarFrame(0);
  const afterDay = solarFrame(day);
  const afterYear = solarFrame(year);
  assert.equal(afterDay.rotation, initial.rotation);
  assert.ok(Math.hypot(afterDay.x - initial.x, afterDay.y - initial.y) > .05);
  assert.ok(Math.hypot(afterYear.x - initial.x, afterYear.y - initial.y) < 1e-10);
  assert.notEqual(afterYear.rotation, initial.rotation);
  assert.ok(year / day > 5, 'several turns on its axis per orbit');
});

test('the orbit has the Sun at a focus and obeys the area law', () => {
  const { eccentricity: e } = proportions;
  const frames = Array.from({ length: 4800 }, (_, i) => solarFrame(i * year / 4800));
  const closest = Math.min(...frames.map(distance));
  const farthest = Math.max(...frames.map(distance));
  assert.ok(near(closest, 1 - e, 1e-4) && near(farthest, 1 + e, 1e-4));
  // Every point satisfies the ellipse equation measured from its centre, which sits one focal length from the Sun.
  for (const { x, y } of frames) assert.ok(near(((x + e) ** 2) + (y ** 2) / (1 - e * e), 1, 1e-9));
  // Equal areas in equal times: the swept angle is faster near the Sun than far from it.
  const sweep = seconds => {
    const a = solarFrame(seconds);
    const b = solarFrame(seconds + .01);
    return (a.x * b.y - a.y * b.x) / .01;
  };
  const rates = [0, year / 7, year / 3, year / 2, year * .8].map(sweep);
  for (const rate of rates) assert.ok(near(rate, rates[0], 1e-4), rates.join());
  const speed = seconds => Math.hypot(solarFrame(seconds + .01).x - solarFrame(seconds).x,
    solarFrame(seconds + .01).y - solarFrame(seconds).y);
  const nearest = frames.findIndex(frame => distance(frame) === closest) * year / 4800;
  const farthestAt = frames.findIndex(frame => distance(frame) === farthest) * year / 4800;
  assert.ok(near(speed(nearest) / speed(farthestAt), (1 + e) / (1 - e), 1e-5));
});

test('the orbit runs counter-clockwise seen from the north and the Earth turns eastward', () => {
  // Counter-clockwise from above, with the near side at the bottom: the near side moves right and the far side left.
  const nearSide = Array.from({ length: 480 }, (_, i) => solarFrame(i * year / 480)).filter(frame => frame.y > .5);
  assert.ok(nearSide.length > 20);
  const moving = seconds => solarFrame(seconds + .02).x - solarFrame(seconds).x;
  for (let i = 0; i < 480; i++) {
    const seconds = i * year / 480;
    const { y } = solarFrame(seconds);
    if (y > .5) assert.ok(moving(seconds) > 0, 'near side moves right');
    if (y < -.5) assert.ok(moving(seconds) < 0, 'far side moves left');
  }
  // A feature at longitude L is seen at L + rotation, so it drifts toward the right-hand (east) limb.
  assert.ok(near(surfaceLongitude(.3 + .1, .1), .3));
  assert.ok(near(surfaceLongitude(.05, .1), .95));
  assert.ok(near(surfaceLongitude(.5, 1), .5));
});

test('the Sun is clearly larger than the Earth and the orbit stays clear of it', () => {
  const { sun, earth, orbit, eccentricity: e, view } = proportions;
  assert.ok(sun / earth >= 4, 'Sun to Earth radius ratio ' + sun / earth);
  assert.ok(sun / earth < trueRadii.sun / trueRadii.earth, 'the schematic enlarges the Earth for legibility');
  // The closest approach in the view, with the Earth drawn at its largest, still leaves a gap around the Sun.
  const closest = Math.min(...Array.from({ length: 2400 }, (_, i) => {
    const { x, y } = solarFrame(i * year / 2400);
    return Math.hypot(x * orbit, y * orbit * view);
  }));
  assert.ok(closest > sun + earth * 1.15 + .02, closest + ' against ' + (sun + earth * 1.15));
  // Everything fits in the canvas (416 by 320): both ends of the orbit with the globe, and its height.
  assert.ok(orbit + earth * 1.15 < .5);
  assert.ok((orbit * view + earth * 1.15) * 416 < 160);
  assert.ok((e * orbit + sun * 2.45) * 416 < 208 + e * orbit * 416, 'the glow around the Sun stays on the canvas');
});

test('a complete reconstruction corresponds to one full orbit in either scale', () => {
  const first = orbitPoint(0);
  assert.ok(orbitPoint(1).every((coordinate, axis) => near(coordinate, first[axis])));
  const halfway = orbitPoint(.5);
  const { orbit, eccentricity, view } = proportions;
  assert.ok(Math.sign(first[0] - sunX) !== Math.sign(halfway[0] - sunX));
  assert.ok(halfway[1] <= orbit * view);
  assert.equal(eccentricity, .0167);
  assert.ok(near(trueRadii.sun / trueRadii.earth, 109.1979, .001));
  assert.ok(near(orbit / trueRadii.sun, 215.032, .001));
});
