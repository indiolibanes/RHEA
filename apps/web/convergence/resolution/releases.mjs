// Releases (Foundation IV-B): work > edition > episode > release > version > occurrence, kept distinct.
//
// A release is identified by (work, group, source, resolution, edition): the same key the IV-A recognizer asserts,
// so a confirmed release field and a release entity agree. A 'v2' is a new version of that release, linked to it,
// never a new release. Several occurrences (an A copy and a B copy) can be one version of one release; several
// legitimate releases of one episode stay side by side. Similar files are not equivalent by similarity alone.
import { digestOf } from '../recognition/assertions.mjs';
import { currentEvidence, evidenceFence, logicalDecision } from './registry.mjs';

export const releaseKey = ({ work, group, source = null, resolution = null, edition = null }) =>
  digestOf(['release-1', work, String(group).toLowerCase(), source, resolution, edition], 24).then(digest => 'release:' + digest);

// Version declared by a name: 'v2' -> 2; absent -> 1 only as "no later version declared", reported as declared:false.
export function declaredVersion(attributes) {
  const values = (attributes ?? []).filter(item => item.attribute === 'version').map(item => item.value);
  const numbers = [...new Set(values.map(value => Number(String(value).replace(/^v/i, ''))))].filter(Number.isSafeInteger);
  if (numbers.length > 1) return { declared: true, conflict: true, versions: numbers.sort((a, b) => a - b) };
  return numbers.length ? { declared: true, version: numbers[0] } : { declared: false, version: 1 };
}

// Pure grouping of interpreted occurrences [{ scopeKey, messageId, work, episode, season, group, source, resolution, edition,
// attributes, sizeBytes }] into releases and versions. Nothing here is confirmed; it is review material.
export async function groupReleases(occurrences) {
  const releases = new Map();
  for (const item of occurrences) {
    if (!item.work || !item.group) continue;
    const key = await releaseKey(item);
    const version = declaredVersion(item.attributes);
    if (!releases.has(key)) releases.set(key, { release: key, work: item.work, group: item.group, versions: new Map(), conflicts: [] });
    const entry = releases.get(key);
    if (version.conflict) { entry.conflicts.push({ messageId: item.messageId, versions: version.versions }); continue; }
    const slot = [item.season ?? null, item.episode ?? null, version.version].join('|');
    if (!entry.versions.has(slot)) entry.versions.set(slot, { season: item.season ?? null, episode: item.episode ?? null, version: version.version,
      declared: version.declared, occurrences: [] });
    entry.versions.get(slot).occurrences.push({ scopeKey: item.scopeKey, messageId: item.messageId, sizeBytes: item.sizeBytes ?? null });
  }
  return [...releases.values()].map(entry => ({ ...entry, versions: [...entry.versions.values()].sort((a, b) =>
    (a.season ?? -1) - (b.season ?? -1) || (a.episode ?? -1) - (b.episode ?? -1) || a.version - b.version) }));
}

// Confirms that an occurrence (its current evidence) is version `version` of a release of a work. Creates the
// release entity on first confirmation. The release field must already be a human-confirmed value of the occurrence
// or the reviewer supplies it here explicitly; either way the decision binds the evidence digest.
export async function confirmReleaseVersion(db, { scopeKey, workId, release, version, messageId, expectedVersion = null, clientKey, reason }, context) {
  return logicalDecision(db, { scopeKey, entityId: release, op: 'release', parentId: workId, expectedVersion, clientKey,
    release: { version, messageId }, ...(reason && { reason }) }, context, async ({ at, decisionId, current }) => {
    const work = await db.prepare(`SELECT h.state FROM logical_head h WHERE h.entity_id = ?`).bind(workId).first();
    if (work?.state !== 'active') return { error: 'not_found' };
    if (current && (current.kind !== 'release' || current.parent_id !== workId || current.state !== 'active')) return { error: 'conflict' };
    const evidence = await currentEvidence(db, scopeKey, messageId);
    if (!evidence) return { error: 'evidence_changed' };
    const statements = [evidenceFence(db, scopeKey, evidence), db.prepare(`INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM logical_head WHERE entity_id = ? AND state = 'active')`)
      .bind(workId), db.prepare(`INSERT INTO release_version (release_key, version, scope_key, message_id, evidence_digest, decision_id) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(release, version, scopeKey, messageId, evidence.digest, decisionId)];
    return { statements, payload: { version, messageId, evidence: evidence.digest }, ...(!current && { create: { kind: 'release', parent: workId, attributes: {} } }) };
  });
}

// Confirmed versions of a release visible to the reader (occurrences of unauthorized scopes are left out).
export async function releaseVersions(db, release, scopes) {
  const rows = (await db.prepare('SELECT * FROM release_version WHERE release_key = ? ORDER BY version, scope_key, message_id').bind(release).all()).results;
  const versions = new Map();
  for (const row of rows.filter(row => scopes.has(row.scope_key))) {
    if (!versions.has(row.version)) versions.set(row.version, []);
    versions.get(row.version).push({ scopeKey: row.scope_key, messageId: row.message_id, evidence: row.evidence_digest });
  }
  return [...versions].map(([version, occurrences]) => ({ version, occurrences, latest: false }))
    .map((entry, index, list) => ({ ...entry, latest: index === list.length - 1 }));
}
