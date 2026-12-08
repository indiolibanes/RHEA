// Reads the title an author stored inside the file: a PNG "Title" text chunk or XMP dc:title.
// XMP usually sits near the start (JPEG, PNG) or the end (WebP), so large files are not decoded whole.
const span = 256 * 1024;
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = value => value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, code) => {
  if (code[0] !== '#') return entities[code.toLowerCase()];
  const point = code[1].toLowerCase() === 'x' ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
  return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
});

function pngTitle(bytes) {
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50) return '';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const latin = new TextDecoder('latin1');
  for (let offset = 8; offset + 8 <= bytes.length;) {
    const length = view.getUint32(offset);
    const type = latin.decode(bytes.subarray(offset + 4, offset + 8));
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (data.length < length) break;
    if ((type === 'tEXt' || type === 'iTXt') && latin.decode(data.subarray(0, 6)) === 'Title\0') {
      if (type === 'tEXt') return latin.decode(data.subarray(6));
      // iTXt: compression flag and method, then language and translated keyword. Compressed text is skipped.
      if (data[6] !== 0) return '';
      const language = data.indexOf(0, 8);
      const translated = language < 0 ? -1 : data.indexOf(0, language + 1);
      return translated < 0 ? '' : new TextDecoder().decode(data.subarray(translated + 1));
    }
    offset += length + 12;
  }
  return '';
}

function xmpTitle(bytes) {
  const text = new TextDecoder().decode(bytes);
  const block = /<dc:title[\s>][\s\S]{0,2000}?<\/dc:title>/.exec(text)?.[0];
  const value = block && /<rdf:li[^>]*>([^<]{1,300})<\/rdf:li>/.exec(block)?.[1];
  return value ? unescape(value) : '';
}

// XMP dc:subject keywords and a PNG "Keywords" text chunk.
function keywordsIn(bytes) {
  const words = [];
  const text = new TextDecoder().decode(bytes);
  const block = /<dc:subject[\s>][\s\S]{0,6000}?<\/dc:subject>/.exec(text)?.[0];
  if (block) for (const [, value] of block.matchAll(/<rdf:li[^>]*>([^<]{1,120})<\/rdf:li>/g)) words.push(unescape(value));
  const png = /Keywords\0([^\0]{1,1000})/.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 65536)))?.[1];
  if (png) words.push(...png.split(/[,;]/));
  return [...new Set(words.map(word => word.trim()).filter(Boolean))].slice(0, 30);
}

export async function embeddedKeywords(blob) {
  const head = new Uint8Array(await blob.slice(0, span).arrayBuffer());
  const found = keywordsIn(head);
  if (found.length || blob.size <= span) return found;
  return keywordsIn(new Uint8Array(await blob.slice(-span).arrayBuffer()));
}

export async function embeddedTitle(blob) {
  const head = new Uint8Array(await blob.slice(0, span).arrayBuffer());
  const found = pngTitle(head) || xmpTitle(head);
  if (found || blob.size <= span) return found;
  return xmpTitle(new Uint8Array(await blob.slice(-span).arrayBuffer()));
}
