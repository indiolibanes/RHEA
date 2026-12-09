// The owner's lessons, kept in this browser (IndexedDB, next to the Shaft index): one record per taught image.
// The Íris and the Drive catalog share it, so a correction made in one improves the other.
import { host } from '../host.mjs';
import { addLesson } from './learning-core.mjs';

function database() {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(host.storage + '-iris-learning', 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('lessons', { keyPath: 'id' });
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
}

async function transact(mode, action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('lessons', mode);
    const request = action(transaction.objectStore('lessons'));
    transaction.oncomplete = () => { db.close(); resolve(request?.result); };
    transaction.onabort = transaction.onerror = () => { db.close(); reject(transaction.error); };
  });
}

// Read once and kept until something is written.
let cached = null;
export const lessons = () => cached ??= transact('readonly', store => store.getAll()).catch(() => { cached = null; return []; });

export async function saveLesson(lesson) {
  const { saved, removed } = addLesson(await lessons(), lesson);
  cached = null;
  await transact('readwrite', store => { for (const id of removed) store.delete(id); store.put(saved); return null; });
  return saved;
}

export const forgetLesson = id => { cached = null; return transact('readwrite', store => store.delete(id)); };
export const forgetLessons = () => { cached = null; return transact('readwrite', store => store.clear()); };

export async function learningStatus() {
  const all = await lessons();
  return { total: all.length, corrected: all.filter(lesson => lesson.source === 'corrected').length,
    names: new Set(all.map(lesson => lesson.key)).size };
}
