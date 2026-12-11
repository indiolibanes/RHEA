const adultRatings = /^(?:adult|explicit|mature|nsfw|r-?18(?:g|\+)?|18\+?|sensitive|questionable|restricted)$/i;
const generalRatings = /^(?:general|safe|sfw|all|g)$/i;
const adultTags = /^(?:adult|explicit|mature|nsfw|r-?18(?:g|\+)?|\+18|18\+)$/i;
const aiTags = /^(?:ai[-_ ](?:generated|assisted|art)|generated[-_ ]by[-_ ]ai|no[-_ ]?human[-_ ]?art|ai生成|aiイラスト|生成ai)$/i;
const syntheticSource = /(?:^|[/#])(?:trainedAlgorithmicMedia|compositeWithTrainedAlgorithmicMedia)$/i;

export function labels(value, limit = 60) {
  const entries = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,;\n]/) : [];
  return [...new Set(entries.map(entry => typeof entry === 'string' ? entry : entry?.tag ?? entry?.name)
    .filter(entry => typeof entry === 'string')
    .map(entry => entry.normalize('NFC').trim().slice(0, 180)).filter(Boolean))].slice(0, limit);
}

export function artistCredits(value) {
  const entries = Array.isArray(value) ? value : [value];
  return entries.slice(0, 12).flatMap(entry => {
    const name = labels([typeof entry === 'string' ? entry : entry?.name], 1)[0];
    if (!name) return [];
    const id = typeof entry?.id === 'string' && /^[\w.-]{1,80}$/.test(entry.id) ? entry.id : null;
    return [{ name, ...(id ? { id } : {}) }];
  });
}

const flag = value => value === true || value === 'true' || value === '1' ? true
  : value === false || value === 'false' || value === '0' ? false : null;
const strongest = (a, b) => a === true || b === true ? true : a === false || b === false ? false : null;

export function contentMetadata({ rating, adult, ai, familyFriendly, sourceType, tags, characters } = {}) {
  const normalized = typeof rating === 'string' ? rating.trim().slice(0, 60) : null;
  const keywords = labels(tags, 1000);
  const ratingFlag = adultRatings.test(normalized ?? '') ? true : generalRatings.test(normalized ?? '') ? false : null;
  const family = flag(familyFriendly);
  return {
    rating: normalized || null,
    adult: strongest(strongest(flag(adult), ratingFlag), family === false || keywords.some(tag => adultTags.test(tag)) ? true : null),
    ai: strongest(flag(ai), (typeof sourceType === 'string' && syntheticSource.test(sourceType)) || keywords.some(tag => aiTags.test(tag)) ? true : null),
    tags: keywords,
    characters: labels(characters),
  };
}

export function mergeContent(primary = {}, secondary = {}) {
  return {
    rating: secondary.adult === true && primary.adult !== true ? secondary.rating ?? primary.rating ?? null
      : primary.rating ?? secondary.rating ?? null,
    adult: strongest(primary.adult, secondary.adult),
    ai: strongest(primary.ai, secondary.ai),
    tags: labels([...(primary.tags ?? []), ...(secondary.tags ?? [])], 1000),
    characters: labels([...(primary.characters ?? []), ...(secondary.characters ?? [])]),
  };
}

export function imageContent(element) {
  return contentMetadata({
    rating: element.getAttribute('data-rating') ?? element.getAttribute('data-content-rating'),
    adult: element.getAttribute('data-adult') ?? element.getAttribute('data-nsfw'),
    ai: element.getAttribute('data-ai-generated') ?? element.getAttribute('data-is-ai-generated'),
    sourceType: element.getAttribute('data-digital-source-type'),
    tags: element.getAttribute('data-tags'),
    characters: element.getAttribute('data-characters'),
  });
}

export const visibleContent = (item, { hideAdult, hideAi }) =>
  !(hideAdult && item.adult === true) && !(hideAi && item.ai === true);
