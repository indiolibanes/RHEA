// A model score is a ranking signal, not proof of identity. Preserve the source
// name unless the leading character is both strong and clearly separated.
export function suggestedImageName(analysis) {
  const distinct = list => (list ?? []).filter(item =>
    typeof item?.name === 'string' && Number.isFinite(item.score) && item.score >= 0 && item.score <= 1)
    .sort((a, b) => b.score - a.score);
  const strong = list => {
    const [first, second] = distinct(list);
    return first && first.score >= 0.8 && (!second || first.score - second.score >= 0.2) ? first : null;
  };
  const character = strong(analysis?.characters);
  const first = character || strong(analysis?.works);
  if (!first) return null;
  const name = first.name.replace(/\s*\([^)]*\)\s*$/, '').replaceAll('_', ' ')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  return name && /[\p{L}\p{N}]/u.test(name) ? { name, score: first.score, kind: character ? 'personagem' : 'obra' } : null;
}
