import { json, request } from './tools.mjs';

export async function publicReferenceImage({ provider, id, community }, signal) {
  const params = new URLSearchParams({ provider, id, ...(community && { community }) });
  const response = await request('image-catalog-reference?' + params, { signal, headers: { Accept: 'image/*' } });
  return response.blob();
}

async function rankReferences(path, matches, signal) {
  const choices = matches.filter(item => item.reference).slice(0, 6);
  if (!choices.length) return matches;
  const { visualEmbedder } = await import('./image-catalog-embedding.mjs');
  const embed = await visualEmbedder();
  const response = await request(path, { signal, headers: { Accept: 'image/*' } });
  const source = await embed(await response.blob());
  const scores = new Map();
  for (const candidate of choices) {
    if (signal.aborted) return matches;
    try {
      const vector = await embed(await publicReferenceImage(candidate, signal));
      scores.set(candidate, source.reduce((sum, value, index) => sum + value * vector[index], 0));
    } catch { /* Keep the source as a textual candidate if its image is unavailable. */ }
  }
  return [...matches].sort((a, b) => (scores.get(b) ?? -2) - (scores.get(a) ?? -2))
    .map(candidate => scores.has(candidate) ? { ...candidate, compared: true } : candidate);
}

export function mountCharacterReferences(byId, useReference) {
  const details = byId('online');
  const form = byId('online-search');
  const input = byId('online-query');
  const status = byId('online-status');
  const results = byId('online-results');
  let pending;

  async function lookup(query, path) {
    pending?.abort();
    const task = new AbortController();
    pending = task;
    results.replaceChildren();
    status.textContent = 'Consultando fontes públicas…';
    try {
      const params = new URLSearchParams({ q: query, ...(path && { mode: 'traits' }) });
      const found = await json('image-catalog-characters?' + params, { signal: task.signal });
      if (pending !== task) return;
      let matches = found.matches;
      if (path && matches.some(item => item.reference)) {
        status.textContent = 'Comparando imagens públicas com a ilustração no navegador…';
        try { matches = await rankReferences(path, matches, task.signal); }
        catch { /* Source links are still useful when the browser cannot compare the images. */ }
        if (pending !== task) return;
      }
      for (const candidate of matches) {
        const row = document.createElement('li');
        const link = document.createElement('a');
        link.href = candidate.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = candidate.title;
        const source = candidate.provider === 'mal' ? 'MyAnimeList' : 'Fandom';
        const info = document.createElement('p');
        info.className = 'meta';
        info.textContent = [source, candidate.context, ...candidate.aliases,
          candidate.evidence?.length ? 'Traços no trecho da fonte: ' + candidate.evidence.join(', ') : '',
          candidate.compared ? 'Comparada visualmente' : ''].filter(Boolean).join(' · ');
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
      if (found.imdbUrl) {
        const row = document.createElement('li');
        const link = document.createElement('a');
        link.href = found.imdbUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Conferir no IMDb';
        row.append(link);
        results.append(row);
      }
      status.textContent = (matches.length ? matches.length + ' candidatos.' : 'Nenhum candidato encontrado.') +
        (path ? ' Traços consultados: ' + query.split('|').map(value => value.trim()).join(', ') + '.' : '') +
        (found.partial ? ' Algumas consultas falharam.' : '');
    } catch (error) {
      if (pending === task) status.textContent = error.message;
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    void lookup(input.value);
  });
  return {
    fill(names) {
      details.open = true;
      input.value = names;
      input.focus();
    },
    findByTraits(traits, imagePath) {
      details.open = true;
      status.scrollIntoView({ block: 'nearest' });
      void lookup(traits.join(' | '), imagePath);
    },
    reset() {
      pending?.abort();
      pending = undefined;
      results.replaceChildren();
      status.textContent = '';
    },
  };
}
