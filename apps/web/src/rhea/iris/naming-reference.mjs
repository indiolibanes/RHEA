import { imageNameStem, needsImageName } from './naming.mjs';
import { maxFileBytes } from './limits.mjs';
import { fingerprintDistance, imageFingerprint } from '../image-fingerprint.mjs';

export const maxReferences = 12;
export async function loadNamingReferences(files, signal) {
  const references = [];
  for (const file of [...files].slice(0, maxReferences)) {
    signal.throwIfAborted();
    if (!file.size || file.size > maxFileBytes || needsImageName(file.name)) continue;
    const name = imageNameStem(file.name);
    if (!name) continue;
    try {
      references.push({ name, ...await imageFingerprint(file) });
    } catch { /* Skip files the browser does not decode as images. */ }
  }
  return references;
}

export async function matchNamingReference(blob, references) {
  if (!references.length) return null;
  const source = await imageFingerprint(blob);
  const matches = references.filter(reference => fingerprintDistance(source, reference) <= 0.025);
  if (new Set(matches.map(reference => reference.name.toLowerCase())).size !== 1) return null;
  return { name: matches[0].name, kind: 'referência local' };
}
