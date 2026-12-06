import { operationsRequest } from './client.mjs';
import { recoverableStates } from './contract.mjs';

const root = document.querySelector('[data-operations-center]');
const label = value => value.replaceAll('_', ' ').replace(/^./, letter => letter.toUpperCase());
const storageLabels = {
  migration_not_authorized: 'earlier format, read-only until its upgrade is authorized',
  migration_pending: 'upgrade pending, read-only',
  migration_blocked: 'upgrade needs review, read-only',
  integrity_failed: 'integrity check failed, read-only',
  read_only: 'exported for rollback, read-only',
};
if (root) {
  const dialog = root.querySelector('dialog');
  const button = root.querySelector('[data-open]');
  const summary = root.querySelector('[data-summary]');
  const list = root.querySelector('[data-list]');
  const more = root.querySelector('[data-more]');
  const collection = root.querySelector('[data-published-operations]');
  document.addEventListener('rhea:published-collection-status', event => {
    if (!collection) return;
    const { sources, operations, synthetic } = event.detail;
    if (synthetic) root.querySelector('.operations-actions').hidden = true;
    collection.hidden = !sources.length;
    const list = collection.querySelector('[data-published-sources]');
    list.replaceChildren(...sources.map(source => {
      const li = document.createElement('li');
      const archive = { primary: 'Primary archive (A)', backup: 'Backup archive (B)', optional: 'Optional origin (C)' };
      li.textContent = [archive[source.origin],
        source.indexed ? 'Published' : 'Not indexed',
        source.lastFullAt && 'Full traversal: ' + new Date(source.lastFullAt).toLocaleString('en'),
        source.lastSyncAt && 'Incremental synchronization: ' + new Date(source.lastSyncAt).toLocaleString('en'),
        source.historyPending && 'Registry reconciliation pending',
        source.needsFull && 'Full reconciliation needed',
        source.paused && 'Index paused', source.sourceUnavailable && 'Source unavailable',
      ].filter(Boolean).join(' · ');
      return li;
    }), ...operations.map(operation => {
      const li = document.createElement('li');
      const kind = { ingestion: operation.evidence === 'delta' ? 'Incremental ingestion' : 'Full ingestion',
        incremental: 'Reader synchronization', registry: 'Registry reconciliation' };
      li.textContent = [kind[operation.type], label(operation.origin), label(operation.state),
        operation.pages != null && operation.pages + ' pages',
        operation.records != null && operation.records + (operation.expected != null ? ' of ' + operation.expected : '') + ' records',
        operation.updatedAt && 'Updated ' + new Date(operation.updatedAt).toLocaleString('en'),
        operation.nextRunAt && 'Next attempt ' + new Date(operation.nextRunAt).toLocaleString('en'),
        operation.reason && label(operation.reason)].filter(Boolean).join(' · ');
      return li;
    }));
  });
  const nodes = new Map();
  const startKeys = new Map();
  let timer, request, next, opener;
  let changing = false;
  let expanded = false;

  function card(operation) {
    let row = nodes.get(operation.id);
    if (row?.version === operation.version) return row.element;
    if (!row) {
      const element = document.createElement('li');
      const title = document.createElement('h3');
      const details = document.createElement('details');
      const toggle = document.createElement('summary');
      toggle.textContent = 'View details';
      const content = document.createElement('p');
      const results = document.createElement('ol');
      results.setAttribute('aria-label', 'Stored inventory results');
      const view = document.createElement('button');
      view.type = 'button';
      view.textContent = 'View results';
      const progress = document.createElement('progress');
      progress.setAttribute('aria-label', 'Inventory in progress');
      const actions = document.createElement('div');
      actions.className = 'operation-buttons';
      details.append(toggle, content, view, results);
      element.append(title, progress, details, actions);
      row = { element, title, content, actions, progress, view, results, page: 0 };
      nodes.set(operation.id, row);
    }
    // Loaded pages stay valid while the run and its storage view are unchanged (a segmented reader keeps page
    // indexes stable while it appends); otherwise they are reloaded from the first page.
    if (row.runId !== operation.runId || row.storageView !== operation.view ||
        (!operation.view && operation.state === 'completed' && row.state !== 'completed')) {
      row.page = 0;
      row.results.replaceChildren();
    }
    row.version = operation.version;
    row.runId = operation.runId;
    row.storageView = operation.view;
    row.state = operation.state;
    row.view.hidden = row.page >= operation.pages;
    row.view.textContent = row.page ? 'Show more results' : 'View results';
    row.view.onclick = () => void showResults(row, operation);
    row.title.textContent = (operation.topicId === undefined ? label(operation.origin) + ' topic inventory' : 'Topic inventory') +
      ' · ' + label(operation.state);
    row.progress.hidden = operation.state !== 'running';
    row.content.textContent = [
      'Telegram', operation.prior && ('Previous confirmed inventory: ' + operation.prior.count + ' records'),
      operation.topicId !== undefined && 'Topic ' + operation.topicId,
      operation.processed + ' records', 'Coverage: ' + label(operation.coverage),
      'Updated ' + new Date(operation.updatedAt).toLocaleString(),
      operation.reason && label(operation.reason),
      operation.storage && operation.storage.status !== 'ok' && 'Storage: ' + storageLabels[operation.storage.status],
      operation.waitUntil && 'Next attempt ' + new Date(operation.waitUntil).toLocaleTimeString(),
    ].filter(Boolean).join(' · ');
    const active = row.actions.contains(document.activeElement) ? document.activeElement.dataset.action : undefined;
    row.actions.replaceChildren(...operation.actions.map(action => {
      const control = document.createElement('button');
      control.type = 'button';
      control.dataset.action = action;
      control.textContent = label(action);
      control.onclick = () => void change(control, { action, id: operation.id, runId: operation.runId });
      return control;
    }));
    if (active) (row.actions.querySelector('[data-action="' + active + '"]') ??
      row.element.querySelector('summary')).focus();
    return row.element;
  }

  async function showResults(row, operation) {
    row.view.disabled = true;
    try {
      const { page, operation: snapshot } = await operationsRequest({ query: { id: operation.id, runId: operation.runId, page: row.page,
        ...(operation.view && { view: operation.view }) } });
      if (row.runId !== operation.runId || (operation.view ? row.storageView !== operation.view || snapshot.view !== operation.view :
        row.version !== operation.version || snapshot.version !== operation.version)) {
        await update();
        return;
      }
      const posts = page.forum.posts;
      for (const item of posts ?? page.forum.topics) {
        const result = document.createElement('li');
        result.textContent = posts ? item.filename ?? item.heading ?? label(item.kind) + ' ' + item.id : item.title;
        if (operation.prior) result.prepend(row.page < operation.prior.pages ? 'Previously confirmed · ' : 'Current traversal · ');
        if (!posts && operation.origin === 'primary') {
          const start = document.createElement('button');
          start.type = 'button';
          start.textContent = 'Scan publications';
          start.setAttribute('aria-label', 'Scan publications in ' + item.title);
          start.onclick = () => void change(start, { action: 'start', origin: 'primary', topicId: item.id,
            key: crypto.randomUUID() });
          result.append(' ', start);
        }
        row.results.append(result);
      }
      row.page++;
      if (!row.results.children.length && operation.state === 'completed' && operation.coverage === 'empty') {
        const result = document.createElement('li');
        result.textContent = 'No records in this verified scope.';
        row.results.append(result);
      }
      row.view.textContent = 'Show more results';
      row.view.hidden = row.page >= operation.pages;
    } catch (error) {
      // Conflict: the run or its storage generations changed since this list was drawn. Refresh, which starts
      // the results again from the first page, instead of showing pages from two different results.
      if (error.message === 'conflict') {
        await update();
        summary.textContent = 'The results changed. Showing the current results from the first page.';
        return;
      }
      summary.textContent = 'Stored results could not be loaded.';
    } finally {
      row.view.disabled = false;
    }
  }

  async function change(control, command) {
    if (changing) return;
    changing = true;
    control.disabled = true;
    request?.abort();
    try {
      await operationsRequest({ command });
      if (command.action === 'start') startKeys.delete(command.origin);
      summary.textContent = 'Operation updated.';
    } catch (error) {
      summary.textContent = {
        conflict: 'Another tab updated the operation. Try again.',
        capacity: 'Operation storage is full. Stored results need a retention decision before new scans.',
        rate_limited: 'Too many actions in a minute. Wait and try again.',
      }[error.message] ?? 'The reader could not apply this action.';
    } finally {
      control.disabled = false;
      changing = false;
      expanded = false;
      void update();
    }
  }

  function render(operations, append = false) {
    const ordered = operations.map(card);
    if (!append) {
      for (const child of [...list.children]) {
        if (!ordered.includes(child)) child.remove();
      }
    }
    for (const [index, element] of ordered.entries()) {
      if (append) {
        if (!list.contains(element)) list.append(element);
      } else if (list.children[index] !== element) {
        const focus = element.contains(document.activeElement) && document.activeElement;
        list.insertBefore(element, list.children[index] ?? null);
        focus?.focus?.();
      }
    }
  }

  async function update() {
    clearTimeout(timer);
    if (document.hidden || changing) return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    let interval = 60_000;
    try {
      const { active, operations, next: offset } = await operationsRequest({ signal: controller.signal });
      if (request !== controller || controller.signal.aborted) return;
      button.textContent = active ? 'Operations (' + active + ')' : 'Operations';
      if (dialog.open) {
        const waiting = operations.filter(row => row.state.startsWith('waiting_')).length;
        const recoverable = operations.filter(row => recoverableStates.has(row.state)).length;
        const failed = operations.filter(row => row.state === 'failed').length;
        summary.textContent = operations.length ? [active + ' active', waiting + ' waiting', recoverable + ' recoverable',
          failed + ' failed'].join(' · ') : 'No recent operations.';
        if (!expanded) {
          render(operations);
          next = offset;
        } else {
          // Keep the first page current while the user reads older results.
          for (const [index, row] of operations.entries()) {
            const element = card(row);
            if (list.children[index] !== element) list.insertBefore(element, list.children[index] ?? null);
          }
        }
        more.hidden = next === null;
      }
      interval = active ? (dialog.open ? 3500 : 15_000) : dialog.open ? 30_000 : 0;
    } catch (error) {
      if (request !== controller || controller.signal.aborted) return;
      // A reader without /v1/operations (an older deployment) answers invalid_request: hide the center and stop
      // asking, so a staged rollout never shows a control that cannot work.
      if (error.message === 'unsupported_reader') {
        if (collection && !collection.hidden) {
          root.querySelector('.operations-actions').hidden = true;
          if (dialog.open) summary.textContent = 'Inventory controls are unavailable on this reader.';
        } else {
          root.hidden = true;
          if (dialog.open) dialog.close();
        }
        interval = 0;
        return;
      }
      if (!controller.signal.aborted && dialog.open) summary.textContent = 'The operation list is temporarily unavailable.';
      interval = dialog.open ? 15_000 : 0;
    } finally {
      if (request === controller && !controller.signal.aborted && interval && !document.hidden) {
        timer = setTimeout(update, interval);
      }
    }
  }

  button.onclick = () => { opener = document.activeElement; dialog.showModal(); expanded = false; void update(); };
  root.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { (opener?.isConnected && opener !== document.body ? opener : button).focus(); void update(); });
  for (const control of root.querySelectorAll('[data-start]')) {
    control.onclick = () => {
      const origin = control.dataset.start;
      if (!startKeys.has(origin)) startKeys.set(origin, crypto.randomUUID());
      void change(control, { action: 'start', origin, key: startKeys.get(origin) });
    };
  }
  more.onclick = async () => {
    more.disabled = true;
    try {
      const data = await operationsRequest({ query: { offset: next } });
      expanded = true;
      render(data.operations, true);
      next = data.next;
      more.hidden = next === null;
    } catch {
      summary.textContent = 'Older operations could not be loaded.';
    } finally {
      more.disabled = false;
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      request?.abort();
      clearTimeout(timer);
    } else void update();
  });
  window.addEventListener('pagehide', () => { clearTimeout(timer); request?.abort(); });
  window.addEventListener('pageshow', () => void update());
}
