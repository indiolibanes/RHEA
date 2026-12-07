import { randomBytes, timingSafeEqual } from 'node:crypto';
import { boundedTelegramJson } from '../src/rhea/library/telegram-contract.mjs';
import { acceptsInput, inputFor, isRebuildCheck, isRebuildMaintenance, mtprotoResult, operationAllowed } from '../src/rhea/library/mtproto-contract.mjs';
import { stagingControl } from './staging.mjs';
import { cloudControl } from './cloud.mjs';
import { cloudRebuildQueue } from './cloud-rebuild.mjs';
import { inventoryOperations } from './inventory-operations.mjs';
import { evidenceGateway, evidenceScopeKey } from './evidence-gateway.mjs';
import { operationReply } from '../src/rhea/operations/contract.mjs';
import { rebuildCheck } from './rebuild-check.mjs';
import { auditRecordedCopies } from './rebuild-audit.mjs';
import { MirrorPreflightError } from './mirror-messages.mjs';
import { catalogCaptionRequestLimit } from '../src/rhea/library/catalog-caption-contract.mjs';
import { isForumOperation } from '../src/rhea/library/forum-contract.mjs';
import { isMirrorOperation, mirrorIssue } from '../src/rhea/library/mirror-contract.mjs';
import { activateArchivedRebuild, archivedRebuild, archiveCancelledRebuild, completedLetter, findArchivedRebuild, markRebuildCancellation, rebuildCancellationMarked, rebuildJob,
  clearRebuildSuspension, markRebuildSuspension, rebuildActivity, rebuildForTopic, rebuildMirror, rebuildRecord,
  rebuildSuspensionMarked, mirrorControl, pauseRebuild, telegramFailureCode, telegramWaitSeconds } from './mirror.mjs';
import { isOrganizationOperation, isRebuildOperation, organizationInput, organizationOperations, rebuildDeadline,
  rebuildRequestLimit } from '../src/rhea/library/organization-contract.mjs';

const enrollmentTtl = 5 * 60_000;
// The background queue is not bound to an HTTP request: it may use a longer deadline and larger batches, which
// means fewer destination verifications per published post.
const backgroundDeadline = 120_000;
const previewDeadline = 180_000;
const backgroundBatchSize = 36;
const backgroundSendWindowMs = 70_000;
const maxReaderFailures = 5;
const confirmationRetryMs = [1000, 3000, 9000];
const startCooldown = 60_000;
const inventoryWaitMs = 3000;
const inventoryPageGapMs = 4000;
const inventoryPriority = new Error('Inventory has priority over the background check.');
const errorCode = error => error?.errorMessage;
const peerErrors = new Set(['CHANNEL_PRIVATE', 'INVITE_HASH_INVALID', 'INVITE_HASH_EXPIRED', 'CHANNEL_INVALID']);
const retryableReaderFailure = code => !code || /^(?:TIMEOUT|RPC_CALL_FAIL|RPC_MCGET_FAIL|INTERNAL(?:_SERVER_ERROR)?|MSG_WAIT_FAILED|FILE_REFERENCE_(?:\d+_)?(?:EXPIRED|EMPTY|INVALID))$/.test(code);

function recheckOnStartup(issue) {
  if (issue?.code === 'retries_exhausted') return retryableReaderFailure(issue.telegramCode);
  return issue?.code === 'destination_changed' && issue.detail === 'different_post' &&
    issue.fields?.length === 1 && issue.fields[0] === 'format' &&
    issue.formatKinds?.length === 1 && issue.formatKinds[0] === 'Url' && issue.formatExtra > 0 && issue.formatMissing === 0;
}

function matchesSecret(header, key) {
  const input = Buffer.from(header ?? '');
  const expected = Buffer.from('Bearer ' + key);
  return input.length === expected.length && timingSafeEqual(input, expected);
}

