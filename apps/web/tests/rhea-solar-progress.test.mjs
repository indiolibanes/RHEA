import assert from 'node:assert/strict';
import { test } from 'node:test';
import { solarFrame } from '../src/rhea/library/solar-progress.mjs';

test('Earth rotation repeats independently of its orbit around the fixed Sun', () => {
  const initial = solarFrame(0);
  const afterDay = solarFrame(5);
  const afterYear = solarFrame(19);
  assert.equal(afterDay.rotation, initial.rotation);
  assert.ok(Math.hypot(afterDay.x - initial.x, afterDay.y - initial.y) > 1);
  assert.ok(Math.hypot(afterYear.x - initial.x, afterYear.y - initial.y) < 1e-10);
  assert.notEqual(afterYear.rotation, initial.rotation);
});
