import { channelId, forumId } from './forum-contract.mjs';

const marker = ' <!-- rhea:telegram -->';
const endMarker = ' <!-- /rhea:telegram -->';
const labels = new Map([
  ['read', 'Leitura confirmada'],
  ['written', 'Escrita e leitura confirmadas'],
]);
const linkPattern = /^https:\/\/t\.me\/c\/([1-9][0-9]{0,18})\/(?:([1-9][0-9]{0,9})\/)?([1-9][0-9]{0,9})$/u;
const itemPattern = /^\[(Leitura confirmada|Escrita e leitura confirmadas) · Telegram\]\(([^)]+)\)$/u;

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
  const links = [];
  for (const item of content.split(/ · (?=\[)/u)) {
    const match = itemPattern.exec(item);
    const target = match && parseLink(match[2]);
    if (!target) return { original: line, links: [] };
    links.push({ ...target, url: match[2], state: match[1] === labels.get('written') ? 'written' : 'read' });
  }
  return { original: line.slice(0, start), links };
}

export function mergeSeriesLinks(prior, added) {
  const byUrl = new Map(prior.map(link => [link.url, link]));
  for (const link of added) {
    const previous = byUrl.get(link.url);
    byUrl.set(link.url, { ...link, state: previous?.state === 'written' ? 'written' : link.state });
  }
  return [...byUrl.values()];
}

export function annotateSeriesMarkdown(markdown, entries, evidence) {
  const lines = markdown.split(/(\r?\n)/u);
  for (const entry of entries) {
    const added = evidence.get(entry.line);
    if (!added?.length) continue;
    const index = entry.line * 2;
    const { original, links } = readSeriesAnnotation(lines[index]);
    const updated = mergeSeriesLinks(links, added);
    lines[index] = original + marker + ' ' + updated.map(({ url, state }) =>
      '[' + labels.get(state) + ' · Telegram](' + url + ')').join(' · ') + endMarker;
  }
  return lines.join('');
}
