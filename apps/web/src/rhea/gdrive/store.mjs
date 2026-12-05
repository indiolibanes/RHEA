import { host } from '../host.mjs';

// Browser-side keeping of the recognition model and of Pixiv authorship already confirmed. Failure is never fatal: the page then
// simply asks again, so every call resolves to a fallback instead of throwing.
let opening;
function open() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(host.storage + '-gdrive', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('models');
      request.result.createObjectStore('authors');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return opening;
}

async function run(store, mode, action) {
  try {
    const db = await open();
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(store, mode);
      const result = action(transaction.objectStore(store));
      transaction.oncomplete = () => resolve(result?.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    opening = undefined;
    return undefined;
  }
}

export const getValue = (store, key) => run(store, 'readonly', objects => objects.get(key));
export const putValue = (store, key, value) => run(store, 'readwrite', objects => objects.put(value, key));
export const deleteValue = (store, key) => run(store, 'readwrite', objects => objects.delete(key));
export const allValues = async store => (await run(store, 'readonly', objects => objects.getAll())) ?? [];
