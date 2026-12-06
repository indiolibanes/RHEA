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

const seriesSlot = file => file.title && Number.isInteger(file.episode) ?
  JSON.stringify([titleKey(file.title, { foldDiacritics: false }), file.entryType ?? 'episode', file.edition,
    file.season, file.episode, file.part]) : undefined;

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

const workTitleKey = title => titleKey(title, { foldDiacritics: false });
const sectionOrder = { episode: 0, film: 1, ova: 2, special: 3, file: 4 };

export function catalogWorks(items) {
  const works = new Map();
  const extra = [];
  for (const item of items) {
    const { file } = item;
    if (!file.title) { extra.push(item); continue; }
    const workKey = workTitleKey(file.title);
    if (!works.has(workKey)) works.set(workKey, { key: workKey, title: file.title, sections: new Map() });
    const work = works.get(workKey);
    const type = file.entryType ?? (file.episode !== undefined ? 'episode' : 'file');
    const sectionKey = JSON.stringify([type, file.season, file.edition]);
    if (!work.sections.has(sectionKey)) {
      work.sections.set(sectionKey, { key: sectionKey, type, season: file.season, edition: file.edition, entries: new Map() });
    }
    const section = work.sections.get(sectionKey);
    const entryKey = file.episode ?? (type === 'film' ? 'film' : file.id + ':file');
    if (!section.entries.has(entryKey)) section.entries.set(entryKey, { episode: file.episode, items: [] });
    section.entries.get(entryKey).items.push(item);
  }
  const series = [];
  for (const work of works.values()) {
    const sections = [...work.sections.values()].sort((a, b) => sectionOrder[a.type] - sectionOrder[b.type] ||
      (a.season ?? Infinity) - (b.season ?? Infinity) || (a.edition ?? '').localeCompare(b.edition ?? '', 'pt-BR', { numeric: true }));
    for (const section of sections) {
      section.entries = [...section.entries.values()].sort((a, b) => (a.episode ?? Infinity) - (b.episode ?? Infinity));
      for (const entry of section.entries) entry.items.sort((a, b) =>
        (a.file.part ?? 0) - (b.file.part ?? 0) ||
        a.file.name.localeCompare(b.file.name, 'pt-BR', { numeric: true }));
    }
    series.push({ ...work, sections });
  }
  return { series, extra };
}

// Missing copies require a declared mapping and complete inventories for both topics.
// A file absent from a search result is never proof of a lost copy.
export function compareCatalogCopies(origin, destination, { sameEdition = false } = {}) {
  if (!sameEdition || !origin?.complete || !destination?.complete) return { state: 'inconclusive', missing: [] };
  const media = new Set(destination.files.map(file => JSON.stringify([file.media, file.size, file.mime])));
  return { state: 'compared', missing: origin.files.filter(file => !media.has(JSON.stringify([file.media, file.size, file.mime]))) };
}
