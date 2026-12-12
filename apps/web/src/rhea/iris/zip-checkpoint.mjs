import { host } from '../host.mjs';

const storage = host.storage + '-iris-zip';
let opening;

function database() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(storage, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('job');
      request.result.createObjectStore('entries');
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); opening = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch(error => { opening = null; throw error; });
  return opening;
}

async function transaction(write, action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['job', 'entries'], write ? 'readwrite' : 'readonly', write ? { durability: 'strict' } : {});
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure ?? tx.error);
    let result;
    let failure;
    const jobs = tx.objectStore('job');
    const entries = tx.objectStore('entries');
    const state = jobs.get('state');
    state.onsuccess = () => {
      try {
        action(state.result, jobs, entries, value => { result = value; });
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
  });
}

export const readZipJob = () => transaction(false, (job, _jobs, _entries, result) => result(job));

export function startZipJob(job) {
  return transaction(true, (current, jobs, entries) => {
    if (current && !current.done) throw new Error('Retome ou descarte o ZIP guardado antes de começar outro.');
    entries.clear();
    const { next, ...plan } = job;
    jobs.put(plan, 'plan');
    jobs.put({ id: job.id, next, total: job.indices.length }, 'state');
  });
}

export function discardZipJob(id) {
  return transaction(true, (job, jobs, entries) => {
    if (job?.id !== id) return;
    jobs.clear();
    entries.clear();
  });
}

export function loadZipJob(id, includeEntries = false) {
  return transaction(false, (state, jobs, entries, result) => {
    if (state?.id !== id) throw new Error('O ZIP guardado mudou em outra aba.');
    const plan = jobs.get('plan');
    if (includeEntries) {
      const all = entries.getAll();
      all.onsuccess = () => result({ job: { ...plan.result, ...state }, entries: all.result });
    } else {
      plan.onsuccess = () => result({ job: { ...plan.result, ...state } });
    }
  });
}

export function saveZipStep(job, next, entry, changes = {}) {
  return transaction(true, (current, jobs, entries, result) => {
    if (current?.id !== job.id || current.next !== job.next || current.done) {
      throw new Error('O ZIP guardado mudou em outra aba.');
    }
    if (entry) entries.put(entry, job.next);
    const updated = { ...current, ...changes, next };
    jobs.put(updated, 'state');
    result({ ...job, ...updated });
  });
}

export function withZipLock(task) {
  if (!navigator.locks?.request) return task();
  return navigator.locks.request(storage, { ifAvailable: true }, lock => {
    if (!lock) throw new Error('A Íris está preparando um ZIP em outra aba.');
    return task();
  });
}
