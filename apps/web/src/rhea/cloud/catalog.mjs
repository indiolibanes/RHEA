import { titleKey, titleSortKey } from '../library/catalog.mjs';

export const sourceLabels = Object.freeze({ archive: 'Acervo', backup: 'Espelho e backup', hosting: 'Hospedagem' });
export const roleLabels = Object.freeze({ original: 'Originais', requests: 'Requests', organized: 'Organizados', backup: 'Espelho e backup', hosting: 'Hospedagem' });

// Display aliases only: never use these labels to resolve a Telegram topic or its role.
export function catalogTopicLabel(title) {
  const label = title.trim();
  if (/^numbers\s+0-9(?:\s+\[new\])?$/i.test(label)) return '#';
  const match = /^(?:letter|letra)\s+([a-zβ])(?:\s+\[new\])?$/iu.exec(label);
  if (!match) return title;
  return match[1].toLowerCase() === 'β' ? 'β' : match[1].toUpperCase();
}

const rolePriority = Object.freeze({ organized: 0, original: 1, backup: 2, hosting: 3, requests: 4 });
const locationPriority = file => rolePriority[file.role] ?? 5;

export function catalogQueries(value) {
  const query = value.trim();
  const tagged = query.replace(/\b(?:temporada|season)\s+([0-9]{1,3})\b/gi,
    (_, season) => 'S' + String(Number(season)).padStart(2, '0'));
  return [...new Set([query, tagged])];
}

export function catalogLetter(title) {
  const initial = titleSortKey(title)?.[0]?.toUpperCase();
  return /^[A-Z]$/.test(initial ?? '') ? initial : '#';
}

const seriesSlot = file => file.title && Number.isInteger(file.season) && Number.isInteger(file.episode) && file.episode > 0 ?
  JSON.stringify([titleKey(file.title, { foldDiacritics: false }), file.season, file.episode]) : undefined;

export function catalogMedia(files) {
  const byMedia = new Map();
  const slots = new Map();
  for (const file of files) {
    const identity = JSON.stringify([file.media, file.size, file.mime]);
    if (!byMedia.has(identity)) byMedia.set(identity, { file, locations: [], variant: false });
    const entry = byMedia.get(identity);
    if (!entry.locations.some(item => item.source === file.source && item.id === file.id)) entry.locations.push(file);
    const slot = seriesSlot(file);
    if (slot) {
      if (!slots.has(slot)) slots.set(slot, new Set());
      slots.get(slot).add(entry);
    }
  }
  for (const values of slots.values()) if (values.size > 1) for (const item of values) item.variant = true;
  for (const entry of byMedia.values()) {
    // Prefer the organized archive when the same media is present in several sources.
    // Keep every verified location, and never merge distinct media versions.
    entry.locations.sort((a, b) => locationPriority(a) - locationPriority(b));
    entry.file = entry.locations[0];
  }
  return [...byMedia.values()].sort((a, b) => (a.file.title || a.file.name).localeCompare(b.file.title || b.file.name,
    'pt-BR', { numeric: true, sensitivity: 'base' }));
}

// Missing copies require a declared mapping and complete inventories for both topics.
// A file absent from a search result is never proof of a lost copy.
export function compareCatalogCopies(origin, destination, { sameEdition = false } = {}) {
  if (!sameEdition || !origin?.complete || !destination?.complete) return { state: 'inconclusive', missing: [] };
  const media = new Set(destination.files.map(file => JSON.stringify([file.media, file.size, file.mime])));
  return { state: 'compared', missing: origin.files.filter(file => !media.has(JSON.stringify([file.media, file.size, file.mime]))) };
}
