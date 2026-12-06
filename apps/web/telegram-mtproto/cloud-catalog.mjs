import { catalogTopicLimit, cloudName } from '../src/rhea/cloud/contract.mjs';
import { alphabeticDestination, groupTopicDocuments } from '../src/rhea/library/anime-enrichment.mjs';
import { forumLetters } from '../src/rhea/library/forum-contract.mjs';
import { releaseFansub } from '../src/rhea/library/forum-names.mjs';
import { cloudSession } from './cloud.mjs';

const metadataTtl = 30;
const isRequests = title => title.normalize('NFKC').trim().toLowerCase() === 'requests';
const topicRole = (source, topic) => {
  if (source !== 'archive') return source;
  if (isRequests(topic.title)) return 'requests';
  return [...forumLetters].some(letter => {
    const match = alphabeticDestination(letter, [topic], undefined, 'replacement');
    return Boolean(match.topic);
  }) ? 'organized' : 'original';
};

function releaseMetadata(files) {
  const { groups } = groupTopicDocuments(files.filter(file => file.kind === 'video' || file.kind === 'archive').map(file => ({
    id: file.id, kind: 'document', filename: file.name, caption: file.caption,
  })), undefined, { unordered: true });
  return new Map(groups.flatMap(group => group.posts.map(post => [post.id, {
    title: group.referenceSeries ?? group.title, season: post.season, episode: post.episode,
    fansub: group.release ?? releaseFansub(post.filename),
  }])));
}

export function cloudCatalog(config, { Api, invoke, privateChat, now = () => Math.floor(Date.now() / 1000) }) {
  const scopes = new Map([
    ['archive', config.forum],
    ['backup', config.backupForum],
    ['hosting', config.cloud?.readOnly ? undefined : config.cloud],
  ].filter(([, scope]) => scope));
  const cached = new Map();

  function link(key, id) {
    return 'https://t.me/c/' + scopes.get(key).channelId + '/' + id;
  }

  async function resolve(key) {
    const scope = scopes.get(key);
    if (!scope) return { status: 'unavailable' };
    const channel = await privateChat(scope);
    if (!channel?.megagroup || !channel.forum || channel.broadcast) return { status: 'unavailable' };
    if (channel.noforwards) return { status: 'blocked' };
    return { channel, reader: cloudSession({ Api, invoke, channel, catalogKey: config.key, includeRequests: key === 'archive' }) };
  }

  // Account FloodWait and session errors reach the shared connector gate. A denied
  // source does not discard a successful read of another authorized source.
  async function readSource(key, operation) {
    try {
      const peer = await resolve(key);
      return peer.reader ? await operation(peer) : peer;
    } catch (error) {
      const code = error?.errorMessage ?? '';
      if (/^(?:FLOOD|SLOWMODE_WAIT|SESSION_|AUTH_KEY_)/.test(code)) throw error;
      return { status: 'unavailable' };
    }
  }

  async function listTopics(key, { channel, reader }, refresh = false) {
    const known = cached.get(key);
    const checkedAt = now();
    if (!refresh && known?.channel === channel && checkedAt - known.checkedAt < metadataTtl) return known;
    const page = await reader.scanTopics(catalogTopicLimit, 3);
    const topics = page.topics.map(topic => ({ ...topic, title: cloudName(topic.title, 128) || 'Tópico ' + topic.id,
      role: topicRole(key, topic), link: link(key, topic.id) }));
    const snapshot = { channel, checkedAt, topics, status: page.partial ? 'partial' : 'ready' };
    cached.set(key, snapshot);
    return snapshot;
  }

  return {
    async inventory({ role } = {}) {
      const sources = [];
      for (const key of role === 'organized' ? ['archive'] : scopes.keys()) {
        const { topics = [], status } = await readSource(key, peer => listTopics(key, peer, true));
        sources.push({ key, topics: role ? topics.filter(topic => topic.role === role) : topics, status });
      }
      return { state: 'cloud_catalog', checkedAt: now(), sources };
    },
    async entries({ source, role, folder, before, q }) {
      const result = await readSource(source, async peer => {
        const { reader } = peer;
        const { topics, status } = await listTopics(source, peer);
        const byId = new Map(topics.map(topic => [topic.id, topic]));
        // Scope a folder to a currently visible topic on the verified peer.
        if (folder && ((role && byId.get(folder)?.role !== role) || !await reader.topicById(folder))) {
          return { status: 'unavailable' };
        }
        const page = await reader.files({ folder, before, q });
        if (page.state !== 'cloud_files') return { status: 'unavailable' };
        const partial = status === 'partial' || page.partial || Boolean(q) || page.files.some(file => !byId.has(file.folder));
        const visible = page.files.filter(file => byId.has(file.folder) && (!role || byId.get(file.folder).role === role));
        const series = releaseMetadata(visible);
        const files = visible.map(file => {
          const topic = byId.get(file.folder);
          return { ...file, ...series.get(file.id), link: link(source, file.id), role: topic.role, topic: topic.title };
        });
        return { status: partial ? 'partial' : 'ready', next: page.next, files };
      });
      return { state: 'cloud_entries', source, checkedAt: now(), next: null, files: [], ...result };
    },
  };
}
