import { host } from '../host.mjs';

let opening;

function database() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(host.storage + '-iris-downloads', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('images');
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); opening = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
  return opening;
}

export function mergeHistory(previous = {}, changes = {}) {
  return {
    favoritedAt: previous.favoritedAt && changes.favoritedAt ? Math.min(previous.favoritedAt, changes.favoritedAt)
      : previous.favoritedAt ?? changes.favoritedAt ?? null,
    sourceAt: Math.max(previous.sourceAt || 0, changes.sourceAt || 0) || null,
    downloadAt: Math.max(previous.downloadAt || 0, changes.downloadAt || 0) || null,
  };
}

async function history(keys, changes) {
  if (!keys.length) return new Map();
  const db = await database();
  return new Promise((resolve, reject) => {
    const result = new Map();
    const transaction = db.transaction('images', changes ? 'readwrite' : 'readonly');
    const images = transaction.objectStore('images');
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(transaction.error);
    for (const key of keys) {
      const request = images.get(key);
      request.onsuccess = () => {
        const previous = request.result ?? {};
        if (!changes) {
          result.set(key, previous);
          return;
        }
        const updated = mergeHistory(previous, changes);
        images.put(updated, key);
        result.set(key, updated);
      };
    }
  });
}

export const readHistory = keys => history(keys);
export const recordHistory = (keys, changes) => history(keys, changes);
