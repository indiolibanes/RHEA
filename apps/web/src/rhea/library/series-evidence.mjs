import { alphabeticDestination, forumTitleLetter } from './anime-enrichment.mjs';

// Whether every topic that could hold a file of `series` was read to the end: its letter topic, the [NEW] topic of
// that letter, and Requests. `scans` maps a topic ID to true (read to the end) or false (some pages only).
// 'complete' allows "not found"; 'partial' means the result is inconclusive; 'unread' means not checked yet.
export function seriesScanState(series, topics, scans, requestsTopicId) {
  const letter = forumTitleLetter(series);
  if (!letter) return 'unread';
  const letterTopics = ['letter', 'replacement'].flatMap(role => {
    const { topic } = alphabeticDestination(letter, topics, undefined, role);
    return topic ? [topic.id] : [];
  });
  const places = [...letterTopics, ...(requestsTopicId === undefined ? [] : [requestsTopicId])];
  const read = places.filter(id => scans.has(id));
  // Requests is read in the background; until a letter topic is read, the series has not been checked.
  if (!read.length || (letterTopics.length && !letterTopics.some(id => scans.has(id)))) return 'unread';
  return letterTopics.length && read.length === places.length && read.every(id => scans.get(id)) ? 'complete' : 'partial';
}
