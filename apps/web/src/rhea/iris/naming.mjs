const extension = /\.(?:avif|gif|jpe?g|jfif|png|webp)$/i;

// CDN keys: a UUID, optionally with an Adobe Portfolio rendition suffix, and pixiv page names.
const opaqueKey = /^(?:[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}(?:_(?:rw|rwc|car|carw)_[\dx]+)?|\d+_p\d+(?:_(?:master|square)\d+)?)$/i;

export function needsImageName(filename) {
  const stem = filename.replace(extension, '').trim();
  return opaqueKey.test(stem) || /^(?:\d+|[a-f\d]{12,}|(?:img|dsc|image|download|untitled|danbooru)[ _-]*\d*|lo[ _-]*res)$/i.test(stem) ||
    (/^[A-Za-z0-9_-]{12,32}$/.test(stem) && /[A-Z]/.test(stem) && /[a-z]/.test(stem) && (/\d/.test(stem) || /[A-Z]{4,}/.test(stem)));
}

export function imageNameStem(value) {
  return value.normalize('NFC').replace(extension, '').replace(/\p{Cf}/gu, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '').slice(0, 100).trim();
}

export function namingViews(width, height) {
  const full = [0, 0, width, height];
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  if (long < short * 1.2) return [full];
  const span = Math.max(short, Math.round(long * 0.6));
  return [full, ...[0, long - span].map(offset =>
    width > height ? [offset, 0, span, height] : [0, offset, width, span])];
}

function labelName(value) {
  return imageNameStem(value.replace(/\s*_?\([^)]*\)\s*$/, '').replaceAll('_', ' '));
}

// Each crop can support a label, but it cannot vote an unrelated character out of
// the full image. Separate work labels can still agree on a multi-character image.
function lead(views, field, minimum, margin) {
  const votes = [];
  for (const [index, view] of views.entries()) {
    const candidates = (view?.[field] ?? []).filter(item => {
      return typeof item?.name === 'string' && /^[\p{L}\p{N}]/u.test(item.name) &&
        Number.isFinite(item.score) && item.score >= 0 && item.score <= 1;
    }).sort((a, b) => b.score - a.score);
    const [first, second] = candidates;
    if (index === 0 && second?.score >= minimum && first.score - second.score < margin) return null;
    if (first && first.score >= minimum && (!second || first.score - second.score >= margin)) {
      votes.push({ ...first, index });
    }
  }
  if (!votes.length || new Set(votes.map(vote => vote.name)).size !== 1) return null;
  const full = votes.find(vote => vote.index === 0);
  const peak = Math.max(...votes.map(vote => vote.score));
  if (votes.length < 2 && (!full || peak < 0.9)) return null;
  return { name: votes[0].name, score: peak, views: votes.length };
}

export function suggestedImageName(views) {
  for (const [field, kind, minimum] of [['characters', 'personagem', 0.8], ['works', 'obra', 0.85]]) {
    const match = lead(views, field, minimum, 0.12);
    if (match) {
      const name = labelName(match.name);
      if (name && !/^(?:original|unknown|unidentified)$/i.test(name)) return { ...match, name, kind };
    }
  }
  return null;
}

export function galleryTitle(item) {
  const title = imageNameStem(item.title ?? '');
  const stem = imageNameStem(item.name);
  if (!title || title.toLowerCase() === stem.toLowerCase() || needsImageName(title)) return '';
  return title;
}
