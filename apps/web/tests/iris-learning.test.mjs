import test from 'node:test';
import assert from 'node:assert/strict';
import { addLesson, aliasMap, blockedNames, canonicalName, closest, exactLesson, learnedAliases, makeLesson, matchTaught, maxLessons,
  sourceStem, withoutLabels } from '../src/rhea/iris/learning-core.mjs';
import { hintKey, matchShaft, shaftLabels } from '../src/rhea/iris/shaft-match.mjs';
import { automaticName } from '../src/rhea/iris/auto-name.mjs';

// Synthetic features: one direction per character, plus noise; one pixel pattern per picture.
const dims = 32;
const unit = values => { const n = Math.hypot(...values); return Float32Array.from(values, v => v / n); };
let seed = 11;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const around = (axis, noise) => unit(Array.from({ length: dims }, (_, i) => (i === axis ? 1 : 0) + (random() - 0.5) * noise));
const palette = hot => { const bins = new Float32Array(52); bins[hot] = 0.7; bins[48] = 0.3; return bins; };
const picture = () => ({ ratio: 1, pixels: Uint8ClampedArray.from({ length: 24 * 24 * 4 }, () => Math.floor(random() * 256)) });
const features = (axis, hot, noise = 0.3) => ({ vector: around(axis, noise), color: palette(hot), fingerprint: picture() });
const tag = (tagName, en) => ({ tag: tagName, ...(en && { en }) });
let serial = 0;
const shaftEntry = (id, axis, hot, tags, noise = 0.5) => ({ id, vector: around(axis, noise), color: palette(hot),
  fingerprint: picture(), labels: shaftLabels(String(100000 + ++serial) + '_p0.png', { tags }) });

test('a lesson keeps the owner\'s name, and says whether the previous one was the artist\'s or a wrong guess', () => {
  const alias = makeLesson({ name: 'Raiden Shogun', previous: 'baal', previousKind: 'source', features: features(0, 40) });
  assert.equal(alias.name, 'Raiden Shogun');
  assert.deepEqual(alias.from.map(item => item.key), ['baal']);
  assert.deepEqual(alias.rejected, []);
  const guess = makeLesson({ name: 'Galbrena', previous: 'Ethyria', previousKind: 'guess', features: features(1, 36) });
  assert.deepEqual(guess.rejected, ['Ethyria']);
  assert.deepEqual(guess.from, []);
  // Confirming a suggestion rejects and aliases nothing.
  const same = makeLesson({ name: 'Galbrena', previous: 'galbrena', previousKind: 'guess', confirmed: true });
  assert.deepEqual([same.from, same.rejected, same.source], [[], [], 'confirmed']);
  assert.equal(makeLesson({ name: ' x ' }), null);
  assert.equal(makeLesson({ name: '1234' }), null);
});

test('reads what a file name says, without ids or opaque keys', () => {
  assert.equal(sourceStem('baal.png'), 'baal');
  assert.equal(sourceStem('Kafka 12345678_p0.png'), 'Kafka');
  assert.equal(sourceStem('12345678_p0.png'), '');
  assert.equal(sourceStem('00000000-1111-4222-8333-444444444444_rw_1920.png'), '');
});

test('teaching the same image again replaces its lesson and rejects the old name', () => {
  const picturePrint = features(0, 40);
  const first = makeLesson({ name: 'Galbrena', previous: 'Ethyria', previousKind: 'guess', features: picturePrint, now: 1 });
  const { saved: stored } = addLesson([], first);
  const second = makeLesson({ name: 'Ethyria', features: { ...picturePrint }, now: 2 });
  const { saved, removed } = addLesson([stored], second);
  assert.equal(saved.id, stored.id, 'same image, same record');
  assert.equal(saved.name, 'Ethyria');
  assert.deepEqual(saved.rejected, ['Galbrena'], 'the owner changed their mind: Galbrena is now the rejected name');
  assert.deepEqual(removed, []);
});

test('past the cap, confirmations leave first, oldest first', () => {
  const existing = Array.from({ length: maxLessons }, (_, index) => makeLesson({ name: 'Nome ' + index, features: features(index % dims, 40), now: index + 1,
    confirmed: index % 2 === 0 }));
  const { removed } = addLesson(existing, makeLesson({ name: 'Novo nome', features: features(3, 40), now: 99999 }));
  assert.equal(removed.length, 1);
  assert.equal(existing.find(lesson => lesson.id === removed[0]).source, 'confirmed');
  assert.equal(existing.find(lesson => lesson.id === removed[0]).at, 1);
});

test('the same image taught before is named by the owner, whatever the artist wrote', () => {
  const print = features(0, 40);
  const lesson = makeLesson({ name: 'Raiden Shogun', previous: 'baal', previousKind: 'source', features: print });
  assert.deepEqual(exactLesson({ fingerprint: print.fingerprint }, [lesson]), { name: 'Raiden Shogun', kind: 'Aprendido · você corrigiu esta imagem', score: 1 });
  assert.equal(exactLesson({ fingerprint: picture() }, [lesson]), null);
});

test('the artist\'s name becomes an alias of the owner\'s, and typed names learn it in both directions', () => {
  const lesson = makeLesson({ name: 'Raiden Shogun', previous: 'Baal', previousKind: 'source', features: features(0, 40) });
  assert.equal(canonicalName(aliasMap([lesson]), 'baal'), 'Raiden Shogun');
  assert.equal(canonicalName(aliasMap([lesson]), 'Kafka'), null);
  assert.deepEqual(learnedAliases('baal', [lesson]), ['Raiden Shogun']);
  assert.deepEqual(learnedAliases('raiden shogun', [lesson]), ['Baal']);
  assert.deepEqual(learnedAliases('Kafka', [lesson]), []);
});

