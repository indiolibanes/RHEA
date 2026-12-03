import { DriveError, driveRequest, folderType, publicFile, requireName, validId } from './drive-files.mjs';

const api = 'https://www.googleapis.com/drive/v3';
const fields = 'id,name,mimeType,size,modifiedTime,parents,version,trashed,driveId,appProperties,capabilities(canAddChildren,canMoveItemWithinDrive)';
const quote = value => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
const collectionName = /^.+ \([1-9][0-9]{0,19}\)$/u;
const image = /^image\/[a-z0-9.+-]+$/i;
const rootId = 'root';

function id(value, root = false) {
  if (!validId(value) && !(root && value === rootId)) throw new DriveError(400, 'Identificador do Drive inválido.');
  return value;
}

function result(file) {
  return { ...publicFile(file), version: typeof file.version === 'string' ? file.version : null };
}

export function mobileDrive(token, fetcher = fetch) {
  async function read(path, params = {}, body) {
    const query = new URLSearchParams(params);
    const response = await driveRequest(api + path + (query.size ? '?' + query : ''), token, body, fetcher);
    return response.json();
  }

  const file = value => read('/files/' + id(value, true), { fields, supportsAllDrives: 'true' });

  async function list(q, page = '', orderBy = 'name_natural') {
    if (typeof page !== 'string' || page.length > 2048) throw new DriveError(400, 'Página do Drive inválida.');
    const response = await read('/files', {
      spaces: 'drive', includeItemsFromAllDrives: 'true', supportsAllDrives: 'true', q: 'trashed = false and ' + q,
      fields: 'nextPageToken,incompleteSearch,files(' + fields + ')', pageSize: '100', orderBy,
      ...(page ? { pageToken: page } : {}),
    });
    if (response.incompleteSearch) throw new DriveError(503, 'O Google Drive retornou uma lista incompleta.');
    return { files: response.files ?? [], next: response.nextPageToken ?? '' };
  }

  async function children({ folder = rootId, page = '', search = '', view = '' } = {}) {
    if (typeof search !== 'string' || search.length > 150 || !['', 'shared', 'drives'].includes(view)) {
      throw new DriveError(400, 'Filtro do Drive inválido.');
    }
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
    if (term) q = 'name contains ' + quote(term);
    else if (view === 'shared') q = 'sharedWithMe = true';
    else {
      location = await file(folder);
      if (location.trashed || location.mimeType !== folderType) throw new DriveError(404, 'Pasta do Drive indisponível.');
      q = quote(id(location.id)) + ' in parents';
    }
    const listing = await list(q, page);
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
    if (original.trashed || original.mimeType === folderType ||
        original.mimeType === 'application/vnd.google-apps.shortcut' || !version ||
        original.version !== version || original.parents?.length !== 1 || original.parents[0] !== folder) {
      throw new DriveError(409, 'Atualize a pasta de origem antes de mover o arquivo.');
    }
    if (target.trashed || target.mimeType !== folderType || !target.capabilities?.canAddChildren ||
        !original.capabilities?.canMoveItemWithinDrive || (original.driveId ?? '') !== (target.driveId ?? '')) {
      throw new DriveError(403, 'O Drive não permite mover este arquivo para a pasta selecionada.');
    }
    if (target.id === folder) return result(original);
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

  return { children, organize, rename, move, authorize, reserveId, matches, sharedDrives: true,
    call: (url, options) => driveRequest(url, token, options, fetcher),
    media: idValue => driveRequest(api + '/files/' + id(idValue) + '?alt=media&supportsAllDrives=true', token, {}, fetcher),
  };
}
