import { galleryTitle, suggestedImageName, namingViews } from './naming.mjs';
import { embeddedTitle } from './metadata.mjs';
import { matchNamingReference } from './naming-reference.mjs';

// The author's own words come first. Recognition only runs when neither the page nor the file names the work.
export async function automaticName(item, blob, { references = [], loadTagger, signal } = {}) {
  const published = galleryTitle(item);
  if (published) return { name: published, kind: 'metadados da fonte' };
  const embedded = galleryTitle({ name: item.name, title: await embeddedTitle(blob) });
  if (embedded) return { name: embedded, kind: 'metadados do arquivo' };
  const matched = await matchNamingReference(blob, references);
  if (matched) return matched;
  const tagger = await loadTagger?.();
  signal?.throwIfAborted();
  return tagger ? suggestedImageName(await tagger.analyzeViews(blob, namingViews, signal)) : null;
}
