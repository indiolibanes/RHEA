// Relations describe a connection, not a verified in-universe chronology.
export async function importRelations(imported, { lookup, sleep, signal, onProgress } = {}) {
  const ids = [...new Set([...imported.values()].filter(item => item?.provider === 'mal').map(item => item.id))];
  const relations = new Map();
  let incomplete = 0;
  for (const [index, id] of ids.entries()) {
    if (signal?.aborted) break;
    onProgress?.({ index, total: ids.length });
    if (index) await sleep(400);
    if (signal?.aborted) break;
    const result = await lookup(id).catch(() => undefined);
    const candidate = result?.state === 'candidates' && result.candidates.find(item => item.id === id);
    if (Array.isArray(candidate?.relations)) relations.set(id, candidate.relations);
    else incomplete++;
    // Do not continue a burst when the provider requests a pause or refuses access.
    if (['rate_limited', 'credential_refused', 'access_required', 'access_refused'].includes(result?.state)) {
      incomplete += ids.length - index - 1;
      break;
    }
  }
  return { relations, incomplete };
}

export function relatedWorks(group, imported, relations) {
  const own = imported.get(group.key);
  if (!own) return [];
  const byId = new Map();
  for (const candidate of imported.values()) if (candidate.id !== own.id) byId.set(candidate.id, candidate);
  return (relations.get(own.id) ?? []).flatMap(relation => {
    const candidate = byId.get(relation.id);
    return candidate ? [{ type: relation.type, title: candidate.titles?.[0] ?? '' }] : [];
  });
}
