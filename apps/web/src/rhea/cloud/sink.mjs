// Where a download is written. Chromium desktop can stream straight to a file the person picks; every other browser
// assembles the file in memory (up to a limit) and hands it over as a normal download.
export const memoryLimit = 1024 ** 3;

export const canStream = (scope = globalThis) => typeof scope.showSaveFilePicker === 'function';
export const canPickFolder = (scope = globalThis) => typeof scope.showDirectoryPicker === 'function';

export function memorySink(file, { doc = globalThis.document, urls = globalThis.URL, later = setTimeout } = {}) {
  if (file.size > memoryLimit) {
    throw new Error('Este navegador guarda o arquivo na memória e o limite é 1 GB. Use o Chrome ou o Edge no computador para arquivos maiores.');
  }
  const chunks = [];
  return {
    kind: 'memory',
    write(bytes) { chunks.push(bytes); },
    close() {
      const url = urls.createObjectURL(new Blob(chunks, { type: file.mime || 'application/octet-stream' }));
      const link = doc.createElement('a');
      link.href = url;
      link.download = file.name;
      link.hidden = true;
      doc.body.append(link);
      link.click();
      link.remove();
      later(() => urls.revokeObjectURL(url), 60_000);
      chunks.length = 0;
    },
    abort() { chunks.length = 0; },
  };
}

function streamSink(writable) {
  return {
    kind: 'stream',
    write: (bytes, offset) => writable.write({ type: 'write', position: offset, data: bytes }),
    close: () => writable.close(),
    abort: () => writable.abort().catch(() => {}),
  };
}

// Call from the click handler itself: the picker needs the user gesture. Returns null if the person cancelled.
export async function pickSink(file, scope = globalThis) {
  if (!canStream(scope)) return memorySink(file);
  try {
    const handle = await scope.showSaveFilePicker({ suggestedName: file.name });
    return streamSink(await handle.createWritable());
  } catch (error) {
    if (error?.name === 'AbortError') return null;
    throw error;
  }
}

export async function pickFolder(scope = globalThis) {
  if (!canPickFolder(scope)) return null;
  try {
    return await scope.showDirectoryPicker({ mode: 'readwrite' });
  } catch (error) {
    if (error?.name === 'AbortError') return null;
    throw error;
  }
}

// A free name inside the chosen folder: "foto.jpg", "foto (2).jpg", ...
export async function folderSink(directory, file) {
  const dot = file.name.lastIndexOf('.');
  const [stem, extension] = dot > 0 ? [file.name.slice(0, dot), file.name.slice(dot)] : [file.name, ''];
  for (let index = 1; index < 1000; index++) {
    const name = index === 1 ? file.name : stem + ' (' + index + ')' + extension;
    try {
      await directory.getFileHandle(name);
    } catch (error) {
      if (error?.name !== 'NotFoundError') throw error;
      const handle = await directory.getFileHandle(name, { create: true });
      return streamSink(await handle.createWritable());
    }
  }
  throw new Error('Não foi possível escolher um nome livre para ' + file.name + '.');
}
