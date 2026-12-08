// Keeps the visual model on this device, so it is chosen once. Nothing is uploaded.
import { host } from '../host.mjs';

function run(mode, action) {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(host.storage + '-iris', 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('model');
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const database = opening.result;
      const transaction = database.transaction('model', mode);
      const request = action(transaction.objectStore('model'));
      transaction.oncomplete = () => { database.close(); resolve(request.result); };
      transaction.onabort = () => { database.close(); reject(transaction.error); };
    };
  });
}

export const saveModel = files => run('readwrite', store => store.put(files, 'current'));
export const loadModel = () => run('readonly', store => store.get('current'));
export const forgetModel = () => run('readwrite', store => store.delete('current'));
