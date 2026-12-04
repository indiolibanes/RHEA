import { alphabeticDestination, forumFilmSeries, forumTitleLetter, groupTopicDocuments, sortAnimeEpisodes } from './anime-enrichment.mjs';
import { compareTitleOrder, titleKey } from './catalog.mjs';

const key = title => titleKey(title, { foldDiacritics: false });
// A cover written "K-ON!!" belongs to the files of "K-On!": letters and digits decide.
const compact = title => titleKey(title).replace(/[^\p{L}\p{N}]+/gu, '');
const joinedTitle = title => compact(titleKey(title).replace(/(\p{L})[\s-]+\1/giu, '$1'));
const titles = group => [group.title, group.referenceTitle, ...(!group.edition ? [group.referenceSeries] : []), ...(group.coverTitles ?? [])];
const datedTitle = /\s*\(((?:19|20)\d{2})\)$/u;
function sameWork(group, title) {
  const aliases = titles(group).filter(Boolean);
  const filmSeries = forumFilmSeries(title);
  if (filmSeries && aliases.some(name => forumFilmSeries(name) === filmSeries)) return true;
  const joined = joinedTitle(title);
  if (aliases.some(name => joinedTitle(name) === joined)) return true;
  const year = group.film && datedTitle.exec(title)?.[1];
  if (!year || !group.posts.some(post => (post.referenceName ?? post.filename)?.includes(year))) return false;
  const undated = joinedTitle(title.replace(datedTitle, ''));
  return aliases.some(name => joinedTitle(name) === undated);
}
const startId = group => group.header?.id ?? Math.min(...group.posts.map(post => post.id));

export function letterRebuildTopics(letter, topics, intakeTopicId) {
  const candidates = topics.filter(topic => topic.id !== intakeTopicId &&
    ['found', 'closed'].includes(alphabeticDestination(letter, [topic]).state));
  const current = candidates.length > 1 ? { state: 'ambiguous', candidates } :
    alphabeticDestination(letter, topics, intakeTopicId);
  return { current, replacement: alphabeticDestination(letter, topics, intakeTopicId, 'replacement') };
}

export function intakeLetterBatches(groups) {
  const letters = new Map();
  for (const group of groups) {
    const letter = forumTitleLetter(group.title);
    if (!letter) continue;
    if (!letters.has(letter)) letters.set(letter, { letter, series: new Set(), files: 0 });
    const entry = letters.get(letter);
    entry.series.add(key(workTitle(group)));
    entry.files += group.posts.length;
  }
  return [...letters.values()].sort((a, b) => a.letter.localeCompare(b.letter))
    .map(({ letter, series, files }) => ({ letter, series: series.size, files }));
}

const season = group => group.season ?? 1;
// Alphabetical by title, then by season: a later season of a work already in the letter goes right after it.
const workTitle = group => forumFilmSeries(group.title) ?? group.referenceSeries ?? group.title;
const compareWork = (a, b) => compareTitleOrder(workTitle(a), workTitle(b)) ||
  Number(Boolean(forumFilmSeries(a.title))) - Number(Boolean(forumFilmSeries(b.title))) ||
  Number(Boolean(a.edition)) - Number(Boolean(b.edition)) || season(a) - season(b) || compareTitleOrder(a.title, b.title);
const releaseHeading = /^(?:Fansub\s*:\s*)?(.{1,95}?)\s*\[\s*\d+(?:[.,]\d+)?\s*(?:[KMGT]i?B|bytes)\s*\]$/iu;
const releaseLabelKey = value => compact(titleKey(value).replace(/fan[ ._-]*subs?/gu, ' ').replace(/\b(?:e|and)\b/gu, ' '));

