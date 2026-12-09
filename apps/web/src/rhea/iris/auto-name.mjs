import { galleryTitle, suggestedImageName, namingViews } from './naming.mjs';
import { embeddedTitle } from './metadata.mjs';

// What the owner taught comes first (the image itself, or the name the artist gave it); then the author's own words,
// the same artwork found online, the Shaft folder (the names typed for this gallery first), and the local model.
export async function automaticName(item, blob, { identify, shaft, loadTagger, signal, taught, canonical } = {}) {
  const own = await taught?.(blob);
  if (own) return own;
  const published = galleryTitle(item);
  if (published) return await sourceName(published, 'metadados da fonte', canonical);
  const embedded = galleryTitle({ name: item.name, title: await embeddedTitle(blob) });
  if (embedded) return await sourceName(embedded, 'metadados do arquivo', canonical);
  const online = await identify?.(item, blob);
  signal?.throwIfAborted();
  if (online?.name) return online;
  const similar = await (await shaft?.())?.(blob);
  signal?.throwIfAborted();
  if (similar?.name && !similar.tentative) return similar;
  const tagger = await loadTagger?.();
  signal?.throwIfAborted();
  const tagged = tagger ? suggestedImageName(await tagger.analyzeViews(blob, namingViews, signal)) : null;
  // A tentative Shaft name is the last resort, and only as a suggestion to confirm.
  return tagged ?? (similar?.name ? similar : null);
}

// The artist's name for the image, unless the owner taught that this name means someone else ("baal" → "Raiden Shogun").
export async function sourceName(title, kind, canonical) {
  const learned = await canonical?.(title);
  return learned ? { name: learned, kind: 'aprendido com você (a fonte diz "' + title + '")' } : { name: title, kind };
}
