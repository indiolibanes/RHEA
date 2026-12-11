import { DriveError, driveRequest, folderType, publicFile, requireName, validId } from './drive-files.mjs';
import { serveRaster } from './image-catalog-drive.mjs';
import { readBytes } from './iris/limits.mjs';
import { appendSourceLinks, descriptionSources, filenameSource, illustrationCollection, illustrationRootName,
  manifestSources, normalizedFolderName } from './illustration-sources.mjs';

const api = 'https://www.googleapis.com/drive/v3';
const fields = 'id,name,mimeType,size,createdTime,modifiedTime,md5Checksum,parents,version,trashed,starred,ownedByMe,driveId,appProperties,' +
  'hasThumbnail,imageMediaMetadata(width,height),' +
  'capabilities(canEdit,canAddChildren,canMoveItemWithinDrive,canRename,canTrash,canUntrash,canCopy,canDownload)';
const shortcutType = 'application/vnd.google-apps.shortcut';
const rasterTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const thumbnailLimit = 2 * 1024 ** 2;
const imageLimit = 12 * 1024 ** 2;
const imagePixelLimit = 24_000_000;
const dimension = number => Number.isSafeInteger(number) && number > 0 ? number : null;
const sortKeys = { name: 'name_natural', modified: 'modifiedTime', created: 'createdTime', size: 'quotaBytesUsed' };
const kinds = {
  folder: "mimeType = '" + folderType + "'", file: "mimeType != '" + folderType + "'",
  image: "mimeType contains 'image/'", video: "mimeType contains 'video/'", audio: "mimeType contains 'audio/'",
  pdf: "mimeType = 'application/pdf'",
};
const views = ['', 'shared', 'drives', 'starred', 'recent', 'trash'];
const text = (value, limit = 160) => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, limit) : '';

// Folders first, then the chosen key; names sort naturally, every other key defaults to newest or largest first.
export function sortOrder(order = 'name', direction = '') {
  const key = sortKeys[order];
  if (!key || !['', 'asc', 'desc'].includes(direction)) throw new DriveError(400, 'Ordenação do Drive inválida.');
  const descending = direction === 'desc' || (direction === '' && order !== 'name');
  return 'folder,' + key + (descending ? ' desc' : '');
}

function readableOriginal(file) {
  const size = Number(file.size);
  const width = dimension(file.imageMediaMetadata?.width);
  const height = dimension(file.imageMediaMetadata?.height);
  return Number.isSafeInteger(size) && size > 0 && size <= imageLimit && width !== null && height !== null &&
    width * height <= imagePixelLimit;
}

function thumbnailUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://lh3.googleusercontent.com' || url.username || url.password) return null;
    // The link ends in a size suffix (=s220). Ask for a size that the recognition models can use.
    url.href = url.href.replace(/=s\d+(?:-[a-z0-9-]+)?$/i, '=s800');
    return url.href;
  } catch { return null; }
}

const quote = value => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
const collectionName = /^.+ \([1-9][0-9]{0,19}\)$/u;
const image = /^image\/[a-z0-9.+-]+$/i;
const rootId = 'root';

function id(value, root = false) {
  if (!validId(value) && !(root && value === rootId)) throw new DriveError(400, 'Identificador do Drive inválido.');
  return value;
}

function result(file) {
  const capabilities = file.capabilities ?? {};
  const raster = rasterTypes.has(file.mimeType);
  return {
    ...publicFile(file), version: typeof file.version === 'string' ? file.version : null,
    starred: file.starred === true, shared: file.ownedByMe === false, trashed: file.trashed === true,
    parent: file.parents?.length === 1 && validId(file.parents[0]) ? file.parents[0] : null,
    width: dimension(file.imageMediaMetadata?.width), height: dimension(file.imageMediaMetadata?.height),
    image: raster, preview: raster && capabilities.canDownload === true && (file.hasThumbnail === true || readableOriginal(file)),
    // What the account may do with this item: the interface disables the rest.
    can: {
      rename: capabilities.canRename === true, trash: capabilities.canTrash === true, restore: capabilities.canUntrash === true,
      copy: capabilities.canCopy === true && file.mimeType !== folderType, move: capabilities.canMoveItemWithinDrive === true,
      download: capabilities.canDownload === true && file.mimeType !== folderType, addChildren: capabilities.canAddChildren === true,
    },
  };
}

