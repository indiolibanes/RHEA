import { insertedCovers, organizationInput, rebuildDeadline, rebuildIntakeScan, rebuildLimit } from './organization-contract.mjs';
import { formatWait } from './telegram-wait.mjs';
import { watchRebuildActivity } from './rebuild-activity.mjs';
import { letterTopicTitle, repairTopicTitle } from './forum-contract.mjs';

const previewRetryLimit = 2;
const checkInProgress = phase => ['queued', 'checking', 'waiting'].includes(phase);

// Name the post that crosses the cover and what ties it to the other side, when the reader could tell.
function coverOrderReason({ postId, detail, movedPostId, relatedPostId } = {}) {
  const cover = postId ? ' da capa #' + postId : ' da capa';
  const moved = movedPostId === postId ? 'a própria capa' : 'a publicação #' + movedPostId;
  const link = {
    reply: 'a resposta #' + relatedPostId + ' exige antecipar ' + moved + '.',
    album: 'manter o álbum da publicação #' + relatedPostId + ' junto exige antecipar ' + moved + '.',
  }[detail];
  return link ? 'o plano não consegue preservar a ordem do bloco' + cover + ' porque ' + link + ' A cópia não começou.' :
    'um álbum ou uma resposta impede a ordem do bloco' + cover + '. A cópia não começou.';
}

export async function publicationResponse(response) {
  if (response.type === 'opaqueredirect' || response.status === 401) return { state: 'access_required' };
  if (response.status === 403) return { state: 'not_allowed' };
  if (response.status === 404) return { state: 'endpoint_missing' };
  const result = await response.json().catch(() => null);
  return typeof result?.state === 'string' ? result : { state: 'unavailable' };
}

