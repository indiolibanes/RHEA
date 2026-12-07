// Logical identity over physical facts (migration 0002). Physical occurrences are never merged; these records say
// what a topic or a publication is, with the method and confidence of each decision, and keep every decision.
//
// - A topic's identity is its IDs (origin, channel, topic). Its titles are history (#166).
// - A provider ID confirms a work. A normalized title only proposes one; several candidates make it ambiguous and
//   it waits for review. A confirmed identity is never replaced by a weaker method.
// - An occurrence may link to several release versions (conflicting evidence is kept side by side).

const subjectOfTopic = ({ origin, channelId, topicId }) => 'topic:' + origin + ':' + channelId + ':' + topicId;
const strength = { owner: 3, provider_id: 3, filename_reference: 1, normalized_title: 1 };

export const normalizedTitle = title => String(title ?? '').normalize('NFKD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

async function history(db, subject, event, value, method, at) {
  await db.prepare('INSERT INTO identity_history (subject, event, value, method, at) VALUES (?, ?, ?, ?, ?)')
    .bind(subject, event, value == null ? null : JSON.stringify(value), method ?? null, at).run();
}

export async function ensureWork(db, { title, provider, providerId }, at) {
  if (provider) {
    const found = await db.prepare('SELECT work_id FROM work WHERE provider = ? AND provider_id = ?').bind(provider, providerId).first('work_id');
    if (found) return found;
  }
  const result = await db.prepare('INSERT INTO work (title, provider, provider_id, created_at) VALUES (?, ?, ?, ?)')
    .bind(title, provider ?? null, providerId ?? null, at).run();
  return result.meta.last_row_id;
}

// Records a topic title when it changes. The identity row is not touched: the topic stays the same topic.
export async function observeTopicTitle(db, topic, title, at) {
  const subject = subjectOfTopic(topic);
  const last = await db.prepare("SELECT value FROM identity_history WHERE subject = ? AND event = 'title' ORDER BY at DESC, id DESC LIMIT 1")
    .bind(subject).first('value');
  if (last !== JSON.stringify(title)) await history(db, subject, 'title', title, null, at);
}

// Proposes or confirms what work a topic is.
// evidence: { providerId, provider, title } (confirmed), or { title } matched against `candidates`
// ([{ workId, title }]) by normalized title (provisional when exactly one matches, ambiguous when several do).
export async function identifyTopic(db, topic, evidence, at, candidates = []) {
  const subject = subjectOfTopic(topic);
  const current = await db.prepare('SELECT work_id, status, method FROM topic_identity WHERE origin = ? AND channel_id = ? AND topic_id = ?')
    .bind(topic.origin, topic.channelId, topic.topicId).first();
  let next;
  if (evidence.providerId) {
    const workId = await ensureWork(db, { title: evidence.title ?? '', provider: evidence.provider, providerId: evidence.providerId }, at);
    next = { workId, status: 'confirmed', method: evidence.method === 'owner' ? 'owner' : 'provider_id' };
  } else {
    const wanted = normalizedTitle(evidence.title);
    const matches = candidates.filter(candidate => wanted && normalizedTitle(candidate.title) === wanted);
    next = matches.length === 1 ? { workId: matches[0].workId, status: 'provisional', method: 'normalized_title' } :
      matches.length > 1 ? { workId: null, status: 'ambiguous', method: 'normalized_title', candidates: matches.map(item => item.workId) } :
        { workId: null, status: 'unmatched', method: null };
  }
  if (current?.status === 'confirmed' && (strength[next.method] ?? 0) < strength[current.method] ) {
    // A weaker signal never replaces a confirmed identity; it is kept as history for review.
    await history(db, subject, next.status === 'ambiguous' ? 'ambiguous' : 'proposed', { workId: next.workId, candidates: next.candidates }, next.method, at);
    return { status: 'confirmed', workId: current.work_id, kept: true };
  }
  if (current?.status === 'confirmed' && current.work_id !== next.workId) await history(db, subject, 'superseded', { workId: current.work_id }, current.method, at);
  await db.prepare(`INSERT INTO topic_identity (origin, channel_id, topic_id, work_id, status, method, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (origin, channel_id, topic_id) DO UPDATE SET work_id = excluded.work_id, status = excluded.status,
      method = excluded.method, updated_at = excluded.updated_at`)
    .bind(topic.origin, topic.channelId, topic.topicId, next.workId, next.status, next.method, at).run();
  await history(db, subject, next.status === 'confirmed' ? 'confirmed' : next.status === 'ambiguous' ? 'ambiguous' : 'proposed',
    { workId: next.workId, candidates: next.candidates }, next.method, at);
  return { status: next.status, workId: next.workId, candidates: next.candidates };
}

// Links a physical occurrence to a release version. Several links per occurrence are kept; when more than one
// unconfirmed link exists, all of them are marked ambiguous for review.
export async function linkOccurrence(db, occurrence, releaseId, { method, confidence, evidence }, at) {
  const confirmed = method === 'owner' || method === 'provider_id';
  const key = [occurrence.origin, occurrence.channelId, occurrence.topicId, occurrence.messageId];
  await db.batch([
    db.prepare(`INSERT INTO occurrence_link (origin, channel_id, topic_id, message_id, release_id, status, method, confidence, evidence, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .bind(...key, releaseId, confirmed ? 'confirmed' : 'provisional', method, confidence, evidence ?? null, at),
    db.prepare(`UPDATE occurrence_link SET status = 'ambiguous' WHERE origin = ? AND channel_id = ? AND topic_id = ? AND message_id = ?
      AND status IN ('provisional', 'ambiguous') AND (SELECT count(*) FROM occurrence_link WHERE origin = ? AND channel_id = ? AND topic_id = ?
        AND message_id = ? AND status IN ('provisional', 'ambiguous')) > 1`).bind(...key, ...key),
    db.prepare("INSERT INTO identity_history (subject, event, value, method, at) VALUES (?, ?, ?, ?, ?)")
      .bind('occurrence:' + key.join(':'), confirmed ? 'confirmed' : 'proposed', JSON.stringify({ releaseId, confidence }), method, at),
  ]);
  const links = await db.prepare('SELECT release_id, status, method FROM occurrence_link WHERE origin = ? AND channel_id = ? AND topic_id = ? AND message_id = ? ORDER BY release_id')
    .bind(...key).all();
  return links.results;
}

// Directory topic titles (#166): new topics are one letter (A-Z, or the Greek alias β) or '#' for numeric
// entries; older topics keep their legacy names ('Letter A [NEW]', 'Numbers 0-9'). The form is recorded for the
// owner's view only: a topic's identity is its topic ID, and nothing here renames or reorganizes a topic.
export function topicTitleForm(title) {
  const text = String(title ?? '').trim();
  if (/^[A-Z]$/.test(text) || text === 'β') return 'letter';
  if (text === '#') return 'number';
  if (/^(?:letter|letra)\s+[a-zβ](?:\s+\[new\])?$/iu.test(text) || /^numbers\s+0-9(?:\s+\[new\])?$/i.test(text)) return 'legacy';
  return 'other';
}
