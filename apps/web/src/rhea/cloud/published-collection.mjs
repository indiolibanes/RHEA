import { apiPath, host } from '../host.mjs';
import { el } from './view.mjs';

const contract = 'rhea-collection-v1';
const origins = { primary: 'Primary archive (A)', backup: 'Backup archive (B)', optional: 'Optional origin (C)' };
const category = { series: 'Series', movie: 'Movie', ova: 'OVA', special: 'Special', unclassified: 'Unclassified' };
const identity = { confirmed: 'Confirmed identity', provisional: 'Provisional identity', ambiguous: 'Ambiguous identity', unclassified: 'Unclassified identity' };
const messages = {
  changed: 'The published view or your access changed. Restart the search.',
  access_unavailable: 'Collection access is unavailable.',
  unavailable: 'Search is temporarily unavailable.',
  source_unavailable: 'The indexed source is unavailable.',
  unsupported: 'This host does not support the published collection.',
  not_indexed: 'No authorized source has been indexed yet.',
};
let disclosureId = 0;

function disclosure(label, parent) {
  const li = el('li');
  const button = el('button', 'published-disclosure', label);
  const panel = el('div');
  panel.dataset.panel = '';
  panel.id = 'published-panel-' + ++disclosureId;
  panel.hidden = true;
  const mark = el('span', 'published-mark', '', { 'aria-hidden': 'true' });
  button.append(mark);
  button.type = 'button';
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', panel.id);
  button.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    button.setAttribute('aria-expanded', String(!panel.hidden));
  });
  const list = el('ul');
  panel.append(list);
  li.append(button, panel);
  parent.append(li);
  return { li, button, list, children: new Map() };
}
function group(parent, key, label) {
  if (!parent.children.has(key)) parent.children.set(key, disclosure(label, parent.list));
  return parent.children.get(key);
}

function safeTelegram(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://t.me' && !url.username && !url.password && !url.search && !url.hash &&
      /^\/c\/\d+\/\d+(?:\/\d+)?$/.test(url.pathname) ? url.href : null;
  } catch { return null; }
}

function entry(root, item, synthetic) {
  const work = group(root, item.workKey, item.title);
  if (!work.description) {
    work.description = el('p', '', [item.alternateTitle, category[item.category], identity[item.identity]].filter(Boolean).join(' · '));
    work.button.after(work.description);
  }
  let parent = work;
  if (item.category === 'series') {
    const season = group(work, 'season:' + item.season, item.season != null ? 'Season ' + item.season : 'Unknown season');
    const caption = [item.episode ? 'Episode ' + item.episode : 'Unknown episode', item.episodeTitle].filter(Boolean).join(' · ');
    parent = group(season, item.slotKey ?? item.key, caption);
  } else if (item.edition) {
    parent = group(work, 'edition:' + item.edition, item.edition);
  }
  const release = group(parent, item.releaseKey ?? item.key, item.release ?? 'Release details unknown');
  const li = el('li');
  li.append(el('p', '', [item.filename, item.sizeBytes && Intl.NumberFormat('en', { notation: 'compact' }).format(item.sizeBytes) + ' bytes',
    origins[item.origin], item.identity !== 'confirmed' && identity[item.identity], 'Last observed', item.recent && 'Recently indexed', item.historyPending && 'Reconciliation pending'].filter(Boolean).join(' · ')));
  const url = !synthetic && safeTelegram(item.telegram);
  if (url) {
    const link = el('a', '', 'Open in Telegram');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    li.append(link);
  } else if (synthetic) {
    li.append(el('p', '', 'Synthetic occurrence · Telegram opening disabled'));
  }
  release.list.append(li);
}

