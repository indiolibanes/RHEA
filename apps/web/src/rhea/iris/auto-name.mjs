import { galleryTitle, suggestedImageName, namingViews } from './naming.mjs';
import { embeddedTitle } from './metadata.mjs';

// The author's own words come first, then the same artwork found online, then the Shaft folder (the names typed for
// this gallery first), then the local model.
export async function automaticName(item, blob, { identify, shaft, loadTagger, signal } = {}) {
  const published = galleryTitle(item);
  if (published) return { name: published, kind: 'metadados da fonte' };
  const embedded = galleryTitle({ name: item.name, title: await embeddedTitle(blob) });
  if (embedded) return { name: embedded, kind: 'metadados do arquivo' };
  const online = await identify?.(item, blob);
  signal?.throwIfAborted();
  if (online?.name) return online;
  const similar = await (await shaft?.())?.(blob);
  signal?.throwIfAborted();
  if (similar?.name) return similar;
  const tagger = await loadTagger?.();
  signal?.throwIfAborted();
  return tagger ? suggestedImageName(await tagger.analyzeViews(blob, namingViews, signal)) : null;
}
