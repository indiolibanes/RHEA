import { catalogWorks } from './catalog.mjs';
import { cloudFormatSize } from './contract.mjs';
import { el } from './view.mjs';

const typeLabel = { episode: 'Episódio', film: 'Filme', ova: 'OVA', special: 'Especial', file: 'Arquivo' };
const collectionLabel = { film: 'Filmes', ova: 'OVAs', special: 'Especiais', file: 'Outros arquivos' };
const actionLabel = { episode: 'Abrir episódio', film: 'Abrir filme', ova: 'Abrir OVA', special: 'Abrir especial', file: 'Abrir arquivo' };

function telegramLink(label, file, context) {
  return el('a', 'tc-btn tc-open-telegram', label, {
    href: file.link, target: '_blank', rel: 'noopener noreferrer', 'aria-label': label + ' · ' + context,
  });
}

function disclosure(key, label, expanded, children) {
  const details = el('details', 'tc-disclosure', undefined, { 'data-catalog-key': key });
  details.open = expanded.has(key);
  details.append(el('summary', 'tc-disclosure-title', label), children);
  return details;
}

function entryRow({ items, episode }, type, edition) {
  const first = items[0].file;
  const label = edition && type === 'film' ? edition : episode !== undefined ? typeLabel[type] + ' ' + episode :
    type === 'file' ? first.name : typeLabel[type];
  const row = el('li', 'tc-catalog-item');
  row.append(el('strong', undefined, label));

  const files = el('ul', 'tc-catalog-versions');
  for (const { locations } of items) {
    for (const location of locations) {
      const version = el('li', 'tc-catalog-version');
      const description = el('div', 'tc-file-text');
      description.append(el('span', 'tc-file-name', location.name),
        el('span', 'tc-meta', [location.fansub, location.part && 'Parte ' + location.part,
          cloudFormatSize(location.size)].filter(Boolean).join(' · ')));
      if (location.caption) description.append(el('span', 'tc-caption', location.caption));
      version.append(description, telegramLink(actionLabel[type] + ' no Telegram', location, location.name));
      files.append(version);
    }
  }
  row.append(files);
  return row;
}

function sectionLabel({ type, season, edition }) {
  if (type === 'episode') return season === undefined ? 'Temporada sem número' : 'Temporada ' + season;
  return edition || collectionLabel[type];
}

export function renderOrganizedWorks(list, items) {
  const expanded = new Set([...list.querySelectorAll('details[open]')].map(node => node.dataset.catalogKey));
  const { series, extra } = catalogWorks(items);
  const rows = series.map(work => {
    const row = el('li', 'tc-catalog-work');
    const sections = el('ul', 'tc-catalog-sections');
    for (const section of work.sections) {
      const content = el('li');
      const entries = el('ul', 'tc-catalog-episodes');
      entries.append(...section.entries.map(entry => entryRow(entry, section.type, section.edition)));
      content.append(disclosure(JSON.stringify([work.key, section.key]), sectionLabel(section), expanded, entries));
      sections.append(content);
    }
    row.append(disclosure(work.key, work.title, expanded, sections));
    const firstEpisode = work.sections.find(section => section.type === 'episode')?.entries[0]?.items[0].file;
    if (firstEpisode) row.append(telegramLink('Abrir série no Telegram', firstEpisode, work.title));
    else if (work.sections.length === 1 && work.sections[0].type === 'film') {
      row.append(telegramLink('Abrir filme no Telegram', work.sections[0].entries[0].items[0].file, work.title));
    }
    return row;
  });
  if (extra.length) {
    const row = el('li', 'tc-catalog-work');
    const files = el('ul', 'tc-catalog-episodes');
    files.append(...extra.map(item => entryRow({ items: [item] }, 'file')));
    row.append(disclosure(JSON.stringify('unclassified'), 'Arquivos sem série identificada', expanded, files));
    rows.push(row);
  }
  list.replaceChildren(...rows);
}
