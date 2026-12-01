import { selectCharacterTraits } from './character-traits.mjs';

const ratings = ['general', 'sensitive', 'questionable', 'explicit'];
const words = value => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

export function parseTagList(csv) {
  const [header, ...rows] = csv.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
  if (header !== 'tag_id,name,category,count' || rows.length > 20_000) throw new Error('Use o CSV de etiquetas correspondente ao modelo.');
  const tags = rows.map(row => {
    const match = row.length < 1000 && /^\d+,("(?:[^"]|"")*"|[^,"]+),(\d+),\d+$/.exec(row);
    if (!match) throw new Error('O CSV contém uma etiqueta inválida.');
    const name = match[1].startsWith('"') ? match[1].slice(1, -1).replaceAll('""', '"') : match[1];
    return { name, category: Number(match[2]) };
  });
  if (tags.filter(tag => tag.category === 9).length !== ratings.length ||
      ratings.some(name => !tags.some(tag => tag.category === 9 && tag.name === name)) ||
      !tags.some(tag => tag.category === 4)) throw new Error('O CSV precisa incluir etiquetas de personagens e as quatro classes de conteúdo.');
  return tags;
}

export function summarizeTags(tags, scores) {
  if (scores.length !== tags.length) throw new Error('A quantidade de etiquetas difere da saída do modelo.');
  const content = [];
  const characters = [];
  const works = [];
  const general = new Map();
  for (let index = 0; index < tags.length; index++) {
    const { name, category } = tags[index];
    const score = scores[index];
    if (!Number.isFinite(score) || score < 0 || score > 1) throw new Error('O modelo retornou uma pontuação inesperada.');
    if (category === 9) content.push({ name, score });
    if (category === 4 && score >= 0.25) characters.push({ name, score });
    if (category === 3 && score >= 0.25) works.push({ name, score });
    if (category === 0 && score >= 0.5) general.set(name, score);
  }
  const [top, second] = content.sort((left, right) => right.score - left.score);
  const uncertain = top.score < 0.55 || top.score - second.score < 0.15;
  return {
    rating: uncertain ? 'uncertain' : top.name,
    characters: characters.sort((left, right) => right.score - left.score).slice(0, 12),
    works: works.sort((left, right) => right.score - left.score).slice(0, 12),
    traits: selectCharacterTraits(general),
  };
}

export function characterScore(characters, query) {
  const alternatives = query.split('|').map(words).filter(tokens => tokens.length);
  let score = 0;
  for (const character of characters) {
    const name = words(character.name);
    if (alternatives.some(tokens => tokens.every(token => name.includes(token)))) score = Math.max(score, character.score);
  }
  return score;
}

export function imageSequences(images) {
  const groups = new Map();
  for (const image of images) {
    const match = /^(.+?)(?:[._ -]p?|\()([0-9]{1,9})\)?\.[^.]+$/i.exec(image.name);
    if (!match) continue;
    const key = match[1].normalize('NFKC').trim().toLowerCase();
    const frames = groups.get(key) ?? [];
    frames.push({ id: image.id, index: Number(match[2]) });
    groups.set(key, frames);
  }
  const sequences = new Map();
  for (const frames of groups.values()) {
    if (new Set(frames.map(frame => frame.index)).size < 2) continue;
    const sequence = frames.sort((left, right) => left.index - right.index);
    for (const frame of sequence) sequences.set(frame.id, { sequence, index: frame.index });
  }
  return sequences;
}
