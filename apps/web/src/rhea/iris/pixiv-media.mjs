import { fingerprintBitmap, fingerprintDistance } from '../image-fingerprint.mjs';
import { mergeContent } from './content.mjs';

async function sameBytes(left, right, signal) {
  if (left.size !== right.size) return false;
  const chunk = 256 * 1024;
  for (let offset = 0; offset < left.size; offset += chunk) {
    signal.throwIfAborted();
    const [a, b] = await Promise.all([left, right].map(blob => blob.slice(offset, offset + chunk).arrayBuffer()));
    const bytes = new Uint8Array(b);
    if (new Uint8Array(a).some((byte, index) => byte !== bytes[index])) return false;
  }
  return true;
}

async function fingerprint(blob, { width, height }) {
  if (!width || !height || width * height > 45_000_000) return null;
  const scale = Math.min(1, 192 / Math.max(width, height));
  const bitmap = await createImageBitmap(blob, {
    resizeWidth: Math.max(1, Math.round(width * scale)),
    resizeHeight: Math.max(1, Math.round(height * scale)), resizeQuality: 'high',
  });
  try {
    return { ...fingerprintBitmap(bitmap), ratio: width / height };
  } finally { bitmap.close(); }
}

// Parent and artwork links support visual comparison. An unverified reverse-index result needs identical bytes.
export async function preferredMedia(item, original, { resolve, download, limit, signal, compare = fingerprint }) {
  if (item.platform !== 'danbooru') return { ...original, item };
  let result;
  try { result = await resolve(item); }
  catch (error) {
    signal.throwIfAborted();
    return { ...original, item, reason: error.status === 429 ? 'busca_pixiv_em_pausa' : 'pixiv_indisponivel' };
  }
  if (!result.candidates.length) return { ...original, item, reason: result.reason };

  let best;
  let second = Infinity;
  let reference;
  let failed = false;
  let paused = false;
  let compared = false;
  for (const candidate of result.candidates) {
    signal.throwIfAborted();
    let file;
    let score;
    try {
      file = await download(candidate, limit, signal, true);
      if (!file.blob.size) { failed = true; continue; }
      compared = true;
      if (await sameBytes(original.blob, file.blob, signal)) {
        score = -1;
      } else {
        if (!['work_link', 'original_link', 'related_post'].includes(result.proof)
          || original.mime === 'image/gif' || file.mime === 'image/gif') continue;
        reference ??= await compare(original.blob, item);
        const image = await compare(file.blob, candidate);
        if (!reference || !image) continue;
        score = fingerprintDistance(reference, image, 0.04);
        if (score > 0.01) continue;
      }
    } catch (error) {
      signal.throwIfAborted();
      failed = true;
      if ([401, 429].includes(error.status)) { paused = true; break; }
      continue;
    }
    if (!best || score < best.score) {
      second = best?.score ?? second;
      best = { score, file, candidate };
    } else second = Math.min(second, score);
  }
  if (best && (best.score === -1 ? second !== -1 : !failed && second - best.score > 0.004)) {
    return {
      ...best.file,
      item: { ...item, ...best.candidate, ...mergeContent(best.candidate, item), fromDanbooru: item.postId },
      proof: best.score === -1 ? 'bytes_identicos' : result.proof + '_comparacao_visual',
    };
  }
  const reason = paused ? 'busca_pixiv_em_pausa' : best ? 'paginas_ambiguas'
    : compared ? 'correspondencia_pixiv_incerta' : 'original_pixiv_indisponivel';
  return { ...original, item, reason };
}
