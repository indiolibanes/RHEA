import { json, request } from './tools.mjs';
import { host } from './host.mjs';

// The Private keeps `relay:*` grants and `relay_*` actions; RHEA uses `rhea:*`. Match the name after the prefix.
const hasScope = (item, scope) => item.scope.split(' ').some(value => value === 'rhea:' + scope || value === 'relay:' + scope);
const actionName = action => String(action).replace(/^(?:rhea|relay)_/, '');

const idPattern = /^[A-Za-z0-9_-]{43}$/;
const byId = id => document.getElementById(id);
const requestKey = 'rhea-mcp-request';
const body = input => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });

export function mountMcpPanel() {
  const panel = byId('mcp-review');
  const notice = byId('mcp-notice');
  const approval = byId('mcp-approval');
  const entries = byId('mcp-grants');
  const approve = byId('mcp-approve');
  const deny = byId('mcp-deny');
  const allowPropose = byId('mcp-allow-propose');
  const allowOrganize = byId('mcp-allow-organize');
  const provision = byId('mcp-provision');
  const clientSelect = byId('mcp-client');
  const inviteCode = byId('mcp-invite-code');
  const createInvite = byId('mcp-invite-create');
  const redeemInvite = byId('mcp-invite-redeem');
  let id;
  let pending;
  let revision = 0;
  let displayedRequest = null;
  let grants;
  let legacy = false;
  const provider = byId('assistant-provider');
  const state = byId('assistant-mcp-state');
  const plans = byId('mcp-proposals');
  const planList = byId('mcp-proposal-list');
  const planStatus = byId('mcp-proposal-status');
  let planGeneration = 0;
  const labelKey = id => host.storage + '-mcp-label:' + id;
  const localLabel = id => { try { return localStorage.getItem(labelKey(id)) || ''; } catch { return ''; } };

  const names = { gpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini' };
  const modes = { private: 'Privado', invite: 'Convite', 'multi-user': 'Multiusuário' };
  const driveStates = { connected: 'conectado', disconnected: 'desconectado', disabled: 'desabilitado',
    reauthorization_required: 'requer nova autorização Google', misconfigured: 'configuração incompleta',
    account_conflict: 'bloqueado por conflito de conta Google' };
  const date = time => new Date(time * 1000).toLocaleString('pt-BR');
  const item = text => Object.assign(document.createElement('li'), { textContent: text });
  const events = { oauth_user_review: 'Consentimento', oauth_revoke: 'Revogação', oauth_revoke_all: 'Revogação da conta',
    oauth_revoke_global: 'Revogação da instância', oauth_refresh_replay: 'Reutilização de token de renovação',
    invite_created: 'Convite criado', invite_redeemed: 'Convite aceito', invite_revoked: 'Convite revogado' };
  const outcomes = { approved: 'aprovado', approved_organization: 'organização aprovada', denied: 'recusado',
    revoked: 'revogado', started: 'iniciado', succeeded: 'concluído', partially_completed: 'conclusão parcial',
    refused_or_failed: 'recusado ou interrompido' };

  function renderSecurity(result) {
    byId('mcp-policy').textContent = `Modo ${modes[result.mode]} · Drive persistente ${driveStates[result.drive]}` +
      (result.configured ? '' : ' · Política de acesso indisponível');
    byId('mcp-security-details').hidden = false;
    byId('mcp-identities').textContent = ['Sua identidade Access: ' + result.subject,
      result.identities.length ? 'Identidades na configuração: ' + result.identities.join(', ') : ''].filter(Boolean).join(' · ');
    byId('mcp-events').replaceChildren(
      ...(result.recentConnections ?? []).map(time => item(date(time) + ' · Nova conexão MCP na instância')),
      ...result.events.map(event => item(
      [date(event.created), event.client, events[event.action] ?? event.action, outcomes[event.result]].filter(Boolean).join(' · '))));
    byId('mcp-revoke-all').hidden = !result.grants.length && !result.clients.length;
    byId('mcp-revoke-global').hidden = !result.owner;
    const selected = clientSelect.value;
    clientSelect.replaceChildren(...result.clients.map(client => new Option(
      [client.label, names[client.provider], client.id, client.auth].filter(Boolean).join(' · '), client.id)));
    if (result.clients.some(client => client.id === selected)) clientSelect.value = selected;
    provision.hidden = !result.clients.length;
    createInvite.hidden = !result.owner || result.mode !== 'invite' || !result.clients.length;
    redeemInvite.hidden = !result.canRedeemInvite;
    byId('mcp-invites').replaceChildren(...result.invites.map(invite => {
      const row = item(invite.actor + ' · ' + invite.client + (invite.accepted ? ' · aceito' : ' · pendente'));
      const button = Object.assign(document.createElement('button'), { type: 'button', className: 'editorial-action',
        textContent: 'Revogar convite' });
      button.addEventListener('click', () => perform(async () => {
        await json('mcp-invite', body({ action: 'revoke', subject: invite.actor, client: invite.client }));
        inviteCode.value = '';
        await refresh('Convite revogado.');
      }));
      row.append(' ', button);
      return row;
    }));
  }

  async function perform(operation) {
    try { await operation(); }
    catch (error) { notice.textContent = error.message; }
  }

  provision.addEventListener('submit', event => {
    event.preventDefault();
    void perform(async () => {
      const { client, label } = Object.fromEntries(new FormData(provision));
      await request('mcp-start', body({ client, label }));
      clearRequest();
      notice.textContent = 'Conexão preparada por 10 minutos. Inicie a autorização na conta desejada do assistente, neste navegador.';
    });
  });

  createInvite.addEventListener('submit', event => {
    event.preventDefault();
    void perform(async () => {
      const subject = new FormData(createInvite).get('subject').trim();
      const result = await json('mcp-invite', body({ action: 'create', subject, client: clientSelect.value }));
      inviteCode.value = result.code;
      await refresh('Convite de leitura criado. Válido até ' + date(result.expires) + '.');
    });
  });
  redeemInvite.addEventListener('submit', event => {
    event.preventDefault();
    void perform(async () => {
      const code = new FormData(redeemInvite).get('code').trim();
      const result = await json('mcp-invite', body({ action: 'redeem', code }));
      if (!result.accepted) throw new Error('Convite inválido, expirado ou já utilizado.');
      redeemInvite.reset();
      await refresh('Convite aceito. Prepare sua conexão usando seu Drive.');
    });
  });
  for (const [id, global] of [['mcp-revoke-all', false], ['mcp-revoke-global', true]]) {
    byId(id).addEventListener('click', () => {
      if (!window.confirm(global ? 'Revogar todas as autorizações MCP de todas as identidades desta instância?'
        : 'Revogar todas as autorizações MCP desta conta RHEA?')) return;
      void perform(async () => {
        await json('mcp-revoke-all', body({ confirmed: true, global }));
        clearRequest();
        await refresh('Autorizações MCP revogadas.');
      });
    });
  }

  function updateProvider() {
    const selected = grants?.filter(item => item.active && item.provider === provider.value) ?? [];
    state.textContent = !grants ? 'A autorização MCP pela RHEA ainda está indisponível.' : !selected.length ? 'Sem autorização MCP nesta sessão.' :
      selected.some(item => hasScope(item, 'organize')) ? 'MCP autorizado · leitura e organização até revogação.' :
      selected.some(item => hasScope(item, 'propose')) ? 'MCP autorizado · leitura e propostas sujeitas à sua confirmação.' :
        'MCP autorizado · somente leitura.';
  }
  provider.addEventListener('change', updateProvider);

  const labels = {
    create_folder: 'Criar pasta', rename_file: 'Renomear', move_file: 'Mover',
    trash_file: 'Mover para a lixeira', prepare_upload: 'Preparar destino de upload',
  };
  const states = {
    PROPOSED: 'Aguardando revisão', USER_REVIEW: 'Pronta para confirmar',
    AUTHORIZED: 'Autorizada', EXECUTING: 'Em execução', VERIFIED: 'Verificada', FAILED: 'Falhou',
  };
  async function loadPlans() {
    const current = ++planGeneration;
    try {
      const result = await json('mcp-plans');
      if (current !== planGeneration) return;
      plans.hidden = false;
      planList.replaceChildren();
      for (const plan of result.plans) {
        const row = document.createElement('li');
        row.className = 'rhea-upload-row';
        const title = document.createElement('strong');
        title.textContent = labels[actionName(plan.action)] + ' · ' + plan.client;
        const description = document.createElement('p');
        const { source, destination, name, size } = plan.payload;
        description.textContent = [source?.name, name, destination?.path, size ? size + ' bytes' : null].filter(Boolean).join(' → ');
        const status = document.createElement('p');
        status.textContent = states[plan.state] ?? plan.state;
        row.append(title, description, status);
        if (['PROPOSED', 'USER_REVIEW'].includes(plan.state)) {
          const step = document.createElement('button');
          step.type = 'button';
          step.className = 'editorial-action';
          step.textContent = plan.state === 'PROPOSED' ? 'Revisar esta proposta' :
            actionName(plan.action) === 'prepare_upload' ? 'Confirmar destino' : 'Confirmar alteração no Drive';
          step.addEventListener('click', async () => {
            step.disabled = true;
            try {
              if (plan.state === 'PROPOSED') {
                const result = await json('mcp-plan-review', body({ id: plan.id }));
                if (!result.reviewed) throw new Error('A proposta expirou ou já foi revisada.');
                planStatus.textContent = 'Revise os detalhes antes de autorizar.';
              } else {
                const result = await json('mcp-plan-execute', body({ id: plan.id, confirmed: true }));
                if (result.result?.preparationOnly) {
                  const link = document.createElement('a');
                  link.href = '/rhea/arquivos?' + new URLSearchParams({ folder: result.result.folderId }) + '#explorador';
                  link.textContent = 'Abrir pasta e selecionar o arquivo';
                  planStatus.replaceChildren(document.createTextNode('Destino confirmado. '), link);
                } else {
                  planStatus.textContent = 'Alteração confirmada pelo Google Drive.';
                  window.dispatchEvent(new Event('rhea-explorer-reload'));
                }
              }
              await loadPlans();
            } catch (error) { planStatus.textContent = error.message; step.disabled = false; }
          });
          row.append(step);
        }
        planList.append(row);
      }
      if (!result.plans.length && !planStatus.textContent) planStatus.textContent = 'Nenhuma proposta pendente nesta conta.';
    } catch (error) {
      if (current === planGeneration && !plans.hidden) planStatus.textContent = error.message;
    }
  }
  byId('mcp-proposal-refresh').addEventListener('click', () => {
    planStatus.textContent = '';
    void loadPlans();
  });
  const initial = new URL(location.href);
  if (initial.searchParams.has('mcp_request')) {
    const value = initial.searchParams.get('mcp_request');
    if (idPattern.test(value ?? '')) {
      id = value;
      try { sessionStorage.setItem(requestKey, id); } catch { /* Keep it for this view only. */ }
    }
    initial.searchParams.delete('mcp_request');
    history.replaceState(history.state, '', initial.pathname + initial.search + initial.hash);
  } else {
    try { id = sessionStorage.getItem(requestKey); } catch { /* No stored request. */ }
  }
  function clearRequest() {
    id = pending = null;
    try { sessionStorage.removeItem(requestKey); } catch { /* The current view has already cleared it. */ }
    approval.hidden = true;
  }

  async function refresh(feedback = '') {
    const current = ++revision;
    try {
      const result = await json('mcp-grants');
      if (current !== revision) return;
      panel.hidden = false;
      if (!Array.isArray(result.grants)) {
        throw new Error('A Central de segurança precisa da versão atual da API RHEA.');
      }
      legacy = !('clients' in result) && !('events' in result);
      if (!legacy && (!Array.isArray(result.clients) || !Array.isArray(result.events))) {
        throw new Error('A Central de segurança precisa da versão atual da API RHEA.');
      }
      // The original Private API returns only unrevoked, unexpired grants and no `active` field.
      grants = legacy ? result.grants.map(grant => ({ ...grant, active: true })) : result.grants;
      updateProvider();
      void loadPlans();
      const endpoint = byId('mcp-endpoint');
      const namespace = ['rhea', 'relay'].includes(result.namespace) ? result.namespace : '';
      if (typeof result.endpoint === 'string' && (result.endpoint !== endpoint.value || endpoint.dataset.namespace !== namespace)) {
        endpoint.value = result.endpoint;
        endpoint.dataset.namespace = namespace;
        endpoint.dispatchEvent(new Event('change'));
      }
      notice.textContent = feedback || (legacy ? 'Esta instância usa a versão anterior da Central de segurança; alguns controles ainda não estão disponíveis.' :
        result.grants.length ? '' : 'Nenhum assistente autorizado nesta sessão.');
      if (legacy) {
        byId('mcp-policy').textContent = '';
        byId('mcp-security-details').hidden = provision.hidden = createInvite.hidden = redeemInvite.hidden = true;
        byId('mcp-revoke-all').hidden = byId('mcp-revoke-global').hidden = true;
      } else renderSecurity(result);
      entries.replaceChildren();
      const totals = new Map();
      for (const grant of grants) {
        const providerName = names[grant.provider] || grant.client || 'Assistente';
        const number = (totals.get(providerName) || 0) + 1;
        totals.set(providerName, number);
        const fallback = providerName + ' · conexão ' + number;
        const row = document.createElement('li');
        row.className = 'mcp-connection';
        const heading = document.createElement('strong');
        const displayName = () => localLabel(grant.id) || grant.label || fallback;
        heading.textContent = displayName();
        const details = document.createElement('p');
        details.className = 'meta';
        const permissions = hasScope(grant, 'organize') ? 'Leitura e organização' : hasScope(grant, 'propose') ?
          'Leitura e propostas' : hasScope(grant, 'read') ? 'Somente leitura' : 'Permissões indisponíveis';
        details.textContent = [providerName, permissions,
          grant.active ? (grant.persistent ? 'Drive conectado' : 'Até ' + date(grant.expires)) : 'Inativa',
          grant.lastActivity ? 'Última atividade: ' + date(grant.lastActivity) : null].filter(Boolean).join(' · ');
        const form = document.createElement('form');
        form.className = 'mcp-connection-edit';
        form.hidden = true;
        const input = document.createElement('input');
        input.type = 'text';
        input.maxLength = 60;
        input.placeholder = 'Ex.: Celular ou Chrome do computador';
        input.setAttribute('aria-label', 'Nome desta conexão');
        const save = document.createElement('button');
        save.type = 'submit';
        save.className = 'editorial-action';
        save.textContent = 'Salvar';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'editorial-action';
        cancel.textContent = 'Cancelar';
        cancel.addEventListener('click', () => { form.hidden = true; rename.focus(); });
        form.append(input, save, cancel);
        const actions = document.createElement('div');
        actions.className = 'rhea-controls';
        const rename = document.createElement('button');
        rename.type = 'button';
        rename.className = 'editorial-action';
        rename.textContent = 'Renomear';
        rename.setAttribute('aria-label', 'Renomear ' + displayName());
        rename.addEventListener('click', () => { input.value = localLabel(grant.id) || grant.label || ''; form.hidden = false; input.focus(); });
        form.addEventListener('submit', event => {
          event.preventDefault();
          try {
            const value = input.value.trim();
            if (value) localStorage.setItem(labelKey(grant.id), value);
            else localStorage.removeItem(labelKey(grant.id));
            heading.textContent = displayName();
            rename.setAttribute('aria-label', 'Renomear ' + displayName());
            revoke.setAttribute('aria-label', 'Revogar ' + displayName());
            form.hidden = true;
            rename.focus();
          } catch { notice.textContent = 'Não foi possível salvar o nome neste navegador.'; }
        });
        const revoke = document.createElement('button');
        revoke.className = 'editorial-action';
        revoke.type = 'button';
        revoke.textContent = 'Revogar';
        revoke.setAttribute('aria-label', 'Revogar ' + displayName());
        revoke.addEventListener('click', async () => {
          revoke.disabled = true;
          try { await json('mcp-unlink', body({ id: grant.id }));
            try { localStorage.removeItem(labelKey(grant.id)); } catch { /* Revocation already succeeded. */ }
            await refresh(); }
          catch (error) { notice.textContent = error.message; revoke.disabled = false; }
        });
        actions.append(rename, revoke);
        row.append(heading, details, actions, form);
        entries.append(row);
      }
      if (!id) return;
      pending = null;
      approve.disabled = allowPropose.disabled = allowOrganize.disabled = deny.disabled = true;
      try {
        const result = await json('mcp-review?' + new URLSearchParams({ id }));
        if (current !== revision) return;
        pending = result;
        approval.hidden = false;
        approve.disabled = !pending.account;
        allowPropose.disabled = allowOrganize.disabled = deny.disabled = false;
        allowOrganize.hidden = !pending.canOrganize;
        allowPropose.hidden = !pending.canPropose;
        const legacyPropose = legacy && String(pending.scope ?? '').split(' ').some(scope => /^(rhea|relay):propose$/.test(scope));
        approve.textContent = legacyPropose ? 'Autorizar leitura e propostas' : 'Autorizar leitura';
        if (displayedRequest !== id) {
          displayedRequest = id;
          approval.scrollIntoView({ block: 'nearest' });
        }
        byId('mcp-consent-text').textContent = [pending.label, pending.client].filter(Boolean).join(' · ') + ' (' + (pending.redirectOrigin ?? '') + (pending.redirectPath ?? '') + ') solicita ler nomes, metadados e trechos de texto de arquivos autorizados na RHEA' +
          (pending.canPropose || legacyPropose ? ' e propor alterações para sua aprovação' : '') +
          (pending.account ? ' na conta ' + pending.account + '.' : '. Conecte sua conta na seção Google Drive.') +
          (pending.canOrganize ? ' Se permitir organização, o conector também poderá criar pastas e mover arquivos dentro da raiz até você revogar.' : '') +
          ' Autorize somente se você acabou de iniciar esta conexão na conta desejada. A RHEA exibe o rótulo que você informou e não verifica a conta do assistente.';
      } catch (error) {
        if (current !== revision) return;
        if (error.status === 404) clearRequest();
        notice.textContent = error.message;
      }
    } catch (error) {
      if (current !== revision) return;
      panel.hidden = false;
      plans.hidden = true;
      approval.hidden = true;
      provision.hidden = true;
      createInvite.hidden = redeemInvite.hidden = byId('mcp-security-details').hidden = true;
      byId('mcp-revoke-all').hidden = byId('mcp-revoke-global').hidden = true;
      entries.replaceChildren();
      grants = null;
      updateProvider();
      notice.textContent = error.message;
    }
  }

  for (const [control, accepted, organize, propose] of [[approve, true], [allowOrganize, true, true], [allowPropose, true, false, true], [deny, false]]) {
    control.addEventListener('click', async () => {
      if (!pending) return;
      approve.disabled = allowPropose.disabled = allowOrganize.disabled = deny.disabled = true;
      try {
        const result = await json('mcp-approve', body({ id, accepted, organize, propose, proof: pending.proof }));
        clearRequest();
        location.assign(result.callback);
      } catch (error) {
        notice.textContent = error.message;
        if (error.status === 409 || error.status === 404) {
          void refresh();
          return;
        }
        deny.disabled = allowPropose.disabled = allowOrganize.disabled = false;
        approve.disabled = !pending?.account;
      }
    });
  }
  byId('mcp-refresh').addEventListener('click', () => void refresh());
  window.addEventListener('rhea-assistant-activated', () => void refresh());
  window.addEventListener('rhea-drive-changed', () => { if (!byId('assistente').hidden) void refresh(); });
  void refresh();
}