test('with a title that the owner taught, the engine names the image the way the owner did', async () => {
  const lesson = makeLesson({ name: 'Raiden Shogun', previous: 'baal', previousKind: 'source', features: features(0, 40) });
  const map = aliasMap([lesson]);
  const canonical = async title => canonicalName(map, title);
  const found = await automaticName({ name: '12345678_p0.png', title: 'baal' }, new Blob([]), { canonical });
  assert.equal(found.name, 'Raiden Shogun');
  assert.match(found.kind, /baal/);
  // Untouched titles keep their source.
  assert.deepEqual(await automaticName({ name: 'x.png', title: 'Kafka at dusk' }, new Blob([]), { canonical }), { name: 'Kafka at dusk', kind: 'metadados da fonte' });
  // The owner's lesson for this very image goes before the artist's title.
  const own = { name: 'Galbrena', kind: 'Aprendido · você corrigiu esta imagem', score: 1 };
  assert.equal((await automaticName({ name: 'x.png', title: 'Ethyria' }, new Blob([]), { taught: async () => own, canonical })).name, 'Galbrena');
});

// The owner's example: the system said "Ethyria" for what is Galbrena.
test('a correction beats the Shaft for images like it, and the rejected name drops out', () => {
  const ethyria = [tag('エティリア(鳴潮)', 'Ethyria (Wuthering Waves)')];
  const entries = Array.from({ length: 14 }, (_, index) => shaftEntry('e' + index, 0, 40, ethyria));
  entries.push(...Array.from({ length: 10 }, (_, index) => shaftEntry('o' + index, 5 + index, 8, [tag('その他' + index, 'Other ' + index)])));
  // A Galbrena picture that, before any lesson, looks like the Ethyria group.
  const galbrena = { vector: around(0, 0.3), color: palette(40), fingerprint: picture() };
  assert.equal(matchShaft(galbrena, entries).name, 'Ethyria (Wuthering Waves)');
  const lesson = makeLesson({ name: 'Galbrena', previous: 'Ethyria (Wuthering Waves)', previousKind: 'guess', features: galbrena });
  const similar = { vector: unit(Array.from(galbrena.vector, (value, index) => value + (index === 3 ? 0.02 : 0))), color: palette(40), fingerprint: picture() };
  // The lesson answers before the Shaft does.
  assert.equal(matchTaught(similar, [lesson]).name, 'Galbrena');
  // The rejected name is out of the running for images that look like the corrected one.
  const blocked = blockedNames(similar, [lesson]);
  assert.deepEqual([...blocked], [hintKey('Ethyria (Wuthering Waves)')]);
  assert.notEqual(matchShaft(similar, withoutLabels(entries, blocked), { loose: true })?.name, 'Ethyria (Wuthering Waves)');
  // Images that do not look like the corrected one keep their Shaft name.
  assert.equal(blockedNames({ vector: around(9, 0.3), color: palette(8) }, [lesson]).size, 0);
  assert.equal(matchTaught({ vector: around(9, 0.3), color: palette(8) }, [lesson], { loose: true }), null);
  assert.equal(matchShaft({ vector: around(0, 0.3), color: palette(40) }, entries).name, 'Ethyria (Wuthering Waves)');
});

// Two lessons each at cosine 0.7 to the query: similarity 0.775 with the same palette.
const slanted = side => unit(Array.from({ length: dims }, (_, index) => index === 0 ? 0.7 : index === side ? Math.sqrt(1 - 0.49) : 0));
const queryZero = { vector: unit(Array.from({ length: dims }, (_, index) => index === 0 ? 1 : 0)), color: palette(40) };
const lessonSlanted = (name, side) => makeLesson({ name, features: { vector: slanted(side), color: palette(40), fingerprint: picture() } });

test('each confirmation is one more reference: one lesson suggests, two make a pattern', () => {
  const one = [lessonSlanted('Galbrena', 1)];
  assert.equal(matchTaught(queryZero, one), null, 'a single, not very close lesson is not enough to apply a name');
  const suggestion = matchTaught(queryZero, one, { loose: true });
  assert.deepEqual([suggestion.name, suggestion.tentative], ['Galbrena', true]);
  // The owner confirms: a second lesson with the same name, and the name is applied without asking.
  const two = [...one, lessonSlanted('Galbrena', 2)];
  const pattern = matchTaught(queryZero, two);
  assert.equal(pattern.name, 'Galbrena');
  assert.equal(pattern.tentative, undefined);
  assert.match(pattern.kind, /2 imagens/);
});

test('two different taught names equally close are not a pattern', () => {
  const split = [lessonSlanted('Galbrena', 1), lessonSlanted('Ethyria', 2), lessonSlanted('Galbrena', 3), lessonSlanted('Ethyria', 4)];
  assert.equal(matchTaught(queryZero, split), null);
  assert.equal(matchTaught(queryZero, split, { loose: true }), null);
});

test('how close the Shaft is decides whether a lone lesson may name an image at once', () => {
  const shaft = [shaftEntry('s0', 0, 40, [tag('カフカ', 'Kafka')], 0.1)];
  const near = { vector: shaft[0].vector, color: palette(40) };
  assert.ok(closest(near, shaft) > 0.99);
  assert.equal(closest(near, []), 0);
  // A lesson at 0.775 is not as close as that Shaft image: the Shaft answers.
  assert.ok(matchTaught(queryZero, [lessonSlanted('Galbrena', 1), lessonSlanted('Galbrena', 2)]).score < closest(near, shaft) - 0.03);
});
