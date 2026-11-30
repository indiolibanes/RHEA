import { formatWait } from './telegram-wait.mjs';

const formatCalls = new Intl.NumberFormat('pt-BR');

const fieldNames = { text: 'texto', format: 'formatação', attachment: 'anexo', reply: 'resposta', album: 'álbum' };

// Names the part that differs. Positions and entity kinds only: the reader never sends caption text.
function differingFields(issue) {
  const parts = (issue.fields ?? []).map(field => field === 'text' && issue.textAt !== undefined ? 'texto (posição ' + issue.textAt + ')' :
    field === 'format' && issue.formatKinds ? 'formatação (' + issue.formatKinds.join(', ') + ')' : fieldNames[field]);
  return parts.length ? ' Diverge em: ' + parts.join(', ') + '.' : '';
}

export function interruptionReason(issue, hasBackup) {
  if (!issue) return '';
  const place = issue.side === 'source' ? 'na origem' :
    issue.side === 'local' || (issue.side === 'destination' && !hasBackup) ? 'no [NEW]' :
      issue.side === 'destination' ? 'no backup' : '';
  if (issue.code === 'selection_changed') return 'O histórico de origem mudou desde a autorização.';
  if (issue.code === 'destination_changed') {
    const example = issue.postId ? ' (publicação #' + issue.postId + ')' : '';
    if (issue.detail === 'different_ids') {
      const unexpected = issue.unexpectedCount;
      const missing = issue.missingCount;
      const differences = [
        unexpected && (unexpected === 1 ? '1 publicação fora do registro desta cópia' :
          formatCalls.format(unexpected) + ' publicações fora do registro desta cópia'),
        missing && (missing === 1 ? '1 publicação registrada ausente' :
          formatCalls.format(missing) + ' publicações registradas ausentes'),
      ].filter(Boolean);
      return differences.length ? 'O leitor encontrou ' + differences.join(' e ') + ' ' + place + example + '.' :
        'A ordem das publicações ' + place + ' diverge do registro.';
    }
    if (issue.detail === 'different_post') return 'Uma publicação ' + place + ' difere do que a RHEA registrou' + example + '.' + differingFields(issue);
    if (issue.detail === 'different_layout') return 'Os álbuns ou as respostas ' + place + ' divergem do registro' + example + '.' + differingFields(issue);
    if (issue.detail === 'unreadable_history') return 'O Telegram não confirmou o histórico ' + place + '.';
    return 'O histórico ' + place + ' diverge das publicações registradas.';
  }
  if (issue.code === 'history_unverified') return 'O Telegram não confirmou o histórico ' + place + '.';
  if (issue.code === 'receipt_unconfirmed') return 'O leitor não conseguiu confirmar uma publicação ' + place + '.';
  if (issue.code === 'unsupported_post') return 'O leitor encontrou uma publicação incompatível ' + place +
    (issue.postId ? ' (#' + issue.postId + ').' : '.');
  return '';
}

// Draw from the verified count. A fixed sequence keeps stars in place across refreshes.
function drawGalaxy(canvas, progress) {
  const context = canvas.getContext('2d');
  if (!context) return;
  const center = canvas.width / 2;
  context.clearRect(0, 0, canvas.width, canvas.height);
  let seed = 514;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const core = context.createRadialGradient(center, center, 1, center, center, 48 + 66 * progress);
  core.addColorStop(0, '#e3f8ff');
  core.addColorStop(.14, '#6fcfffaa');
  core.addColorStop(.48, '#3688dc44');
  core.addColorStop(1, '#3688dc00');
  context.fillStyle = core;
  context.fillRect(0, 0, canvas.width, canvas.height);
  const colors = ['#c5ecff', '#6acaff', '#8fbcff', '#fff5cd'];
  for (let index = 0; index < 460; index++) {
    const spread = random();
    const distance = Math.pow(random(), 1.45) * (44 + 171 * progress);
    const angle = (index % 3) * Math.PI * 2 / 3 + distance / 44 + (spread - .5) * 1.35;
    const size = .6 + random() * 2;
    const color = colors[Math.floor(random() * colors.length)];
    const opacity = .25 + random() * .55;
    if (index >= 28 + 432 * progress) break;
    const x = center + Math.cos(angle) * distance;
    const y = center + Math.sin(angle) * distance * .9;
    context.beginPath();
    context.fillStyle = color;
    context.globalAlpha = opacity;
    context.arc(x, y, size, 0, 2 * Math.PI);
    context.fill();
  }
  context.globalAlpha = 1;
}

