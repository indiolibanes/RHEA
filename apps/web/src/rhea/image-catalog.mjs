export const lowResolution = 720;
export const comparisonLimit = 72;
export const modelUrl = 'https://storage.googleapis.com/mediapipe-models/image_embedder/mobilenet_v3_small/float32/1/mobilenet_v3_small.tflite';

export function duplicateGroups(images) {
  const groups = new Map();
  for (const image of images) {
    if (!image.md5 || image.size <= 0) continue;
    const key = image.md5 + ':' + image.size;
    const copies = groups.get(key) ?? [];
    copies.push(image.id);
    groups.set(key, copies);
  }
  const duplicates = new Map();
  let group = 0;
  for (const copies of groups.values()) {
    if (copies.length < 2) continue;
    group++;
    for (const id of copies) duplicates.set(id, group);
  }
  return duplicates;
}

export const isLowResolution = ({ width, height }) => Boolean(width && height && Math.min(width, height) < lowResolution);

export function rankImages(images, vectors, references) {
  const ranked = [];
  for (const image of images) {
    const vector = vectors.get(image.id);
    if (!vector) continue;
    // The embedder produces unit vectors. The dot product is cosine similarity.
    const score = Math.max(...references.map(reference => reference.reduce(
      (sum, value, index) => sum + value * vector[index], 0)));
    if (Number.isFinite(score)) ranked.push({ image, score });
  }
  return ranked.sort((left, right) => right.score - left.score);
}
