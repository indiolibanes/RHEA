// Executable acceptance contract for a reviewed, immutable annotation. This module
// is a specification fixture. Production authorization belongs to the read service.
const fields = new Set(['work', 'alias', 'category', 'season', 'episode', 'absoluteEpisode', 'edition', 'release']);
const states = new Set(['confirmed', 'provisional', 'ambiguous', 'rejected']);
const categories = new Set(['series', 'movie', 'ova', 'special', 'unclassified']);
const text = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 240;
const integer = value => Number.isSafeInteger(value) && value >= 0;

export function validateAnnotation(record) {
  if (record?.schema !== 1 || !text(record.id) || !text(record.scope) || !text(record.run) ||
      !integer(record.seq) || !Number.isSafeInteger(record.message) || record.message <= 0 ||
      !text(record.candidate) || !fields.has(record.field) || !states.has(record.state)) return false;
  if (['season', 'episode', 'absoluteEpisode'].includes(record.field) ? !integer(record.value) :
      record.field === 'category' ? !categories.has(record.value) : !text(record.value)) return false;
  if (!Number.isFinite(record.confidence) || record.confidence < 0 || record.confidence > 1) return false;
  if (!text(record.provenance?.method) || !text(record.provenance.version) || !text(record.provenance.evidence)) return false;
  if (!text(record.decision?.id) || !integer(record.decision.at) ||
      !(record.decision.previous === null || text(record.decision.previous))) return false;
  if (['confirmed','rejected'].includes(record.state) && !text(record.decision.reviewer)) return false;
  return true;
}

// Input rows are selected after the host proves scope membership. A decision is
// current only if the store's immutable decision head still points to its ID.
export function eligibleField(record, context) {
  return validateAnnotation(record) && context?.authorized === true && context.scope === record.scope &&
    context.run === record.run && context.seq === record.seq && context.message === record.message &&
    context.historyRun === record.run && context.historySeq === record.seq &&
    context.head === record.decision.id && record.state !== 'rejected';
}
