// Semantic assertions (Foundation IV-A): from one occurrence, its parse and its ranking to contract-shaped field
// assertions with provenance, plus the declared audiovisual attributes kept apart from the identity fields.
//
// Knowledge layers, never collapsed:
//   physical evidence    the occurrence as observed (evidence digest; the original name stays in the index)
//   extracted metadata   parser observations (declared attributes)        -> occurrence_attribute
//   candidate            a possible work, ranked with its signals           -> recognition_candidate
//   semantic assertion   a field value with evidence and confidence         -> annotation (provisional/ambiguous)
//   reviewed identity    a human decision                                   -> annotation_decision (confirm/reject/correct)
//   published annotation an assertion eligible at the published generation -> project.mjs
// The recognizer only ever produces 'provisional' or 'ambiguous'. Confirmation and rejection need a reviewer.
import { normalizerVersion } from './normalize.mjs';
import { rulesVersion } from './parse.mjs';
import { rankingVersion, thresholds } from './rank.mjs';

export const recognizerVersion = 'rhea-recognizer/1';
export const contractSchema = 1;
export const recognizerMethod = 'rhea-recognizer';

const encoder = new TextEncoder();
export async function digestOf(value, length = 32) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(value)));
  return [...new Uint8Array(bytes)].slice(0, length / 2).map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// The exact physical observation an interpretation read. Changing the name, size or album changes it; the run,
// the sequence and the scope's published pointers do not.
export const evidenceDigest = occurrence => digestOf(['evidence-1', occurrence.origin, occurrence.channelId, occurrence.topicId ?? null,
  occurrence.messageId, occurrence.kind ?? null, occurrence.filename ?? null, occurrence.sizeBytes ?? null, occurrence.albumId ?? null]);

export const candidateId = (scopeKey, messageId, workKey) => digestOf(['candidate-1', scopeKey, messageId, workKey ?? null], 24)
  .then(digest => 'candidate:' + digest);

// Per-rule confidence: how directly the name states the value. A bare number says an episode number but not
// whether it counts within a season or across the whole series.
const ruleConfidence = { sxxexx: 0.95, sxxexx_range: 0.95, sxxexx_multi: 0.95, nxnn: 0.93, s_e: 0.93, season_word: 0.9, ordinal_season: 0.9,
  jp_season: 0.9, episode_word: 0.9, e_number: 0.88, jp_episode: 0.9, bare_number: 0.7, sxxexx_absolute: 0.85, absolute_word: 0.85,
  category_word: 0.85, special_number: 0.85, special_kind: 0.8, jp_movie: 0.85, edition: 0.85 };
const contractFields = new Set(['category', 'season', 'episode', 'absoluteEpisode', 'edition']);
const attributeFields = new Set(['resolution', 'codec', 'bitDepth', 'audio', 'audioChannels', 'source', 'language', 'subtitles', 'dub',
  'container', 'extension', 'version', 'releaseGroup', 'episodeRange', 'episodeList', 'episodeFraction', 'specialNumber', 'specialKind',
  'format', 'part', 'seasonLabel', 'movieNumber', 'year', 'checksum', 'packaging']);

export const configuration = { normalizer: normalizerVersion, rules: rulesVersion, ranking: rankingVersion, thresholds };

