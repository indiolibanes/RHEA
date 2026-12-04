import { groupTopicDocuments } from './anime-enrichment.mjs';
import { titleSortKey } from './catalog.mjs';

const numberedFile = /^(?:(?:\[[^\[\]]+\])[ ._-]*)*(?:S\d{1,3}[ ._-]*)?(?:EP?[ ._-]*)?\d{1,4}(?:v\d+)?(?:[ ._-]*\[[^\[\]]+\])*\.(?:mkv|mp4|avi|webm)$/iu;
const titleOf = value => titleSortKey(value.referenceSeries ?? value.title);

function identitiesAgree(left, right) {
  return titleOf(left) === titleOf(right) &&
    (left.season == null || right.season == null || left.season === right.season) &&
    (!left.edition || !right.edition || left.edition === right.edition);
}

// In a shuffled topic, only independently named posts can lend their identity.
// A weak match never becomes evidence for another weak match.
export function recognizeUnorderedTopic(posts, reference) {
  const options = { unordered: true };
  const direct = groupTopicDocuments(posts, reference, options);
  const named = new Map();
  const conflicts = new Set(direct.conflicts.map(post => post.id));
  for (const group of direct.groups) {
    for (const post of group.posts) named.set(post.id, group);
  }
  for (const section of direct.sections) {
    if (section.trusted) named.set(section.id, section);
  }

  const byAlbum = new Map();
  for (const post of posts) {
    if (!post.albumId || (!named.has(post.id) && !conflicts.has(post.id))) continue;
    const members = byAlbum.get(post.albumId) ?? [];
    members.push(post.id);
    byAlbum.set(post.albumId, members);
  }

  const groupsByTitle = new Map();
  for (const group of direct.groups) {
    const key = titleOf(group);
    if (!groupsByTitle.has(key)) groupsByTitle.set(key, []);
    groupsByTitle.get(key).push(group);
  }
  const linkedTitles = new Map();
  for (const post of posts) {
    if (post.kind !== 'document' || conflicts.has(post.id)) continue;
    const own = named.get(post.id);
    if (reference?.match(post.filename ?? '')?.reason === 'ambiguous' && !own) continue;
    const reply = named.get(post.replyToId);
    const albumEvidence = (byAlbum.get(post.albumId) ?? []).filter(id => id !== post.id);
    const neighbors = [...(reply ? [reply] : []), ...albumEvidence.map(id => named.get(id)).filter(Boolean)];
    if (!neighbors.length && !albumEvidence.some(id => conflicts.has(id))) continue;
    const evidence = [...(own ? [own] : []), ...neighbors];
    const identitiesConflict = evidence.some((left, index) =>
      evidence.slice(index + 1).some(right => !identitiesAgree(left, right)));
    if (identitiesConflict || albumEvidence.some(id => conflicts.has(id))) {
      linkedTitles.set(post.id, { conflict: true });
    } else if (!own && numberedFile.test(post.filename ?? '')) {
      const best = neighbors.find(item => item.referenceSeries || item.edition) ?? neighbors[0];
      const matching = (groupsByTitle.get(titleOf(best)) ?? []).filter(group =>
        !group.edition && neighbors.every(item => identitiesAgree(item, group)));
      const anchoredSeason = neighbors.find(item => item.season !== undefined)?.season;
      if (anchoredSeason === undefined && matching.length > 1) continue;
      linkedTitles.set(post.id, {
        title: best.title, edition: best.edition, referenceSeries: best.referenceSeries,
        season: anchoredSeason ?? matching[0]?.season,
        evidence: reply ? 'reply' : 'album',
      });
    }
  }
  return linkedTitles.size ? groupTopicDocuments(posts, reference, { ...options, linkedTitles }) : direct;
}


// Independent titles, replies, and albums establish whether chronological cover inheritance is safe.
export function recognizeTelegramTopic(posts, reference) {
  const linked = recognizeUnorderedTopic(posts, reference);
  const named = new Map(linked.groups.flatMap(group => group.posts.map(post => [post.id, { group, evidence: post.evidence }])));
  const sections = new Map(linked.sections.filter(section => section.trusted).map(section => [section.id, section]));
  const seen = new Set();
  let previous;
  let cover;
  let unordered = linked.conflicts.length > 0;
  for (const post of [...posts].sort((a, b) => a.id - b.id)) {
    if (unordered) break;
    if (sections.has(post.id)) cover = sections.get(post.id);
    const work = named.get(post.id);
    if (!work) continue;
    const title = titleOf(work.group);
    if ((title !== previous && seen.has(title)) || work.evidence || (cover && !identitiesAgree(work.group, cover))) {
      unordered = true;
      break;
    }
    seen.add(title);
    previous = title;
  }
  return { ...(unordered ? linked : groupTopicDocuments(posts, reference)), unordered };
}