export function mobileDrive(token, fetcher = fetch) {
  async function read(path, params = {}, body) {
    const query = new URLSearchParams(params);
    const response = await driveRequest(api + path + (query.size ? '?' + query : ''), token, body, fetcher);
    return response.json();
  }

  const file = value => read('/files/' + id(value, true), { fields, supportsAllDrives: 'true' });

  async function list(q, page = '', orderBy = 'name_natural', trashed = false) {
    if (typeof page !== 'string' || page.length > 2048) throw new DriveError(400, 'Página do Drive inválida.');
    const response = await read('/files', {
      spaces: 'drive', includeItemsFromAllDrives: 'true', supportsAllDrives: 'true', q: 'trashed = ' + trashed + ' and ' + q,
      fields: 'nextPageToken,incompleteSearch,files(' + fields + ')', pageSize: '100', orderBy,
      ...(page ? { pageToken: page } : {}),
    });
    if (response.incompleteSearch) throw new DriveError(503, 'O Google Drive retornou uma lista incompleta.');
    return { files: response.files ?? [], next: response.nextPageToken ?? '' };
  }

  async function children({ folder = rootId, page = '', search = '', view = '', order = 'name', direction = '', kind = '', since = '' } = {}) {
    // since: an RFC 3339 time; lists every item modified after it, anywhere in the Drive (incremental indexing).
    const after = typeof since === 'string' && since.length <= 40 && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(since) ? since : '';
    if (since && !after) throw new DriveError(400, 'Data do Drive inválida.');
    if (typeof search !== 'string' || search.length > 150 || !views.includes(view) || (kind !== '' && !Object.hasOwn(kinds, kind))) {
      throw new DriveError(400, 'Filtro do Drive inválido.');
    }
    const orderBy = view === 'recent' ? 'viewedByMeTime desc' : sortOrder(order, direction);
    const withKind = q => kind ? q + ' and ' + kinds[kind] : q;
    const term = search.trim();
    if (!term && view === 'drives') {
      if (typeof page !== 'string' || page.length > 2048) throw new DriveError(400, 'Página do Drive inválida.');
      const data = await read('/drives', { fields: 'nextPageToken,drives(id,name)', pageSize: '100',
        ...(page ? { pageToken: page } : {}) });
      return { folder: null, files: (data.drives ?? []).map(drive => result({ ...drive, mimeType: folderType })),
        next: data.nextPageToken ?? '' };
    }
    let location = null;
    let q;
    if (after) q = 'modifiedTime > ' + quote(after);
    else if (term) q = 'name contains ' + quote(term);
    else if (view === 'shared') q = 'sharedWithMe = true';
    else if (view === 'starred') q = 'starred = true';
    else if (view === 'recent') q = "viewedByMeTime > '2000-01-01T00:00:00'";
    else if (view === 'trash') q = 'trashed = true';
    else {
      location = await file(folder);
      if (location.trashed || location.mimeType !== folderType) throw new DriveError(404, 'Pasta do Drive indisponível.');
      q = quote(id(location.id)) + ' in parents';
    }
    const listing = await list(withKind(q), page, orderBy, view === 'trash' && !term);
    return { folder: location ? result(location) : null, files: listing.files.map(result), next: listing.next };
  }

  async function organize(input) {
    const { folder, items } = input ?? {};
    id(folder);
    if (!Array.isArray(items) || items.length === 0 || items.length > 20 || new Set(items.map(row => row?.id)).size !== items.length) {
      throw new DriveError(400, 'Envie de um a vinte arquivos distintos da prévia.');
    }
    for (const row of items) {
      if (!row || !validId(row.id) || typeof row.version !== 'string' || !/^[0-9]{1,30}$/.test(row.version)) {
        throw new DriveError(400, 'Arquivo ou revisão da prévia inválidos.');
      }
      requireName(row.name);
      if (!collectionName.test(requireName(row.destination))) throw new DriveError(400, 'Nome da pasta de artista inválido.');
    }
    const parent = await file(folder);
    if (parent.id !== folder || parent.trashed || parent.mimeType !== folderType) {
      throw new DriveError(404, 'A pasta selecionada não está disponível.');
    }
    const destinations = new Map();
    const destinationFor = async name => {
      if (destinations.has(name)) return destinations.get(name);
      const matches = await list(quote(parent.id) + ' in parents and name = ' + quote(name));
      if (matches.next || matches.files.length > 1 || (matches.files.length && matches.files[0].mimeType !== folderType)) {
        throw new DriveError(409, 'Destino de artista ambíguo ou ocupado.');
      }
      let destination = matches.files[0];
      if (!destination) {
        if (!parent.capabilities?.canAddChildren) throw new DriveError(403, 'A pasta selecionada não permite criar destinos.');
        destination = await read('/files', { fields, supportsAllDrives: 'true' }, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, mimeType: folderType, parents: [parent.id] }),
        });
      }
      if (destination.trashed || !destination.parents?.includes(parent.id) || destination.name !== name) {
        throw new DriveError(409, 'O destino mudou desde a prévia.');
      }
      destinations.set(name, destination);
      return destination;
    };
    const changes = [];
    for (const row of items) {
      try {
        const original = await file(row.id);
        if (original.id !== row.id || original.trashed || original.name !== row.name || !image.test(original.mimeType)) {
          throw new DriveError(409, 'O arquivo mudou desde a prévia.');
        }
        const inSource = original.parents?.length === 1 && original.parents[0] === parent.id;
        if (inSource && (original.version !== row.version || !original.capabilities?.canMoveItemWithinDrive)) {
          throw new DriveError(409, 'A versão ou permissão do arquivo mudou desde a prévia.');
        }
        if (!inSource) {
          if (original.parents?.length !== 1) throw new DriveError(409, 'O arquivo saiu da pasta selecionada.');
          const location = await file(original.parents[0]);
          if (location.trashed || location.mimeType !== folderType ||
              location.name !== row.destination || !location.parents?.includes(parent.id)) {
            throw new DriveError(409, 'O arquivo saiu da pasta selecionada.');
          }
          changes.push({ id: row.id, state: 'already_moved' });
          continue;
        }
        const destination = await destinationFor(row.destination);
        if (!destination.capabilities?.canAddChildren) throw new DriveError(403, 'O destino não permite mover arquivos.');
        const collision = await list(quote(id(destination.id)) + ' in parents and name = ' + quote(row.name));
        if (collision.files.length || collision.next) throw new DriveError(409, 'Já existe um arquivo com esse nome no destino.');
        const moved = await read('/files/' + row.id, {
          addParents: destination.id, removeParents: parent.id, fields, supportsAllDrives: 'true',
        }, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (moved.id !== row.id || !moved.parents?.includes(destination.id)) {
          throw new DriveError(502, 'O Drive não confirmou o destino do arquivo.');
        }
        changes.push({ id: row.id, state: 'moved' });
      } catch (error) {
        if (!(error instanceof DriveError)) throw error;
        const retry = [401, 429, 503].includes(error.status);
        changes.push({ id: row.id, state: retry ? 'retry' : 'skipped', reason: error.message });
        if (retry) break;
      }
    }
    return changes;
  }

  async function authorize(value, directory = false) {
    const target = await file(value ?? rootId);
    if (target.trashed || (directory && target.mimeType !== folderType)) {
      throw new DriveError(404, 'Arquivo ou pasta indisponível no Drive.');
    }
    return { file: target };
  }

  async function reserveId() {
    const response = await read('/files/generateIds', { count: '1', space: 'drive', type: 'files' });
    return id(response.ids?.[0]);
  }

  async function matches(parent, name) {
    const result = await list(quote(id(parent)) + ' in parents and name = ' + quote(name));
    if (result.next) throw new DriveError(503, 'A verificação do nome no Drive está incompleta.');
    return result.files;
  }

  async function rename({ folder, fileId, version, name }) {
    const original = await file(id(fileId));
    if (original.trashed || !original.parents?.includes(id(folder)) || !version || original.version !== version) {
      throw new DriveError(409, 'Atualize a pasta antes de renomear.');
    }
    const updated = await read('/files/' + id(fileId), { fields, supportsAllDrives: 'true' }, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: requireName(name) }),
    });
    return result(updated);
  }

  async function move({ folder, fileId, version, destination }) {
    const original = await file(id(fileId));
    id(folder);
    const target = await file(id(destination));
    if (original.trashed || original.mimeType === shortcutType || !version ||
        original.version !== version || original.parents?.length !== 1 || original.parents[0] !== folder) {
      throw new DriveError(409, 'Atualize a pasta de origem antes de mover o arquivo.');
    }
    if (target.trashed || target.mimeType !== folderType || !target.capabilities?.canAddChildren ||
        !original.capabilities?.canMoveItemWithinDrive || (original.driveId ?? '') !== (target.driveId ?? '')) {
      throw new DriveError(403, 'O Drive não permite mover este arquivo para a pasta selecionada.');
    }
    if (target.id === folder) return result(original);
    if (original.mimeType === folderType && await inside(target, original.id)) {
      throw new DriveError(409, 'Uma pasta não pode ser movida para dentro dela mesma.');
    }
    if ((await matches(target.id, original.name)).length) {
      throw new DriveError(409, 'Já existe um arquivo com esse nome no destino.');
    }
    const moved = await read('/files/' + original.id, {
      addParents: target.id, removeParents: folder, fields, supportsAllDrives: 'true',
    }, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (moved.id !== original.id || !moved.parents?.includes(target.id)) {
      throw new DriveError(502, 'O Drive não confirmou o destino do arquivo.');
    }
    return result(moved);
  }

  // Whether `start` is `ancestor` or sits beneath it. Drive refuses cycles too; this gives a clear message first.
  async function inside(start, ancestor) {
    let current = start;
    for (let depth = 0; depth < 32; depth++) {
      if (current.id === ancestor) return true;
      const parent = current.parents?.[0];
      if (!parent) return false;
      current = await file(id(parent));
    }
    return true;
  }

  async function illustrationSources(imageFile, rootId) {
    const trail = [];
    const seen = new Set([imageFile.id]);
    let node = imageFile;
    let relativePath = imageFile.name;
    while (trail.length < 12 && node.parents?.length === 1) {
      const parent = await file(node.parents[0]);
      if (parent.trashed || parent.mimeType !== folderType || seen.has(parent.id)) break;
      if (parent.id === rootId) {
        const collection = node === imageFile ? null : illustrationCollection(node.name);
        if (collection && normalizedFolderName(parent.name) === normalizedFolderName(illustrationRootName)) {
          const links = descriptionSources(imageFile.description);
          const inferred = filenameSource(imageFile.name, collection, trail[0].folder.name);
          if (inferred) links.push(inferred);
          let manifestsRead = 0;
          for (const { folder, path } of trail) {
            for (const manifest of await matches(folder.id, 'origens.json')) {
              if (manifest.mimeType === folderType || manifest.mimeType === shortcutType) continue;
              if (++manifestsRead > 6) throw new DriveError(409, 'Há muitos manifestos de origens no caminho desta imagem.');
              const response = await driveRequest(api + '/files/' + id(manifest.id) + '?alt=media&supportsAllDrives=true', token, {}, fetcher);
              try {
                const bytes = await readBytes(response, 8 * 1024 ** 2, AbortSignal.timeout(10_000));
                links.push(...manifestSources(JSON.parse(await bytes.text()), path));
              } catch {
                throw new DriveError(409, 'Não foi possível validar o manifesto de origens da Íris. Revise origens.json.');
              }
            }
          }
          return links;
        }
        break;
      }
      seen.add(parent.id);
      trail.push({ folder: parent, path: relativePath });
      relativePath = parent.name + '/' + relativePath;
      node = parent;
    }
    throw new DriveError(409, 'A ilustração saiu de uma das coleções de Illusts. Atualize a comparação.');
  }

  async function trashDuplicate(fileId, version, { rootId, parent, keeperId, keeperVersion, keeperParent }) {
    [fileId, rootId, parent, keeperId, keeperParent].forEach(value => id(value));
    if (fileId === keeperId) throw new DriveError(400, 'Escolha arquivos diferentes para manter e descartar.');
    const detailFields = { fields: fields + ',description', supportsAllDrives: 'true' };
    const detail = value => read('/files/' + value, detailFields);
    const unchanged = (meta, expected, folder) => expected && meta.version === expected && !meta.trashed &&
      rasterTypes.has(meta.mimeType) && meta.parents?.length === 1 && meta.parents[0] === folder;
    const verify = (meta, expected, folder) => {
      if (!unchanged(meta, expected, folder)) throw new DriveError(409, 'Um dos arquivos mudou desde a prévia. Atualize a comparação.');
    };

    const [copy, keeper] = await Promise.all([detail(fileId), detail(keeperId)]);
    verify(copy, version, parent);
    verify(keeper, keeperVersion, keeperParent);
    if (!copy.capabilities?.canTrash) throw new DriveError(403, 'O Drive não permite enviar esta cópia à lixeira.');
    const origins = (await Promise.all([illustrationSources(keeper, rootId), illustrationSources(copy, rootId)])).flat();
    const before = keeper.description ?? '';
    const description = appendSourceLinks(before, origins);
    const [latest, latestCopy] = await Promise.all([detail(keeperId), file(fileId)]);
    verify(latest, keeperVersion, keeperParent);
    verify(latestCopy, version, parent);
    let confirmedVersion = keeperVersion;
    if (description !== before) {
      if (!latest.capabilities?.canEdit) throw new DriveError(403, 'O Drive não permite preservar os links na cópia mantida.');
      if (new TextEncoder().encode(description).byteLength > 8192) {
        throw new DriveError(409, 'A descrição ficou grande demais para guardar todas as origens.');
      }
      const updated = await read('/files/' + keeperId, detailFields, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ description }),
      });
      confirmedVersion = updated.version;
    }
    const retained = await detail(keeperId);
    if (!unchanged(retained, confirmedVersion, keeperParent) || retained.md5Checksum !== keeper.md5Checksum ||
        retained.size !== keeper.size || retained.mimeType !== keeper.mimeType || (retained.description ?? '') !== description) {
      throw new DriveError(409, 'O Drive não confirmou a cópia a manter com todos os links de origem.');
    }
    return { file: await trash({ fileId, version }), keeper: result(retained) };
  }

  async function trash({ fileId, version, trashed = true, duplicate }) {
    if (duplicate !== undefined) {
      if (!duplicate || typeof duplicate !== 'object' || trashed !== true) throw new DriveError(400, 'Pedido de limpeza inválido.');
      return trashDuplicate(fileId, version, duplicate);
    }
    if (typeof trashed !== 'boolean') throw new DriveError(400, 'Informe se o item vai para a lixeira ou volta dela.');
    const original = await file(id(fileId));
    if (original.trashed === trashed) return result(original);
    if (!version || original.version !== version) throw new DriveError(409, 'Atualize a pasta antes de alterar a lixeira.');
    // Only the reversible trash. Permanent deletion is not offered anywhere.
    if (trashed && (!original.parents?.length || original.capabilities?.canTrash !== true)) {
      throw new DriveError(403, 'O Drive não permite enviar este item à lixeira.');
    }
    if (!trashed && original.capabilities?.canUntrash !== true) throw new DriveError(403, 'O Drive não permite restaurar este item.');
    const updated = await read('/files/' + original.id, { fields, supportsAllDrives: 'true' }, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed }),
    });
    if (updated.trashed !== trashed) throw new DriveError(502, 'O Drive não confirmou a alteração da lixeira.');
    return result(updated);
  }

  async function createFolder({ parent, name }) {
    requireName(name);
    const target = await file(id(parent, true));
    if (target.trashed || target.mimeType !== folderType || target.capabilities?.canAddChildren !== true) {
      throw new DriveError(403, 'O Drive não permite criar pastas aqui.');
    }
    if ((await matches(target.id, name)).some(item => item.mimeType === folderType)) {
      throw new DriveError(409, 'Já existe uma pasta com esse nome aqui.');
    }
    const created = await read('/files', { fields, supportsAllDrives: 'true' }, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: folderType, parents: [target.id] }),
    });
    if (created.mimeType !== folderType || !created.parents?.includes(target.id)) {
      throw new DriveError(502, 'O Drive não confirmou a nova pasta.');
    }
    return result(created);
  }

  async function copy({ fileId, version, name }) {
    const original = await file(id(fileId));
    if (original.trashed || original.mimeType === folderType || original.mimeType === shortcutType || !version ||
        original.version !== version) throw new DriveError(409, 'Atualize a pasta antes de copiar o arquivo.');
    if (original.capabilities?.canCopy !== true) throw new DriveError(403, 'O Drive não permite copiar este arquivo.');
    const parent = original.parents?.[0];
    if (original.parents?.length !== 1 || !validId(parent)) throw new DriveError(409, 'O arquivo precisa estar em uma única pasta.');
    const copyName = name === undefined ? ('Cópia de ' + original.name).slice(0, 200).trimEnd() : requireName(name);
    if ((await matches(parent, copyName)).length) throw new DriveError(409, 'Já existe um arquivo com esse nome na pasta.');
    const copied = await read('/files/' + original.id + '/copy', { fields, supportsAllDrives: 'true' }, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: copyName, parents: [parent] }),
    });
    if (copied.id === original.id || !copied.parents?.includes(parent)) throw new DriveError(502, 'O Drive não confirmou a cópia.');
    return result(copied);
  }

  async function star({ fileId, starred }) {
    if (typeof starred !== 'boolean') throw new DriveError(400, 'Informe se o item é favorito.');
    const original = await file(id(fileId));
    if (original.trashed) throw new DriveError(409, 'Restaure o item antes de favoritar.');
    if (original.starred === starred) return result(original);
    const updated = await read('/files/' + original.id, { fields, supportsAllDrives: 'true' }, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ starred }),
    });
    return result(updated);
  }

  async function info(value) {
    const meta = await read('/files/' + id(value), {
      fields: fields + ',owners(displayName),lastModifyingUser(displayName),description', supportsAllDrives: 'true',
    });
    return { ...result(meta), owner: text(meta.owners?.[0]?.displayName), modifiedBy: text(meta.lastModifyingUser?.displayName),
      description: text(meta.description, 500), originLinks: descriptionSources(meta.description).slice(0, 100) };
  }

  // Image bytes for the grid, the viewer and the local recognition models. Never a link to a Google URL.
  async function preview(value, original = false) {
    const meta = await read('/files/' + id(value), { fields: fields + ',thumbnailLink', supportsAllDrives: 'true' });
    if (meta.trashed || !rasterTypes.has(meta.mimeType) || meta.capabilities?.canDownload !== true) {
      throw new DriveError(415, 'Prévia indisponível para este arquivo.');
    }
    const thumbnail = async () => {
      const url = thumbnailUrl(meta.thumbnailLink);
      if (!url) return null;
      try { return serveRaster(await driveRequest(url, token, {}, fetcher), thumbnailLimit); }
      catch (error) { if (error instanceof DriveError) return null; throw error; }
    };
    const full = async () => {
      if (!readableOriginal(meta)) return null;
      return serveRaster(await driveRequest(api + '/files/' + meta.id + '?alt=media&supportsAllDrives=true', token, {}, fetcher), imageLimit);
    };
    const found = original ? await full() ?? await thumbnail() : await thumbnail() ?? await full();
    if (found) return found;
    throw new DriveError(415, 'Prévia indisponível para esta imagem.');
  }

  return { children, organize, rename, move, trash, createFolder, copy, star, info, preview, authorize, reserveId, matches, sharedDrives: true,
    call: (url, options) => driveRequest(url, token, options, fetcher),
    media: idValue => driveRequest(api + '/files/' + id(idValue) + '?alt=media&supportsAllDrives=true', token, {}, fetcher),
  };
}
