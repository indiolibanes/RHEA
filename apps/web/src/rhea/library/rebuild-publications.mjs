import { captionWithCoverDetails, captionWithReleaseName, coverDetails, hasReleaseCaption, validMalCover } from './catalog-caption-contract.mjs';
import { formatSize } from './sizes.mjs';
import { titleKey } from './catalog.mjs';
import { fansubOf } from './infoanime-check.mjs';

export function publicationPlan(plan, originalPosts, candidates, reference) {
  const originals = new Map(originalPosts.map(post => [post.id, post]));
  const publications = [];
  const works = new Map();
  for (const group of plan.groups) {
    for (const post of group.posts) {
      const original = originals.get(post.id);
      const match = original?.filename && reference?.match(original.filename);
      if (match?.reason === 'exact' && match.series && !hasReleaseCaption(original.caption, match.name) &&
          captionWithReleaseName(match.name, original.caption).length <= 1024) {
        publications.push({ id: post.id, kind: 'name', text: match.name });
      }
    }
    const candidate = candidates.get(group.key);
    if (candidate?.provider !== 'mal') continue;
    // Film releases sometimes use different reference titles for the same MAL entry.
    const key = group.film ? JSON.stringify(['film', candidate.id]) :
      JSON.stringify([titleKey(group.referenceSeries ?? group.title), group.season, group.edition, candidate.id]);
    if (!works.has(key)) works.set(key, { candidate, groups: [], files: new Map() });
    const work = works.get(key);
    work.groups.push(group);
    for (const post of group.posts) work.files.set(post.id, post);
  }
  for (const { candidate, groups, files } of works.values()) {
    const coverFor = group => [group.header, group.nextHeader].find(header => originals.get(header?.id)?.kind === 'cover');
    const group = groups.find(coverFor) ?? groups[0];
    const cover = coverFor(group);
    const title = (candidate.titles?.[0] ?? group.title).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
    if (!title) continue;
    const sizes = [...files.values()].map(file => file.sizeBytes);
    const known = sizes.filter(size => Number.isSafeInteger(size) && size >= 0);
    const bytes = known.reduce((sum, size) => sum + BigInt(size), 0n);
    const size = !known.length ? 'tamanho indisponível' :
      formatSize(bytes) + (known.length < sizes.length ? ' parcial' : '');
    const heading = title + ' [' + size + ']';
    const fansub = [...new Set(groups.map(item => fansubOf(item, reference)).filter(Boolean))].join(' · ');
    const sheet = coverDetails(candidate, { caption: heading, fansub, extended: true });
    if (!sheet) continue;
    const text = captionWithCoverDetails(heading, sheet);
    if (cover) {
      publications.push({ id: cover.id, kind: 'sheet', text, bold: title.length });
    } else {
      const id = group.header?.id ?? group.lead?.[0] ?? group.posts[0]?.id;
      if (id !== undefined) publications.push({ id, kind: 'insert', text, bold: title.length,
        ...(validMalCover(candidate.cover) && { url: candidate.cover }) });
    }
  }
  return publications;
}
