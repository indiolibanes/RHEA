export const fingerprintEdge = 24;

export function fingerprintBitmap(bitmap) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = fingerprintEdge;
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, fingerprintEdge, fingerprintEdge);
  ctx.drawImage(bitmap, 0, 0, fingerprintEdge, fingerprintEdge);
  return {
    ratio: bitmap.width / bitmap.height,
    pixels: ctx.getImageData(0, 0, fingerprintEdge, fingerprintEdge).data,
  };
}

export async function imageFingerprint(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    return fingerprintBitmap(bitmap);
  } finally {
    bitmap.close();
  }
}

export function fingerprintDistance(source, reference, regionLimit = Infinity) {
  if (Math.abs(Math.log(source.ratio / reference.ratio)) > 0.025) return Infinity;
  const regionEdge = fingerprintEdge / 4;
  const regions = new Float64Array(16);
  let total = 0;
  for (let y = 0; y < fingerprintEdge; y++) {
    for (let x = 0; x < fingerprintEdge; x++) {
      const offset = 4 * (y * fingerprintEdge + x);
      let difference = 0;
      for (let channel = 0; channel < 3; channel++) {
        difference += Math.abs(source.pixels[offset + channel] - reference.pixels[offset + channel]);
      }
      regions[Math.floor(y / regionEdge) * 4 + Math.floor(x / regionEdge)] += difference;
      total += difference;
    }
  }
  if (regions.some(value => value / (3 * regionEdge ** 2 * 255) > regionLimit)) return Infinity;
  return total / (3 * fingerprintEdge ** 2 * 255);
}
