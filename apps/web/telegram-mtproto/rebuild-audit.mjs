import { MirrorPreflightError, postDifference } from './mirror-messages.mjs';

const hasSheet = post => /(?:^|\n)Ficha técnica\b/iu.test(post.contents.text);
const heading = post => post.contents.text.split('\n', 1)[0]
  .replace(/\s+\[(?:tamanho indisponível|\d+(?:[.,]\d+)?\s*(?:[KMGT]i?B|bytes)(?: parcial)?)\]\s*$/iu, '').trim();
const identity = ({ contents: { kind, mediaId, text } }) => mediaId ? kind + ':' + mediaId : 'text:' + text;
const image = post => post.contents.kind === 'photo' || post.contents.mimeType?.startsWith('image/');

function indexBy(posts, key) {
  const index = new Map();
  for (const post of posts) {
    const value = key(post);
    const matches = index.get(value) ?? [];
    matches.push(post);
    index.set(value, matches);
  }
  return index;
}

export function auditRebuild(source, destination, previous, excluded = []) {
  const available = new Set(destination.map(post => post.id));
  const actualById = new Map(destination.map(post => [post.id, post]));
  const identities = indexBy(destination, identity);
  const headers = indexBy(destination.filter(post => image(post) || (post.contents.kind === 'text' && hasSheet(post))), heading);
  const recorded = new Map((previous?.localCopies?.length ? previous.localCopies : previous?.copies ?? [])
    .map(({ sourceId, destinationId }) => [sourceId, destinationId]));
  const matched = new Map();
  const take = (expected, candidates) => {
    const copy = candidates?.find(post => available.has(post.id));
    if (!copy) return;
    available.delete(copy.id);
    matched.set(expected.id, copy);
  };
  // Old receipts are useful for stable source IDs. Generated IDs can shift when the plan gains covers.
  for (const post of source.filter(item => !item.coverBefore)) {
    const copy = actualById.get(recorded.get(post.id));
    if (copy && identity(post) === identity(copy)) take(post, [copy]);
  }
  for (const post of source.filter(item => !item.coverBefore && !matched.has(item.id))) {
    const candidates = identities.get(identity(post));
    take(post, candidates?.filter(item => item.contents.text === post.contents.text));
    if (!matched.has(post.id)) take(post, candidates);
  }
  for (const post of source.filter(item => item.coverBefore)) {
    const candidates = headers.get(heading(post));
    take(post, candidates?.filter(item => item.contents.text === post.contents.text && item.contents.kind === post.contents.kind));
    if (matched.has(post.id)) continue;
    take(post, candidates?.filter(item => item.contents.kind === post.contents.kind));
    if (!matched.has(post.id)) take(post, candidates);
  }

  const report = { expected: source.length, actual: destination.length, matched: matched.size,
    missing: [], unexpected: [...available], order: [], changed: [], sources: [], sheets: [], covers: [],
    preserve: destination.filter(post => available.has(post.id) && hasSheet(post)).map(post => post.id) };
  const seenSource = new Set([...excluded, ...source.filter(post => !post.coverBefore).map(post => post.id)]);
  report.sources = (previous?.selection?.order ?? []).filter(id => !seenSource.has(id));
  let greatestId = 0;
  const albums = new Map();
  const usedAlbums = new Set();
  for (const post of source) {
    const copy = matched.get(post.id);
    const id = post.coverBefore ?? post.id;
    if (!copy && !post.coverBefore) report.missing.push(id);
    if (hasSheet(post) && (!copy || !hasSheet(copy))) report.sheets.push(id);
    if (image(post) && (!copy || !image(copy))) report.covers.push(id);
    if (!copy) continue;
    if (hasSheet(copy) && !hasSheet(post)) report.preserve.push(copy.id);
    if (copy.id < greatestId) report.order.push(copy.id);
    greatestId = Math.max(greatestId, copy.id);
    let albumChanged = false;
    if (post.album !== null) {
      albumChanged = albums.has(post.album) ? albums.get(post.album) !== copy.album : usedAlbums.has(copy.album);
      albums.set(post.album, copy.album);
      usedAlbums.add(copy.album);
    }
    const parent = post.parent === null ? null : matched.get(post.parent)?.id;
    if (albumChanged || postDifference(post, copy, parent)) report.changed.push(copy.id);
  }
  return report;
}

export async function auditRecordedCopies(record, transport) {
  function compare(actual, copies) {
    const found = new Set(actual);
    const recorded = new Set(copies.map(copy => copy.destinationId));
    return {
      recorded: copies.length,
      present: copies.filter(copy => found.has(copy.destinationId)).length,
      missing: copies.filter(copy => !found.has(copy.destinationId)).map(copy => copy.sourceId),
      extra: actual.filter(id => !recorded.has(id)).length,
    };
  }
  const dual = record.selection.backupTopicId !== undefined;
  const local = compare(await transport.readLocalIds(), dual ? record.localCopies : record.copies);
  const report = { expected: record.total, local };
  if (!dual) return report;
  try {
    return { ...report, backup: compare(await transport.readBackupIds(), record.copies) };
  } catch (error) {
    if (!(error instanceof MirrorPreflightError)) throw error;
    return { ...report, backupIssue: error.issue };
  }
}
