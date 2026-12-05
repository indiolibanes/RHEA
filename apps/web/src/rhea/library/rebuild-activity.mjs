import { privateMessageLink } from './catalog.mjs';
import { letterTopicTitle, repairTopicTitle } from './forum-contract.mjs';
import { watchSolarProgress } from './solar-progress.mjs';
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
  if (issue.code === 'telegram_rejected') {
    const item = issue.detail === 'inserted_cover' ? ' da capa planejada antes da publicação #' : ' a partir da publicação de origem #';
    return 'O Telegram recusou o envio ' + place + item + issue.postId + ' (' + issue.telegramCode + ').';
  }
  if (issue.code === 'retries_exhausted') return 'O leitor interrompeu as tentativas no mesmo ponto' +
    (issue.telegramCode ? ' (' + issue.telegramCode + ').' : '.') + ' O progresso foi preservado.';
  if (issue.code === 'unsupported_post') return 'O leitor encontrou uma publicação incompatível ' + place +
    (issue.postId ? ' (#' + issue.postId + ').' : '.');
  return '';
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
  const suspend = get('activity-suspend');
  const resume = get('activity-resume');
  const promote = get('activity-promote');
  const telegram = get('activity-telegram');
  const feedback = get('activity-feedback');
  const dialog = get('activity-confirm');
  const confirm = get('activity-submit');
  const targets = [
    { name: '[NEW]', bar: get('activity-local'), label: get('activity-local-text'), percent: get('activity-local-percent') },
    { name: 'Backup', bar: get('activity-backup'), label: get('activity-backup-text'), percent: get('activity-backup-percent') },
  ];
  const setSolarProgress = watchSolarProgress(get('activity-earth'));
  const percent = get('activity-percent');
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
  let suspendingRequest = false;
  let promoting = false;
  const activePhases = ['running', 'waiting', 'verifying'];

  function render(value) {
    clearInterval(clock);
    if (value.job && value.job !== current?.job && !cancellingRequest && !resumingRequest) {
      feedback.hidden = true;
      feedback.textContent = '';
    }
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
      archived: 'Cópia arquivada. A fila está livre. Você pode conferir e retomar esta cópia.',
      done: value.repairOfTopicId ? 'Versão reparada conferida. Publique-a para substituir o tópico [NEW].' :
        'Última reconstrução concluída. A próxima escrita começa com os tópicos vazios.',
      cancelling: 'Cancelamento solicitado. O leitor está encerrando a operação.',
      suspending: 'Suspensão solicitada. O envio em curso pode terminar.',
      suspended: 'Operação suspensa. O leitor preservou o progresso. Use Verificar e retomar para continuar.',
    };
    const text = (value.letter ? 'Letra ' + value.letter + ' · ' : '') + messages[value.phase];
    if (status.textContent !== text) status.textContent = text;
    telegram.hidden = value.phase !== 'done' || !value.destination;
    promote.hidden = telegram.hidden || !value.repairOfTopicId;
    promote.disabled = promoting;
    if (!telegram.hidden) telegram.href = privateMessageLink(value.destination.channelId, value.destination.topicId);
    else telegram.removeAttribute('href');
    const active = activePhases.includes(value.phase);
    panel.toggleAttribute('data-featured', active || ['cancelling', 'suspending'].includes(value.phase));
    panel.toggleAttribute('data-dashboard', active || ['cancelling', 'suspending', 'suspended', 'stopped', 'archived', 'done'].includes(value.phase));
    stage.hidden = !active;
    if (active) stage.textContent = value.repairOfTopicId ? 'Destino atual · Tópico de reparo' :
      value.backup !== undefined && value.local === value.total ? 'Destino atual · Backup' : 'Destino atual · [NEW]';
    estimate.hidden = !active || !value.estimate;
    if (!estimate.hidden) {
      const label = document.createElement('span');
      label.textContent = 'Tempo estimado';
      const time = document.createElement('strong');
      time.textContent = value.estimate < 60 ? 'menos de 1 min' : 'cerca de ' + Math.ceil(value.estimate / 60) + ' min';
      estimate.replaceChildren(label, ' ', time);
    }
    io.hidden = !value.io;
    if (value.io) {
      for (const kind of ['read', 'write']) get('activity-' + kind + '-text').textContent = formatCalls.format(value.io[kind]);
    }
    const pending = cancellingRequest || suspendingRequest || resumingRequest || value.job === cancelJob;
    suspend.hidden = !value.job || !active;
    suspend.disabled = pending;
    cancel.hidden = !value.job || ['idle', 'archived', 'done', 'cancelling', 'suspending'].includes(value.phase);
    cancel.disabled = pending;
    cancel.textContent = value.letter ? 'Cancelar reconstrução' : 'Arquivar registro';
    resume.hidden = !['stopped', 'archived', 'suspended'].includes(value.phase) || !value.job || !value.canResume;
    resume.disabled = pending;
    if (cancelJob && value.job !== cancelJob) {
      cancelJob = undefined;
      if (value.phase === 'idle') feedback.textContent = 'Operação encerrada. Você já pode iniciar outra reconstrução.';
    }
    counts.hidden = !value.total;
    const sides = [value.local, value.backup].filter(count => count !== undefined);
    const verified = sides.reduce((sum, count) => sum + count, 0);
    const planned = (value.total ?? 0) * sides.length;
    const overall = share(verified, planned);
    const number = percent.querySelector('.library-earth-number');
    const previous = number?.textContent;
    if (number) number.textContent = overall;
    else percent.textContent = overall + '%';
    panel.style.setProperty('--p', overall / 100);
    // A short swell when the verified share moves, unless the reader prefers still pages.
    if (number && previous !== undefined && previous !== String(overall) && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      percent.animate?.([{ transform: 'scale(1.07)', filter: 'brightness(1.35)' }, { transform: 'none', filter: 'none' }],
        { duration: 520, easing: 'cubic-bezier(.2, .8, .3, 1)' });
    }
    setSolarProgress(planned ? verified / planned : 0, value.phase);
    targets.forEach(({ name, bar, label, percent }, index) => {
      const count = index ? value.backup : value.local;
      bar.closest('li').hidden = count === undefined;
      if (count === undefined) return;
      const done = share(count, value.total);
      percent.textContent = done + '%';
      bar.closest('li').style.setProperty('--done', done);
      const target = !index && value.repairOfTopicId ? repairTopicTitle(value.letter, value.repairOfTopicId) :
        letterTopicTitle(value.letter, !index && !value.useCurrentTopic);
      bar.setAttribute('aria-label', name + ' · ' + target);
      bar.max = value.total;
      bar.value = count;
      // The counts are set in bold; the words around them stay as one sentence for assistive technology.
      const [shownCount, shownTotal] = [count, value.total].map(figure => {
        const strong = document.createElement('b');
        strong.textContent = figure;
        return strong;
      });
      label.replaceChildren((index ? 'Backup · ' : '') + target + ' · ', shownCount, ' de ', shownTotal, ' verificadas');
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
    setSolarProgress(undefined, 'unavailable');
    suspend.disabled = resume.disabled = true;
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

  promote.addEventListener('click', async () => {
    if (promoting || promote.hidden || !current?.destination?.topicId) return;
    const topicId = current.destination.topicId;
    promoting = promote.disabled = true;
    feedback.hidden = false;
    feedback.textContent = 'Conferindo a versão reparada antes de publicar…';
    try {
      const response = await fetch(endpoint + '?op=rebuildpromote', { method: 'POST', credentials: 'same-origin',
        redirect: 'error', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topicId, confirm: true }) });
      const result = await response.json();
      feedback.textContent = result.state === 'rebuild_promoted' ? 'Versão reparada publicada. O tópico anterior foi preservado.' :
        result.state === 'rate_limited' && result.retryAfter ? 'O Telegram pediu uma pausa. Tente novamente em ' + formatWait(result.retryAfter) + '.' :
        'A publicação da versão reparada ficou pendente. Confira a fila e tente novamente.';
    } catch {
      feedback.textContent = 'A resposta se perdeu. A RHEA vai verificar o estado salvo.';
    } finally {
      promoting = promote.disabled = false;
      if (enabled) void refresh();
    }
  });

  resume.addEventListener('click', async () => {
    const job = current?.job;
    if (!job || resume.hidden || resume.disabled) return;
    resumingRequest = true;
    suspend.disabled = resume.disabled = cancel.disabled = true;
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

  suspend.addEventListener('click', async () => {
    const job = current?.job;
    if (!job || suspend.hidden || suspend.disabled) return;
    suspendingRequest = true;
    suspend.disabled = cancel.disabled = resume.disabled = true;
    feedback.hidden = false;
    feedback.textContent = 'Solicitando a suspensão…';
    try {
      const response = await fetch(endpoint + '?op=rebuildsuspend', { method: 'POST', credentials: 'same-origin',
        redirect: 'error', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job, confirm: true }) });
      const result = await response.json();
      feedback.textContent = result.state === 'rebuild_suspend_requested' ?
        'Suspensão aceita. O leitor vai parar após a publicação em curso.' :
        'A suspensão não foi confirmada. Confira o estado atualizado no painel.';
    } catch {
      feedback.textContent = 'A conexão caiu. A RHEA vai consultar a suspensão no servidor.';
    } finally {
      suspendingRequest = false;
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
    suspend.disabled = resume.disabled = cancel.disabled = true;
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
      setSolarProgress(0, 'idle');
      clearTimeout(poll);
      clearInterval(clock);
      if (dialog.open) dialog.close();
      panel.hidden = counts.hidden = wait.hidden = stage.hidden = estimate.hidden = io.hidden = true;
    },
    get current() { return current; },
    get blocks() { return Boolean(current && !['idle', 'archived', 'done', 'legacy'].includes(current.phase)); },
  };
}
