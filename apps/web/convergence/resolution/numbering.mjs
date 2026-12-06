// Numbering correspondences (Foundation IV-B). An absolute number becomes (season, episode) only through a
// confirmed entry of the work; nothing is ever defaulted (no season 1, no episode 1, no offset 0).
//
// An entry maps a closed interval [first, last] of a scheme ('absolute', 'production', 'broadcast', 'special') to
// a season (0 allowed: specials) and the episode the interval starts at; numbers inside map linearly, so fractional
// episodes (12.5) keep their fraction. 'special' entries carry a label (OVA, SP) instead of a season when needed.
import { logicalDecision } from './registry.mjs';

export const numberingSchemes = ['absolute', 'production', 'broadcast', 'special'];
const finite = value => Number.isFinite(value) && value >= 0 && value <= 99_999;

export function validEntry(entry) {
  return Boolean(entry && numberingSchemes.includes(entry.scheme) && finite(entry.first) && finite(entry.last) && entry.last >= entry.first &&
    (entry.season === undefined || entry.season === null || (Number.isSafeInteger(entry.season) && entry.season >= 0 && entry.season <= 999)) &&
    (entry.firstEpisode === undefined || entry.firstEpisode === null || finite(entry.firstEpisode)) &&
    (entry.label === undefined || entry.label === null || (typeof entry.label === 'string' && entry.label.length <= 40)) &&
    ['confirmed', 'rejected'].includes(entry.state) && typeof entry.evidence === 'object' && entry.evidence !== null &&
    (entry.supersedes === undefined || entry.supersedes === null || /^num:[0-9a-f]{8,64}$/.test(entry.supersedes)) &&
    // A season mapping needs both ends; a special may be a labelled interval without a season.
    (entry.scheme === 'special' ? true : Number.isSafeInteger(entry.season) && finite(entry.firstEpisode)));
}

// Proposals computed from what names state (never stored, never confirmed): occurrences that state both a season
// episode and an absolute number imply an offset per season. Consistent offsets give one interval per season;
// disagreeing offsets give 'numbering_inconsistent' for review.
export function numberingProposals(observations) {
  const bySeason = new Map();
  for (const item of observations) {
    if (!Number.isSafeInteger(item.season) || !finite(item.episode) || !finite(item.absoluteEpisode)) continue;
    if (!bySeason.has(item.season)) bySeason.set(item.season, []);
    bySeason.get(item.season).push(item);
  }
  const proposals = [];
  for (const [season, items] of [...bySeason].sort((a, b) => a[0] - b[0])) {
    const offsets = new Set(items.map(item => item.absoluteEpisode - item.episode));
    if (offsets.size !== 1) {
      proposals.push({ state: 'numbering_inconsistent', season, offsets: [...offsets].sort((a, b) => a - b), evidence: items.map(item => item.messageId) });
      continue;
    }
    const [offset] = offsets;
    const episodes = items.map(item => item.episode);
    proposals.push({ state: 'proposed', scheme: 'absolute', season, first: Math.min(...episodes) + offset, last: Math.max(...episodes) + offset,
      firstEpisode: Math.min(...episodes), evidence: items.map(item => item.messageId).sort((a, b) => a - b) });
  }
  return proposals;
}

// Confirms or rejects one entry (a logical 'numbering' decision on the work). `supersedes` points at the entry this
// one replaces; history keeps both.
export async function decideNumbering(db, { scopeKey, workId, expectedVersion, clientKey, entry, reason }, context) {
  return logicalDecision(db, { scopeKey, entityId: workId, op: 'numbering', expectedVersion, clientKey, entry, ...(reason && { reason }) }, context,
    async ({ at, decisionId, current }) => {
      if (!validEntry(entry)) return { error: 'invalid_request' };
      if (current.kind !== 'work' || current.state !== 'active') return { error: 'conflict' };
      if (entry.supersedes) {
        const previous = await db.prepare('SELECT work_id FROM numbering_entry WHERE entry_id = ?').bind(entry.supersedes).first();
        if (previous?.work_id !== workId) return { error: 'not_found' };
      }
      const id = 'num:' + decisionId.slice(4).replaceAll('-', '');
      return { payload: { entry: id }, statements: [db.prepare(`INSERT INTO numbering_entry (entry_id, work_id, scheme, first_number, last_number, season,
        first_episode, label, evidence, state, supersedes, decision_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, workId, entry.scheme,
        entry.first, entry.last, entry.season ?? null, entry.firstEpisode ?? null, entry.label ?? null, JSON.stringify(entry.evidence), entry.state,
        entry.supersedes ?? null, decisionId, at)] };
    });
}

// Current entries of a work: an entry superseded by a later one is history.
export async function currentEntries(db, workId, scheme = null) {
  const rows = (await db.prepare(`SELECT * FROM numbering_entry n WHERE work_id = ? AND (? IS NULL OR scheme = ?)
    AND NOT EXISTS (SELECT 1 FROM numbering_entry s WHERE s.supersedes = n.entry_id) ORDER BY first_number, at`).bind(workId, scheme, scheme).all()).results;
  return rows.map(row => ({ entry: row.entry_id, scheme: row.scheme, first: row.first_number, last: row.last_number, season: row.season,
    firstEpisode: row.first_episode, label: row.label, state: row.state, decision: row.decision_id, evidence: JSON.parse(row.evidence) }));
}

// Pure conversion over current entries. Overlapping confirmed entries are a conflict, never a choice.
export function convert(entries, number, scheme = 'absolute') {
  if (!finite(number)) return { state: 'invalid' };
  const matches = entries.filter(item => item.scheme === scheme && item.state === 'confirmed' && number >= item.first && number <= item.last);
  if (!matches.length) return { state: 'numbering_unconfirmed' };
  if (matches.length > 1) return { state: 'numbering_conflict', entries: matches.map(item => item.entry) };
  const [entry] = matches;
  if (entry.season === null || entry.firstEpisode === null) return { state: 'confirmed', season: null, label: entry.label, entry: entry.entry };
  return { state: 'confirmed', season: entry.season, episode: Math.round((entry.firstEpisode + number - entry.first) * 1000) / 1000,
    ...(entry.label && { label: entry.label }), entry: entry.entry };
}

export async function toSeasonEpisode(db, workId, number, scheme = 'absolute') {
  return convert(await currentEntries(db, workId, scheme), number, scheme);
}
