// Missing-episode semantics and availability (Foundation IV-B). Pure functions: no storage, no download.
//
// A numeric gap is never proof of absence. 'absent' requires all three: a proven expected universe (a confirmed
// episode list for the season), confirmed numbering for the observed files, and a complete verified traversal of
// every relevant scope. Origin B never proves that A is complete: coverage is evaluated per origin.
export const episodeStates = ['observed', 'not_observed', 'possibly_missing', 'numbering_unconfirmed', 'incomplete_season', 'partial_coverage', 'absent'];

// season: {
//   universe: { proven: boolean, episodes: number[] } | null   expected episodes, proven only by a confirmed source
//   numberingConfirmed: boolean                                 observed episode numbers come from confirmed numbering
//   observed: number[]                                          episode numbers observed in this origin
//   traversal: { complete: boolean, verified: boolean }         last traversal of every relevant scope of this origin
// }
export function seasonCoverage({ universe = null, numberingConfirmed = false, observed = [], traversal = { complete: false, verified: false } }) {
  const validNumber = number => Number.isFinite(number) && number >= 0 && number <= 99_999;
  const seen = [...new Set(observed.filter(validNumber))].sort((a, b) => a - b);
  const traversed = traversal.complete === true && traversal.verified === true;
  const episodes = new Map(seen.map(number => [number, 'observed']));
  if (!numberingConfirmed) {
    // Without confirmed numbering, the observed numbers themselves are uncertain: nothing can be called missing.
    return { state: 'numbering_unconfirmed', episodes: Object.fromEntries(episodes), missing: [] };
  }
  if (!universe?.proven) {
    // No expected universe: interior integer gaps are only possibly missing; nothing beyond the last observed
    // number is reported, and the season is never 'incomplete' just because a sequence has holes.
    for (let index = 1; index < seen.length; index++) {
      for (let number = Math.floor(seen[index - 1]) + 1; number < seen[index]; number++) if (!episodes.has(number)) episodes.set(number, 'possibly_missing');
    }
    return { state: traversed ? 'universe_unknown' : 'partial_coverage', episodes: Object.fromEntries([...episodes].sort((a, b) => a[0] - b[0])),
      missing: [...episodes].filter(([, state]) => state === 'possibly_missing').map(([number]) => number) };
  }
  const expected = [...new Set(universe.episodes.filter(validNumber))].sort((a, b) => a - b);
  for (const number of expected) if (!episodes.has(number)) episodes.set(number, traversed ? 'absent' : 'not_observed');
  const observedSet = new Set(seen);
  const missing = expected.filter(number => !observedSet.has(number));
  const state = !traversed ? 'partial_coverage' : !missing.length ? 'complete' : traversed ? 'incomplete_season' : 'partial_coverage';
  return { state, episodes: Object.fromEntries([...episodes].sort((a, b) => a[0] - b[0])), missing, outsideUniverse: seen.filter(number => !expected.includes(number)) };
}

// Coverage across origins: each origin on its own. B's copies are reported as alternatives for A's missing
// episodes, never as making A complete.
export function originCoverage(perOrigin) {
  const result = {};
  for (const [origin, season] of Object.entries(perOrigin)) result[origin] = seasonCoverage(season);
  const primary = result.primary;
  if (primary) {
    const elsewhere = {};
    for (const number of primary.missing ?? []) {
      const holders = Object.entries(result).filter(([origin, value]) => origin !== 'primary' && value.episodes[number] === 'observed').map(([origin]) => origin);
      if (holders.length) elsewhere[number] = holders;
    }
    result.primary = { ...primary, availableElsewhere: elsewhere };
  }
  return result;
}

// Availability is several independent facts, never one boolean: a work existing says nothing about whether its
// files can be reached now.
export function availability({ logical = false, observedAt = null, accessible = null, lastCompleteTraversal = null, now = Date.now(), staleAfter = 7 * 86_400_000,
  coverage = null } = {}) {
  return {
    identity: logical ? 'registered' : 'unregistered',
    observation: observedAt ? 'observed' : 'not_observed',
    access: accessible === true ? 'accessible' : accessible === false ? 'inaccessible' : 'unknown',
    traversal: lastCompleteTraversal ? 'complete' : 'none',
    freshness: lastCompleteTraversal === null ? 'unknown' : now - lastCompleteTraversal > staleAfter ? 'stale' : 'current',
    coverage: coverage ?? 'unknown',
  };
}
