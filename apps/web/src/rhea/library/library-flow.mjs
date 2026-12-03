// One step at a time: 1 history, 2 source topic and Markdown, 3 letter or work, 4 review and authorization.
// The panels keep their own logic; this module only decides which step is on screen. A step opens when the panels
// reveal its content (the letter plans, the rebuild section), and the operator can go back to any step already
// reached. The advanced tools are a separate area that can be shown below any step.
const root = document.querySelector('[data-rhea-telegram-library]');
const nav = root?.querySelector('#library-flow');

if (root && nav) {
  const byId = id => root.querySelector('#' + id);
  const shown = id => { const element = byId(id); return Boolean(element && !element.hidden); };
  const buttons = [...nav.querySelectorAll('[data-flow-go]')];
  const toolsToggle = byId('library-flow-tools');
  const titleOf = step => byId('flow-title-' + step);

  // The furthest step the current state allows: 3 once a topic was opened for organization, 4 once a letter is
  // being rebuilt. Steps 1 and 2 are always available.
  function reachable() {
    if (shown('enrich-rebuild')) return 4;
    if (shown('enrich-cleanup-after-copy')) return 3;
    const source = byId('enrich-source')?.textContent.trim();
    if (source && (shown('enrich-letter-plans') || shown('enrich-form') || shown('enrich-result') || shown('enrich-publish'))) return 3;
    return 2;
  }

  let furthest = reachable();
  // A running or saved copy reopens on its own step; otherwise the page starts with the history.
  let active = furthest > 2 ? furthest : 1;
  let intent;
  let tools = false;

  function render() {
    root.dataset.flowActive = String(active);
    if (tools) root.dataset.flowTools = 'on';
    else delete root.dataset.flowTools;
    for (const button of buttons) {
      const step = Number(button.dataset.flowGo);
      const item = button.closest('li');
      if (!item) continue;
      item.dataset.state = step === active ? 'current' : step < active ? 'done' : step <= Math.max(furthest, 2) ? 'open' : 'locked';
      if (step === active) button.setAttribute('aria-current', 'step');
      else button.removeAttribute('aria-current');
      button.disabled = step > Math.max(furthest, 2);
    }
    toolsToggle.setAttribute('aria-expanded', String(tools));
    // Text is only written when it changes: the observer below would otherwise see its own writes forever.
    const label = tools ? 'Ocultar ferramentas' : 'Ferramentas avançadas';
    if (toolsToggle.textContent !== label) toolsToggle.textContent = label;
  }

  // Focus follows the step only when it would otherwise be lost inside a step that just disappeared.
  function settleFocus(step, force) {
    const focused = document.activeElement;
    const lost = !focused || focused === document.body || !focused.checkVisibility?.() ||
      (focused.closest('[data-flow-step]') && !focused.closest('[data-flow-step]').checkVisibility?.());
    if (!force && !lost) return;
    titleOf(step)?.focus({ preventScroll: true });
    if (nav.getBoundingClientRect().top < 0) nav.scrollIntoView({ block: 'start' });
  }

  function go(step, { force = false } = {}) {
    const changed = step !== active;
    active = step;
    render();
    if (changed) settleFocus(step, force);
  }

  function sync() {
    const next = reachable();
    if (intent && next < intent.step && Date.now() < intent.until) {
      furthest = Math.max(furthest, next);
      render();
      return;
    }
    intent = undefined;
    const previous = furthest;
    furthest = next;
    if (next > previous) go(next);
    else if (active > next && active > 2) go(next);
    else render();
  }

  // The actions that open the next step announce it before their own handlers run, so the focus they move
  // lands on an element that is already on screen.
  root.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    let step = 0;
    if (target.closest('#forum-organize')) step = 3;
    else if (target.closest('#enrich-letter-options button')) step = 4;
    if (!step || target.closest('button')?.disabled) return;
    intent = { step, until: Date.now() + 4000 };
    furthest = Math.max(furthest, step);
    active = step;
    render();
    setTimeout(sync, 4100);
  }, true);

  nav.addEventListener('click', event => {
    const button = event.target instanceof Element ? event.target.closest('[data-flow-go]') : null;
    if (!button || button.disabled) return;
    go(Number(button.dataset.flowGo), { force: true });
  });
  root.addEventListener('click', event => {
    const button = event.target instanceof Element ? event.target.closest('.library-step-foot [data-flow-go]') : null;
    if (button) go(Number(button.dataset.flowGo), { force: true });
  });
  toolsToggle.addEventListener('click', () => {
    tools = !tools;
    render();
    if (tools) byId('library-tools')?.scrollIntoView({ block: 'start' });
  });
  // An edit asked from a file card opens the correction form, which lives among the tools.
  root.addEventListener('rhea:catalog-edit', () => {
    if (tools) return;
    tools = true;
    render();
  }, true);

  new MutationObserver(records => { if (records.some(record => !nav.contains(record.target))) sync(); }).observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
  nav.hidden = false;
  render();
}
