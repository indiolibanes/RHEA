import { DriveError } from './drive-files.mjs';

const referenceName = 'RHEA - Referência de nomes.md';
const maxBytes = 2 * 1024 ** 2;
const formats = new Set(['text/markdown', 'text/plain', 'text/x-markdown', 'application/octet-stream']);
const notFound = () => new DriveError(404, 'O Drive conectado não disponibilizou o Markdown de referência.', 'reference_missing');

const markdownName = /\.(?:md|markdown)$/iu;
const referenceWords = /refer[eê]ncia|reference|nomes|names/iu;

// The reference under its fixed name; otherwise the Markdown kept in the same authorized root under another name
// (e.g. "File_Names_Restructured.md"): one Markdown file there, or the newest whose name says it lists names.
async function findReference(service, root) {
  const exact = await service.matches(root.id, referenceName);
  if (exact.length > 1) throw new DriveError(409, 'Há mais de um Markdown de referência com o mesmo nome no Drive.', 'reference_ambiguous');
  if (exact.length) return exact[0];
  if (typeof service.listing !== 'function') return undefined;
  const { files = [] } = await service.listing({ id: root.id, search: '.md', kind: 'file', sort: 'modifiedTime', direction: 'desc' });
  const markdown = files.filter(file => markdownName.test(file.name) && formats.has(file.mimeType));
  if (markdown.length === 1) return markdown[0];
  return markdown.find(file => referenceWords.test(file.name));
}

// `onFile` receives the verified Drive metadata, so the caller can name the version it serves.
export async function readTelegramReference(service, onFile) {
  const root = await service.root();
  if (!root) throw notFound();
  const found = await findReference(service, root);
  if (!found) throw notFound();
  const { file } = await service.authorize(found.id);
  if ((file.name !== referenceName && !markdownName.test(file.name)) || file.parents?.length !== 1 || file.parents[0] !== root.id) throw notFound();
  if (!formats.has(file.mimeType)) {
    throw new DriveError(415, 'A referência do Drive precisa ser um arquivo Markdown.', 'reference_format');
  }
  const size = Number(file.size);
  if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes) {
    throw new DriveError(413, 'O Markdown de referência precisa ter até 2 MiB.', 'reference_size');
  }
  onFile?.({ name: file.name, modifiedTime: /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(file.modifiedTime ?? '') ? file.modifiedTime : undefined,
    md5: /^[0-9a-f]{32}$/.test(file.md5Checksum ?? '') ? file.md5Checksum : undefined });
  const response = await service.media(file.id);
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new DriveError(502, 'O Drive não retornou o Markdown completo.', 'reference_incomplete');
  }
  const bytes = new Uint8Array(size);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        if (offset === size) return bytes;
        break;
      }
      if (offset + value.length > size) break;
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new DriveError(502, 'O Drive devolveu um tamanho divergente para o Markdown.', 'reference_incomplete');
}
