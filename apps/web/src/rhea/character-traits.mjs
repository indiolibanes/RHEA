const colors = ['black', 'white', 'brown', 'blue', 'red', 'green', 'pink', 'purple', 'gray', 'orange', 'yellow', 'blonde', 'silver'];
const groups = [
  colors.map(color => color + '_hair'),
  colors.filter(color => color !== 'blonde').map(color => color + '_eyes'),
  ['short_hair', 'very_long_hair', 'long_hair', 'spiked_hair', 'bald', 'twintails', 'ponytail'],
  ['pointy_ears', 'horns', 'animal_ears'],
  ['eyepatch', 'glasses', 'round_eyewear', 'sunglasses', 'mask'],
  ['scar_on_face', 'beard', 'mustache', 'heterochromia', 'freckles'],
];
const names = { pointy_ears: 'pointed ears', eyepatch: 'eye patch', round_eyewear: 'round glasses',
  scar_on_face: 'facial scar', spiked_hair: 'spiky hair' };
const describe = tag => names[tag] ?? tag.replaceAll('_', ' ');
const allowed = new Set(groups.flat().map(describe));
const multiple = /^(?:[2-6](?:girls|boys)|multiple_(?:girls|boys)|[2-6][+](?:girls|boys))$/;

export function selectCharacterTraits(scores) {
  if ([...scores].some(([name, score]) => multiple.test(name) && score >= 0.55) ||
      (scores.get('1girl') >= 0.55 && scores.get('1boy') >= 0.55 && !(scores.get('solo') >= 0.55))) return [];
  const traits = [];
  for (const group of groups) {
    const candidates = group.map(name => ({ name, score: scores.get(name) ?? 0 }))
      .filter(trait => trait.score >= 0.5).sort((left, right) => right.score - left.score);
    const [first, second] = candidates;
    if (first && (!second || first.score - second.score >= 0.14)) traits.push(first);
  }
  return traits.sort((left, right) => right.score - left.score).slice(0, 4).map(trait => describe(trait.name));
}

export function parseCharacterTraits(value) {
  if (typeof value !== 'string' || value.length > 160) return [];
  const terms = [...new Set(value.split('|').map(part => part.trim().toLowerCase()))];
  return terms.length >= 2 && terms.length <= 4 && terms.every(term => allowed.has(term)) ? terms : [];
}
