// ZIP STORE keeps the image bytes in Blob storage. Only headers and the CRC's current chunk enter JS memory.
const encoder = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) byte = (byte >>> 1) ^ ((byte & 1) ? 0xedb88320 : 0);
  return byte;
});

export async function blobCrc(blob, signal) {
  let crc = 0xffffffff;
  const chunkSize = 256 * 1024;
  for (let offset = 0; offset < blob.size; offset += chunkSize) {
    signal?.throwIfAborted();
    const bytes = new Uint8Array(await blob.slice(offset, offset + chunkSize).arrayBuffer());
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function storedZip(entries, createdAt) {
  const parts = [];
  const directory = [];
  const date = new Date(createdAt);
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  const dosDate = ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  let offset = 0;
  let directorySize = 0;
  for (const { name, blob, crc } of entries) {
    const path = encoder.encode(name);
    const local = new Uint8Array(30 + path.length);
    const central = new Uint8Array(46 + path.length);
    const lh = new DataView(local.buffer);
    const ch = new DataView(central.buffer);
    lh.setUint32(0, 0x04034b50, true);
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    // Both headers share the fields from "version needed" through "extra field length".
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true); // UTF-8 names
    lh.setUint16(10, dosTime, true);
    lh.setUint16(12, dosDate, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, blob.size, true);
    lh.setUint32(22, blob.size, true);
    lh.setUint16(26, path.length, true);
    central.set(local.subarray(4, 30), 6);
    ch.setUint32(42, offset, true);
    local.set(path, 30);
    central.set(path, 46);
    parts.push(local, blob);
    directory.push(central);
    offset += local.byteLength + blob.size;
    directorySize += central.byteLength;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end.buffer], { type: 'application/zip' });
}