export function watchRebuildActivity(get, endpoint, onUpdate) {
  const panel = get('activity');
  const status = get('activity-status');
  const wait = get('activity-wait');
  const counts = get('activity-counts');
  const stage = get('activity-stage');
  const estimate = get('activity-estimate');
  const io = get('activity-io');
  const cancel = get('activity-cancel');
  const resume = get('activity-resume');
  const feedback = get('activity-feedback');
  const dialog = get('activity-confirm');
  const confirm = get('activity-submit');
  const targets = [
    { name: '[NEW]', bar: get('activity-local'), label: get('activity-local-text'), percent: get('activity-local-percent') },
    { name: 'Backup', bar: get('activity-backup'), label: get('activity-backup-text'), percent: get('activity-backup-percent') },
  ];
  const galaxy = get('activity-galaxy');
  const percent = get('activity-percent');
  let drawnProgress;
  const share = (part, whole) => whole ? Math.min(100, Math.floor(part / whole * 100)) : 0;
  let enabled = false;
  let request;
  let poll;
  let clock;
  let current;
  let cancelJob;
  let confirmationJob;
  let cancellingRequest = false;
  let resumingRequest = false;
  const activePhases = ['running', 'waiting', 'verifying'];

  function render(value) {
    clearInterval(clock);
    current = value;
    panel.hidden = false;
    panel.dataset.phase = value.phase;
    const messages = {
      idle: 'Nenhuma reconstrução em andamento.',
      legacy: 'Há um registro antigo sem identificação da letra. O leitor não conseguiu comprovar uma execução ativa.',
      unreadable: value.job ? 'O leitor não conseguiu validar o registro da reconstrução. Arquive-o para liberar uma nova tarefa.' :
        'O leitor não conseguiu validar o registro da reconstrução. Verifique o armazenamento no Railway.',
      running: 'Reconstrução em andamento na nuvem. Pode fechar esta aba.',
      waiting: 'O Telegram pediu uma pausa. O leitor guarda o progresso e tenta novamente ao fim da espera.',
      verifying: 'O leitor está conferindo as cópias registradas antes de continuar.',
      stopped: 'Cópia interrompida. ' + (interruptionReason(value.issue, value.backup !== undefined) ||
        'O progresso verificado foi preservado.'),
      done: 'Última reconstrução concluída. A próxima escrita começa com os tópicos vazios.',
      cancelling: 'Cancelamento solicitado. O leitor está encerrando a operação.',
    };
    const text = (value.letter ? 'Letra ' + value.letter + ' · ' : '') + messages[value.phase];
    if (status.textContent !== text) status.textContent = text;
    const active = activePhases.includes(value.phase);
    panel.toggleAttribute('data-featured', active || value.phase === 'cancelling');
    panel.toggleAttribute('data-dashboard', active || ['cancelling', 'stopped', 'done'].includes(value.phase));
    stage.hidden = !active;
    if (active) stage.textContent = value.backup !== undefined && value.local === value.total ? 'Destino atual · Backup' : 'Destino atual · [NEW]';
    estimate.hidden = !active;
    if (active) {
      estimate.textContent = value.estimate ?
        'Tempo estimado · ' + (value.estimate < 60 ? 'menos de 1 min' :
          'cerca de ' + Math.ceil(value.estimate / 60) + ' min') : 'Estimativa disponível após as primeiras conferências.';
    }
    io.hidden = !value.io;
    if (value.io) {
      const max = Math.max(1, value.io.read, value.io.write);
      get('activity-scale').textContent = formatCalls.format(max);
      for (const kind of ['read', 'write']) {
        const meter = get('activity-' + kind);
        meter.max = max;
        meter.value = value.io[kind];
        meter.nextElementSibling.style.setProperty('--level', String(value.io[kind] / max));
        get('activity-' + kind + '-text').textContent = formatCalls.format(value.io[kind]);
      }
    }
    cancel.hidden = !value.job || ['idle', 'done', 'cancelling'].includes(value.phase);
    cancel.disabled = cancellingRequest || resumingRequest || value.job === cancelJob;
    cancel.textContent = value.letter ? 'Cancelar reconstrução' : 'Arquivar registro';
    resume.hidden = value.phase !== 'stopped' || !value.job || !value.canResume;
    resume.disabled = cancellingRequest || resumingRequest || value.job === cancelJob;
    if (cancelJob && value.job !== cancelJob) {
      cancelJob = undefined;
      feedback.textContent = 'Operação encerrada. Você já pode iniciar outra reconstrução.';
    }
    counts.hidden = !value.total;
    const sides = [value.local, value.backup].filter(count => count !== undefined);
    const overall = share(sides.reduce((sum, count) => sum + count, 0), (value.total ?? 0) * sides.length);
    percent.textContent = overall + '%';
    if (!counts.hidden && overall !== drawnProgress) {
      drawGalaxy(galaxy, overall / 100);
      drawnProgress = overall;
    }
    targets.forEach(({ name, bar, label, percent }, index) => {
      const count = index ? value.backup : value.local;
      bar.closest('li').hidden = count === undefined;
      if (count === undefined) return;
      const done = share(count, value.total);
      bar.nextElementSibling.style.setProperty('--pct', String(done));
      percent.textContent = done + '%';
      const target = 'Letter ' + value.letter + (index ? '' : ' [NEW]');
      bar.setAttribute('aria-label', name + ' · ' + target);
      bar.max = value.total;
      bar.value = count;
      label.textContent = (index ? 'Backup · ' : '') + target + ' · ' + count + ' de ' + value.total + ' verificadas';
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
    panel.dataset.phase = 'unavailable';
    resume.disabled = true;
    status.textContent = current ? 'Painel desconectado. O progresso abaixo é o último confirmado pelo leitor.' :
      'Aguardando conexão com o leitor para consultar a reconstrução.';
  }

  function refresh() {
    if (request) return request.task;
    clearTimeout(poll);
    const controller = new AbortController();
    const task = (async () => {
      let result;
      try {
        const response = await fetch(endpoint + '?op=rebuildqueue', { credentials: 'same-origin', redirect: 'error',
          cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]) });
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
          if (enabled && !['mirror_disabled', 'not_allowed', 'access_required'].includes(result?.state)) {
            poll = setTimeout(refresh, current?.phase === 'waiting' ? 8000 : 4000);
          }
        }
      }
      return result;
    })();
    request = { controller, task };
    return task;
  }

  function reconnect() {
    if (enabled && !document.hidden) void refresh();
  }
  window.addEventListener('online', reconnect);
  window.addEventListener('pageshow', reconnect);
  document.addEventListener('visibilitychange', reconnect);

  resume.addEventListener('click', async () => {
    const job = current?.job;
    if (!job || resume.hidden || resume.disabled) return;
    resumingRequest = true;
    resume.disabled = cancel.disabled = true;
    feedback.hidden = false;
    feedback.textContent = 'Conferindo o registro e os tópicos do Telegram…';
    try {
      const response = await fetch(endpoint + '?op=rebuildresume', { method: 'POST', credentials: 'same-origin', redirect: 'error',
        cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ job, confirm: true }) });
      const result = await response.json();
      const reason = interruptionReason(result.issue, current?.backup !== undefined);
      feedback.textContent = result.state === 'rebuild_resume_requested' ? 'Histórico conferido. A fila foi retomada.' :
        result.state === 'rate_limited' && result.retryAfter ? 'O Telegram pediu uma pausa. Confira novamente em ' + formatWait(result.retryAfter) + '.' :
          reason || 'O leitor não pôde retomar a reconstrução. O registro foi preservado.';
    } catch {
      feedback.textContent = 'A conexão caiu durante a conferência. A RHEA vai consultar o estado no servidor.';
    } finally {
      resumingRequest = false;
      resume.disabled = cancel.disabled = Boolean(cancelJob);
      if (enabled) void refresh();
    }
  });

  cancel.addEventListener('click', () => {
    if (!current?.job || cancel.disabled) return;
    confirmationJob = current.job;
    get('activity-confirm-title').textContent = current.letter ? 'Cancelar a reconstrução da letra ' + current.letter + '?' :
      'Arquivar o registro pendente?';
    get('activity-confirm-detail').textContent = 'O envio em curso pode terminar. O leitor interrompe os próximos envios, preserva as publicações já feitas e libera outra reconstrução.';
    confirm.textContent = current.letter ? 'Cancelar reconstrução' : 'Arquivar registro';
    dialog.showModal();
  });

  confirm.addEventListener('click', async () => {
    const job = confirmationJob;
    dialog.close();
    if (!job || job !== current?.job || cancellingRequest) return;
    cancellingRequest = true;
    resume.disabled = cancel.disabled = true;
    feedback.hidden = false;
    feedback.textContent = 'Solicitando o encerramento…';
    try {
      const response = await fetch(endpoint + '?op=rebuildcancel', { method: 'POST', credentials: 'same-origin', redirect: 'error',
        cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ job, confirm: true }) });
      const result = await response.json();
      if (result.state === 'rebuild_cancel_requested') {
        cancelJob = job;
        feedback.textContent = 'Cancelamento aceito. A próxima reconstrução fica disponível quando o leitor terminar de encerrar esta.';
      } else {
        feedback.textContent = result.state === 'rebuild_cancel_conflict' ? 'A reconstrução mudou. Confira o estado atualizado antes de cancelar.' :
          'Não foi possível confirmar o cancelamento. Confira o estado atualizado e tente novamente, se a opção continuar disponível.';
      }
    } catch {
      feedback.textContent = 'A conexão caiu durante o cancelamento. A RHEA vai conferir o estado no servidor.';
    } finally {
      cancellingRequest = false;
      resume.disabled = cancel.disabled = Boolean(cancelJob);
      if (enabled) void refresh();
    }
  });

  return {
    refresh,
    start() { enabled = true; return refresh(); },
    stop() {
      enabled = false;
      request?.controller.abort();
      request = current = undefined;
      clearTimeout(poll);
      clearInterval(clock);
      if (dialog.open) dialog.close();
      panel.hidden = counts.hidden = wait.hidden = stage.hidden = estimate.hidden = io.hidden = true;
    },
    get current() { return current; },
    get blocks() { return Boolean(current && !['idle', 'done', 'legacy'].includes(current.phase)); },
  };
}