export async function mountPublishedCollection(container, legacy) {
  if (host.publishedCollectionRoute !== true) return legacy();
  const form = container.querySelector('[data-catalog-form]');
  const status = container.querySelector('[data-catalog-status]');
  const freshness = container.querySelector('[data-catalog-freshness]');
  const sourceDetails = container.querySelector('[data-catalog-source-details]');
  const sourceList = container.querySelector('[data-catalog-sources]');
  const more = container.querySelector('[data-catalog-more]');
  const restart = container.querySelector('[data-catalog-restart]');
  const letters = container.querySelector('[data-catalog-letters]');
  const results = { list: container.querySelector('[data-catalog-results]'), children: new Map() };
  let controller, serial = 0, next, count = 0, synthetic = false, letter = '';
  const reset = () => { results.list.replaceChildren(); results.children.clear(); count = 0; next = null; };
  function clearPrivateView() {
    reset();
    freshness.textContent = '';
    sourceList.replaceChildren();
    sourceDetails.hidden = true;
    for (const option of form.elements.namedItem('origin').options) {
      if (option.value) option.hidden = option.disabled = true;
    }
    document.dispatchEvent(new CustomEvent('rhea:published-collection-status', { detail: { sources: [], operations: [] } }));
  }
  const fromURL = () => {
    const params = new URL(location.href).searchParams;
    for (const key of ['q', 'category', 'origin']) form.elements.namedItem(key).value = params.get('collection-' + key) ?? '';
    letter = /^[A-Z#]$/.test(params.get('collection-letter') ?? '') ? params.get('collection-letter') : '';
    for (const button of letters.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.letter === letter));
  };

  async function load(append = false, initial = false) {
    controller?.abort();
    controller = new AbortController();
    const id = ++serial;
    if (!append) reset();
    more.disabled = true;
    restart.hidden = true;
    status.textContent = 'Searching the authorized collection…';
    const params = new URLSearchParams(new FormData(form));
    for (const [key, value] of [...params]) if (!value) params.delete(key);
    if (letter) params.set('letter', letter);
    if (append && next) params.set('cursor', next);
    if (!append && !initial) {
      const url = new URL(location.href);
      for (const key of ['q', 'category', 'origin', 'letter']) {
        if (key !== 'q' && params.has(key)) url.searchParams.set('collection-' + key, params.get(key));
        else url.searchParams.delete('collection-' + key);
      }
      history.replaceState(null, '', url);
    }
    try {
      const response = await fetch(apiPath('published-collection') + '?' + params, {
        credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal,
      });
      if (id !== serial) return;
      const body = await response.json().catch(() => ({}));
      if (id !== serial) return;
      if (initial && response.status === 404 && body.contract === contract && body.state === 'unsupported') return legacy();
      container.hidden = false;
      document.body.classList.add('published-cloud-active');
      const heading = document.querySelector('[data-cloud-label]');
      if (heading) {
        if (heading.lastChild?.nodeType === Node.TEXT_NODE) heading.lastChild.textContent = 'Cloud';
        const hero = heading.closest('header');
        hero.setAttribute('lang', 'en');
        hero.querySelector('[data-cloud-overline]').textContent = 'Anime archive';
        hero.querySelector('[data-cloud-intro]').textContent = 'Explore works, episodes and releases from your authorized collection.';
      }
      if (body.contract !== contract || !response.ok) {
        clearPrivateView();
        const denied = response.status === 401 || response.status === 403;
        status.textContent = denied ? messages.access_unavailable : messages[body.state] ?? messages.unavailable;
        restart.hidden = denied || body.state === 'access_unavailable';
        if (append && body.state === 'changed') restart.focus();
        return;
      }
      synthetic = body.synthetic === true;
      const sources = body.sources ?? [];
      for (const option of form.elements.namedItem('origin').options) {
        if (option.value) option.hidden = option.disabled = !sources.some(source => source.origin === option.value);
      }
      const lastSync = Math.max(0, ...sources.map(source => source.lastSyncAt ?? 0));
      freshness.textContent = [synthetic && 'Synthetic demonstration', lastSync &&
        'Latest incremental sync ' + new Date(lastSync).toLocaleDateString('en')].filter(Boolean).join(' · ');
      sourceDetails.hidden = !sources.length;
      sourceList.replaceChildren(...sources.map(source => el('li', '', [
        origins[source.origin], source.lastFullAt && 'Latest scope traversal ' + new Date(source.lastFullAt).toLocaleDateString('en'),
        source.lastSyncAt && 'Last incremental sync ' + new Date(source.lastSyncAt).toLocaleDateString('en'),
        source.lastReconciledAt && 'Last reconciliation ' + new Date(source.lastReconciledAt).toLocaleDateString('en'),
        source.layerLimit && 'Incremental layer limit reached', source.needsFull && 'Incomplete incremental chain · full reconciliation needed', source.historyPending && 'History reconciliation pending',
        source.paused && 'Index paused', source.sourceUnavailable && 'Source unavailable',
      ].filter(Boolean).join(' · '))));
      if (!append) document.dispatchEvent(new CustomEvent('rhea:published-collection-status',
        { detail: { sources, operations: body.operations ?? [], synthetic } }));
      for (const item of body.items) entry(results, item, synthetic);
      count += body.items.length;
      next = body.next;
      status.textContent = messages[body.state] ?? (!count
        ? next ? 'No match in this part of the collection. Load more to continue searching.' : body.partial ? 'No matches in the indexed portion. Coverage is partial.' : 'No results for these filters.'
        : count + ' authorized occurrences loaded.' + (body.partial ? ' Results are partial.' : ''));
    } catch (error) {
      if (id !== serial || error.name === 'AbortError') return;
      container.hidden = false;
      clearPrivateView();
      status.textContent = messages.unavailable;
      restart.hidden = false;
    } finally {
      if (id === serial) { more.hidden = !next; more.disabled = !next; }
    }
  }

  fromURL();
  const locationURL = new URL(location.href);
  if (locationURL.searchParams.has('collection-q')) {
    locationURL.searchParams.delete('collection-q');
    history.replaceState(null, '', locationURL);
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  letters.addEventListener('click', event => {
    const button = event.target.closest('button[data-letter]');
    if (!button) return;
    letter = button.dataset.letter;
    for (const item of letters.querySelectorAll('button')) item.setAttribute('aria-pressed', String(item === button));
    void load();
  });
  more.addEventListener('click', () => { if (next) void load(true); });
  restart.addEventListener('click', () => { form.elements.q.focus(); void load(); });
  container.querySelector('[data-catalog-operations]').addEventListener('click', () =>
    document.querySelector('[data-operations-center] [data-open]')?.click());
  window.addEventListener('pagehide', () => {
    serial++;
    controller?.abort();
    clearPrivateView();
    more.hidden = true;
    status.textContent = '';
  });
  window.addEventListener('pageshow', event => { if (event.persisted && !container.hidden) void load(); });
  await load(false, true);
}
