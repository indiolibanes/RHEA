import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { mirrorIssue } from '../src/rhea/library/mirror-contract.mjs';
import { organizationInput, rebuildRequestLimit } from '../src/rhea/library/organization-contract.mjs';
import { sessionStore } from './session-store.mjs';

const idFor = plan => createHash('sha256').update(JSON.stringify(plan)).digest('hex');

// Only the ordered read-only check is durable here. Approval and progress still belong to the reconstruction journal.
export function rebuildCheck(config, verify, restoreWait, now = Date.now) {
  const store = sessionStore(join(dirname(config.file), 'letter-rebuild-check.sealed'), config.encryptionKey,
    ['rebuild-check-v1', config.actor, config.ownerId, config.forum?.channelId, config.backupForum?.channelId],
    rebuildRequestLimit + 1024);
  let current;
  let loading;
  let changing = false;
  let running;
  let timer;
  const awaiting = entry => entry && !entry.outcome;

  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(() => void advance(), Math.min(delay, 2_147_483_647));
    timer.unref();
  }

  function start() {
    loading ??= (async () => {
      const raw = await store.read();
      if (raw === null) return;
      const saved = JSON.parse(raw);
      const plan = organizationInput('rebuildpreview', saved?.plan);
      if (!plan?.order || !Number.isSafeInteger(saved.retryAt) || saved.retryAt < 0 ||
          (saved.outcome && !['ready', 'blocked', 'cancelled'].includes(saved.outcome.phase))) throw new Error('Invalid reconstruction check.');
      const id = idFor(plan);
      if (saved.run !== undefined && (typeof saved.run !== 'string' || !/^[a-f0-9]{64}$/.test(saved.run))) throw new Error('Invalid reconstruction check run.');
      current = { plan, id, run: saved.run ?? id, retryAt: saved.retryAt, failures: 0, outcome: saved.outcome };
      if (current.retryAt > now()) restoreWait(current.retryAt);
      if (awaiting(current)) schedule(Math.max(0, current.retryAt - now()));
    })().catch(() => {
      console.warn('[rhea-telegram] could not restore the reconstruction check');
      // A fresh, explicitly selected plan can replace an unreadable checkpoint.
    });
    return loading;
  }

  function describe(entry) {
    const phase = entry.outcome?.phase ?? (entry.retryAt > now() ? 'waiting' : running?.entry === entry ? 'checking' : 'queued');
    return { id: entry.id, run: entry.run, letter: entry.plan.letter, phase, ...(phase === 'waiting' && { retryAt: entry.retryAt }),
      ...(entry.outcome?.reason && { reason: entry.outcome.reason }) };
  }

  const save = ({ plan, run, retryAt, outcome }) => store.write(JSON.stringify({ plan, run, retryAt, outcome }));

  async function advance() {
    const entry = current;
    if (!awaiting(entry)) return;
    if (changing || running) return schedule(1000);
    if (entry.retryAt > now()) return schedule(entry.retryAt - now());
    const controller = new AbortController();
    running = { entry, controller };
    let saving = false;
    try {
      const result = await verify(entry.plan, controller.signal);
      if (changing || !awaiting(entry)) return;
      changing = saving = true;
      if (result.state === 'busy') return schedule(2500);
      if (result.state === 'rate_limited' && result.retryAt > now()) {
        await save({ ...entry, retryAt: result.retryAt });
        entry.retryAt = result.retryAt;
        return schedule(entry.retryAt - now());
      }
      if (result.state === 'unavailable' && entry.failures++ === 0) return schedule(5000);
      const issue = mirrorIssue(result.issue);
      const outcome = { phase: ['mirror_preview', 'mirror_done'].includes(result.state) ? 'ready' : 'blocked',
        ...(issue && { reason: { side: issue.side, code: issue.code } }) };
      await save({ ...entry, retryAt: 0, outcome });
      entry.retryAt = 0;
      entry.outcome = outcome;
      entry.result = result;
      console.info('[rhea-telegram] reconstruction check', { state: result.state,
        ...(result.issue && { code: result.issue.code, side: result.issue.side }) });
    } catch {
      if (!awaiting(entry) || (changing && !saving)) return;
      entry.outcome = { phase: 'blocked' };
      entry.result = { state: 'unavailable' };
      console.warn('[rhea-telegram] could not advance the reconstruction check');
    } finally {
      if (saving) changing = false;
      running = undefined;
    }
  }

  async function status() {
    await start();
    return current ? { state: 'rebuild_check_status', check: describe(current) } : { state: 'rebuild_check_idle' };
  }

  async function submit({ selection, retry }) {
    await start();
    if (changing) return { state: 'busy' };
    const id = idFor(selection);
    if (current) {
      if (awaiting(current)) return { state: current.id === id ? 'rebuild_check' : 'rebuild_check_conflict', check: describe(current) };
      if (current.id === id && current.outcome?.phase === 'cancelled' && !retry) {
        return { state: 'rebuild_check_cancelled', check: describe(current) };
      }
      if (current.id === id && current.result && !retry &&
          (current.result.state !== 'mirror_preview' || current.result.mirror.expiresAt > now())) return current.result;
    }
    changing = true;
    try {
      const entry = { plan: selection, id, run: randomBytes(32).toString('hex'), retryAt: current?.retryAt > now() ? current.retryAt : 0, failures: 0 };
      await save(entry);
      current = entry;
      schedule(Math.max(0, entry.retryAt - now()));
      return { state: 'rebuild_check', check: describe(entry) };
    } finally {
      changing = false;
    }
  }

  async function cancel({ run }) {
    await start();
    if (changing) return { state: 'busy' };
    const entry = current;
    if (entry?.run !== run) return { state: 'rebuild_check_cancel_conflict' };
    if (entry.outcome?.phase === 'cancelled') return { state: 'rebuild_check_cancelled', check: describe(entry) };
    if (!awaiting(entry)) return { state: 'rebuild_check_cancel_conflict' };

    changing = true;
    try {
      const outcome = { phase: 'cancelled' };
      await save({ ...entry, outcome });
      entry.outcome = outcome;
      clearTimeout(timer);
      if (running?.entry === entry) running.controller.abort();
      return { state: 'rebuild_check_cancelled', check: describe(entry) };
    } finally {
      changing = false;
      if (awaiting(entry)) schedule(Math.max(1000, entry.retryAt - now()));
    }
  }

  async function invalidate(plan) {
    if (changing || !current?.outcome || current.outcome.phase === 'cancelled' || current.id !== idFor(plan)) return;
    changing = true;
    current = undefined;
    try {
      await store.clear();
    } catch {
      console.warn('[rhea-telegram] could not retire the reconstruction check');
    } finally {
      changing = false;
    }
  }

  return { start, submit, status, cancel, invalidate };
}
