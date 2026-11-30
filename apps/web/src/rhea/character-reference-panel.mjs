import { json } from './tools.mjs';

export function mountCharacterReferences(byId, useReference) {
  const details = byId('online');
  const form = byId('online-search');
  const input = byId('online-query');
  const status = byId('online-status');
  const results = byId('online-results');
  let pending;

  form.addEventListener('submit', async event => {
    event.preventDefault();
    pending?.abort();
    const task = new AbortController();
    pending = task;
    results.replaceChildren();
    status.textContent = 'Consultando fontes públicas…';
    try {
      const found = await json('image-catalog-characters?' + new URLSearchParams({ q: input.value }), { signal: task.signal });
      if (pending !== task) return;
      for (const candidate of found.matches) {
        const row = document.createElement('li');
        const link = document.createElement('a');
        link.href = candidate.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = candidate.title;
        const source = candidate.provider === 'anilist' ? 'AniList' : 'Wikipédia';
        const info = document.createElement('p');
        info.className = 'meta';
        info.textContent = [source, candidate.context, ...candidate.aliases].filter(Boolean).join(' · ');
        row.append(link, info);
        if (candidate.reference) {
          const choose = document.createElement('button');
          choose.type = 'button';
          choose.className = 'editorial-action';
          choose.textContent = 'Usar como referência';
          choose.addEventListener('click', () => useReference(candidate));
          row.append(choose);
        }
        results.append(row);
      }
      status.textContent = (found.matches.length ? found.matches.length + ' resultados.' : 'Nenhum resultado encontrado.') +
        (found.partial ? ' Uma fonte está indisponível.' : '');
    } catch (error) {
      if (pending === task) status.textContent = error.message;
    }
  });

  return names => {
    details.open = true;
    input.value = names;
    input.focus();
  };
}
