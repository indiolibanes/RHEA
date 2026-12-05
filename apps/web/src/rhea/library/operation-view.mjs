// Presentation of an operation in progress: the four live stages of a letter, the copy figures, the publication
// numbers as Telegram links and the filter of the works list. The panels keep their own logic and hand the facts
// here; nothing in this module reads Telegram or authorizes a write.

const number = new Intl.NumberFormat('pt-BR');
const quietBackup = ['checking', 'found', 'missing', 'closed', 'rate_limited'];
const messageNumber = /#(\d+)/g;

// state: idle (not started) · busy · waiting (Telegram pause) · ready (needs the operator) · done · error
export function operationStages({ read, destinations, sheets, write }) {
  const count = number.format(read.count) + (read.count === 1 ? ' publicação' : ' publicações');
  const reading = read.failed ? ['error', 'Leitura interrompida'] : read.waiting ? ['waiting', 'Em pausa · ' + count] :
    read.complete ? ['done', count] : ['busy', count];

  const { target, backup, localError, backupPrepared, createOnly } = destinations;
  const places = localError === 'rate_limited' || backup === 'rate_limited' ? ['waiting', 'Em pausa'] :
    localError || !quietBackup.includes(backup) || (backupPrepared && ['missing', 'closed'].includes(backup)) ?
      ['error', 'A conferir'] :
      target && (backup === 'found' || createOnly) ? ['done', 'Conferidos'] : ['busy', 'Conferindo'];

  const cards = !sheets ? ['idle', 'Após a leitura'] : sheets.preserved ? ['done', 'Preservadas'] :
    !sheets.done ? ['busy', sheets.total ? sheets.index + ' de ' + sheets.total : 'Consultando'] :
      sheets.failed || !sheets.found ? ['error', 'A conferir'] : ['done', sheets.found + ' de ' + sheets.works + ' obras'];

  const writing = {
    ready: write.blocked ? ['error', 'Bloqueada'] : ['ready', 'Aguarda você'],
    checking: ['busy', write.hasBackup === false ? 'Conferindo destino' : 'Conferindo destinos'],
    waiting: ['waiting', 'Em pausa'], writing: ['busy', 'Copiando'], activity: ['busy', 'Ver o painel'],
    done: ['done', 'Concluída'], occupied: ['error', 'Destino ocupado'], error: ['error', 'Conferência interrompida'],
  }[write.state] ?? ['idle', 'Ainda fechada'];

  return [['read', reading], ['destinations', places], ['sheets', cards], ['write', writing]]
    .map(([key, [state, detail]]) => ({ key, state, detail }));
}

export function operationHeadline(stages) {
  const by = Object.fromEntries(stages.map(stage => [stage.key, stage.state]));
  if (by.write === 'done') return { state: 'done', text: 'Escrita concluída' };
  if (stages.some(stage => stage.state === 'error')) return { state: 'error', text: 'Há um item para conferir' };
  if (by.write === 'busy') return { state: 'busy', text: 'Escrita em andamento' };
  if (stages.some(stage => stage.state === 'waiting')) return { state: 'waiting', text: 'Em pausa pelo Telegram' };
  if (by.write === 'ready') return { state: 'ready', text: 'Pronta para autorizar' };
  return { state: 'busy', text: 'Preparando a operação' };
}

const setText = (element, text) => { if (element.textContent !== text) element.textContent = text; };
const setState = (element, state) => { if (element.dataset.state !== state) element.dataset.state = state; };

export function renderOperation(get, facts) {
  const stages = operationStages(facts);
  for (const { key, state, detail } of stages) {
    const item = get('stage-' + key);
    setState(item, state);
    setText(item.querySelector('small'), detail);
  }
  const headline = operationHeadline(stages);
  setState(get('rebuild'), headline.state);
  setText(get('op-state'), headline.text);
  const [read, places] = stages;
  setState(get('origins'), read.state);
  setState(get('route-target'), facts.destinations.target ? 'done' : facts.destinations.localError ? places.state : 'busy');
  setState(get('backup'), facts.destinations.backup === 'found' ? 'done' :
    facts.destinations.backup === 'checking' ? 'busy' : places.state === 'done' ? 'idle' : places.state);
}

