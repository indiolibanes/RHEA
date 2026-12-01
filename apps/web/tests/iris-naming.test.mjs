import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestedImageName } from '../src/rhea/iris/naming.mjs';
import { summarizeTags } from '../src/rhea/image-catalog-analysis.mjs';

test('names a distinctive, strongly ranked character without source-specific examples', () => {
  const result = suggestedImageName({ characters: [
    { name: 'second_character_(fictional_series)', score: 0.3 },
    { name: 'first_character_(fictional_series)', score: 0.91 },
  ] });
  assert.deepEqual(result, { name: 'first character', score: 0.91, kind: 'personagem' });
});

test('uses a work when the character is ambiguous and the work is distinctive', () => {
  assert.deepEqual(suggestedImageName({ characters: [{ name: 'one', score: 0.9 }, { name: 'two', score: 0.85 }],
    works: [{ name: 'fictional_work', score: 0.92 }] }), { name: 'fictional work', score: 0.92, kind: 'obra' });
});

test('the shared tagger preserves work labels for identification', () => {
  const tags = ['general', 'sensitive', 'questionable', 'explicit'].map(name => ({ name, category: 9 }));
  tags.push({ name: 'fictional_work', category: 3 });
  const result = summarizeTags(tags, [0.9, 0.03, 0.03, 0.04, 0.93]);
  assert.equal(suggestedImageName(result).name, 'fictional work');
});

test('ambiguous, weak, malformed or missing matches keep the original filename', () => {
  assert.equal(suggestedImageName({ characters: [{ name: 'character', score: 0.79 }] }), null);
  assert.equal(suggestedImageName({ characters: [{ name: 'one', score: 0.9 }, { name: 'two', score: 0.8 }] }), null);
  assert.equal(suggestedImageName({ characters: [{ name: '../', score: 0.99 }] }), null);
  assert.equal(suggestedImageName({ characters: [{ name: 'name', score: Infinity }] }), null);
  assert.equal(suggestedImageName(null), null);
});

test('does not allow a predicted name to create ZIP paths', () => {
  assert.equal(suggestedImageName({ characters: [{ name: 'hero/../name', score: 0.99 }] }).name, 'hero .. name');
});