function findCoverWork(groups, section, end) {
  const eligible = groups.filter(group => !group.header && sameWork(group, section.title));
  const literal = eligible.filter(group => titles(group).some(name => name && key(name) === key(section.title)));
  const regular = eligible.filter(group => !group.edition);
  // An extra may use the series name in its filename. A cover bearing only that name belongs to the series.
  const candidates = regular.length && eligible.some(group => group.edition && !group.film) ?
    regular : literal.length ? literal : eligible;
  if (candidates.length === 1 && (section.trusted || literal.length === 1)) return candidates[0];
  const nearby = candidates.find(group => group.posts[0]?.id >= section.id && group.posts[0].id < end);
  if (nearby) return nearby;
  if (candidates.length > 1 && candidates.every(group => group.film && group.release && group.title === candidates[0].title)) {
    return candidates.toSorted((a, b) => startId(a) - startId(b))[0];
  }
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
    const labelKey = label && releaseLabelKey(label);
    const releases = labelKey ? groups.filter(group => group.origin === 'current' &&
      group.release && releaseLabelKey(group.release) === labelKey) : [];
    const context = sections.findLast(section => section.id < post.id);
    const scoped = context ? releases.filter(group => sameWork(group, context.title)) : [];
    const size = /\[\s*(\d+(?:[.,]\d+)?\s*[KMGT]i?B)\s*\]/iu.exec(post.caption)?.[1];
    const sized = releases.filter(group => {
      const sizes = group.posts.map(item => item.sizeBytes);
      return sizes.length && sizes.every(Number.isSafeInteger) &&
        matchesDeclaredSize(sizes.reduce((sum, value) => sum + value, 0), size);
    });
    const release = sized.length === 1 ? sized[0] : scoped.length === 1 ? scoped[0] : releases.length === 1 ? releases[0] : undefined;
    // A known fansub on multiple works cannot safely be assigned by proximity alone.
    if (!release && releases.length > 1) continue;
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

// Include every compatible attachment of a selected Requests album in the plan the user reviews.
function planIntakeAlbums(works, intakePosts, letter, unordered) {
  const incoming = works.filter(group => forumTitleLetter(group.title) === letter)
    .map(group => ({ ...group, posts: [...group.posts], origin: 'intake' }));
  const selected = new Map();
  const albumOwners = new Map();
  for (const group of incoming) {
    for (const post of group.posts) {
      selected.set(post.id, group);
      if (post.albumId && !albumOwners.has(post.albumId)) albumOwners.set(post.albumId, group);
    }
  }
  const labeled = new Map(works.flatMap(group => group.posts.map(post => [post.id, forumTitleLetter(group.title)])));
  const albums = new Map();
  for (const post of intakePosts) {
    if (!albumOwners.has(post.albumId)) continue;
    if (!albums.has(post.albumId)) albums.set(post.albumId, []);
    albums.get(post.albumId).push(post);
  }
  const retained = new Set();
  const heldAlbums = [];
  const includedAlbumPosts = [];
  for (const [album, posts] of albums) {
    const extra = posts.filter(post => !selected.has(post.id));
    const owners = new Set(posts.map(post => selected.get(post.id)).filter(Boolean));
    if (unordered && (extra.length || owners.size > 1)) {
      for (const post of posts) retained.add(post.id);
      heldAlbums.push({ ids: posts.map(post => post.id).sort((a, b) => a - b),
        blockedBy: (extra[0] ?? posts.find(post => selected.get(post.id) !== albumOwners.get(album))).id,
        reason: 'mixed_identity' });
      continue;
    }
    if (!extra.length) continue;
    const incompatible = posts.find(post => post.kind !== 'document' || !post.filename || post.protected ||
      (labeled.has(post.id) && ![letter, '#'].includes(labeled.get(post.id))));
    if (incompatible) {
      for (const post of posts) retained.add(post.id);
      heldAlbums.push({ ids: posts.map(post => post.id).sort((a, b) => a - b), blockedBy: incompatible.id,
        reason: incompatible.kind !== 'document' || !incompatible.filename || incompatible.protected ? 'unsupported' : 'other_letter' });
      continue;
    }
    const owner = albumOwners.get(album);
    for (const post of extra) {
      owner.posts.push({ id: post.id, filename: post.filename, albumId: album, sizeBytes: post.sizeBytes });
      includedAlbumPosts.push(post.id);
    }
    owner.missingEpisode = true;
  }
  for (const group of incoming) group.posts = group.posts.filter(post => !retained.has(post.id));
  return { incoming: incoming.filter(group => group.posts.length), heldAlbums, includedAlbumPosts };
}

// Plan a header only when its title selects a single work, or a direct reply identifies the
// edition among several works with that title. Multiple competing headers stay for review.
function unorderedHeaders(groups, sections, posts) {
  const records = new Map(posts.map(post => [post.id, post]));
  const candidates = new Map();
  for (const section of sections) {
    const matches = groups.filter(group => !group.header && sameWork(group, section.title) &&
      (section.season === undefined || group.season === section.season));
    const replied = matches.filter(group => group.posts.some(post => records.get(post.id)?.replyToId === section.id));
    const targets = replied.length ? replied : matches;
    if (targets.length !== 1) continue;
    const entries = candidates.get(targets[0]) ?? [];
    entries.push({ section, reply: replied.length === 1 });
    candidates.set(targets[0], entries);
  }
  for (const [group, entries] of candidates) {
    const pick = kind => {
      const typed = entries.filter(item => item.section.kind === kind);
      const replied = typed.filter(item => item.reply);
      const choices = replied.length ? replied : typed;
      if (choices.length === 1) return { ...choices[0].section, origin: 'intake' };
    };
    const cover = pick('cover');
    const note = pick('note');
    group.header = cover ?? note;
    if (cover && note) {
      if (records.get(cover.id)?.replyToId === note.id) {
        group.header = note;
        group.nextHeader = cover;
      } else group.nextHeader = note;
    }
  }
}

const headersFor = group => [group.header, group.nextHeader].filter(Boolean);

function holdUnselectedReplies(incoming, posts, heldReplies) {
  const records = new Map(posts.map(post => [post.id, post]));
  const owners = new Map();
  const albums = new Map();
  const children = new Map();
  for (const group of incoming) {
    for (const id of [...group.posts.map(post => post.id), ...headersFor(group).filter(header => header.origin === 'intake')
      .map(header => header.id)]) {
      owners.set(id, group);
      const { replyToId, albumId } = records.get(id) ?? {};
      if (albumId) {
        if (!albums.has(albumId)) albums.set(albumId, []);
        albums.get(albumId).push(id);
      }
      if (replyToId) {
        if (!children.has(replyToId)) children.set(replyToId, []);
        children.get(replyToId).push(id);
      }
    }
  }
  const held = new Set();
  const queue = [];
  for (const [parentId, replies] of children) {
    if (!owners.has(parentId)) queue.push(...replies.map(id => ({ id, parentId })));
  }
  for (const { id, parentId } of queue) {
    if (held.has(id)) continue;
    for (const member of albums.get(records.get(id)?.albumId) ?? [id]) {
      if (held.has(member)) continue;
      held.add(member);
      heldReplies.push({ id: member, parentId });
      for (const reply of children.get(member) ?? []) queue.push({ id: reply, parentId: member });
    }
  }
  for (const group of incoming) {
    group.posts = group.posts.filter(post => !held.has(post.id));
    const [header, nextHeader] = headersFor(group).filter(header => !held.has(header.id) &&
      (group.posts.length || header.origin !== 'intake'));
    group.header = header;
    group.nextHeader = nextHeader;
  }
}

export function planLetterRebuild({ letter, currentPosts, intakePosts = [], intakeGroup, intakeTitle, intakeWorks, reference,
  complete, unorderedIntake = false }) {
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
  const works = intakeWorks ?? [{ ...intakeGroup, title: intakeTitle, detectedTitle: intakeGroup.title }];
  const { incoming, heldAlbums, includedAlbumPosts } = planIntakeAlbums(works, intakePosts, letter, unorderedIntake);
  const movedCovers = new Map();
  // A cover in the letter whose files arrive from Requests leads those files instead of standing alone.
  for (const cover of current.filter(group => group.header && !group.posts.length)) {
    const matching = incoming.filter(group => !group.header && sameWork(group, cover.title))
      .sort((a, b) => season(a) - season(b) || startId(a) - startId(b));
    const work = !unorderedIntake || matching.length === 1 ? matching[0] : undefined;
    if (!work) continue;
    work.header = cover.header;
    current.splice(current.indexOf(cover), 1);
    movedCovers.set(work, cover);
  }
  const groupsNeedingCovers = [...current, ...incoming].filter(group => group.posts.length && !group.header && forumTitleLetter(group.title) === letter);
  const intakeCovers = intakePosts.filter(post => !post.albumId && !post.protected &&
    (post.kind === 'cover' || (unorderedIntake && post.kind === 'note')));
  const intakeSections = groupTopicDocuments(intakeCovers, reference, { unordered: unorderedIntake }).sections;
  let heldHeaders = [];
  const heldReplies = [];
  if (unorderedIntake) {
    const relevant = intakeSections.filter(section => forumTitleLetter(section.title) === letter ||
      groupsNeedingCovers.some(group => sameWork(group, section.title)));
    unorderedHeaders(incoming.filter(group => group.posts.length && !group.header), relevant, intakePosts);
    holdUnselectedReplies(incoming, intakePosts, heldReplies);
    const usedHeaders = new Set(incoming.flatMap(group => headersFor(group).map(header => header.id)));
    heldHeaders = relevant.filter(section => !usedHeaders.has(section.id));
  } else {
    for (const [index, section] of intakeSections.entries()) {
      const group = findCoverWork(groupsNeedingCovers, section, intakeSections[index + 1]?.id ?? Infinity);
      if (group) group.header = { ...section, origin: 'intake' };
    }
  }
  for (const [work, cover] of movedCovers) {
    if (!work.posts.length) current.push(cover);
  }
  const allGroups = [...current, ...incoming.filter(group => group.posts.length)].sort((a, b) =>
    Number(forumTitleLetter(a.title) !== letter) - Number(forumTitleLetter(b.title) !== letter) ||
    compareWork(a, b) || Number(Boolean(b.header)) - Number(Boolean(a.header)) || startId(a) - startId(b));
  for (const group of allGroups) {
    // Keep documents without a reliable episode number in their original block order.
    // Pieces of one compressed film follow their part numbers.
    const parts = group.posts.length > 1 && group.posts.every(post => post.episode === undefined && Number.isFinite(post.part));
    group.posts = parts ? [...group.posts].sort((a, b) => a.part - b.part || a.id - b.id) :
      group.missingEpisode || group.duplicate ? [...group.posts].sort((a, b) => a.id - b.id) : sortAnimeEpisodes(group.posts);
  }
  const placed = new Set(allGroups.flatMap(group => [...headersFor(group).map(header => header.id), ...group.posts.map(post => post.id)]));
  const remaining = currentPosts.filter(post => !placed.has(post.id)).sort((a, b) => a.id - b.id);
  const anchored = anchorLabels(allGroups, remaining, existing.sections);
  const block = group => [...headersFor(group).map(header => header.id),
    ...(group.lead ?? []), ...group.posts.map(post => post.id), ...(group.trail ?? [])];
  const isForeign = group => {
    const initial = forumTitleLetter(workTitle(group));
    return group.origin === 'current' && initial && initial !== letter && (group.referenceSeries || group.header?.trusted);
  };
  const groupsByAlbum = new Map();
  const albumsByGroup = new Map();
  for (const group of allGroups) {
    const albums = new Set(block(group).map(id => originals.get(id)?.albumId).filter(Boolean));
    albumsByGroup.set(group, albums);
    for (const album of albums) {
      if (!groupsByAlbum.has(album)) groupsByAlbum.set(album, []);
      groupsByAlbum.get(album).push(group);
    }
  }

  const foreign = new Set(allGroups.filter(isForeign));
  const excluded = new Set(foreign);
  const retainedAlbums = new Set();
  // Preserve albums that connect a different letter to one or more release blocks in the current topic.
  for (const group of excluded) {
    for (const album of albumsByGroup.get(group)) {
      if (retainedAlbums.has(album)) continue;
      retainedAlbums.add(album);
      for (const related of groupsByAlbum.get(album)) excluded.add(related);
    }
  }

  const groups = allGroups.filter(group => !excluded.has(group));
  const blocks = groups.map(block).filter(ids => ids.length);
  const unanchored = remaining.filter(post => !anchored.has(post.id));
  const loose = unanchored.filter(post => !retainedAlbums.has(post.albumId));
  const order = [...blocks.flat(), ...loose.map(post => post.id)];
  const ids = groups.flatMap(group => [...headersFor(group).filter(header => header.origin === 'intake').map(header => header.id),
    ...(group.origin === 'intake' ? group.posts.map(post => post.id) : [])]);
  const excludeIds = [...allGroups.filter(group => excluded.has(group)).flatMap(block).filter(id => originals.has(id)),
    ...unanchored.filter(post => retainedAlbums.has(post.albumId)).map(post => post.id)];
  return { groups, order, ids, blockIds: blocks.map(ids => ids[0]), excludeIds, heldAlbums, includedAlbumPosts, heldHeaders, heldReplies,
    unassignedPosts: existing.unassignedPosts.filter(post => !placed.has(post.id)),
    excluded: allGroups.filter(group => excluded.has(group)).map(group => ({
      title: group.title, letter: forumTitleLetter(workTitle(group)), ...(!foreign.has(group) && { sharesAlbum: true }),
    })), checks: {
    incomplete: !complete,
    outOfLetter: groups.filter(group => forumTitleLetter(group.title) !== letter).length,
    unclassified: loose.length,
    protectedGroups: groups.filter(group => group.posts.some(post => post.protected)).length,
  } };
}
