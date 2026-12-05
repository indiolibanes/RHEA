import { alphabeticDestination } from './anime-enrichment.mjs';
import { forumLetters } from './forum-contract.mjs';
import { formatWait, sharedTelegramPause } from './telegram-wait.mjs';

export function watchRecordedAudit(get, endpoint, openDetails) {
  const panel = get('recorded-audit');
  const form = get('recorded-audit-form');
  const select = get('recorded-audit-topic');
  const status = get('recorded-audit-status');
  const report = get('recorded-audit-report');
  const resume = get('recorded-audit-resume');
  const details = get('recorded-audit-details');
  let topics = new Map();
  let canCompare = false;
  let job;
  let active;
  const node = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });

  function clearResult() {
    active?.abort();
    active = job = undefined;
    status.textContent = '';
    report.replaceChildren();
    details.hidden = resume.hidden = true;
    submit.disabled = resume.disabled = false;
  }
  const submit = form.querySelector('button[type=submit]');

  function setTopics(rows) {
    clearResult();
    topics = new Map([...forumLetters].flatMap(letter => ['replacement', 'letter'].flatMap(role => {
      const { topic } = alphabeticDestination(letter, rows, undefined, role);
      return topic ? [[String(topic.id), { letter, topic, role }]] : [];
    })));
    select.replaceChildren(...[...topics].map(([value, { topic }]) =>
      Object.assign(node('option', topic.title), { value })));
    panel.hidden = !topics.size;
  }

  function setCanCompare(value) {
    canCompare = value;
    details.disabled = !canCompare;
  }

  async function request(operation, body, signal) {
    const response = await fetch(endpoint + '?op=' + operation, {
      method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(100_000)]),
    });
    return response.json();
  }

  function render({ expected, local, backup, backupIssue }) {
    const sections = [['Tópico organizado', local], ...(backup ? [['Backup', backup]] : [])];
    report.replaceChildren(...sections.map(([title, side]) => {
      const section = node('section', '');
      const counts = [
        side.present + ' de ' + expected + ' publicações previstas presentes',
        side.missing.length && side.missing.length + (side.missing.length === 1 ? ' publicação registrada ausente' : ' publicações registradas ausentes'),
        expected > side.recorded && (expected - side.recorded) + ' ainda sem registro de envio',
        side.extra && side.extra + ' publicações fora deste registro',
      ].filter(Boolean);
      const list = node('ul', '');
      list.append(...counts.map(count => node('li', count)));
      section.append(node('h4', title), list);
      if (side.missing.length) {
        const items = node('details', '');
        items.append(node('summary', 'Referências de origem das publicações ausentes'),
          node('p', side.missing.map(id => '#' + id).join(', ')));
        section.append(items);
      }
      return section;
    }));
    if (backupIssue) report.append(node('p', 'O leitor não conseguiu confirmar o backup. Os totais acima cobrem o tópico organizado.'));
  }

  select.addEventListener('change', clearResult);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const entry = topics.get(select.value);
    if (!entry || active) return;
    clearResult();
    const controller = new AbortController();
    active = controller;
    submit.disabled = true;
    status.textContent = 'Conferindo os destinos com o registro de cópia…';
    try {
      const result = await request('rebuildinspect', { letter: entry.letter, topicId: entry.topic.id }, controller.signal);
      if (controller.signal.aborted) return;
      if (result.state === 'rebuild_inspect') {
        render(result.report);
        status.textContent = 'Conferência do registro concluída. Compare com as origens para revisar o conteúdo, as fichas e a ordem.';
        job = result.job;
        resume.hidden = !job;
      } else if (result.state === 'rebuild_inspect_missing') {
        status.textContent = entry.role === 'replacement' ?
          'O leitor não encontrou um registro de cópia para este tópico. Use Comparar com as origens para conferir o acervo.' :
          'O leitor não encontrou um registro que identifique este tópico como destino de uma cópia.';
      } else if (result.state === 'rate_limited' && result.retryAfter) {
        sharedTelegramPause.record(result);
        status.textContent = 'O Telegram pediu uma pausa. Tente novamente em ' + formatWait(result.retryAfter) + '.';
      } else if (result.state === 'busy') status.textContent = 'O leitor está ocupado. Tente novamente quando a leitura atual terminar.';
      else status.textContent = 'O leitor não conseguiu confirmar os destinos. A auditoria ficou pendente.';
    } catch {
      if (!controller.signal.aborted) status.textContent = 'A consulta ficou indisponível. Tente novamente.';
    } finally {
      if (active === controller) {
        active = undefined;
        submit.disabled = false;
        details.hidden = entry.role !== 'replacement';
        details.disabled = !canCompare;
      }
    }
  });

  details.addEventListener('click', () => {
    const entry = topics.get(select.value);
    if (entry && canCompare) openDetails(entry);
  });

  resume.addEventListener('click', async () => {
    if (!job || active || resume.disabled) return;
    const controller = new AbortController();
    active = controller;
    submit.disabled = resume.disabled = true;
    status.textContent = 'Conferindo a cópia arquivada antes de retomar…';
    try {
      const result = await request('rebuildresume', { job, confirm: true }, controller.signal);
      if (controller.signal.aborted) return;
      if (result.state === 'rebuild_resume_requested') {
        job = undefined;
        resume.hidden = true;
        status.textContent = 'Cópia retomada. Acompanhe no painel Reconstrução no Telegram.';
      } else if (result.state === 'rate_limited' && result.retryAfter) {
        sharedTelegramPause.record(result);
        status.textContent = 'O Telegram pediu uma pausa. Tente novamente em ' + formatWait(result.retryAfter) + '.';
      } else status.textContent = 'A cópia não pôde ser retomada. O leitor preservou o registro.';
    } catch {
      if (!controller.signal.aborted) status.textContent = 'A resposta se perdeu. Confira a fila antes de tentar novamente.';
    } finally {
      if (active === controller) {
        active = undefined;
        submit.disabled = resume.disabled = false;
      }
    }
  });

  return { setTopics, setCanCompare };
}
