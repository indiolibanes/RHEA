import { formatWait } from './telegram-wait.mjs';

export function watchRebuildActivity(get, endpoint, onUpdate) {
  const panel = get('activity');
  const status = get('activity-status');
  const wait = get('activity-wait');
  const counts = get('activity-counts');
  const targets = [
    { name: '[NEW]', bar: get('activity-local'), label: get('activity-local-text') },
    { name: 'Backup', bar: get('activity-backup'), label: get('activity-backup-text') },
  ];
  let enabled = false;
  let request;
  let poll;
  let clock;
  let current;

  function render(value) {
    clearInterval(clock);
    current = value;
    panel.hidden = false;
    const messages = {
      idle: 'Nenhuma reconstrução em andamento.',
      legacy: 'Há um registro antigo sem identificação da letra. O leitor não conseguiu comprovar uma execução ativa.',
      unreadable: 'O leitor não conseguiu validar o registro da reconstrução. Verifique o armazenamento e a configuração no Railway.',
      running: 'Reconstrução em andamento.',
      waiting: 'O Telegram pediu uma pausa. O leitor retoma automaticamente.',
      verifying: 'O leitor está conferindo uma publicação no destino antes de continuar.',
      stopped: value.issue?.code === 'receipt_unconfirmed' ?
        'Cópia interrompida. O leitor não conseguiu confirmar uma publicação ' +
          (value.issue.side === 'local' || value.backup === undefined ? 'no [NEW].' : 'no backup.') :
        'Cópia interrompida. O progresso verificado foi preservado.',
      done: 'Reconstrução concluída.',
    };
    const text = (value.letter ? 'Letra ' + value.letter + ' · ' : '') + messages[value.phase];
    if (status.textContent !== text) status.textContent = text;
    counts.hidden = !value.total;
    targets.forEach(({ name, bar, label }, index) => {
      const count = index ? value.backup : value.local;
      bar.closest('li').hidden = count === undefined;
      if (count === undefined) return;
      const target = 'Letter ' + value.letter + (index ? '' : ' [NEW]');
      bar.setAttribute('aria-label', name + ' · ' + target);
      bar.max = value.total;
      bar.value = count;
      label.textContent = target + ' · ' + count + ' de ' + value.total + ' verificadas';
    });
    wait.hidden = value.phase !== 'waiting';
    if (!wait.hidden) {
      const tick = () => {
        const remaining = Math.ceil((value.retryAt - Date.now()) / 1000);
        wait.textContent = remaining > 0 ? 'Retomada em ' + formatWait(remaining) : 'Aguardando a retomada do leitor…';
      };
      tick();
      clock = setInterval(tick, 1000);
    }
  }

  function reportUnavailable() {
    panel.hidden = false;
    status.textContent = current ? 'Não foi possível atualizar a reconstrução. O progresso abaixo é o último confirmado.' :
      'Não foi possível consultar as reconstruções no leitor.';
  }

  function refresh() {
    if (request) return request.task;
    clearTimeout(poll);
    const controller = new AbortController();
    const task = (async () => {
      let result;
      try {
        const response = await fetch(endpoint + '?op=rebuildqueue', { credentials: 'same-origin', redirect: 'error',
          cache: 'no-store', signal: controller.signal });
        result = await response.json();
        if (controller.signal.aborted) return;
        if (result.activity) {
          render(result.activity);
          onUpdate(result.activity);
        } else if (result.state !== 'busy' && (current || ['unavailable', 'access_required', 'not_allowed'].includes(result.state))) {
          reportUnavailable();
        }
      } catch {
        if (!controller.signal.aborted) reportUnavailable();
      } finally {
        if (request?.controller === controller) {
          request = undefined;
          if (enabled && (current || result?.state === 'busy')) poll = setTimeout(refresh, current?.phase === 'waiting' ? 8000 : 4000);
        }
      }
      return result;
    })();
    request = { controller, task };
    return task;
  }

  return {
    refresh,
    start() { enabled = true; return refresh(); },
    stop() {
      enabled = false;
      request?.controller.abort();
      request = current = undefined;
      clearTimeout(poll);
      clearInterval(clock);
      panel.hidden = counts.hidden = wait.hidden = true;
    },
    get current() { return current; },
    get blocks() { return Boolean(current && !['idle', 'done', 'legacy'].includes(current.phase)); },
  };
}
