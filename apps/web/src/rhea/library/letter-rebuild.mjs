import { alphabeticDestination, groupTopicDocuments, sortAnimeEpisodes } from './anime-enrichment.mjs';
import { compareTitleOrder, letterFor, titleKey } from './catalog.mjs';

const key = title => titleKey(title, { foldDiacritics: false });
// A cover written "K-ON!!" belongs to the files of "K-On!": letters and digits decide.
const compact = title => titleKey(title).replace(/[^\p{L}\p{N}]+/gu, '');
const sameWork = (group, title) => [group.title, group.referenceSeries].some(name => name &&
  (key(name) === key(title) || compact(name) === compact(title)));
const startId = group => group.header?.id ?? Math.min(...group.posts.map(post => post.id));

export function letterRebuildTopics(letter, topics, intakeTopicId) {
  return {
    current: alphabeticDestination(letter, topics, intakeTopicId),
    replacement: alphabeticDestination(letter, topics, intakeTopicId, 'replacement'),
  };
}

export function intakeLetterBatches(groups) {
  const letters = new Map();
  for (const group of groups) {
    const letter = letterFor(group.title);
    if (letter === '#') continue;
    if (!letters.has(letter)) letters.set(letter, { letter, series: new Set(), files: 0 });
    const entry = letters.get(letter);
    entry.series.add(key(group.title));
    entry.files += group.posts.length;
  }
  return [...letters.values()].sort((a, b) => a.letter.localeCompare(b.letter))
    .map(({ letter, series, files }) => ({ letter, series: series.size, files }));
}

const season = group => group.season ?? 1;
// Alphabetical by title, then by season: a later season of a work already in the letter goes right after it.
const compareWork = (a, b) => compareTitleOrder(a.title, b.title) || season(a) - season(b);

export function planLetterRebuild({ letter, currentPosts, intakeGroup, intakeTitle, intakeWorks, reference, complete }) {
  const existing = groupTopicDocuments(currentPosts, reference);
  const current = existing.groups.map(group => ({ ...group, origin: 'current' }));
  for (const [index, section] of existing.sections.entries()) {
    const end = existing.sections[index + 1]?.id ?? Infinity;
    const match = current.find(group => !group.header && sameWork(group, section.title) &&
      group.posts[0]?.id >= section.id && group.posts[0].id < end);
    if (match) match.header = { ...section, trusted: true };
    else if (!current.some(group => sameWork(group, section.title))) {
      current.push({ title: section.title, key: JSON.stringify(['cover', section.id]), header: section, posts: [], origin: 'current' });
    }
  }
  const incoming = (intakeWorks ?? [{ ...intakeGroup, title: intakeTitle, detectedTitle: intakeGroup.title }])
    .filter(group => letterFor(group.title) === letter)
    .map(group => ({ ...group, origin: 'intake' }));
  // A cover in the letter whose files arrive from Requests leads those files instead of standing alone.
  for (const cover of current.filter(group => group.header && !group.posts.length)) {
    const work = incoming.filter(group => !group.header && sameWork(group, cover.title))
      .sort((a, b) => season(a) - season(b) || startId(a) - startId(b))[0];
    if (!work) continue;
    work.header = cover.header;
    current.splice(current.indexOf(cover), 1);
  }
  const groups = [...current, ...incoming].sort((a, b) =>
    Number(letterFor(a.title) !== letter) - Number(letterFor(b.title) !== letter) ||
    compareWork(a, b) || startId(a) - startId(b));
  for (const group of groups) {
    // Keep documents without a reliable episode number in their original block order.
    // Pieces of one compressed film follow their part numbers.
    const parts = group.posts.length > 1 && group.posts.every(post => post.episode === undefined && Number.isFinite(post.part));
    group.posts = parts ? [...group.posts].sort((a, b) => a.part - b.part || a.id - b.id) :
      group.missingEpisode || group.duplicate ? [...group.posts].sort((a, b) => a.id - b.id) : sortAnimeEpisodes(group.posts);
  }
  const grouped = groups.flatMap(group => [...(group.header ? [group.header.id] : []), ...group.posts.map(post => post.id)]);
  const classified = new Set(grouped);
  const remaining = currentPosts.filter(post => !classified.has(post.id)).sort((a, b) => a.id - b.id);
  const order = [...grouped, ...remaining.map(post => post.id)];
  return { groups, order, ids: incoming.flatMap(group => group.posts.map(post => post.id)), checks: {
    incomplete: !complete,
    outOfLetter: groups.filter(group => letterFor(group.title) !== letter).length,
    unclassified: remaining.length,
    protectedGroups: groups.filter(group => group.posts.some(post => post.protected)).length,
  } };
}
