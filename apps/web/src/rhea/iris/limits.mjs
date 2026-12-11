// Danbooru serves at most 200 posts per page; subsequent pages retain the selection.
export const maxItems = 200;
export const maxFileBytes = 60_000_000;
export const maxBundleBytes = 2 * 1024 ** 3;
export const maxZipItems = 500;

export async function readBytes(response, limit, signal) {
  const declared = Number(response.headers.get('Content-Length'));
  if (!response.body || declared > limit) {
    await response.body?.cancel();
    throw new RangeError('Response exceeds the allowed size or has no body.');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new RangeError('Response exceeds the allowed size.');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks);
}
