import { channelId, forumId } from './forum-contract.mjs';

const marker = ' <!-- rhea:telegram -->';
const endMarker = ' <!-- /rhea:telegram -->';
// A file in Requests is located but not organized yet: it is a pending copy, never a library read.
const labels = new Map([
  ['pending', 'Cópia pendente'],
  ['read', 'Leitura confirmada'],
  ['written', 'Escrita e leitura confirmadas'],
]);
const states = new Map([...labels].map(([state, label]) => [label, state]));
const rank = state => ['pending', 'read', 'written'].indexOf(state);
// Results without a link are recomputed on every export. They are notes for the reader, not evidence.
const notes = new Map([
  ['inconclusive', 'Conferência inconclusiva'],
  ['missing', 'Não localizado na leitura completa'],
]);
const noteStates = new Map([...notes].map(([state, label]) => [label, state]));
const linkPattern = /^https:\/\/t\.me\/c\/([1-9][0-9]{0,18})\/(?:([1-9][0-9]{0,9})\/)?([1-9][0-9]{0,9})$/u;
const itemPattern = /^\[(Cópia pendente|Leitura confirmada|Escrita e leitura confirmadas) · Telegram\]\(([^)]+)\)$/u;

function parseLink(link) {
  const match = linkPattern.exec(link);
  if (!match) return undefined;
  const [, channel, topic = '1', id] = match;
  if (!forumId(Number(topic)) || !forumId(Number(id))) return undefined;
  return { channel, topic: Number(topic), id: Number(id) };
}

export function telegramFileLink(channel, topic, id) {
  if (!channelId(channel) || !forumId(topic) || !forumId(id)) return undefined;
  return 'https://t.me/c/' + channel + '/' + (topic === 1 ? '' : topic + '/') + id;
}

export function readSeriesAnnotation(line) {
  const start = line.lastIndexOf(marker);
  if (start < 0 || !line.endsWith(endMarker)) return { original: line, links: [] };
  const content = line.slice(start + marker.length, -endMarker.length).trim();
  if (noteStates.has(content)) return { original: line.slice(0, start), links: [], status: noteStates.get(content) };
  const links = [];
  for (const item of content.split(/ · (?=\[)/u)) {
    const match = itemPattern.exec(item);
    const target = match && parseLink(match[2]);
    if (!target) return { original: line, links: [] };
    links.push({ ...target, url: match[2], state: states.get(match[1]) });
  }
  return { original: line.slice(0, start), links };
}

export function mergeSeriesLinks(prior, added) {
  const byUrl = new Map(prior.map(link => [link.url, link]));
  for (const link of added) {
    const previous = byUrl.get(link.url);
    byUrl.set(link.url, { ...link, state: previous && rank(previous.state) > rank(link.state) ? previous.state : link.state });
  }
  return [...byUrl.values()];
}

// The strongest result a file can show: a write, a read in a letter topic, a pending copy in Requests, and
// only then what the reads say about its absence. `scan` is 'complete', 'partial' or 'unread' (seriesScanState).
// A receipt that names a copy the reader could not find in [NEW] keeps the file inconclusive until it is written.
export function seriesFileStatus(links, scan, { unlocatedReceipt = false } = {}) {
  const best = links.reduce((state, link) => rank(link.state) > rank(state) ? link.state : state, undefined);
  if (best === 'written') return best;
  if (unlocatedReceipt) return 'inconclusive';
  if (best) return best;
  return { complete: 'missing', partial: 'inconclusive' }[scan] ?? 'unchecked';
}

// `statuses` maps a catalog line to 'inconclusive' or 'missing'; a line with any link keeps only its links.
export function annotateSeriesMarkdown(markdown, entries, evidence, statuses = new Map()) {
  const lines = markdown.split(/(\r?\n)/u);
  for (const entry of entries) {
    const added = evidence.get(entry.line) ?? [];
    const note = notes.get(statuses.get(entry.line));
    if (!added.length && !note) continue;
    const index = entry.line * 2;
    const { original, links } = readSeriesAnnotation(lines[index]);
    const updated = mergeSeriesLinks(links, added);
    const content = updated.length ? updated.map(({ url, state }) =>
      '[' + labels.get(state) + ' · Telegram](' + url + ')').join(' · ') : note;
    lines[index] = original + marker + ' ' + content + endMarker;
  }
  return lines.join('');
}