export function mtprotoControl(config, store, withClient, now = Date.now) {
  const staging = stagingControl(config, now);
  const mirror = mirrorControl(config, now);
  const hostingQueue = config.cloudMirror ? cloudRebuildQueue(config, now) : undefined;
  let organization;
  let cleanupApproval;
  let pending;
  // The lane serializes Telegram work. `holder` names what holds it: 'check' (read-only destination check),
  // 'background' (reconstruction or hosting batch), 'maintenance' (local journal work) or 'request' (an HTTP
  // operation). A read-only inventory page may run beside a 'background' holder, one at a time, instead of waiting
  // behind a slow send: Telegram throttles reads and writes separately, and the batch already yields at its next
  // boundary. Everything else stays exclusive.
  let busy = false;
  let holder;
  let inventoryReading = false;
  const occupied = () => busy || inventoryReading;
  const take = (kind, operation) => {
    busy = true;
    holder = { kind, operation, since: now() };
  };
  // Refusals are logged by operation and holder only, at most once per 10 s for each pair, so a stuck lane shows in
  // the logs without echoing a retry loop. No topic, file, group or credential.
  const refusals = new Map();
  function refuse(operation) {
    const key = operation + ':' + (inventoryReading && !busy ? 'inventory' : holder?.kind ?? 'none');
    const last = refusals.get(key);
    const at = now();
    if (!last || at - last.at >= 10_000) {
      console.info('[rhea-telegram] lane busy', { operation, holder: holder?.kind ?? (inventoryReading ? 'inventory' : 'none'),
        ...(holder && { holderOperation: holder.operation, heldMs: at - holder.since }),
        ...(last?.suppressed && { suppressed: last.suppressed }) });
      refusals.set(key, { at, suppressed: 0 });
    } else last.suppressed++;
    if (refusals.size > 64) refusals.delete(refusals.keys().next().value);
    return mtprotoResult('busy');
  }
  let inventoryWaiter;
  let inventoryUntil = 0;
  let activeCheck;
  const inventoryPending = () => Boolean(inventoryWaiter || now() < inventoryUntil);
  const reserveInventoryTurn = (at = now()) => {
    inventoryUntil = Math.max(inventoryUntil, at + inventoryPageGapMs);
  };

  function releaseLane() {
    busy = false;
    holder = undefined;
    inventoryWaiter?.();
  }

  async function awaitInventoryLane() {
    if (inventoryWaiter) return false;
    // Reserve the next turn without interrupting a send or marking a durable preflight as failed.
    reserveInventoryTurn();
    activeCheck?.abort(inventoryPriority);
    let timer;
    try {
      await new Promise(resolve => {
        inventoryWaiter = resolve;
        timer = setTimeout(resolve, inventoryWaitMs);
      });
      return !occupied();
    } finally {
      clearTimeout(timer);
      inventoryWaiter = undefined;
    }
  }
  // Telegram throttles methods, not the account as a whole: a wait on sending does not stop reads, and the
  // reverse. A batch needs both.
  const throttle = { read: 0, write: 0 };
  const waitFor = (...scopes) => Math.max(...scopes.map(scope => throttle[scope]));
  const holdUntil = (scope, until) => { throttle[scope] = Math.max(throttle[scope], until); };
  const scopeOf = result => result.scope === 'write' ? 'write' : 'read';
  let nextCode = 0;
  let expiresTimer;
  let queueEnabled = false;
  let queueLoading = false;
  let queuedPlan;
  let recoveryJob;
  let checkingSavedBlock = false;
  let executingRebuild;
  let queueTimer;
  let hostingTimer;
  let restoreRetry;
  let failures = 0;
  let failureStep;
  let confirmationAttempts = 0;
  let confirmationStep;
  let cancellation;
  let suspension;
  let suspensionRequest = false;
  let rebuildGeneration = 0;
  let cancellationRequest = false;
  let measurements;
  const isComplete = log => rebuildActivity(log, false, now(), 0, false).phase === 'done';
  const check = config.rebuildEnabled && config.encryptionKey ?
    rebuildCheck(config, verifyCheck, until => holdUntil('read', until), now) : undefined;

  async function verifyCheck(plan, checkSignal) {
    if (occupied() || inventoryPending() || queuedPlan || queueLoading || cancellationRequest || cancellation) return { state: 'busy' };
    take('check', 'rebuildpreview');
    const controller = activeCheck = new AbortController();
    try {
      const result = await operate('rebuildpreview', plan, { checkSignal: AbortSignal.any([controller.signal, checkSignal]) });
      if (result.state === 'rate_limited' && result.retryAt) holdUntil(scopeOf(result), result.retryAt);
      return result;
    } catch (error) {
      if (error === inventoryPriority) {
        console.info('[rhea-telegram] background reconstruction check yielded to inventory');
        return { state: 'busy' };
      }
      return handleError(error, 'rebuildpreview');
    } finally {
      activeCheck = undefined;
      releaseLane();
      if (cancellation) void finishCancellation();
    }
  }

  const countVerified = result => (result.mirror?.copies?.length ?? 0) + (result.mirror?.localCopies?.length ?? 0);

  function scheduleHosting(delay = 1000) {
    if (!hostingQueue) return;
    clearTimeout(hostingTimer);
    hostingTimer = setTimeout(advanceHosting, delay);
    hostingTimer.unref();
  }

  async function advanceHosting() {
    if (occupied() || inventoryPending() || queuedPlan || queueLoading || cancellationRequest || cancellation) return scheduleHosting(3000);
    take('background', 'hosting');
    try {
      // A restart may occur after the reconstruction finished but before its cloud job was released.
      await hostingQueue.release(await rebuildRecord(config));
      const job = await hostingQueue.next();
      if (!job) return;
      const wait = Math.max(waitFor('read', 'write'), job.retryAt ?? 0) - now();
      if (wait > 0) return scheduleHosting(Math.min(wait, 2_147_483_647));
      const saved = await store.read();
      if (!saved) return scheduleHosting(60_000);
      const result = await withClient(saved, client => hostingQueue.run(job, client, inventoryPending), { deadline: backgroundDeadline });
      if (result.state !== 'pending') {
        console.info('[rhea-telegram] hosting copy', { state: result.state, ...(result.code && { code: result.code }) });
      }
      scheduleHosting();
    } catch (error) {
      const result = handleError(error, 'hosting');
      console.warn('[rhea-telegram] hosting copy will be checked again', { state: result.state });
      scheduleHosting(Math.min(2_147_483_647, Math.max(5000, waitFor('read', 'write') - now())));
    } finally {
      releaseLane();
      if (cancellation) void finishCancellation();
    }
  }

  async function finishCancellation() {
    if (occupied() || !cancellation) return;
    take('maintenance', 'rebuildcancel');
    const job = cancellation;
    try {
      if (await archiveCancelledRebuild(config, job)) {
        clearTimeout(queueTimer);
        if (suspension === job) suspension = undefined;
        queuedPlan = recoveryJob = organization = confirmationStep = measurements = undefined;
        checkingSavedBlock = false;
        failures = confirmationAttempts = 0;
      }
      cancellation = undefined;
    } catch {
      // The cancellation already saved on this volume survives a restart.
      console.warn('[rhea-telegram] could not archive the cancelled reconstruction');
      scheduleRebuild(5000);
    } finally {
      releaseLane();
    }
  }

  async function cancelRebuild({ job }) {
    if (!config.rebuildEnabled) return { state: 'mirror_disabled' };
    if (cancellationRequest || suspensionRequest) return { state: 'busy' };
    cancellationRequest = true;
    try {
      if (job !== await rebuildJob(config)) {
        if (job === recoveryJob) recoveryJob = undefined;
        return { state: await rebuildCancellationMarked(config, job) ? 'rebuild_cancel_requested' : 'rebuild_cancel_conflict' };
      }
      const log = await rebuildRecord(config);
      if (rebuildActivity(log, false, now(), 0, false).phase === 'done') return { state: 'rebuild_cancel_conflict' };
      if (!await markRebuildCancellation(config, job)) return { state: 'rebuild_cancel_conflict' };
      cancellation = job;
      rebuildGeneration++;
      await finishCancellation();
      return { state: 'rebuild_cancel_requested' };
    } catch {
      return { state: 'unavailable' };
    } finally {
      cancellationRequest = false;
    }
  }

  function stopSuspendedRebuild() {
    clearTimeout(queueTimer);
    queuedPlan = confirmationStep = undefined;
    checkingSavedBlock = false;
  }

  async function suspendRebuild({ job }) {
    if (!config.rebuildEnabled) return { state: 'mirror_disabled' };
    if (queueLoading || cancellationRequest || cancellation || suspensionRequest) return { state: 'busy' };
    suspensionRequest = true;
    try {
      const log = await rebuildRecord(config);
      if (!log?.selection || isComplete(log) || (job !== await rebuildJob(config)) ||
          (!queuedPlan && !executingRebuild && suspension !== job)) return { state: 'rebuild_suspend_conflict' };
      if (!await markRebuildSuspension(config, job)) return { state: 'rebuild_suspend_conflict' };
      suspension = job;
      if (!busy) {
        if (isComplete(await rebuildRecord(config))) {
          await clearRebuildSuspension(config, job);
          suspension = undefined;
          return { state: 'rebuild_suspend_conflict' };
        }
        stopSuspendedRebuild();
      } else scheduleRebuild(0);
      return { state: 'rebuild_suspend_requested' };
    } finally {
      suspensionRequest = false;
    }
  }

  async function resumeRebuild({ job }) {
    if (!config.rebuildEnabled) return { state: 'mirror_disabled' };
    if (queueLoading || cancellation || suspensionRequest) return { state: 'busy' };
    const active = await rebuildRecord(config);
    const completed = isComplete(active) ? active : null;
    const archive = (active === null || completed) ? await archivedRebuild(config, job) : null;
    const log = archive?.log ?? active;
    if (!log?.selection || (!archive && (job !== await rebuildJob(config) || await rebuildCancellationMarked(config, job))) ||
        rebuildActivity(log, Boolean(queuedPlan), now(), 0, false).phase !== 'stopped') {
      return { state: 'rebuild_resume_conflict' };
    }
    const retryAt = Math.max(waitFor('read', 'write'), log.retryAt);
    if (retryAt > now()) return { state: 'rate_limited', retryAt, retryAfter: Math.ceil((retryAt - now()) / 1000) };
    const plan = log.selection;
    const result = await verifySavedRebuild(plan, archive?.path);
    if (result.state === 'mirror_changed') return { state: 'rebuild_resume_conflict', issue: result.issue };
    if (result.state !== 'mirror_progress' || cancellation) return result;
    if (archive) await activateArchivedRebuild(config, archive.path, completed);
    else if (suspension === job) {
      await clearRebuildSuspension(config, job);
      suspension = undefined;
    }
    recoveryJob = undefined;
    queueEnabled = true;
    queuedPlan = plan;
    checkingSavedBlock = false;
    organization = measurements = confirmationStep = undefined;
    failures = confirmationAttempts = 0;
    scheduleRebuild(1000);
    return { state: 'rebuild_resume_requested' };
  }

  async function verifySavedRebuild(plan, path, deadline = rebuildDeadline) {
    const saved = await store.read();
    if (!saved) return { state: 'disconnected' };
    const controller = mirrorControl({ ...config, mirror: rebuildMirror(config, plan, plan) }, now, path);
    return withClient(saved, client => controller.handle('mirrorresume', {}, client), { deadline });
  }

  function scheduleRebuild(delay) {
    clearTimeout(queueTimer);
    if (!queueEnabled || (!queuedPlan && !cancellation)) return;
    queueTimer = setTimeout(advanceRebuild, Math.min(delay, 2_147_483_647));
    queueTimer.unref();
  }

  async function advanceRebuild() {
    if (occupied() || cancellationRequest || suspensionRequest) return scheduleRebuild(1000);
    if (cancellation) return finishCancellation();
    if (suspension) return stopSuspendedRebuild();
    if (inventoryPending()) return scheduleRebuild(1000);
    const wait = waitFor('read', 'write') - now();
    if (wait > 0) return scheduleRebuild(wait);
    if (!queuedPlan) return;
    take('background', 'rebuildnext');
    let result;
    const started = now();
    let before = 0;
    measurements ??= { read: 0, write: 0, elapsed: 0, verified: 0 };
    let telegramCode;
    try {
      try {
        result = await operate('rebuildstatus', queuedPlan);
        if (checkingSavedBlock && result.state === 'mirror_changed' && recheckOnStartup(result.issue)) {
          result = await verifySavedRebuild(queuedPlan, undefined, backgroundDeadline);
          if (result.state === 'mirror_progress') console.info('[rhea-telegram] stored reconstruction verified for resume');
        }
        if (!['unavailable', 'rate_limited', 'busy'].includes(result.state)) checkingSavedBlock = false;
        if (['mirror_progress', 'mirror_recovery'].includes(result.state)) {
          before = countVerified(result);
          result = await operate('rebuildnext', queuedPlan, { background: true });
        }
        if (result.state === 'mirror_done' && hostingQueue && !cancellation && !cancellationRequest) {
          await hostingQueue.release(await rebuildRecord(config));
          scheduleHosting();
        }
      } catch (error) {
        telegramCode = telegramFailureCode(error);
        result = handleError(error, 'rebuildnext');
      }
      if (result.state === 'unavailable' && !cancellation && !cancellationRequest) {
        try {
          const log = await rebuildRecord(config);
          if (log?.step !== failureStep) failures = 0;
          failureStep = log?.step;
          if (++failures >= maxReaderFailures && !retryableReaderFailure(telegramCode) &&
              JSON.stringify(log?.selection) === JSON.stringify(queuedPlan)) {
            const issue = await pauseRebuild(config, log, telegramCode);
            if (issue) result = { state: 'mirror_changed', issue };
          }
        } catch {
          console.warn('[rhea-telegram] could not save the reconstruction retry checkpoint');
        }
      }
    } finally {
      releaseLane();
    }
    if (cancellation || suspension) {
      if (result.state === 'rate_limited') holdUntil(scopeOf(result), result.retryAt ?? now() + result.retryAfter * 1000);
      if (cancellation) return finishCancellation();
      if (result.state === 'mirror_done') {
        await clearRebuildSuspension(config, suspension).catch(() => {});
        suspension = undefined;
      }
      return stopSuspendedRebuild();
    }
    const verified = countVerified(result) - before;
    if (verified > 0 && ['mirror_progress', 'mirror_done'].includes(result.state)) {
      measurements.verified += verified;
      measurements.elapsed += Math.max(0, now() - started);
    }
    const diagnosticCode = result.issue?.telegramCode ?? (result.state === 'unavailable' ? telegramCode : undefined);
    // Phase, outcome and duration only: no topic, group, file or credential.
    console.info('[rhea-telegram] queue', { phase: 'rebuildnext', state: result.state, ms: now() - started,
      ...(result.issue && { code: result.issue.code, side: result.issue.side }),
      ...(diagnosticCode && { telegramCode: diagnosticCode }),
      ...(result.issue?.detail && { detail: result.issue.detail }),
      ...(result.state === 'rate_limited' && { scope: scopeOf(result), retryAfter: result.retryAfter }),
      ...(result.verification && { verification: result.verification }),
      ...(result.issue?.unexpectedCount && { unexpectedCount: result.issue.unexpectedCount }),
      ...(result.issue?.missingCount && { missingCount: result.issue.missingCount }),
      // Categories, positions and counts of a divergent post, so the next occurrence names its field in the log.
      ...(result.issue?.fields && { fields: result.issue.fields.join(',') }),
      ...(result.issue?.formatKinds && { formatKinds: result.issue.formatKinds.join(',') }),
      ...['textAt', 'textDelta', 'textFrom', 'textTo', 'formatExtra', 'formatMissing'].filter(key => result.issue?.[key] !== undefined)
        .reduce((fields, key) => ({ ...fields, [key]: result.issue[key] }), {}) });
    if (result.confirmationStep !== undefined && confirmationStep !== result.confirmationStep) {
      confirmationStep = result.confirmationStep;
      confirmationAttempts = 0;
    }
    if (result.state === 'rate_limited') {
      holdUntil(scopeOf(result), result.retryAt ?? now() + result.retryAfter * 1000);
      scheduleRebuild(Math.max(1, waitFor('read', 'write') - now()));
    } else if (result.state === 'mirror_progress' || result.state === 'busy') {
      failures = confirmationAttempts = 0;
      scheduleRebuild(1000);
    } else if (result.confirmationStep !== undefined) {
      scheduleRebuild(confirmationRetryMs[confirmationAttempts] ?? 30_000);
      confirmationAttempts = Math.min(confirmationAttempts + 1, confirmationRetryMs.length);
    } else if (result.state === 'unavailable') {
      scheduleRebuild(1000 * 2 ** Math.max(1, Math.min(maxReaderFailures, failures)));
    } else {
      queuedPlan = confirmationStep = undefined;
      checkingSavedBlock = false;
      failures = confirmationAttempts = 0;
    }
  }

  function clearEnrollment() {
    clearTimeout(expiresTimer);
    pending = undefined;
  }

  function setEnrollment(draft) {
    pending = draft;
    expiresTimer = setTimeout(clearEnrollment, enrollmentTtl);
    expiresTimer.unref();
  }

  function handleError(error, operation) {
    const code = errorCode(error);
    const wait = telegramWaitSeconds(error);
    if (wait) {
      const scope = error?.rheaScope === 'write' ? 'write' : 'read';
      holdUntil(scope, now() + wait * 1000);
      return { state: 'rate_limited', retryAt: throttle[scope], retryAfter: wait, scope };
    }
    if (code === 'PHONE_CODE_INVALID') return { state: 'invalid_code' };
    if (code === 'PASSWORD_HASH_INVALID') return { state: 'invalid_password' };
    if (code === 'PHONE_CODE_EXPIRED' || code === 'PHONE_CODE_HASH_EMPTY') {
      clearEnrollment();
      return { state: 'expired' };
    }
    if (peerErrors.has(code)) return { state: 'channel_unavailable' };
    if (['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED'].includes(code) && operation === 'inventory') {
      return { state: 'expired' };
    }
    return { state: 'unavailable' };
  }

  async function enroll(operation, input, draft) {
    return withClient(draft?.session ?? null, async client => {
      if (operation === 'start') {
        const sent = await client.sendCode();
        if (sent.className === 'auth.SentCodeSuccess') {
          if (sent.authorization?.className === 'auth.Authorization') return accept(client, sent.authorization);
          return { state: 'unsupported_delivery' };
        }
        if (sent.className !== 'auth.SentCode' || sent.type?.className !== 'auth.SentCodeTypeApp' ||
          typeof sent.phoneCodeHash !== 'string' || !sent.phoneCodeHash) return { state: 'unsupported_delivery' };
        return { state: 'code', provisional: { session: client.save(), hash: sent.phoneCodeHash } };
      }

      if (operation === 'code') {
        try {
          return accept(client, await client.signIn(input.code, draft.hash));
        } catch (error) {
          if (errorCode(error) !== 'SESSION_PASSWORD_NEEDED') throw error;
          return { state: 'password', provisional: { session: client.save() } };
        }
      }
      return accept(client, await client.checkPassword(input.password));
    });
  }

  async function accept(client, auth) {
    if (auth?.className !== 'auth.Authorization') return { state: 'unsupported_delivery' };
    if (auth.user?.bot || auth.user?.id?.toString() !== config.ownerId) {
      await client.logout().catch(() => {});
      return { state: 'account_mismatch' };
    }
    return { state: 'connected', authorizedSession: client.save() };
  }

  async function operate(operation, input, { background = false, checkSignal, inventorySignal } = {}) {
    checkSignal?.throwIfAborted();
    if (pending && pending.expires <= now()) clearEnrollment();
    const saved = await store.read();
    if (operation === 'status') return { state: saved ? 'connected' : pending?.step ?? 'disconnected' };
    if (operation === 'cancel') {
      clearEnrollment();
      staging.reset();
      mirror.reset();
      organization = undefined;
      return { state: saved ? 'connected' : 'disconnected' };
    }
    if (operation === 'disconnect') {
      clearEnrollment();
      staging.reset();
      mirror.reset();
      organization = queuedPlan = undefined;
      checkingSavedBlock = false;
      clearTimeout(queueTimer);
      cleanupApproval = undefined;
      await store.clear();
      if (saved) {
        try {
          await withClient(saved, client => client.logout());
        } catch {
          return { state: 'revoke_in_telegram' };
        }
      }
      return { state: 'disconnected' };
    }
    // Status and approval bookkeeping never touch Telegram; a batch needs reads and writes; everything else reads.
    const batch = (isRebuildMaintenance(operation) && operation !== 'rebuildcleanuppreview') || operation === 'catalogcaptions' || operation === 'rebuildnext' || operation === 'organizenext' || operation === 'mirrornext';
    const held = operation === 'rebuildstatus' || operation === 'organizestatus' || operation === 'mirrorstatus' ? 0 :
      batch ? waitFor('read', 'write') : waitFor('read');
    if (held > now()) return { state: 'rate_limited', retryAt: held, retryAfter: Math.ceil((held - now()) / 1000) };
    if (operation === 'rebuildinspect') {
      if (!saved) return { state: 'disconnected' };
      if (!config.rebuildEnabled) return { state: 'mirror_disabled' };
      const record = await rebuildForTopic(config, input.topicId);
      if (!record || record.selection.letter !== input.letter) return { state: 'rebuild_inspect_missing' };
      const scope = { ...rebuildMirror(config, record.selection), audit: true, recordedAudit: true };
      return withClient(saved, async client => {
        const transport = await client.organize(scope);
        if (!transport) return { state: 'not_allowed' };
        const report = await auditRecordedCopies(record, transport);
        const current = await rebuildRecord(config);
        const job = (current === null || isComplete(current)) && !isComplete(record) ?
          await rebuildJob(config, record.path) : undefined;
        const resumable = job && await archivedRebuild(config, job);
        return { state: 'rebuild_inspect', report, ...(resumable && { job }) };
      }, { deadline: rebuildDeadline }).catch(error => {
        if (error instanceof MirrorPreflightError) return { state: 'rebuild_inspect_unreadable', issue: error.issue };
        throw error;
      });
    }
    if (isRebuildMaintenance(operation)) {
      if (!saved) return { state: 'disconnected' };
      if (!config.rebuildEnabled) return { state: 'not_allowed' };
      if (executingRebuild || queuedPlan || queueLoading || cancellation) return { state: 'busy' };
      if (operation === 'rebuilddestinations') {
        return withClient(saved, client => client.ensureLetterDestination(input), { deadline: rebuildDeadline });
      }
      if (operation === 'rebuildpromote') {
        const record = await rebuildForTopic(config, input.topicId);
        const plan = record?.selection;
        if (!plan?.repairOfTopicId || plan.replacementTopicId !== input.topicId || !isComplete(record)) {
          return { state: 'rebuild_promote_blocked' };
        }
        const controller = mirrorControl({ ...config, mirror: rebuildMirror(config, plan, plan) }, now, record.path);
        const result = await withClient(saved, client => controller.handle('repair-promote', {}, client), { deadline: rebuildDeadline });
        return result.state.startsWith('mirror_') ? { state: 'rebuild_promote_blocked', issue: result.issue } : result;
      }
      const preview = operation === 'rebuildcleanuppreview';
      let approved;
      if (preview) {
        cleanupApproval = undefined;
        const log = await completedLetter(config, input.letter);
        if (!log) return { state: 'rebuild_cleanup_blocked' };
        approved = { selection: log.selection, evidence: log.evidence, source: input.source, closeOriginal: input.closeOriginal };
      } else {
        approved = cleanupApproval;
        if (!approved || approved.expires <= now() || approved.approval !== input.approval) {
          return { state: 'rebuild_cleanup_blocked' };
        }
        cleanupApproval = undefined;
        const latest = await completedLetter(config, approved.selection.letter);
        if (latest?.evidence !== approved.evidence) return { state: 'rebuild_cleanup_blocked' };
      }
      const { selection, evidence, source, closeOriginal } = approved;
      const controller = mirrorControl({ ...config, mirror: rebuildMirror(config, selection, selection) }, now);
      const result = await withClient(saved, client => controller.handle(preview ? 'cleanup-preview' : 'cleanup-commit',
        { evidence, source, closeOriginal }, client), { deadline: rebuildDeadline });
      if (!preview || result.state !== 'rebuild_cleanup_preview') {
        return result.state.startsWith('mirror_') ? { state: 'rebuild_cleanup_blocked' } : result;
      }
      const approval = randomBytes(32).toString('base64url');
      cleanupApproval = { ...approved, approval, expires: now() + 5 * 60_000 };
      return { ...result, approval, letter: selection.letter, closeOriginal };
    }
    if (operation === 'inventory') {
      if (!saved) return { state: 'disconnected' };
      return withClient(saved, client => client.inventory());
    }
    // Older copies of the web interface must not edit the source before reconstruction.
    if (operation === 'catalogcaptions') return { state: 'not_allowed' };
    if (operation === 'forumaccess') {
      if (!saved) return { state: 'not_allowed' };
      const scope = input.origin === 'backup' ? config.backupForum : config.forum;
      return withClient(saved, async client => ({
        state: scope && await client.canReadForum(scope) ? 'connected' : 'not_allowed',
      }));
    }
    if (isForumOperation(operation)) {
      if (!saved) return { state: 'disconnected' };
      if (!config.forum) return { state: 'forum_disabled' };
      return withClient(saved, client => client.forumInventory(operation, input), { signal: inventorySignal });
    }
    if (isMirrorOperation(operation)) {
      if (!saved) return { state: 'disconnected' };
      if (!config.mirror || operation === 'mirrorstatus') return mirror.handle(operation, input);
      return withClient(saved, client => mirror.handle(operation, input, client));
    }
    if (isOrganizationOperation(operation)) {
      if (!saved) return { state: 'disconnected' };
      const rebuild = isRebuildOperation(operation);
      if (rebuild && (cancellation || queueLoading)) return { state: 'busy' };
      if (operation === 'rebuildnext' && suspension) return { state: 'rebuild_suspended' };
      if (rebuild ? !config.rebuildEnabled : !config.organizationEnabled) return { state: 'mirror_disabled' };
      const { sourceTopicId, localTopicId, backupTopicId, letter, ids } = input;
      const { currentTopicId, replacementTopicId, beforeId, insertions, order, coverIds, blockIds, excludeIds, publications, useCurrentTopic,
        repairOfTopicId } = input;
      const action = organizationOperations[operation];
      if (action === 'mirroraudit') {
        const record = await rebuildForTopic(config, replacementTopicId);
        const scope = { ...rebuildMirror(config, input), audit: true };
        const controller = mirrorControl({ ...config, mirror: scope }, now);
        return withClient(saved, client => controller.handle(action, { record }, client), { deadline: rebuildDeadline });
      }
      if (repairOfTopicId && ['mirrorpreview', 'mirrorapprove'].includes(action)) {
        const record = await rebuildForTopic(config, repairOfTopicId);
        const present = new Set([...order, ...(excludeIds ?? [])]);
        if (record?.selection.order.some(id => !present.has(id))) {
          return { state: 'mirror_ineligible', issue: { side: 'source', code: 'selection_changed' } };
        }
      }
      // A reconstruction may also request the backup group's Letter topic as a second, independently verified destination.
      if (rebuild && backupTopicId !== undefined && !config.backupForum) {
        return { state: 'mirror_ineligible', issue: { side: 'destination', code: 'backup_unconfigured' } };
      }
      const key = JSON.stringify([rebuild, sourceTopicId, localTopicId, backupTopicId, currentTopicId, replacementTopicId, beforeId, letter, ids, insertions,
        order, coverIds, blockIds, excludeIds, publications, useCurrentTopic, repairOfTopicId]);
      const selection = queueEnabled && rebuild && order ? organizationInput('rebuildstatus',
        { sourceTopicId, currentTopicId, replacementTopicId, ...(backupTopicId !== undefined && { backupTopicId }),
          beforeId, letter, ids, order, ...(useCurrentTopic && { useCurrentTopic }), ...(coverIds && { coverIds }), ...(blockIds && { blockIds }),
          ...(excludeIds && { excludeIds }), ...(publications && { publications }), ...(repairOfTopicId && { repairOfTopicId }) }) : undefined;
      if (organization?.key !== key) {
        const scope = rebuild ? rebuildMirror(config, input, selection) : {
          source: { ...config.forum, topicId: sourceTopicId },
          local: { ...config.forum, topicId: localTopicId },
          destination: { ...config.backupForum, topicId: backupTopicId },
          organization: { letter, ids },
        };
        organization = { key, controller: mirrorControl({ ...config, mirror: scope }, now) };
      }
      const controller = organization.controller;
      const tracked = selection && queuedPlan && JSON.stringify(queuedPlan) === JSON.stringify(selection);
      const readStatus = action === 'mirrorstatus' || (tracked &&
        (action === 'mirrorpreview' || (action === 'mirrornext' && !background)));
      const generation = rebuildGeneration;
      const sendUntil = background ? performance.now() + backgroundSendWindowMs : Infinity;
      const result = readStatus ? await controller.handle('mirrorstatus', input) :
        await withClient(saved, client => controller.handle(action, input, client,
          { ...(background && { batchSize: backgroundBatchSize }), ...(rebuild && { shouldStop: () =>
            Boolean(cancellation || suspension) || (background && inventoryPending()) || generation !== rebuildGeneration || performance.now() >= sendUntil }) }),
        background ? { deadline: backgroundDeadline, onRpc: kind => { if (measurements) measurements[kind]++; } } :
          rebuild ? (checkSignal ? { deadline: previewDeadline, signal: checkSignal } : { deadline: rebuildDeadline }) : undefined);
      if (rebuild && action === 'mirrorpreview') {
        const issue = mirrorIssue(result.issue);
        if (['album_or_reply', 'cover_order'].includes(issue?.code)) {
          console.info('[rhea-telegram] rebuild selection blocked', issue);
        }
        recoveryJob = undefined;
        if (result.issue?.code === 'destination_not_empty') {
          const journal = await rebuildRecord(config);
          const archive = journal === null || isComplete(journal) ? await findArchivedRebuild(config, input) : null;
          if (archive) {
            recoveryJob = archive.job;
            return { ...result, issue: { ...result.issue, detail: 'archived_rebuild' } };
          }
        }
      }
      if (selection && action === 'mirrorapprove' && result.state === 'mirror_progress') {
        queuedPlan = selection;
        checkingSavedBlock = false;
        measurements = undefined;
        confirmationStep = undefined;
        confirmationAttempts = 0;
        scheduleRebuild(1000);
        return { ...result, queued: true };
      }
      if (readStatus && tracked && result.mirror && ['mirror_progress', 'mirror_recovery'].includes(result.state)) {
        return { ...result, state: 'mirror_progress', queued: true };
      }
      return result;
    }
    if (operation === 'stagepreview' || operation === 'stagecopy') {
      if (!saved) return { state: 'disconnected' };
      if (!config.staging) return { state: 'stage_disabled' };
      return withClient(saved, client => staging.handle(operation, input, client));
    }
    if (saved) return { state: 'connected' };
    if (operation === 'start') {
      if (pending) return { state: pending.step };
      if (nextCode > now()) return { state: 'rate_limited', retryAfter: Math.ceil((nextCode - now()) / 1000) };
      nextCode = now() + startCooldown;
    } else {
      if (!pending || pending.step !== operation || pending.attempts >= 3) {
        clearEnrollment();
        return { state: 'expired' };
      }
      pending.attempts++;
    }

    const draft = pending;
    const result = await enroll(operation, input, draft);
    if (draft && (draft.expires <= now() || pending !== draft)) {
      if (result.authorizedSession) {
        try { await withClient(result.authorizedSession, client => client.logout()); }
        catch { return { state: 'revoke_in_telegram' }; }
      }
      return { state: 'expired' };
    }
    if (result.state === 'connected') {
      clearEnrollment();
      try {
        await store.write(result.authorizedSession);
        if (queueEnabled) void handle.resumeRebuilds();
      } catch {
        try { await withClient(result.authorizedSession, client => client.logout()); }
        catch { return { state: 'revoke_in_telegram' }; }
        return { state: 'unavailable' };
      }
    } else if (result.state === 'code') {
      if (!result.provisional.session) return { state: 'unavailable' };
      setEnrollment({ ...result.provisional, step: 'code', expires: now() + enrollmentTtl, attempts: 0 });
    } else if (result.state === 'password') {
      if (!result.provisional.session) return { state: 'unavailable' };
      pending = { ...result.provisional, step: 'password', expires: draft.expires, attempts: 0 };
    } else {
      clearEnrollment();
    }
    return { state: result.state };
  }

  // The cloud drive shares the connector's single lane and its flood-wait bookkeeping, but not its JSON contract.
  const cloud = cloudControl(config, {
    saved: () => store.read(), withClient, now,
    async exclusive(scopes, task) {
      if (occupied() || inventoryWaiter || cancellationRequest) {
        refuse('cloud');
        return { state: 'busy' };
      }
      const held = waitFor(...scopes);
      if (held > now()) return { state: 'rate_limited', retryAt: held, retryAfter: Math.ceil((held - now()) / 1000) };
      take('request', 'cloud');
      try {
        return await task();
      } catch (error) {
        const result = handleError(error, 'cloud');
        return result.state === 'expired' ? { state: 'disconnected' } : result;
      } finally {
        releaseLane();
        if (cancellation) void finishCancellation();
      }
    },
  });

  // Autonomous incremental reads (RHEA_INVENTORY_SYNC, off by default) only ever cover scopes the evidence
  // gateway approves: the same list that decides what the index may ingest.
  const gatewayScopes = config.evidenceGateway && !config.evidenceGateway.invalid ? config.evidenceGateway.scopes : new Set();
  const operations = config.file && config.encryptionKey && inventoryOperations(config,
    async (operation, input, signal) => (await inLane(operation, input, signal)).json(),
    { now, syncScopes: scope => gatewayScopes.has(evidenceScopeKey(scope)) });

  // The evidence gateway has its own credential and authorization; the connector key does not open it, and its
  // key opens nothing else.
  const gateway = evidenceGateway({ config: operations ? config.evidenceGateway : null, maintenance: operations?.maintenance,
    checkAccess: async origin => (await (await inLane('forumaccess', { origin })).json()).state, now,
    log: entry => console.warn('[rhea-telegram] evidence gateway', entry) });

  async function handle(request) {
    const url = new URL(request.url);
    if (url.pathname === '/v1/evidence' || url.pathname.startsWith('/v1/evidence/')) return gateway.handle(request, url);
    const isOperations = url.pathname === '/v1/operations';
    if (!matchesSecret(request.headers.get('Authorization'), config.key) ||
      request.headers.get('X-Rhea-Access-Subject') !== config.actor) {
      return isOperations ? operationReply({ error: 'not_allowed' }, 403) : mtprotoResult('not_allowed');
    }
    if (isOperations) {
      if (!operations) return operationReply({ error: 'unavailable' }, 503);
      if (request.method === 'GET' && url.searchParams.has('page')) {
        // Validate the requested run and page before a live access check. No private
        // page leaves this process until the same owner can still read this forum.
        const result = await operations.handle(request, url);
        if (!result.ok) return result;
        const { operation } = await result.json();
        const access = await inLane('forumaccess', { origin: operation.origin });
        const { state } = await access.json();
        if (state !== 'connected') return state === 'busy' || state === 'rate_limited' ?
          operationReply({ error: 'rate_limited' }, 429) : operationReply({ error: 'not_allowed' }, 403);
      }
      return operations.handle(request, url);
    }
    if (url.pathname.startsWith('/v1/cloud/')) return cloud(request, url);
    const operation = /^\/v1\/([a-z]+)$/.exec(url.pathname)?.[1];
    if (url.search || !operationAllowed(operation, request.method)) return mtprotoResult('invalid_request');
    const acceptsBody = acceptsInput(operation);
    if (acceptsBody && !request.body) return mtprotoResult('invalid_request');
    if (isRebuildCheck(operation)) {
      if (!check) return mtprotoResult('mirror_disabled');
      try {
        if (operation === 'rebuildcheckstatus') {
          if (request.body) return mtprotoResult('invalid_request');
          const result = await check.status();
          return mtprotoResult(result.state, result, operation);
        }
        const cancelCheck = operation === 'rebuildcheckcancel';
        const input = inputFor(operation, await boundedTelegramJson(request, cancelCheck ? 512 : rebuildRequestLimit).catch(() => null));
        if (!input) return mtprotoResult('invalid_request');
        const result = await (cancelCheck ? check.cancel(input) : check.submit(input));
        return mtprotoResult(result.state, result, operation);
      } catch {
        return mtprotoResult('unavailable');
      }
    }
    if (operation === 'rebuildqueue') {
      if (request.body) return mtprotoResult('invalid_request');
      if (!config.rebuildEnabled) return mtprotoResult('mirror_disabled');
      // Read-only journal snapshot: available even during a long Telegram batch.
      let job, log, archive;
      try {
        job = await rebuildJob(config);
        log = await rebuildRecord(config);
        if ((busy && !log) || job !== await rebuildJob(config)) return mtprotoResult('busy');
        if ((log === null || isComplete(log)) && recoveryJob) {
          archive = await archivedRebuild(config, recoveryJob);
          if (archive) ({ job, log } = { job: archive.job, log: archive.log });
        }
      } catch {
        return mtprotoResult('unavailable');
      }
      const running = Boolean(!archive && log?.selection && [queuedPlan, executingRebuild]
        .some(plan => JSON.stringify(log.selection) === JSON.stringify(plan)));
      const reconciling = confirmationStep !== undefined && confirmationStep === log?.step;
      const activity = rebuildActivity(log, running, now(), waitFor('read', 'write'), reconciling);
      if (archive) activity.phase = 'archived';
      if (job && !['done', 'idle'].includes(activity.phase)) activity.job = job;
      if (job && cancellation === job) activity.phase = 'cancelling';
      else if (job && suspension === job && activity.phase !== 'done') {
        activity.phase = running ? 'suspending' : 'suspended';
        activity.canResume = !running;
      }
      if (activity.phase === 'done') {
        activity.destination = { channelId: config.forum.channelId, topicId: log.selection.replacementTopicId };
      }
      if (log?.selection?.repairOfTopicId && !log.promoted) activity.repairOfTopicId = log.selection.repairOfTopicId;
      if (running && measurements) {
        activity.io = { read: measurements.read, write: measurements.write };
        const left = activity.total * (activity.backup === undefined ? 1 : 2) - activity.local - (activity.backup ?? 0);
        if (measurements.verified > 0 && measurements.elapsed > 0 && left > 0 &&
            ['running', 'waiting', 'verifying'].includes(activity.phase)) {
          const wait = Math.max(0, (activity.retryAt ?? now()) - now());
          activity.estimate = Math.max(1, Math.ceil((left * measurements.elapsed / measurements.verified + wait) / 1000));
        }
      }
      const state = log === null ? 'mirror_idle' : 'rebuild_queue';
      return mtprotoResult(state, { activity, selection: log?.selection }, operation);
    }
    if (operation === 'rebuildcancel' || operation === 'rebuildsuspend') {
      const input = inputFor(operation, await boundedTelegramJson(request, 512).catch(() => null));
      if (!input) return mtprotoResult('invalid_request');
      try {
        const result = await (operation === 'rebuildsuspend' ? suspendRebuild(input) : cancelRebuild(input));
        return mtprotoResult(result.state, result, operation);
      } catch {
        return mtprotoResult('unavailable');
      }
    }
    // Parse the bounded request before acquiring the MTProto lane. Slow HTTP input never owns it.
    const limit = isRebuildOperation(operation) ? rebuildRequestLimit :
      operation === 'catalogcaptions' ? catalogCaptionRequestLimit : 1536;
    const value = request.body ? await boundedTelegramJson(request, limit).catch(() => null) : undefined;
    const input = inputFor(operation, value);
    if (!input) return mtprotoResult('invalid_request');
    if (operation === 'status') {
      try {
        const result = await operate(operation, input);
        return mtprotoResult(result.state, result, operation);
      } catch {
        return mtprotoResult('unavailable');
      }
    }
    return inLane(operation, input);
  }

  async function inLane(operation, input, inventorySignal) {
    inventorySignal?.throwIfAborted();
    const inventory = isForumOperation(operation) || operation === 'forumaccess';
    if (inventory) {
      const held = waitFor('read');
      if (held > now()) {
        // Reserve the first turn after the cooldown. A restored check also wakes at this deadline.
        reserveInventoryTurn(held);
        return mtprotoResult('rate_limited', { retryAt: held, retryAfter: Math.ceil((held - now()) / 1000) }, operation);
      }
    }
    // A read-only inventory page runs beside a background batch; otherwise it takes the next turn of the lane.
    const beside = inventory && busy && holder?.kind === 'background' && !inventoryReading && !inventoryWaiter && !cancellationRequest;
    if (beside) inventoryReading = true;
    else {
      if (inventory && occupied() && !await awaitInventoryLane()) return refuse(operation);
      inventorySignal?.throwIfAborted();
      if (occupied() || inventoryWaiter || cancellationRequest) return refuse(operation);
      take('request', operation);
    }
    if (inventory) reserveInventoryTurn();
    try {
      if (operation === 'rebuildnext') executingRebuild = input;
      const result = operation === 'rebuildresume' ? await resumeRebuild(input) : await operate(operation, input, { inventorySignal });
      if (operation === 'rebuildapprove' && ['mirror_progress', 'mirror_done', 'mirror_changed'].includes(result.state)) {
        const { approval, confirm, ...plan } = input;
        await check?.invalidate(plan);
      }
      if (result.state === 'rate_limited' && result.retryAt) {
        if (result.scope) holdUntil(result.scope, result.retryAt);
        if (inventory) reserveInventoryTurn(result.retryAt);
      }
      return mtprotoResult(result.state, result, operation);
    } catch (error) {
      const result = handleError(error, operation);
      if (inventory && result.retryAt) reserveInventoryTurn(result.retryAt);
      if (result.state === 'expired' && operation === 'inventory') {
        try { await store.clear(); } catch { return mtprotoResult('unavailable'); }
      }
      return mtprotoResult(result.state, result, operation);
    } finally {
      if (beside) {
        inventoryReading = false;
        inventoryWaiter?.();
      } else {
        executingRebuild = undefined;
        releaseLane();
      }
      if (cancellation) void finishCancellation();
    }
  }

  handle.startInventory = () => operations?.start();
  handle.resumeRebuilds = async () => {
    queueEnabled = Boolean(config.rebuildEnabled);
    if (!queueEnabled || queueLoading) return;
    scheduleHosting();
    clearTimeout(restoreRetry);
    queueLoading = true;
    try {
      await check?.start();
      const job = await rebuildJob(config);
      if (await rebuildCancellationMarked(config, job)) {
        const log = await rebuildRecord(config);
        if (log?.retryAt > now()) {
          holdUntil('read', log.retryAt);
          holdUntil('write', log.retryAt);
        }
        cancellation = job;
        await finishCancellation();
        return;
      }
      const log = await rebuildRecord(config);
      if (log?.selection && await rebuildSuspensionMarked(config, job)) {
        if (log.retryAt > now()) {
          holdUntil('read', log.retryAt);
          holdUntil('write', log.retryAt);
        }
        if (isComplete(log)) await clearRebuildSuspension(config, job);
        else {
          suspension = job;
          return;
        }
      }
      if (!queuedPlan && log?.selection && !isComplete(log) && (!log.blocked || recheckOnStartup(log.blocked.issue))) {
        queuedPlan = log.selection;
        checkingSavedBlock = Boolean(log.blocked);
        scheduleRebuild(1000);
      }
    } catch {
      console.warn('[rhea-telegram] could not restore the reconstruction journal');
      restoreRetry = setTimeout(handle.resumeRebuilds, 5000);
      restoreRetry.unref();
    } finally {
      queueLoading = false;
    }
  };
  return handle;
}
