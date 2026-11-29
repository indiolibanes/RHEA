import { alphabeticDestination, groupTopicDocuments, sortAnimeEpisodes } from './anime-enrichment.mjs';
import { compareTitleOrder, letterFor, titleKey } from './catalog.mjs';

const key = title => titleKey(title, { foldDiacritics: false });
// A cover written "K-ON!!" belongs to the files of "K-On!": letters and digits decide.
const compact = title => titleKey(title).replace(/[^\p{L}\p{N}]+/gu, '');
const titles = group => [group.title, group.referenceTitle, ...(!group.edition ? [group.referenceSeries] : [])];
const sameWork = (group, title) => titles(group).some(name => name &&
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
const releaseHeading = /^([^\r\n\[\]]{1,80}?)\s*\[\s*\d+(?:[.,]\d+)?\s*(?:[KMGT]i?B|bytes)\s*\]$/iu;

function findCoverWork(groups, section, end) {
  const eligible = groups.filter(group => !group.header && sameWork(group, section.title));
  const literal = eligible.filter(group => titles(group).some(name => name && key(name) === key(section.title)));
  const candidates = literal.length ? literal : eligible;
  if (section.trusted && candidates.length === 1) return candidates[0];
  return candidates.find(group => group.posts[0]?.id >= section.id && group.posts[0].id < end);
}

function matchesDeclaredSize(bytes, size) {
  const match = /^(\d+(?:[.,]\d+)?)\s*([KMGT])(i?)B$/iu.exec(size ?? '');
  if (!match || !Number.isSafeInteger(bytes) || bytes <= 0) return false;
  const amount = Number(match[1].replace(',', '.'));
  const precision = match[1].split(/[.,]/u)[1]?.length ?? 0;
  const exponent = 'KMGT'.indexOf(match[2].toUpperCase()) + 1;
  const rounding = 0.5 / (10 ** precision);
  if (rounding > amount * 0.01) return false;
  const roundsToSize = base => Math.abs(bytes / (base ** exponent) - amount) <= rounding;
  return roundsToSize(match[3] ? 1024 : 1000) || (!match[3] && roundsToSize(1024));
}

// Some specials are numbered with the season on disc. A subtitled cover and a unique matching file size
// identify that standalone release without treating all files of the season as part of the special.
function takeCoverFile(groups, section, cover) {
  if (!section.trusted || cover?.kind !== 'cover') return undefined;
  const base = /^[^:꞉]+(?=[:꞉]\s*\S)/u.exec(section.title)?.[0]?.trim();
  const size = cover.declaredSize ?? /\[\s*(\d+(?:[.,]\d+)?\s*[KMGT]i?B)\s*\]/iu.exec(cover.caption ?? '')?.[1];
  if (!base || !size) return undefined;
  const candidates = groups.filter(group => sameWork(group, base))
    .flatMap(group => group.posts.filter(post => Number.isFinite(post.episode) && matchesDeclaredSize(post.sizeBytes, size))
      .map(post => ({ group, post })));
  if (candidates.length !== 1 || candidates[0].post.albumId) return undefined;
  const { group, post } = candidates[0];
  group.posts = group.posts.filter(item => item !== post);
  return post;
}

// A short text with a size in brackets between the files ("Fansub [4,5 GB]" ahead of that fansub's files, written as a
// spoiler or not) labels the block next to it. It stays there instead of going to the end of the topic: before the
// next file when one follows, otherwise after the last file before it. Any other note keeps the old rule.
const labelLimit = 200;
const sizeInBrackets = /\[\s*\d+(?:[.,]\d+)?\s*(?:[KMGT]i?B|bytes)\s*\]/iu;
const isLabel = post => post.kind === 'note' && typeof post.caption === 'string' && post.caption.length <= labelLimit &&
  sizeInBrackets.test(post.caption) && !/\bhttps?:\/\//iu.test(post.caption);
function anchorLabels(groups, remaining, sections) {
  const items = [];
  for (const group of groups) {
    if (group.header) items.push({ id: group.header.id, group, file: false });
    for (const post of group.posts) items.push({ id: post.id, group, file: true });
  }
  items.sort((a, b) => a.id - b.id);
  const anchored = new Set();
  for (const post of remaining.filter(isLabel)) {
    const label = releaseHeading.exec(post.caption.trim())?.[1];
    const releases = label ? groups.filter(group => group.origin === 'current' &&
      group.release && compact(group.release) === compact(label)) : [];
    const context = sections.findLast(section => section.id < post.id);
    const scoped = context ? releases.filter(group => sameWork(group, context.title)) : [];
    const release = scoped.length === 1 ? scoped[0] : releases.length === 1 ? releases[0] : undefined;
    const next = items.find(item => item.id > post.id);
    const previous = items.findLast(item => item.id < post.id);
    const side = release ? [release, 'lead'] : next?.file ? [next.group, 'lead'] :
      previous ? [previous.group, 'trail'] : next ? [next.group, 'lead'] : undefined;
    if (!side) continue;
    (side[0][side[1]] ??= []).push(post.id);
    anchored.add(post.id);
  }
  return anchored;
}

export function planLetterRebuild({ letter, currentPosts, intakeGroup, intakeTitle, intakeWorks, reference, complete }) {
  const existing = groupTopicDocuments(currentPosts, reference);
  const current = existing.groups.map(group => ({ ...group, origin: 'current' }));
  const originals = new Map(currentPosts.map(post => [post.id, post]));
  for (const [index, section] of existing.sections.entries()) {
    const end = existing.sections[index + 1]?.id ?? Infinity;
    const match = findCoverWork(current, section, end);
    if (match) match.header = { ...section, trusted: true };
    else if (!current.some(group => sameWork(group, section.title))) {
      const file = takeCoverFile(current, section, originals.get(section.id));
      current.push({ title: section.title, key: JSON.stringify(['cover', section.id]), header: section,
        ...(file && { referenceTitle: section.title }), posts: file ? [file] : [], origin: 'current' });
    }
  }
  for (let index = current.length - 1; index >= 0; index--) {
    if (!current[index].header && !current[index].posts.length) current.splice(index, 1);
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
  const placed = new Set(groups.flatMap(group => [...(group.header ? [group.header.id] : []), ...group.posts.map(post => post.id)]));
  const remaining = currentPosts.filter(post => !placed.has(post.id)).sort((a, b) => a.id - b.id);
  const anchored = anchorLabels(groups, remaining, existing.sections);
  const grouped = groups.flatMap(group => [...(group.header ? [group.header.id] : []),
    ...(group.lead ?? []), ...group.posts.map(post => post.id), ...(group.trail ?? [])]);
  const loose = remaining.filter(post => !anchored.has(post.id));
  const order = [...grouped, ...loose.map(post => post.id)];
  return { groups, order, ids: incoming.flatMap(group => group.posts.map(post => post.id)), checks: {
    incomplete: !complete,
    outOfLetter: groups.filter(group => letterFor(group.title) !== letter).length,
    unclassified: loose.length,
    protectedGroups: groups.filter(group => group.posts.some(post => post.protected)).length,
  } };
}
