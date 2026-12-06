// Test helper: reads the committed state of one v2 operation from disk, as a v1-shaped record (root fields,
// `pages` in display order without the candidate filter, `reconciling` when a baseline and a candidate exist).
import { join } from 'node:path';
import { IntegrityError, openGeneration, operationFiles } from '../inventory-store-v2.mjs';

export async function v2Snapshot(directory, config, id) {
  const files = operationFiles(config, join(directory, 'inventory-operations-v1', 'v2'), id);
  let root;
  try {
    root = await files.readRoot();
  } catch (failure) {
    if (failure instanceof IntegrityError && failure.rheaReason === 'missing') return null;
    throw failure;
  }
  const scope = root.scopeId + ':' + root.origin + ':' + (root.topicId ?? 'topics');
  const pages = [];
  for (const gen of [root.baseline, root.candidate].filter(Boolean)) {
    const view = await openGeneration(files, scope, gen);
    for (let ordinal = 1; ordinal <= gen.pages; ordinal++) {
      const manifest = await files.readManifest(scope, gen.generation, ordinal, view.digests.get(ordinal));
      pages.push((await files.readSegment(scope, gen.generation, ordinal, manifest.value.segment.digest)).value);
    }
  }
  return { ...root, pages, reconciling: Boolean(root.baseline && root.candidate) };
}