// Builds everything one recognition of one occurrence produces, without writing anything.
// `rejected`: Map field -> Set of values rejected for this occurrence on this same evidence (never regenerated).
// `rejectedEarlier`: Map field -> Set of values rejected on older evidence (allowed back only as 'ambiguous').
export async function interpret({ scopeKey, run, seq, occurrence, parsed, ranking, index, rejected = new Map(), rejectedEarlier = new Map() }) {
  const evidence = await evidenceDigest(occurrence);
  const physical = [occurrence.origin, occurrence.channelId, occurrence.topicId ?? 'directory', occurrence.messageId].join(':');
  const base = { scope: scopeKey, run, seq, message: occurrence.messageId };
  const provenanceFor = (extra) => ({ method: recognizerMethod, version: recognizerVersion, rules: parsed.version, normalizer: normalizerVersion,
    ranking: rankingVersion, evidence: 'evidence:' + evidence, physical, scope: scopeKey, run, seq, sourceField: 'filename', ...extra });
  const assertions = [];
  const attributes = [];
  const candidates = [];
  if (!parsed.ok) return { evidence, outcome: 'invalid', reason: parsed.reason, assertions, attributes, candidates };

  const isRejected = (field, value) => rejected.get(field)?.has(JSON.stringify(value));
  const earlier = (field, value) => rejectedEarlier.get(field)?.has(JSON.stringify(value));
  let { outcome, reason } = ranking;
  let ranked = ranking.ranked.filter(item => !isRejected('work', item.workKey));
  if (outcome === 'resolved' && ranked[0]?.workKey !== ranking.ranked[0]?.workKey) { outcome = 'weak'; reason = 'top_rejected'; }
  // A work rejected on older evidence may come back only as an alternative for review, never as provisional.
  if (outcome === 'resolved' && earlier('work', ranked[0].workKey)) { outcome = 'ambiguous'; reason = 'previously_rejected'; }
  for (const [rank, item] of ranked.entries()) {
    candidates.push({ rank, candidate: await candidateId(scopeKey, occurrence.messageId, item.workKey), workKey: item.workKey,
      aliasId: item.aliasId, score: item.score, signals: item.signals });
  }
  const top = outcome === 'resolved' ? candidates[0] : null;
  const unresolved = await candidateId(scopeKey, occurrence.messageId, null);
  const contextCandidate = top?.candidate ?? unresolved;

  if (outcome === 'resolved') {
    const item = ranked[0];
    assertions.push({ ...base, candidate: top.candidate, field: 'work', value: item.workKey, state: 'provisional', confidence: item.score,
      provenance: provenanceFor({ source: { start: parsed.title.start, end: parsed.title.end }, candidateWork: item.workKey, alias: item.aliasId,
        signals: item.signals }) });
    // No separate 'alias' assertion per occurrence: the alias the work rests on is in its provenance, and the
    // projection reads its text from there (with the same source-authorization check). Saves three rows per file.
  } else if (outcome === 'ambiguous') {
    for (const [rank, item] of ranked.entries()) {
      assertions.push({ ...base, candidate: candidates[rank].candidate, field: 'work', value: item.workKey, state: 'ambiguous', confidence: item.score,
        provenance: provenanceFor({ source: { start: parsed.title.start, end: parsed.title.end }, candidateWork: item.workKey, alias: item.aliasId,
          signals: item.signals, ambiguity: reason, alternatives: ranked.length }) });
    }
  }

  // Contract attribute fields: only from the name, one value per field, never when two rules disagree.
  for (const field of contractFields) {
    if (parsed.conflicts.includes(field)) continue;
    const observation = parsed.observations.find(item => item.field === field);
    if (!observation || isRejected(field, observation.value)) continue;
    const confidence = ruleConfidence[observation.rule] ?? 0.75;
    assertions.push({ ...base, candidate: contextCandidate, field, value: observation.value,
      state: earlier(field, observation.value) ? 'ambiguous' : 'provisional', confidence,
      provenance: provenanceFor({ source: { start: observation.start, end: observation.end }, rule: observation.rule,
        ...(observation.numbering && { numbering: observation.numbering }) }) });
  }
  // Category from the reference work when the name states none (the work's catalogue category, not the file's).
  if (top && !parsed.observations.some(item => item.field === 'category') && !parsed.conflicts.includes('category')) {
    const work = index.works.get(ranked[0].workKey);
    if (work?.category && !isRejected('category', work.category)) {
      assertions.push({ ...base, candidate: top.candidate, field: 'category', value: work.category, state: 'provisional',
        confidence: Math.min(0.7, ranked[0].score), provenance: provenanceFor({ rule: 'work_reference', candidateWork: ranked[0].workKey }) });
    }
  }
  // A release needs a work: group, source, resolution and edition of the same work.
  const group = parsed.observations.find(item => item.field === 'releaseGroup');
  if (top && group) {
    const part = field => parsed.observations.find(item => item.field === field)?.value ?? null;
    const release = 'release:' + await digestOf(['release-1', ranked[0].workKey, group.value.toLowerCase(), part('source'), part('resolution'), part('edition')], 24);
    if (!isRejected('release', release)) {
      assertions.push({ ...base, candidate: top.candidate, field: 'release', value: release, state: 'provisional',
        confidence: Math.min(0.8, ranked[0].score), provenance: provenanceFor({ source: { start: group.start, end: group.end }, rule: group.rule,
          candidateWork: ranked[0].workKey, alias: ranked[0].aliasId, releaseParts: { group: group.value, source: part('source'), resolution: part('resolution'), edition: part('edition') } }) });
    }
  }
  const ordinals = new Map();
  for (const observation of parsed.observations) {
    if (!attributeFields.has(observation.field)) continue;
    const ordinal = ordinals.get(observation.field) ?? 0;
    ordinals.set(observation.field, ordinal + 1);
    attributes.push({ attribute: observation.field, ordinal, value: observation.value, rule: observation.rule, start: observation.start, end: observation.end });
  }
  return { evidence, outcome, reason: reason ?? null, assertions, attributes, candidates, titleKey: parsed.title?.folded ?? null };
}

// The deterministic identity of an assertion: same content, same evidence, same method -> same id.
export async function annotationId(assertion, evidence) {
  return 'ann:' + await digestOf(['annotation-1', assertion.scope, assertion.message, evidence, assertion.field, assertion.value,
    assertion.candidate, assertion.state, assertion.confidence, assertion.provenance.method, assertion.provenance.version,
    assertion.provenance.rules ?? null], 32);
}
