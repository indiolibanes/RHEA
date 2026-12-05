/* Themed combobox: replaces the browser's white select popup with a listbox that follows the page tokens.
 * Progressive enhancement of the native <select>, which stays in the DOM (hidden) as the source of truth, so values,
 * forms, validation, `change` events and scripts that set `select.value` keep working.
 * Pattern: WAI-ARIA select-only combobox (button[role=combobox] + ul[role=listbox], aria-activedescendant). */
(() => {
  if (window.__rheaCombo) return;
  window.__rheaCombo = true;

  const canPopover = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype;
  const valueDescriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  const indexDescriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');
  let counter = 0;
  let openCombo = null;

  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  function enhance(select) {
    if (select.dataset.combo === 'done' || select.multiple || select.size > 1 || select.closest('[data-native-select]')) return;
    select.dataset.combo = 'done';
    const id = 'rhea-combo-' + (++counter);
    const wrap = make('span', 'rhea-combo');
    const trigger = make('button', 'rhea-combo-trigger');
    const value = make('span', 'rhea-combo-value');
    const chevron = make('span', 'rhea-combo-chevron');
    const list = make('ul', 'rhea-combo-list');
    trigger.type = 'button';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', id + '-list');
    chevron.setAttribute('aria-hidden', 'true');
    trigger.append(value, chevron);
    list.id = id + '-list';
    list.setAttribute('role', 'listbox');
    list.tabIndex = -1;
    if (canPopover) list.popover = 'manual';
    list.hidden = !canPopover;
    select.before(wrap);
    wrap.append(select, trigger, list);
    select.classList.add('rhea-combo-native');
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');

    let options = [];
    let active = -1;
    let typed = '';
    let typedAt = 0;
    const isOpen = () => trigger.getAttribute('aria-expanded') === 'true';

    const names = () => {
      const ids = [...(select.labels ?? [])].map((label, index) => {
        if (!label.id) label.id = id + '-label-' + index;
        return label.id;
      });
      if (select.getAttribute('aria-label')) trigger.setAttribute('aria-label', select.getAttribute('aria-label'));
      else if (ids.length) trigger.setAttribute('aria-labelledby', ids.join(' '));
    };

    const label = () => {
      const chosen = select.selectedOptions[0];
      value.textContent = chosen?.textContent.trim() || ' ';
      value.dataset.empty = chosen && chosen.value === '' ? 'true' : 'false';
      trigger.disabled = select.disabled;
      wrap.dataset.disabled = select.disabled ? 'true' : 'false';
      trigger.setAttribute('aria-invalid', select.validity && !select.validity.valid && select.dataset.touched ? 'true' : 'false');
    };

    const build = () => {
      list.replaceChildren();
      options = [];
      const add = (option, parent) => {
        const item = make('li', 'rhea-combo-option', option.textContent.trim() || ' ');
        item.id = id + '-o' + options.length;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', option.selected ? 'true' : 'false');
        if (option.disabled || option.closest('optgroup')?.disabled) item.setAttribute('aria-disabled', 'true');
        item.dataset.index = String(options.length);
        options.push({ item, option });
        parent.append(item);
      };
      for (const child of select.children) {
        if (child.tagName === 'OPTGROUP') {
          const group = make('li', 'rhea-combo-group');
          group.setAttribute('role', 'group');
          const heading = make('span', 'rhea-combo-heading', child.label);
          heading.id = id + '-g' + list.children.length;
          group.setAttribute('aria-labelledby', heading.id);
          const inner = make('ul', 'rhea-combo-groupitems');
          inner.setAttribute('role', 'presentation');
          group.append(heading, inner);
          list.append(group);
          for (const option of child.children) add(option, inner);
        } else if (child.tagName === 'OPTION') add(child, list);
      }
      if (!options.length) {
        const empty = make('li', 'rhea-combo-empty', 'Sem opções');
        empty.setAttribute('role', 'presentation');
        list.append(empty);
      }
    };

    const enabled = index => options[index] && options[index].item.getAttribute('aria-disabled') !== 'true';
    const step = (from, direction) => {
      for (let index = from + direction; index >= 0 && index < options.length; index += direction) if (enabled(index)) return index;
      return from;
    };
    const first = () => step(-1, 1);
    const last = () => step(options.length, -1);

    const setActive = (index, scroll = true) => {
      options[active]?.item.removeAttribute('data-active');
      active = index;
      const current = options[index]?.item;
      if (!current) { trigger.removeAttribute('aria-activedescendant'); return; }
      current.setAttribute('data-active', 'true');
      trigger.setAttribute('aria-activedescendant', current.id);
      if (scroll) current.scrollIntoView({ block: 'nearest' });
    };

    const place = () => {
      const box = trigger.getBoundingClientRect();
      const below = innerHeight - box.bottom - 12;
      const above = box.top - 12;
      const wanted = Math.min(list.scrollHeight + 2, 18 * 16);
      const up = below < Math.min(wanted, 200) && above > below;
      const room = Math.max(120, up ? above : below);
      const width = Math.min(Math.max(box.width, 160), innerWidth - 16);
      list.style.setProperty('inline-size', width + 'px');
      list.style.setProperty('max-block-size', Math.min(room, 18 * 16) + 'px');
      const left = Math.min(Math.max(8, box.left), innerWidth - width - 8);
      list.style.setProperty('inset-inline-start', left + 'px');
      if (up) {
        list.style.setProperty('inset-block-start', 'auto');
        list.style.setProperty('inset-block-end', innerHeight - box.top + 6 + 'px');
      } else {
        list.style.setProperty('inset-block-end', 'auto');
        list.style.setProperty('inset-block-start', box.bottom + 6 + 'px');
      }
      list.dataset.side = up ? 'up' : 'down';
    };

    const close = (returnFocus = true) => {
      if (!isOpen()) return;
      trigger.setAttribute('aria-expanded', 'false');
      wrap.removeAttribute('data-open');
      if (canPopover) { try { list.hidePopover(); } catch { /* already hidden */ } } else list.hidden = true;
      if (openCombo === api) openCombo = null;
      removeEventListener('resize', place);
      removeEventListener('scroll', onScroll, true);
      trigger.removeAttribute('aria-activedescendant');
      if (returnFocus) trigger.focus({ preventScroll: true });
    };
    const onScroll = event => { if (!list.contains(event.target)) place(); };

    const open = () => {
      if (isOpen() || select.disabled) return;
      openCombo?.close(false);
      build();
      trigger.setAttribute('aria-expanded', 'true');
      wrap.dataset.open = 'true';
      if (canPopover) list.showPopover(); else list.hidden = false;
      place();
      addEventListener('resize', place);
      addEventListener('scroll', onScroll, true);
      openCombo = api;
      const selected = options.findIndex(entry => entry.option.selected);
      setActive(enabled(selected) ? selected : first());
    };

    const choose = index => {
      if (!enabled(index)) return;
      const option = options[index].option;
      const changed = select.selectedIndex !== option.index;
      indexDescriptor.set.call(select, option.index);
      label();
      close();
      if (changed) {
        select.dataset.touched = 'true';
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };

    const find = text => {
      const needle = text.toLowerCase();
      const from = needle.length === 1 ? active : active - 1;
      for (let step = 1; step <= options.length; step += 1) {
        const index = (from + step + options.length) % options.length;
        if (enabled(index) && options[index].item.textContent.trim().toLowerCase().startsWith(needle)) return index;
      }
      return -1;
    };

    trigger.addEventListener('click', () => (isOpen() ? close() : open()));
    trigger.addEventListener('keydown', event => {
      const { key } = event;
      if (event.ctrlKey || event.metaKey) return;
      if (!isOpen()) {
        if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(key)) { event.preventDefault(); open(); return; }
        if (key.length === 1 && !event.altKey) { event.preventDefault(); open(); }
        else return;
      }
      if (key === 'Escape') { event.preventDefault(); close(); return; }
      if (key === 'Tab') { close(false); return; }
      if (key === 'ArrowDown') { event.preventDefault(); if (event.altKey) return; setActive(step(active, 1)); return; }
      if (key === 'ArrowUp') { event.preventDefault(); if (event.altKey) { choose(active); return; } setActive(step(active, -1)); return; }
      if (key === 'Home') { event.preventDefault(); setActive(first()); return; }
      if (key === 'End') { event.preventDefault(); setActive(last()); return; }
      if (key === 'PageDown') { event.preventDefault(); setActive(Math.min(last(), step(Math.min(active + 8, options.length) - 1, 1))); return; }
      if (key === 'PageUp') { event.preventDefault(); setActive(Math.max(first(), step(Math.max(active - 8, -1) + 1, -1))); return; }
      if (key === 'Enter' || key === ' ') {
        if (key === ' ' && typed) { typed += ' '; } else { event.preventDefault(); choose(active); return; }
      }
      if (key.length === 1 && !event.altKey) {
        event.preventDefault();
        const now = Date.now();
        typed = now - typedAt > 600 ? key : typed + key;
        typedAt = now;
        const match = find(typed);
        if (match >= 0) setActive(match);
        setTimeout(() => { if (Date.now() - typedAt >= 600) typed = ''; }, 650);
      }
    });
    trigger.addEventListener('blur', () => { setTimeout(() => { if (isOpen() && !wrap.contains(document.activeElement)) close(false); }, 0); });
    list.addEventListener('pointerdown', event => event.preventDefault());
    list.addEventListener('pointermove', event => {
      const item = event.target.closest('.rhea-combo-option');
      if (item && Number(item.dataset.index) !== active && enabled(Number(item.dataset.index))) setActive(Number(item.dataset.index), false);
    });
    list.addEventListener('click', event => {
      const item = event.target.closest('.rhea-combo-option');
      if (item) choose(Number(item.dataset.index));
    });

    select.addEventListener('focus', () => trigger.focus({ preventScroll: true }));
    select.addEventListener('change', label);
    select.form?.addEventListener('reset', () => setTimeout(label, 0));
    new MutationObserver(() => { label(); if (isOpen()) { build(); setActive(options.findIndex(entry => entry.option.selected)); place(); } })
      .observe(select, { childList: true, subtree: true, attributes: true, characterData: true, attributeFilter: ['disabled', 'selected', 'label'] });
    Object.defineProperty(select, 'value', { configurable: true, get() { return valueDescriptor.get.call(this); }, set(next) { valueDescriptor.set.call(this, next); label(); } });
    Object.defineProperty(select, 'selectedIndex', { configurable: true, get() { return indexDescriptor.get.call(this); }, set(next) { indexDescriptor.set.call(this, next); label(); } });
    select.addEventListener('invalid', () => { select.dataset.touched = 'true'; label(); trigger.focus({ preventScroll: true }); });

    names();
    label();
    const api = { close };
  }

  document.addEventListener('pointerdown', event => {
    if (openCombo && !event.target.closest?.('.rhea-combo')) openCombo.close(false);
  }, true);

  const run = () => { for (const select of document.querySelectorAll('select')) enhance(select); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();
  new MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) {
      if (node.nodeType !== 1) continue;
      if (node.tagName === 'SELECT') enhance(node); else node.querySelectorAll?.('select').forEach(enhance);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