// `onState` follows an automatic letter write for the buttons beside the letter: checking, ready, occupied (with the
// destinations that still hold posts), writing, done, error or idle.
export function organizationPublication(get, endpoint, { onState = () => {} } = {}) {
  const container = get('publish');
  const dialog = get('publish-dialog');
  const review = get('publish-review');
  const run = get('publish-run');
  const pause = get('publish-pause');
  const reopen = get('publish-reopen');
  const status = get('publish-status');
  const progress = get('progress');
  const wait = get('publish-wait');
  const isAutomaticRebuild = () => rebuild && Array.isArray(selection?.order);
  const storageKey = 'rhea:telegram:copy:v1:' + endpoint;
  const rows = {
    local: { bar: get('progress-local'), text: get('progress-local-text') },
    backup: { bar: get('progress-backup'), text: get('progress-backup-text') },
  };
  let selection;
  let checkId;
  let retryCheck = false;
  let checkObserver;
  let checkObserverTimer;
  let currentCheck;
  let cancelledRun;
  const checkPanel = get('check');
  const cancelCheck = get('check-cancel');
  const checkFeedback = get('check-feedback');
  const operationChanged = () => checkPanel.dispatchEvent(new Event('rhea:telegram-operation', { bubbles: true }));
  let destinations;
  let rebuild;
  let reconstructionIds;
  let approval;
  let approvalExpiresAt;
  let active;
  let paused;
  let approved = false;
  let retryUntil = 0;
  let retryTimer;
  let resumeAfterWait = false;
  let lastProgress;
  let recovery;
  let queued = false;
  let pollTimer;
  let previewDeferred = false;
  let approveAfterPreview = false;
  let reviewedReplyChanges = '';
  const activity = watchRebuildActivity(get, endpoint, updateActivity);
  let writeState = 'idle';
  const notify = (state, detail = {}) => {
    writeState = state;
    onState(state, detail);
  };

  function updateActivity() {
    operationChanged();
    if (!rebuild) return;
    if (activity.blocks && !approved) {
      previewDeferred = true;
      approval = undefined;
      review.hidden = true;
      if (dialog.open) dialog.close();
      status.textContent = 'Veja o painel Reconstrução no Telegram antes de iniciar outra cópia.';
      notify('activity');
    } else if (approved && queued && activity.current?.letter === selection.letter && activity.current.phase !== 'archived') {
      clearTimeout(pollTimer);
      clearInterval(retryTimer);
      container.hidden = true;
      const { phase, destination, local, backup, total } = activity.current;
      if (phase === 'done' && writeState !== 'done' && destination?.topicId === selection.replacementTopicId &&
          local === total && (!hasBackup() || backup === total)) {
        removeSavedCopy();
        notify('done', { topicId: destination.topicId });
      }
    } else if (approved && queued && ['idle', 'archived'].includes(activity.current?.phase) && !active) {
      clearTimeout(pollTimer);
      clearInterval(retryTimer);
      void handle('status', true);
    } else if (previewDeferred && !active) {
      previewDeferred = false;
      void handle('preview', true);
    }
  }

  function savedCopy() {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey));
      if (!Number.isSafeInteger(saved?.retryAt) || saved.retryAt < 0 || typeof saved.automatic !== 'boolean') return;
      const operation = saved.selection?.replacementTopicId === undefined ? 'organizestatus' : 'rebuildstatus';
      const plan = organizationInput(operation, saved.selection);
      if (plan) return { selection: plan, retryAt: saved.retryAt, automatic: saved.automatic, queued: saved.queued === true };
    } catch { /* Storage can be disabled or cleared by the browser. */ }
  }

  const matchesSavedCopy = plan => JSON.stringify(plan) === JSON.stringify(savedCopy()?.selection);

  function saveCopy(onlyIfSaved = false) {
    try {
      const plan = organizationInput(rebuild ? 'rebuildstatus' : 'organizestatus', selection);
      if (plan && (!onlyIfSaved || matchesSavedCopy(plan))) {
        localStorage.setItem(storageKey, JSON.stringify({ selection: plan, retryAt: retryUntil, automatic: resumeAfterWait, queued }));
      }
    } catch { /* The copy can still continue in the current tab. */ }
  }

  function removeSavedCopy() {
    try {
      const plan = organizationInput(rebuild ? 'rebuildstatus' : 'organizestatus', selection);
      if (plan && matchesSavedCopy(plan)) localStorage.removeItem(storageKey);
    } catch { /* Storage can be disabled. */ }
  }

  // Each destination reports on its own: verified copies of the total plus a text state, never color alone.
  function showProgress(local, backup, total, state) {
    const label = (count, done) => {
      const stateText = state === 'recovery' ? 'verificação interrompida' : done ? 'concluído' :
        state === 'paused' ? 'pausado' : state === 'running' ? 'em andamento' : 'aguardando';
      return count + ' de ' + total + ' verificadas · ' + stateText;
    };
    for (const [key, count] of [['local', local], ['backup', backup]]) {
      rows[key].bar.max = Math.max(total, 1);
      rows[key].bar.value = count;
      rows[key].text.textContent = total ? label(count, count === total) : '';
    }
  }

  function clear() {
    active?.abort();
    active = selection = destinations = approval = approvalExpiresAt = reconstructionIds = undefined;
    checkId = undefined;
    retryCheck = false;
    rebuild = false;
    recovery = undefined;
    queued = previewDeferred = approveAfterPreview = false;
    reviewedReplyChanges = '';
    clearTimeout(pollTimer);
    clearInterval(retryTimer);
    wait.hidden = true;
    resumeAfterWait = false;
    lastProgress = undefined;
    approved = false;
    paused = true;
    if (dialog.open) dialog.close();
    container.hidden = run.hidden = pause.hidden = progress.hidden = reopen.hidden = true;
    showProgress(0, 0, 0, '');
    review.hidden = review.disabled = false;
    status.textContent = '';
    run.textContent = 'Executar cópia';
    notify('idle');
  }

  function showCooldown(action) {
    clearInterval(retryTimer);
    const copying = action === 'next' || action === 'status';
    if (isAutomaticRebuild()) {
      review.hidden = run.hidden = pause.hidden = true;
      // Only promise what the reader will do: a queued copy continues on the server, anything else in this tab.
      status.textContent = copying && queued ?
        'O Telegram pediu uma pausa. A RHEA retoma a cópia sozinha, a partir do último ponto conferido. Você pode fechar esta aba.' :
        copying ? 'O Telegram pediu uma pausa. A cópia continua nesta aba ao fim da espera.' :
        'O Telegram pediu uma pausa na conferência da letra ' + selection.letter +
          '. Ao fim da espera, a RHEA confere os destinos e pede sua autorização.';
      if (copying && lastProgress) renderProgress(lastProgress, 'paused');
      const tick = () => {
        const seconds = Math.max(0, Math.ceil((retryUntil - Date.now()) / 1000));
        wait.hidden = !seconds;
        wait.textContent = seconds ? (copying ? 'A cópia continua em ' : 'A conferência continua em ') + formatWait(seconds) : '';
        if (!seconds && !active) {
          clearInterval(retryTimer);
          void handle(action, true);
        }
      };
      retryTimer = setInterval(tick, 1000);
      tick();
      return;
    }
    run.hidden = !copying;
    pause.hidden = !resumeAfterWait;
    pause.textContent = 'Pausar retomada automática';
    if (copying && lastProgress) renderProgress(lastProgress, 'paused');
    status.textContent = recovery ? 'Letra ' + selection.letter + ' · Reabra a cópia salva para continuar.' : copying && resumeAfterWait ?
      'O Telegram pediu uma pausa. A cópia será retomada automaticamente nesta aba.' :
      'O Telegram pediu uma pausa. Aguarde o intervalo para continuar.';
    const countdownButton = copying ? run : review;
    const actionLabel = copying ? 'Retomar cópia' : isAutomaticRebuild() ? 'Autorizar reconstrução' :
      rebuild ? 'Revisar reconstrução' : 'Revisar publicação';
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((retryUntil - Date.now()) / 1000));
      review.disabled = run.disabled = remaining > 0 || Boolean(active || recovery);
      run.hidden = !copying || (!remaining && Boolean(recovery));
      countdownButton.textContent = remaining ? 'Aguarde ' + remaining + ' s' : actionLabel;
      if (remaining) return;
      clearInterval(retryTimer);
      pause.hidden = true;
      if (recovery) return;
      if (resumeAfterWait) {
        resumeAfterWait = false;
        status.textContent = copying ? 'Retomando a cópia…' : 'Retomando a conferência dos destinos…';
        void handle(action, true);
      } else {
        status.textContent = 'O intervalo terminou. Você pode ' + (copying ? 'retomar a cópia.' : 'repetir a revisão.');
      }
    };
    retryTimer = setInterval(tick, 1000);
    if (!active || retryUntil > Date.now()) tick();
  }

  function pauseForTelegram(result, action) {
    if (!Number.isInteger(result.retryAfter) || result.retryAfter < 1) {
      display({ state: 'unavailable' });
      return;
    }
    const received = Date.now();
    const estimate = received + result.retryAfter * 1000;
    retryUntil = Number.isSafeInteger(result.retryAt) && Math.abs(result.retryAt - estimate) <= 5000 ? result.retryAt : estimate;
    resumeAfterWait = isAutomaticRebuild() || (action === 'next' && !paused);
    if (action === 'next' || action === 'status') saveCopy();
    if (action === 'preview' && isAutomaticRebuild()) {
      notify('waiting', { message: 'O Telegram pediu uma pausa na conferência. O contador indica quando ela poderá continuar.' });
    }
    showCooldown(action);
  }

  // A reconstruction may include the backup group's Letter topic as a second destination.
  const hasBackup = () => !rebuild || selection?.backupTopicId !== undefined;

  function describeDestinations(value, topics) {
    const target = topics?.target ?? (value.repairOfTopicId ?
      repairTopicTitle(value.letter, value.repairOfTopicId) : letterTopicTitle(value.letter, !value.useCurrentTopic));
    const backup = hasBackup() ? topics?.backup ?? letterTopicTitle(value.letter) : '';
    return { target, backup };
  }

  function configure(value, rebuildIds, topics) {
    clear();
    selection = value;
    rebuild = value.replacementTopicId !== undefined;
    if (rebuild) destinations = describeDestinations(value, topics);
    const order = value.order ?? rebuildIds;
    reconstructionIds = order && [...order, ...Array.from(insertedCovers(order, value.excludeIds, value.publications).values(), cover => cover.id)];
    rows.backup.bar.closest('li').hidden = rebuild && !hasBackup();
    rows.local.bar.closest('li').querySelector('span').textContent = rebuild ? 'Tópico [NEW]' : 'Mesmo grupo';
    get('publish-title').textContent = rebuild ? 'Aprovar reconstrução da letra' : 'Aprovar cópia para os dois tópicos';
    // An automatic letter is authorized by the buttons beside the letter, not by this one.
    review.hidden = isAutomaticRebuild();
    review.textContent = isAutomaticRebuild() ? 'Autorizar e executar' : rebuild ? 'Revisar reconstrução' : 'Revisar publicação';
    get('publish-approve').textContent = isAutomaticRebuild() ? 'Autorizar e executar' : 'Aprovar cópia';
    container.hidden = false;
  }

  function prepare(value, rebuildIds, topics) {
    // A read-only refresh can render the same plan while its review or copy is in progress.
    if (isAutomaticRebuild() && approved) return;
    if (JSON.stringify(value) === JSON.stringify(selection)) return;
    configure(value, rebuildIds, topics);
    if (activity.blocks && rebuild) updateActivity();
    else if (retryUntil > Date.now()) showCooldown('preview');
    else if (isAutomaticRebuild()) void handle('preview', true);
  }

  // Compatibility for readers that return the authorized plan without a queue snapshot.
  async function restoreFromServer(expected, response) {
    const result = await response;
    if (selection !== expected) return;
    if (activity.current) {
      if (expected && activity.current.phase === 'legacy') {
        status.textContent = 'O servidor bloqueou a autorização. Veja o registro no painel Reconstrução no Telegram.';
      }
      return;
    }
    const plan = result?.state === 'rebuild_queue' ? organizationInput('rebuildstatus', result.selection) : null;
    if (!plan?.order) {
      if (expected) status.textContent = 'O leitor retornou um registro pendente sem identificar uma execução ativa. Verifique a versão do leitor e o registro no Railway.';
      return;
    }
    if (expected && ['letter', 'currentTopicId', 'sourceTopicId', 'replacementTopicId', 'backupTopicId', 'useCurrentTopic']
      .some(key => expected[key] !== plan[key])) {
      status.textContent = 'Pendência na letra ' + plan.letter + '. Selecione essa letra para acompanhar a cópia.';
      return;
    }
    configure(plan, plan.order);
    const holder = container.closest('details');
    if (holder) holder.open = true;
    queued = approved = resumeAfterWait = true;
    review.hidden = true;
    status.textContent = 'Letra ' + plan.letter + ' · consultando a cópia autorizada no servidor…';
    void handle('status', true);
  }

  function restore() {
    const queue = activity.start();
    observeCheck();
    if (selection) return;
    const saved = savedCopy();
    if (!saved) {
      void restoreFromServer(undefined, queue);
      return;
    }
    configure(saved.selection);
    retryUntil = Math.max(retryUntil, saved.retryAt);
    review.hidden = true;
    const holder = container.closest('details');
    if (holder) holder.open = true;
    if (isAutomaticRebuild()) {
      queued = saved.queued;
      approved = true;
      if (retryUntil > Date.now()) showCooldown('status');
      else void handle('status', true);
      return;
    }
    recovery = saved;
    reopen.hidden = false;
    showCooldown('next');
  }

  async function request(operation, signal, confirmation) {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(rebuild ? rebuildDeadline + 10_000 : 30_000)]);
    const response = await fetch(endpoint + '?op=' + (rebuild ? 'rebuild' : 'organize') + operation, { method: 'POST', credentials: 'same-origin',
      redirect: 'manual', cache: 'no-store', signal: bounded, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...selection, ...confirmation }),
    });
    return publicationResponse(response);
  }

  async function checkRequest(signal, body, operation = body ? 'rebuildcheck' : 'rebuildcheckstatus') {
    const response = await fetch(endpoint + '?op=' + operation, {
      method: body ? 'POST' : 'GET', credentials: 'same-origin', redirect: 'manual', cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(body ? 40_000 : 12_000)]),
      ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return publicationResponse(response);
  }

  function renderCheck(result) {
    if (result.state === 'rebuild_check_idle') {
      currentCheck = undefined;
      checkPanel.hidden = true;
      checkFeedback.textContent = '';
      operationChanged();
    }
    if (!result.check) return;
    const { letter, phase, retryAt, reason, run } = result.check;
    if (cancelledRun === run && run && phase !== 'cancelled') return;
    if (currentCheck?.run !== run) checkFeedback.textContent = '';
    currentCheck = result.check;
    checkPanel.dataset.phase = phase;
    cancelCheck.hidden = !run || !checkInProgress(phase);
    const topicProblem = {
      topic_missing: 'O leitor não encontrou um dos tópicos previstos.',
      topic_closed: 'Um dos tópicos previstos está fechado ou oculto.',
      topic_name: 'O nome de um dos tópicos mudou.',
      destination_not_empty: 'Um dos destinos já contém publicações.',
    }[reason?.code];
    const messages = {
      queued: 'Na fila do leitor. Você pode fechar esta aba.',
      checking: 'Em andamento no leitor. Você pode fechar esta aba.',
      waiting: 'O Telegram pediu uma pausa. O leitor retoma sozinho a partir de ' +
        new Date(retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '.',
      ready: 'Conferência concluída. Selecione esta letra para revisar o resultado.',
      cancelled: 'Conferência cancelada. Selecione a letra e toque em Tentar novamente para refazê-la.',
      blocked: (topicProblem ?? 'A conferência parou.') + ' Selecione esta letra para ver os detalhes.',
    };
    const summary = 'Letra ' + letter + ' · ' + messages[phase];
    if (get('check-status').textContent !== summary) get('check-status').textContent = summary;
    checkPanel.hidden = false;
    operationChanged();
  }

  cancelCheck.addEventListener('click', async () => {
    const { run } = currentCheck ?? {};
    if (!run || cancelCheck.disabled || cancelCheck.hidden) return;
    cancelCheck.disabled = true;
    checkFeedback.textContent = 'Cancelando a conferência no leitor…';
    try {
      const result = await checkRequest(new AbortController().signal, { run, confirm: true }, 'rebuildcheckcancel');
      if (result.state === 'rebuild_check_cancelled' && result.check?.run === run) {
        cancelledRun = run;
        if (currentCheck?.run !== run) return;
        renderCheck(result);
        checkFeedback.textContent = '';
        get('check-title').focus({ preventScroll: true });
        if (checkId === result.check.id && !approved) {
          clearTimeout(pollTimer);
          active?.abort();
          active = undefined;
          approval = undefined;
          approveAfterPreview = false;
          review.disabled = false;
          display(result);
        }
      } else {
        checkFeedback.textContent = result.state === 'rebuild_check_cancel_conflict' ? 'A situação da conferência mudou. Consultando o leitor…' :
          'O leitor não confirmou o cancelamento. Confira a situação antes de tentar de novo.';
        observeCheck();
      }
    } catch {
      checkFeedback.textContent = 'A conexão caiu. A RHEA vai conferir se o cancelamento foi salvo.';
      observeCheck();
    } finally {
      cancelCheck.disabled = false;
    }
  });

  function stopCheckObservation() {
    clearTimeout(checkObserverTimer);
    checkObserver?.abort();
    checkObserver = undefined;
  }

  function observeCheck() {
    stopCheckObservation();
    const observer = new AbortController();
    checkObserver = observer;
    const refresh = async () => {
      const result = await checkRequest(observer.signal).catch(() => ({ state: 'unavailable' }));
      if (observer.signal.aborted) return;
      renderCheck(result);
      // With a selected letter the review polls for its own check.
      if (!checkId && checkInProgress(result.check?.phase)) {
        checkObserverTimer = setTimeout(refresh, 5000);
      }
    };
    void refresh();
  }

  async function requestPreview(signal) {
    if (!isAutomaticRebuild()) return request('preview', signal);
    if (checkId) {
      const result = await checkRequest(signal);
      if (result.state === 'rebuild_check_status') {
        renderCheck(result);
        if (result.check?.id !== checkId) return { ...result, state: 'rebuild_check_conflict' };
        if (checkInProgress(result.check.phase)) return { ...result, state: 'rebuild_check' };
        if (result.check.phase === 'cancelled') return { ...result, state: 'rebuild_check_cancelled' };
      } else if (result.state !== 'rebuild_check_idle') {
        return result.state === 'unavailable' ? { state: 'busy' } : result;
      }
    }
    const result = await checkRequest(signal, { selection, ...(retryCheck && { retry: true }) });
    if (signal.aborted) return result;
    if (['rebuild_check', 'rebuild_check_conflict', 'rebuild_check_cancelled'].includes(result.state)) renderCheck(result);
    if (result.state === 'rebuild_check') checkId = result.check.id;
    if (result.state !== 'busy') retryCheck = false;
    return result;
  }

  function renderProgress(details, state) {
    progress.hidden = false;
    const local = (hasBackup() ? details.localCopies : details.copies).length;
    const backup = hasBackup() ? details.copies.length : 0;
    showProgress(local, backup, details.total, state);
    return { local, backup };
  }

  function display(result) {
    const details = result.mirror;
    const side = { local: rebuild ? 'No tópico [NEW]' : 'No mesmo grupo', destination: rebuild && !hasBackup() ? 'No tópico [NEW]' : 'No backup',
      source: 'Na origem', account: 'Na conexão Telegram' }[result.issue?.side];
    const recoveryMessage = {
      checkpoint_invalid: 'A RHEA não conseguiu ler o registro da cópia no servidor. O registro e os tópicos precisam ser conferidos antes de iniciar outra cópia.',
      checkpoint_write_failed: 'A RHEA não conseguiu salvar o progresso no servidor. Confira o armazenamento do leitor no Railway antes de tentar novamente.',
      rebuild_pending: 'Já existe uma reconstrução pendente no servidor. A RHEA procura a autorização anterior para esta letra.',
      receipt_unconfirmed: 'A RHEA não conseguiu confirmar ' + (side ? side[0].toLowerCase() + side.slice(1) : 'no destino') +
        ' a cópia da publicação ' + (result.issue?.postId ? 'de origem #' + result.issue.postId : 'pendente') +
        '. Preserve as cópias encontradas até concluir a conferência.',
    }[result.issue?.code];
    const postReason = {
      service_event: 'é um evento de serviço do Telegram.',
      reply: 'tem uma resposta com vínculo que a RHEA não conseguiu preservar.',
      protected_or_temporary: 'tem conteúdo protegido ou temporário.',
      forwarded_or_bot: 'foi encaminhada ou veio de um bot.',
      text_format: 'usa uma legenda ou formatação que o piloto não consegue preservar.',
      text_length: 'tem texto ou legenda acima do limite de 4096 unidades de texto da cópia.',
      text_bounds: 'tem formatação com uma posição ou extensão inválida no texto ou na legenda.',
      text_mention: 'menciona uma conta pelo ID interno. Edite a menção no Telegram para usar um @usuário, se houver, e refaça a conferência.',
      text_entity: 'tem um tipo de formatação que o leitor não conseguiu preservar.',
      media_type: 'usa um tipo de mídia fora do piloto.',
      media_reference: 'tem uma referência de mídia indisponível.',
      filename: 'tem um nome de arquivo que o piloto não consegue preservar.',
      file_size: 'excede o limite permitido para mídia nesse piloto.',
      large_file_size: 'excede 4 GiB por arquivo.',
    }[result.issue?.detail];
    const { detail, relatedPostId, sourceTopicId } = result.issue ?? {};
    const related = relatedPostId ? ' #' + relatedPostId : '';
    const layoutReason = {
      partial_album: 'a seleção deixou de fora a publicação' + related + ' do mesmo álbum.',
      album_order: 'a ordem da seleção separa ou reordena publicações do mesmo álbum.',
      invalid_album: 'o agrupamento da publicação é incompatível com a cópia do álbum.',
      invalid_selection: 'a seleção repete a publicação.',
      reply_target_missing: 'a publicação responde à mensagem' + related + ', que ficou fora da seleção.',
      reply_order: 'a publicação precisa vir depois da mensagem' + related + ' à qual responde.',
      reply_cycle: 'o vínculo com a mensagem' + related + ' cria um ciclo entre os blocos.',
    }[detail];
    const reason = {
      account_unverified: 'reconecte a conta autorizada.',
      group_unavailable: 'confira o convite e a participação da conta conectada no grupo.',
      group_not_forum: 'o grupo cadastrado precisa ter tópicos habilitados.',
      destination_not_empty: 'o tópico precisa estar vazio para o piloto.',
      group_protected: 'o Telegram impede a cópia de conteúdo protegido.',
      group_not_owned: rebuild ? 'a conta conectada precisa ter permissão para gerenciar tópicos nos grupos.' :
        'a conta conectada precisa ser proprietária do grupo.',
      backup_unconfigured: 'o grupo de backup não está configurado no Railway. É preciso configurar o grupo para publicar.',
      history_limit: rebuild ? (result.issue?.detail === 'scan_budget' ?
        'há um arquivo da letra além das últimas ' + rebuildIntakeScan.toLocaleString('pt-BR') + ' mensagens de Requests.' :
        'o leitor aceita até ' + rebuildLimit.toLocaleString('pt-BR') + ' publicações por reconstrução.') :
        'o tópico de origem precisa ter até 60 publicações neste piloto.',
      selection_changed: 'um arquivo aprovado mudou ou saiu do tópico.',
      topic_name: 'o tópico deixou de corresponder à letra esperada.',
      dual_topic_name: 'o nome do tópico deixou de corresponder à configuração do piloto.',
      topic_missing: 'o tópico não foi encontrado. Confira os destinos novamente.',
      topic_closed: 'reabra o tópico de destino no Telegram e confira os destinos novamente.',
      source_empty: 'nenhuma publicação da seleção foi encontrada. Recarregue o inventário.',
      history_unverified: 'a leitura ficou incompleta ou o tópico mudou durante a revisão. A RHEA interrompeu a operação.',
      album_or_reply: layoutReason ?? 'a seleção dividiria um álbum ou uma resposta.',
      insertion_splits_album: 'o ponto de inserção divide um álbum. Escolha o começo do lote ou a publicação seguinte.',
      cover_order: coverOrderReason(result.issue),
      unsupported_post: postReason ? 'a publicação ' + postReason : 'uma publicação selecionada exige conferência no Telegram.',
    }[result.issue?.code];
    run.hidden = isAutomaticRebuild() || result.state !== 'mirror_progress';
    if (result.state === 'mirror_progress' || result.state === 'mirror_done') {
      if (!details?.copies || (hasBackup() && !details.localCopies)) {
        run.hidden = true;
        status.textContent = 'Não foi possível validar as confirmações dos dois destinos.';
        return;
      }
      lastProgress = details;
      const { local, backup } = renderProgress(details, result.state === 'mirror_done' ? 'done' : paused ? 'paused' : 'running');
      status.textContent = result.state === 'mirror_done' ? 'Cópia concluída e conferida.' :
        queued ? 'Cópia em andamento no servidor.' : paused ? 'Cópia pausada.' : 'Cópia em andamento.';
      if (isAutomaticRebuild()) {
        const complete = result.state === 'mirror_done' && details.total > 0 &&
          local === details.total && (!hasBackup() || backup === details.total);
        notify(result.state === 'mirror_done' ? 'done' : 'writing', complete ? {
          topicId: selection.replacementTopicId,
          ...(hasBackup() && { cleanup: { letter: selection.letter, fromRequests: selection.ids.length > 0 } }),
        } : {});
      }
      return;
    }
    // A letter is written only into empty topics: name each one that still holds posts.
    if (rebuild && result.issue?.code === 'destination_not_empty') {
      const occupied = (Array.isArray(result.occupied) && result.occupied.length ? result.occupied : [result.issue.side])
        .toSorted((a, b) => (a === 'local' ? 0 : 1) - (b === 'local' ? 0 : 1));
      const names = occupied.map(side => side === 'local' || !hasBackup() ?
        letterTopicTitle(selection.letter, !selection.useCurrentTopic) : letterTopicTitle(selection.letter) + ' do grupo de backup');
      const archiveAvailable = result.issue.detail === 'archived_rebuild';
      status.textContent = (names.length > 1 ? 'Os tópicos ' + names.join(' e ') + ' já têm arquivos' :
        'O tópico ' + names[0] + ' já tem arquivos') + (archiveAvailable ?
        '. A cópia arquivada pode ser retomada pelo painel Reconstrução no Telegram.' : '. Use tópicos vazios para iniciar uma nova cópia.');
      notify('occupied', { topics: names, archiveAvailable });
      return;
    }
    const messages = {
      mirror_disabled: 'A publicação piloto precisa ser habilitada no Railway.',
      mirror_recovery: 'A cópia precisa ser recuperada pelo leitor. Consulte o registro e preserve as publicações nos destinos.',
      mirror_changed: 'O histórico mudou depois da conferência. A RHEA interrompeu a operação.',
      mirror_idle: 'A cópia salva não tem uma aprovação ativa. Prepare uma nova revisão.',
      mirror_ineligible: 'A revisão foi bloqueada sem um motivo detalhado nesta versão do leitor. Recarregue a prévia e confira a versão do leitor no Railway.',
      disconnected: 'Reconecte o Telegram e repita a revisão.',
      access_required: 'Sua sessão precisa ser renovada. Entre novamente nesta interface e repita a conferência.',
      not_allowed: 'A conta atual não tem acesso à revisão da cópia.',
      unconfigured: 'A interface ainda não tem uma conexão com o leitor do Telegram. Confira a configuração do ambiente.',
      endpoint_missing: 'Esta interface não encontrou a rota do leitor do Telegram. Confira a versão implantada.',
      invalid_request: 'A interface e o leitor não aceitaram os dados da reconstrução. Recarregue o inventário e confira as versões implantadas se o erro persistir.',
      unavailable: checkId ? 'Não foi possível consultar o resultado. Confira a situação no painel Conferência dos destinos ou use Refazer escrita.' :
        'O leitor do Telegram não respondeu à conferência. Toque em Refazer escrita para tentar novamente.',
      rebuild_check_cancelled: 'Conferência cancelada. Use Tentar novamente para refazê-la.',
      rebuild_check_conflict: 'O leitor está acompanhando outra conferência. Confira a letra no painel Conferência dos destinos.',
      busy: 'Outra leitura do Telegram está em andamento. Aguarde alguns instantes e tente novamente.',
      rate_limited: 'O Telegram pediu uma pausa. Aguarde antes de retomar.',
    };
    if (result.state === 'mirror_recovery' && details?.copies && (!hasBackup() || details.localCopies)) {
      renderProgress(details, 'recovery');
    }
    const namedTarget = destinations && result.issue?.code === 'topic_missing' && (
      result.issue.side === 'local' ? destinations.target : result.issue.side === 'destination' ?
        (destinations.backup ? destinations.backup + ' no grupo de backup' : destinations.target) : '');
    const issuePlace = namedTarget ? 'No tópico ' + namedTarget :
      ['album_or_reply', 'cover_order'].includes(result.issue?.code) && sourceTopicId ? 'No tópico de origem #' + sourceTopicId : side;
    const postSuffix = result.issue?.postId && result.issue.code !== 'cover_order' ? ' Post #' + result.issue.postId + '.' : '';
    status.textContent = recoveryMessage ?? (reason && issuePlace ? issuePlace + ', ' + reason + postSuffix :
      messages[result.state] ?? 'Não foi possível confirmar a operação. Revise o progresso antes de retomar.');
    if (isAutomaticRebuild() && result.state !== 'rate_limited') notify('error', { message: status.textContent });
  }

  async function handle(action, automatic = false, previewRetries = 0) {
    if (!selection || active || recovery || Date.now() < retryUntil) return;
    if (rebuild && activity.blocks && ['preview', 'approve'].includes(action) && !approved) return;
    if (action === 'status' && queued && activity.current?.letter === selection.letter && activity.current.phase !== 'archived') return;
    if (action === 'preview') approved = false;
    const controller = new AbortController();
    active = controller;
    review.disabled = run.disabled = true;
    const { signal } = controller;
    let nextAction;
    let nextDelay;
    let nextPreviewRetries = 0;
    const retryPreview = result => {
      if (previewRetries < previewRetryLimit) {
        nextPreviewRetries = previewRetries + 1;
        nextAction = 'preview';
      }
      else {
        approveAfterPreview = false;
        display(result);
      }
    };
    try {
      if (action === 'status') {
        const result = await request('status', signal);
        if (signal.aborted) return;
        if (result.state === 'rate_limited') pauseForTelegram(result, action);
        else if (['mirror_progress', 'busy', 'unavailable'].includes(result.state)) {
          if (result.state === 'mirror_progress') {
            if (!queued && result.queued === true) {
              queued = true;
              resumeAfterWait = true;
              saveCopy();
            }
            display(result);
          } else if (isAutomaticRebuild() && result.state === 'unavailable') {
            status.textContent = 'Aguardando o leitor do Telegram para confirmar a situação da cópia.';
          }
          nextAction = result.state === 'mirror_progress' && !queued ? 'next' : 'status';
        } else if (result.state === 'mirror_idle' && approval && !queued) {
          nextAction = 'approve';
        } else {
          if (['mirror_done', 'mirror_recovery', 'mirror_changed', 'mirror_idle'].includes(result.state)) removeSavedCopy();
          if (queued && result.state === 'mirror_idle') {
            queued = approved = resumeAfterWait = false;
            container.hidden = false;
          }
          display(result);
        }
      } else if (action === 'next') {
        pause.hidden = isAutomaticRebuild();
        pause.textContent = 'Pausar após este lote';
        paused = false;
        if (lastProgress) renderProgress(lastProgress, 'running');
        let remaining = rebuild ? (hasBackup() ? 4 : 2) * (reconstructionIds?.length ?? rebuildLimit) : 4 * selection.ids.length;
        let result;
        do {
          result = await request('next', signal);
          if (signal.aborted) return;
          if (['mirror_done', 'mirror_recovery', 'mirror_changed', 'mirror_idle'].includes(result.state)) removeSavedCopy();
          if (!isAutomaticRebuild() || !['busy', 'unavailable'].includes(result.state)) display(result);
          if (result.state === 'rate_limited') pauseForTelegram(result, action);
        } while (result.state === 'mirror_progress' && !paused && --remaining > 0);
        if (isAutomaticRebuild() && ['busy', 'unavailable', 'mirror_progress'].includes(result.state)) nextAction = action;
        if (paused && result.state === 'mirror_progress') {
          status.textContent += ' Cópia pausada.';
        }
      } else {
        const checking = action === 'preview' && !approveAfterPreview;
        const previewMessage = destinations ? 'Conferindo ' + [destinations.target, destinations.backup &&
          destinations.backup + ' no grupo de backup'].filter(Boolean).join(' e ') +
          ' antes de solicitar a escrita…' : 'Conferindo as publicações e os destinos…';
        status.textContent = action === 'preview' ? previewMessage : 'Registrando sua autorização…';
        if (isAutomaticRebuild()) notify(checking ? 'checking' : 'writing', checking ? { previewMessage, hasBackup: hasBackup() } : {});
        const result = await (action === 'preview' ? requestPreview(signal) : request(action, signal, { approval, confirm: true }));
        if (signal.aborted) return;
        if (action === 'preview' && result.state === 'rebuild_check') {
          const waiting = result.check.phase === 'waiting';
          const message = waiting ? 'O Telegram pediu uma pausa. O leitor retoma a conferência sozinho. Você pode fechar esta aba.' :
            previewMessage + ' A conferência continua no leitor se você fechar esta aba.';
          status.textContent = message;
          notify(waiting ? 'waiting' : 'checking', { hasBackup: hasBackup(), ...(waiting ? { message } : { previewMessage: message }) });
          nextAction = 'preview';
          nextDelay = waiting ? 5000 : 2500;
        } else if (action === 'preview' && result.state === 'mirror_preview') {
          if (rebuild && activity.blocks) {
            updateActivity();
            return;
          }
          const preview = result.mirror;
          const ids = reconstructionIds ?? selection.order ?? selection.ids;
          const planned = new Set(ids);
          const matches = preview?.posts?.length === ids.length && (isAutomaticRebuild() ?
            new Set(preview.posts.map(post => post.id)).size === ids.length && preview.posts.every(post => planned.has(post.id)) :
            preview.posts.every((post, index) => post.id === ids[index]));
          if (!preview?.destination || (rebuild ? !preview.source : !preview.localDestination) ||
              (rebuild && hasBackup() && !preview.localDestination) ||
              !matches) {
            display({ state: 'mirror_changed' });
            return;
          }
          approval = preview.approval;
          approvalExpiresAt = preview.expiresAt;
          get('publish-targets').textContent = rebuild ? preview.source + ' → ' + (hasBackup() ? preview.localDestination + ' · ' + preview.destination : preview.destination) :
            preview.localDestination + ' · ' + preview.destination;
          if (isAutomaticRebuild()) {
            const detached = preview.posts.filter(post => post.detachedReplyTo !== undefined);
            const replyChanges = detached.map(post => post.id + ':' + post.detachedReplyTo).join(',');
            const mayReapprove = approveAfterPreview && replyChanges === reviewedReplyChanges;
            reviewedReplyChanges = replyChanges;
            const notice = detached.length === 1 ?
              'A publicação #' + detached[0].id + ' será copiada sem o vínculo de resposta à capa #' + detached[0].detachedReplyTo + ' de outro bloco.' :
              detached.length > 1 ? detached.length + ' publicações serão copiadas sem o vínculo de resposta à capa de outro bloco.' : '';
            status.textContent = 'Conferência concluída. ' + ids.length +
              (ids.length === 1 ? ' publicação' : ' publicações') + ' por destino.';
            approveAfterPreview = false;
            if (mayReapprove) {
              // Only reuse approval when the refreshed preview has the same reply changes.
              approved = true;
              nextAction = 'approve';
            } else {
              approved = false;
              notify('ready', { notice });
            }
          } else {
            get('publish-files').replaceChildren(...preview.posts.map(post =>
              Object.assign(document.createElement('li'), { textContent: '#' + post.id + ' · ' + post.label })));
            status.textContent = 'Confira a ordem e confirme a cópia no diálogo.';
            dialog.showModal();
          }
        } else if (isAutomaticRebuild() && action === 'preview' && result.state === 'busy') {
          retryPreview(result);
        } else {
          if (isAutomaticRebuild() && result.queued === true) {
            queued = true;
            get('check').hidden = true;
          }
          if (!['busy', 'unavailable'].includes(result.state) || !isAutomaticRebuild()) display(result);
          if (isAutomaticRebuild()) {
            if (['mirror_done', 'mirror_recovery', 'mirror_changed'].includes(result.state)) removeSavedCopy();
            if (action === 'preview' && result.issue?.code === 'rebuild_pending') {
              void restoreFromServer(selection, activity.refresh());
            }
            if (action === 'preview' && result.issue?.detail === 'archived_rebuild') void activity.refresh();
            if (result.state === 'mirror_progress' && lastProgress) {
              approved = true;
              queued = result.queued === true;
              retryUntil = 0;
              resumeAfterWait = true;
              saveCopy();
              if (queued && activity.current) void activity.refresh();
              nextAction = queued ? 'status' : 'next';
            } else if (action !== 'preview' && ['busy', 'unavailable'].includes(result.state)) {
              // Approval transport can fail after the reader commits it. Read the journal before retrying.
              nextAction = action === 'approve' ? 'status' : action;
            } else if (action === 'approve' && result.state === 'mirror_changed' && !result.issue) {
              approved = false;
              nextAction = 'preview';
            }
          }
          if (isAutomaticRebuild() && action === 'preview' && result.state === 'unavailable') {
            approveAfterPreview = approved = false;
            display(result);
          }
          if (result.state === 'rate_limited') pauseForTelegram(result, action);
        }
      }
    } catch {
      if (!signal.aborted) {
        if (isAutomaticRebuild() && action === 'preview') {
          if (checkId) retryPreview({ state: 'unavailable' });
          else {
            observeCheck();
            approveAfterPreview = approved = false;
            display({ state: 'unavailable' });
          }
        }
        else if (isAutomaticRebuild()) nextAction = action === 'approve' ? 'status' : action;
        else display({ state: 'unavailable' });
      }
    } finally {
      if (active === controller) {
        active = undefined;
        pause.hidden = isAutomaticRebuild() || !resumeAfterWait;
        review.disabled = run.disabled = Date.now() < retryUntil;
        if (!nextAction && !automatic && !dialog.open && !run.hidden && !run.disabled) run.focus();
      }
    }
    if (nextAction && !signal.aborted) pollTimer = setTimeout(() => void handle(nextAction, true, nextPreviewRetries),
      nextDelay ?? (nextAction === 'status' ? 2000 : 1000));
  }

  // Closing the dialog returns focus to the control that opened it, or to the next action after approval.
  dialog.addEventListener('close', () => { if (selection && !approved) review.focus(); });
  // The approval covers the destination publications already included in the preview.
  function authorize() {
      if (!isAutomaticRebuild() || !approval || active || activity.blocks || approved) return;
      approved = true;
      review.hidden = true;
      status.focus();
      retryUntil = 0;
      resumeAfterWait = true;
      notify('writing');
      saveCopy();
      if (approvalExpiresAt <= Date.now()) {
        approveAfterPreview = true;
        void handle('preview', true);
      } else void handle('approve', true);
  }

  // "Refazer escrita" / "Tentar novamente": the same letter is checked again from the start; the reader writes only
  // into empty topics, so a finished or partial copy asks for its topics to be emptied first.
  function redo() {
    if (!selection || !isAutomaticRebuild() || active || activity.blocks || (approved && !['done', 'error', 'occupied'].includes(writeState))) return;
    const value = selection;
    const ids = reconstructionIds;
    const topics = destinations;
    removeSavedCopy();
    clear();
    configure(value, ids, topics);
    retryCheck = true;
    void handle('preview', true);
  }

  review.addEventListener('click', () => {
    if (isAutomaticRebuild()) authorize();
    else void handle('preview');
  });
  get('publish-approve').addEventListener('click', () => {
    if (!approval || (rebuild && activity.blocks)) return;
    approved = true;
    dialog.close();
    void handle('approve');
  });
  run.addEventListener('click', () => handle('next'));
  reopen.addEventListener('click', () => {
    if (!recovery) return;
    resumeAfterWait = recovery.automatic;
    recovery = undefined;
    reopen.hidden = true;
    showCooldown('next');
    if (!run.disabled) run.focus();
    else if (!pause.hidden) pause.focus();
  });
  pause.addEventListener('click', () => {
    paused = true;
    if (resumeAfterWait) {
      resumeAfterWait = false;
      pause.hidden = true;
      status.textContent = 'Retomada automática pausada. Aguarde o intervalo para retomar manualmente.';
    }
    saveCopy(true);
  });
  function stopActivity() {
    stopCheckObservation();
    checkPanel.hidden = true;
    activity.stop();
    operationChanged();
  }
  return { clear, prepare, restore, authorize, redo, stopActivity, get state() { return writeState; } };
}
