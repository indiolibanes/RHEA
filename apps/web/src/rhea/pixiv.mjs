// Pixiv conventions of the RHEA library, shared by the Drive browser and the server route that looks up authors.
// The same rules run in apps/android (ShaftPlan.kt) and tools/shaft_migrate.py: keep the three in step.
const workSuffix = /(?:^|[ _])([1-9][0-9]{0,19})(?:[ _]p[0-9]+)?$/i;
const cameraName = /^(?:IMG|DSC|DSCF|PXL|MVIMG|SCREEN[ _-]?SHOT)[ _-][0-9]+(?:[ _.-][0-9]+)*$/i;
const artistFolderName = /^.+ \(([1-9][0-9]{0,19})\)$/;
export const pixivId = /^[1-9][0-9]{0,19}$/;
const imageExtensions = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'jxl']);

const extension = name => name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
const stem = name => name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name;

export const isPixivImage = name => imageExtensions.has(extension(String(name)));

// The artwork id that Pixiv downloads carry at the end of the name ("12345678_p0", "Title 12345678"). Camera names are skipped.
export function artworkId(name) {
  name = String(name ?? '');
  if (!isPixivImage(name) || cameraName.test(stem(name))) return null;
  return workSuffix.exec(stem(name))?.[1] ?? null;
}

// "Nome (ID)" folders hold one artist.
export const artistId = folder => artistFolderName.exec(String(folder ?? ''))?.[1] ?? null;

export const artworkLink = id => pixivId.test(id) ? 'https://www.pixiv.net/artworks/' + id : null;
export const artistLink = id => pixivId.test(id) ? 'https://www.pixiv.net/users/' + id : null;

// Folder name for an artist: unsafe characters become "_", one path component stays short.
export function artistFolder(name, id) {
  if (!pixivId.test(id)) throw new Error('ID de artista inválido.');
  let safe = String(name ?? '').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').trim().replace(/^[ .]+|[ .]+$/g, '');
  safe = [...safe].slice(0, 70).join('').replace(/[ .]+$/g, '');
  return (safe || 'Pixiv') + ' (' + id + ')';
}

const entryAuthor = (entry, work) => {
  if (!entry || String(entry.id ?? entry.illustId ?? '') !== work) return null;
  const id = String(entry.userId ?? '');
  const name = entry.userName;
  return pixivId.test(id) && typeof name === 'string' && name.trim() ? { id, name } : null;
};

// Reads Pixiv's public illustration payload. Returns work → author for the asked work and for the other wanted works of the same
// artist that the payload lists. An error payload means the work is gone; anything unverifiable is a pause, never a guess.
export function parseAuthors(payload, work, wanted = new Set()) {
  if (payload?.error === true) return new Map();
  const body = payload?.body;
  const author = entryAuthor(body, work);
  if (payload?.error !== false || !body || !author) throw new PixivPause('O Pixiv respondeu sem autoria verificável.');
  const found = new Map([[work, author]]);
  for (const [id, entry] of Object.entries(body.userIllusts ?? {})) {
    if (wanted.has(id) && entryAuthor(entry, id)?.id === author.id) found.set(id, author);
  }
  return found;
}

// The tags of a public illustration payload, with Pixiv's English translation when it has one.
// Pixiv writes character tags as "Name(Work)", so those stay recognizable.
export function parseWorkTags(payload) {
  const list = payload?.body?.tags?.tags;
  if (!Array.isArray(list)) return [];
  const tags = [];
  for (const item of list.slice(0, 40)) {
    const tag = typeof item?.tag === 'string' ? item.tag.normalize('NFC').trim().slice(0, 80) : '';
    if (!tag) continue;
    const english = item.translation?.en;
    tags.push({ tag, ...(typeof english === 'string' && english.trim() ? { en: english.normalize('NFC').trim().slice(0, 80) } : {}) });
  }
  return tags;
}

export class PixivPause extends Error {
  constructor(message, retryAfter = null) {
    super(message);
    this.name = 'PixivPause';
    this.retryAfter = retryAfter;
  }
}

// What to do with each image of a folder. `index` maps artwork id → artist ids already filed in the Drive,
// `remote` maps artwork id → author found online, `unavailable` is the set of works Pixiv no longer has.
export function planImages(files, { index = new Map(), remote = new Map(), unavailable = new Set() } = {}) {
  const newFolders = new Map();
  for (const author of remote.values()) newFolders.set(author.id, artistFolder(author.name, author.id));
  return files.filter(file => isPixivImage(file.name)).map(file => {
    const work = artworkId(file.name);
    if (!work) return { file, state: 'no-id' };
    const owners = index.get(work)?.size ? index.get(work) : new Set(remote.has(work) ? [remote.get(work).id] : []);
    if (owners.size > 1) return { file, work, state: 'ambiguous' };
    const [owner] = owners;
    if (!owner) return { file, work, state: unavailable.has(work) ? 'unavailable' : 'pending' };
    return { file, work, artist: owner, folder: newFolders.get(owner) ?? null, state: 'ready' };
  });
}
