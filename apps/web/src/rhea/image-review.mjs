import { fingerprintDistance, fingerprintEdge } from './image-fingerprint.mjs';
import { duplicateGroups, isLowResolution } from './image-catalog.mjs';

const pixelCount = fingerprintEdge ** 2;

export function describeFingerprint(fingerprint) {
  const brightness = new Float32Array(pixelCount);
  let total = 0;
  let totalSquared = 0;
  let dark = 0;
  let bright = 0;
  let edges = 0;
  for (let i = 0; i < pixelCount; i++) {
    const offset = i * 4;
    const { pixels } = fingerprint;
    const value = brightness[i] = 0.2126 * pixels[offset] + 0.7152 * pixels[offset + 1] +
      0.0722 * pixels[offset + 2];
    total += value;
    totalSquared += value ** 2;
    if (value < 9) dark++;
    if (value > 246) bright++;
    if ((i % fingerprintEdge && Math.abs(value - brightness[i - 1]) > 14) ||
        (i >= fingerprintEdge && Math.abs(value - brightness[i - fingerprintEdge]) > 14)) edges++;
  }
  const mean = total / pixelCount;
  const contrast = Math.sqrt(Math.max(0, totalSquared / pixelCount - mean ** 2));
  return { ...fingerprint, mean, contrast, edges, dark: dark / pixelCount, bright: bright / pixelCount };
}

export function qualityFlags(image, sample) {
  const flags = [];
  if (isLowResolution(image)) flags.push('Baixa resolução');
  if (sample?.dark >= 0.98 || sample?.bright >= 0.98) flags.push('Quase toda escura ou clara');
  else if (sample && sample.contrast < 12 && sample.edges < 5) flags.push('Pouco contraste e detalhe');
  return flags;
}

export function reviewRating(views) {
  const [full] = views;
  if (!full) return null;
  // A crop can send an image to review. It can't make an explicit full image safe.
  for (const rating of ['explicit', 'questionable', 'uncertain', 'sensitive']) {
    if (views.some(view => view.rating === rating)) return rating;
  }
  return full.rating;
}

export function reviewDuplicates(images, samples) {
  const exact = duplicateGroups(images);
  const representatives = new Map();
  const buckets = new Map();
  const related = new Map();

  for (const image of images) {
    const id = image.id;
    const exactGroup = exact.get(id);
    const sample = samples.get(id);
    if (!sample || sample.contrast < 14 || sample.edges < 12) continue;
    if (exactGroup && representatives.has(exactGroup)) continue;
    if (exactGroup) representatives.set(exactGroup, id);
    // Close colors can differ by at most the overall distance threshold.
    const brightness = Math.floor(sample.mean / 6);
    const aspect = Math.floor(Math.log(sample.ratio) / 0.025);
    const possible = [-1, 0, 1].flatMap(x => [-1, 0, 1].flatMap(y =>
      buckets.get((brightness + x) + ':' + (aspect + y)) ?? []));
    const matches = possible.filter(other =>
      fingerprintDistance(sample, samples.get(other), 0.075) <= 0.023);
    if (matches.length === 1) {
      related.set(id, matches[0]);
      related.set(matches[0], matches[0]);
    } else if (!matches.length) {
      const key = brightness + ':' + aspect;
      const entries = buckets.get(key) ?? [];
      entries.push(id);
      buckets.set(key, entries);
    }
  }

  const results = new Map();
  for (const { id } of images) {
    const exactGroup = exact.get(id);
    const anchor = related.get(exactGroup ? representatives.get(exactGroup) : id);
    if (exactGroup || anchor) results.set(id, { exactGroup, anchor });
  }
  return results;
}
