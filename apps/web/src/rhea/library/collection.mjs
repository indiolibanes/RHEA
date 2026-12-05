import { alphabeticDestination, groupTopicDocuments, sortAnimeEpisodes } from './anime-enrichment.mjs';
import { compareTitleOrder, titleKey } from './catalog.mjs';
import { forumLetters, forumResponse } from './forum-contract.mjs';

export function collectionTopics(topics) {
  return [...forumLetters].flatMap(letter => {
    const { topic } = alphabeticDestination(letter, topics, undefined, 'replacement');
    return topic ? [{ letter, ...topic }] : [];
  });
}

export function collectionWorks(posts) {
  const { groups, sections } = groupTopicDocuments(posts);
  const works = new Map();
  const keyFor = title => titleKey(title, { foldDiacritics: false });
  const workFor = title => {
    const key = keyFor(title);
    if (!works.has(key)) works.set(key, { title, groups: [], posts: [], covers: [] });
    return works.get(key);
  };
  for (const group of groups) {
    const work = workFor(group.referenceSeries ?? group.title);
    const sorted = sortAnimeEpisodes(group.posts);
    work.groups.push({ ...group, posts: sorted });
    work.posts.push(...sorted);
  }
  const source = new Map(posts.map(post => [post.id, post]));
  for (const section of sections) {
    const post = source.get(section.id);
    if (post.kind === 'cover') workFor(section.title).covers.push(post);
  }
  const classified = new Set(groups.flatMap(group => group.posts.map(post => post.id)));
  return { works: [...works.values()].sort((a, b) => compareTitleOrder(a.title, b.title)),
    unclassified: posts.filter(post => post.kind === 'document' && !classified.has(post.id)) };
}

// A scan is retained only in the current tab. Each page must belong to the selected forum and topic.
export function collectionScan(channelId) {
  return { channelId, cursor: null, items: new Map(), complete: false, seen: new Set() };
}

export async function readCollection(endpoint, scan, { topicId, signal, onPage, fetcher = fetch } = {}) {
  const isTopic = topicId !== undefined;
  const operation = isTopic ? 'forumpage' : 'forumtopics';
  const expected = isTopic ? 'forum_page' : 'forum_topics';
  while (!scan.complete) {
    const response = await fetcher(endpoint + '?op=' + operation, {
      method: 'POST', credentials: 'same-origin', redirect: 'manual', cache: 'no-store', signal,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cursor: scan.cursor, ...(isTopic && { topicId }) }),
    });
    if (signal?.aborted) return { state: 'aborted' };
    if (response.type === 'opaqueredirect' || response.status === 401) return { state: 'access_required' };
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.state !== expected) return { state: result?.state ?? 'unavailable', retryAfter: result?.retryAfter };
    const page = forumResponse(expected, result.forum);
    if (!page || (scan.channelId && scan.channelId !== page.channelId) || (isTopic ? page.topicId !== topicId : page.scope) ||
        (page.next && scan.seen.has(page.next))) return { state: 'forum_changed' };
    scan.channelId = page.channelId;
    for (const item of isTopic ? page.posts : page.topics) scan.items.set(item.id, item);
    scan.cursor = page.next;
    scan.complete = page.next === null;
    if (page.next) scan.seen.add(page.next);
    onPage?.(scan);
  }
  return { state: 'complete' };
}
