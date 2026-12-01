import { imageNameStem, needsImageName } from './naming.mjs';
import { maxFileBytes } from './limits.mjs';

export const maxReferences = 12;
const edge = 24;

async function fingerprint(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = edge;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, edge, edge);
    ctx.drawImage(bitmap, 0, 0, edge, edge);
    return { ratio: bitmap.width / bitmap.height, pixels: ctx.getImageData(0, 0, edge, edge).data };
  } finally {
    bitmap.close();
  }
}

function distance(source, reference) {
  if (Math.abs(Math.log(source.ratio / reference.ratio)) > 0.025) return Infinity;
  let difference = 0;
  for (let i = 0; i < source.pixels.length; i += 4) {
    for (let channel = 0; channel < 3; channel++) {
      difference += Math.abs(source.pixels[i + channel] - reference.pixels[i + channel]);
    }
  }
  return difference / (3 * edge * edge * 255);
}

export async function loadNamingReferences(files, signal) {
  const references = [];
  for (const file of [...files].slice(0, maxReferences)) {
    signal.throwIfAborted();
    if (!file.size || file.size > maxFileBytes || needsImageName(file.name)) continue;
    const name = imageNameStem(file.name);
    if (!name) continue;
    try {
      references.push({ name, ...await fingerprint(file) });
    } catch { /* Skip files the browser does not decode as images. */ }
  }
  return references;
}

export async function matchNamingReference(blob, references) {
  if (!references.length) return null;
  const source = await fingerprint(blob);
  const matches = references.filter(reference => distance(source, reference) <= 0.025);
  if (new Set(matches.map(reference => reference.name.toLowerCase())).size !== 1) return null;
  return { name: matches[0].name, kind: 'referência local' };
}