// Figures such as "36 blocos de obras": the number is set large, the sentence stays whole for assistive technology.
export function renderFigures(list, items) {
  if (list.children.length === items.length && items.every((item, index) => list.children[index].textContent === item)) return;
  list.replaceChildren(...items.map(text => {
    const item = document.createElement('li');
    const [, figure, words] = /^([\d.]+)\s+(.*)$/.exec(text) ?? [, '', text];
    const strong = Object.assign(document.createElement('b'), { textContent: figure });
    const label = Object.assign(document.createElement('span'), { textContent: words });
    item.append(strong, figure ? ' ' : '', label);
    return item;
  }));
}

// Splits "#18368, #18369 — motivo" into plain text and publication numbers.
export function publicationParts(text) {
  const parts = [];
  let last = 0;
  for (const match of text.matchAll(messageNumber)) {
    if (match.index > last) parts.push({ text: text.slice(last, match.index) });
    parts.push({ text: match[0], id: Number(match[1]) });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

// Every publication number opens that message in Telegram, so the operator can check it where it is.
export function linkPublications(element, text, linkFor) {
  element.replaceChildren(...publicationParts(text).map(part => {
    const url = part.id && linkFor(part.id);
    if (!url) return document.createTextNode(part.text);
    return Object.assign(document.createElement('a'), { className: 'op-post', textContent: part.text, href: url,
      target: '_blank', rel: 'noopener noreferrer' });
  }));
}

const plain = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('pt-BR');

export function matchesWork(row, filter, query) {
  return (filter === 'all' || (filter === 'ok' ? row.ficha === 'ok' : row.ficha !== 'ok')) &&
    plain(row.text).includes(plain(query.trim()));
}

export function filterWorks(get) {
  const bar = get('work-filters');
  const filter = bar.hidden ? 'all' : bar.querySelector('[aria-pressed="true"]').dataset.filter;
  const query = get('work-query').value;
  const rows = [...get('rebuild-work-list').children];
  const data = rows.map(row => ({ ficha: row.dataset.ficha, text: row.querySelector('strong')?.textContent ?? '' }));
  let shown = 0;
  rows.forEach((row, index) => {
    row.hidden = !matchesWork(data[index], filter, query);
    if (!row.hidden) shown++;
  });
  const found = data.filter(row => row.ficha === 'ok').length;
  for (const button of bar.querySelectorAll('[data-filter]')) {
    const total = { all: rows.length, ok: found, open: rows.length - found }[button.dataset.filter];
    setText(button.querySelector('b'), String(total));
  }
  get('work-empty').hidden = shown > 0 || !rows.length;
}

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function watchOperation(root, get) {
  get('op-stages').addEventListener('click', event => {
    const button = event.target.closest('[data-op-go]');
    if (!button) return;
    const section = [button.dataset.opGo, button.dataset.opElse].filter(Boolean).map(get).find(item => item && !item.hidden);
    if (!section) return;
    section.scrollIntoView({ block: 'center', behavior: still() ? 'auto' : 'smooth' });
    if (!section.hasAttribute('tabindex')) section.setAttribute('tabindex', '-1');
    section.focus({ preventScroll: true });
    if (!still()) section.animate?.([{ boxShadow: '0 0 0 0 var(--tg-blue)' }, { boxShadow: '0 0 0 .3rem var(--tg-blue)' },
      { boxShadow: '0 0 0 .6rem transparent' }], { duration: 900, easing: 'cubic-bezier(.2, 0, 0, 1)' });
  });
  get('work-filters').addEventListener('click', event => {
    const chosen = event.target.closest('[data-filter]');
    if (!chosen) return;
    for (const button of get('work-filters').querySelectorAll('[data-filter]')) {
      button.setAttribute('aria-pressed', String(button === chosen));
    }
    filterWorks(get);
  });
  get('work-query').addEventListener('input', () => filterWorks(get));
  // A ripple from the touched point (Material state layer). Decoration only.
  root.addEventListener('pointerdown', event => {
    const button = event.target.closest?.('.editorial-action, .op-stages button, .op-filters button');
    if (!button || button.disabled || still()) return;
    const box = button.getBoundingClientRect();
    const ripple = Object.assign(document.createElement('span'), { className: 'op-ripple' });
    ripple.setAttribute('aria-hidden', 'true');
    ripple.style.left = event.clientX - box.left + 'px';
    ripple.style.top = event.clientY - box.top + 'px';
    button.append(ripple);
    setTimeout(() => ripple.remove(), 650);
  });
}
