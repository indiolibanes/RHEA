// Recognition over one published generation of one scope (Foundation IV-A). Isolated library code: nothing here
// is scheduled, routed or exposed; there is no autonomous queue and no Cron. A caller (tests, benchmarks, later a
// reviewed operator path) runs it explicitly.
//
// Guarantees:
// - It reads the immutable published view (scopePage pinned to run#seq), never Telegram, never the network.
// - Authorization is proved by the caller's `authorize()` before reading, again before each page is written, and
//   inside every write batch (approval fence): a revocation at any point stops it without writing.
// - Aliases come only from source scopes `authorize.sources()` currently allows.
// - Incremental: an occurrence is interpreted again only if its evidence digest, the recognizer or rules version
//   changed, or an alias change marked it stale. Same input -> same rows (deterministic ids): replays add nothing.
// - Bounded: items per call, candidates per item, input length, time; writes are reserved in the daily budget.
import { scopeKey as keyOf } from '../importer.mjs';
import { scopePage, viewToken } from '../view.mjs';
import { aliasRows, buildAliasIndex, validWork } from './aliases.mjs';
import { configuration, digestOf, evidenceDigest, interpret, recognizerVersion } from './assertions.mjs';
import { generateCandidates } from './candidates.mjs';
import { defaultLimits } from './normalize.mjs';
import { parseName, rulesVersion } from './parse.mjs';
import { rankCandidates } from './rank.mjs';
import { approvalFence, grantFor, headsFor, inputsFor, insertMany, interpretationStatements, rejectionsFor, budgetReservation } from './store.mjs';

// statementsPerBatch keeps each atomic write well inside D1's per-call statement limits; one occurrence's
// statements are never split across batches.
export const recognitionLimits = Object.freeze({ itemsPerCall: 400, maxMillis: 20_000, statementsPerBatch: 40, ...defaultLimits });

// Reference works and aliases of the given source scopes (not retired), as buildAliasIndex expects them.
export async function loadCatalog(db, sources) {
  const keys = [...sources];
  if (!keys.length) return [];
  const list = JSON.stringify(keys);
  const works = await db.prepare('SELECT * FROM recognition_work WHERE retired_at IS NULL AND source_scope IN (SELECT value FROM json_each(?))').bind(list).all();
  const aliases = await db.prepare('SELECT * FROM recognition_alias WHERE retired_at IS NULL AND source_scope IN (SELECT value FROM json_each(?)) ORDER BY alias_id').bind(list).all();
  const byWork = new Map();
  for (const alias of aliases.results) {
    const key = alias.work_key + '\u0000' + alias.source_scope;
    if (!byWork.has(key)) byWork.set(key, []);
    byWork.get(key).push({ text: alias.text, kind: alias.kind });
  }
  return works.results.map(work => ({ workKey: work.work_key, sourceScope: work.source_scope, provenance: work.provenance,
    ...(work.category && { category: work.category }), ...(work.year !== null && { year: work.year }), ...(work.seasons !== null && { seasons: work.seasons }),
    titles: byWork.get(work.work_key + '\u0000' + work.source_scope) ?? [] })).filter(work => work.titles.length);
}

// Stores reference works (owner catalogue or fixture) and marks the recognitions their titles can reach as stale,
// so only those occurrences are interpreted again. Fenced by the source scope's approval.
export async function storeCatalog(db, works, { owner, now = Date.now() } = {}) {
  const valid = works.filter(validWork);
  const bySource = new Map();
  for (const work of valid) {
    if (!bySource.has(work.sourceScope)) bySource.set(work.sourceScope, []);
    bySource.get(work.sourceScope).push(work);
  }
  let stored = 0;
  for (const [source, group] of bySource) {
    const aliases = [];
    for (const work of group) aliases.push(...await aliasRows(work, rulesVersion));
    const statements = [approvalFence(db, source, owner),
      ...insertMany(db, 'recognition_work', ['work_key', 'source_scope', 'category', 'year', 'seasons', 'provenance', 'created_at'],
        group.map(work => [work.workKey, work.sourceScope, work.category ?? null, work.year ?? null, work.seasons ?? null, work.provenance, now]),
        'ON CONFLICT (work_key, source_scope) DO UPDATE SET category = excluded.category, year = excluded.year, seasons = excluded.seasons, retired_at = NULL'),
      ...insertMany(db, 'recognition_alias', ['alias_id', 'work_key', 'source_scope', 'kind', 'text', 'folded', 'rules_version', 'created_at'],
        aliases.map(alias => [alias.aliasId, alias.workKey, alias.sourceScope, alias.kind, alias.text, alias.folded, rulesVersion, now]),
        'ON CONFLICT (alias_id) DO UPDATE SET retired_at = NULL')];
    // Recognitions whose title shares a word with a changed alias are stale (bounded LIKE probes per token).
    const tokens = [...new Set(aliases.flatMap(alias => alias.tokens).filter(token => token.length > 2))].slice(0, 64);
    for (const token of tokens) {
      statements.push(db.prepare(`UPDATE recognition_input SET alias_digest = 'stale' WHERE alias_digest = 'current'
        AND (' ' || title_key || ' ') LIKE ?`).bind('% ' + token.replace(/[%_]/g, '') + ' %'));
    }
    await db.batch(statements);
    stored += group.length;
  }
  return { stored, dropped: works.length - valid.length };
}

export async function retireAlias(db, aliasId, { owner, now = Date.now() } = {}) {
  const alias = await db.prepare('SELECT * FROM recognition_alias WHERE alias_id = ?').bind(aliasId).first();
  if (!alias) return { error: 'not_found' };
  const tokens = alias.folded.split(' ').filter(token => token.length > 2).slice(0, 16);
  await db.batch([approvalFence(db, alias.source_scope, owner),
    db.prepare('UPDATE recognition_alias SET retired_at = ? WHERE alias_id = ? AND retired_at IS NULL').bind(now, aliasId),
    ...tokens.map(token => db.prepare(`UPDATE recognition_input SET alias_digest = 'stale' WHERE alias_digest = 'current' AND (' ' || title_key || ' ') LIKE ?`)
      .bind('% ' + token.replace(/[%_]/g, '') + ' %'))]);
  return { retired: aliasId };
}

// Recognizes (part of) one scope's published view. Returns { outcome, recognitionId, examined, recognized,
// skipped, writes, next } where outcome is 'completed', 'in_progress' (call again with `resume`), 'denied',
// 'waiting_quota', 'not_indexed', 'unavailable' or 'changed' (the view moved: start a new recognition).
export async function recognizeScope({ db, scope, authorize, owner, now = Date.now, limits = recognitionLimits, budget = {}, resume = null,
  recognitionId: requested } = {}) {
  const key = keyOf(scope);
  const authority = {owner,principal:owner,authorized:authorize};
  const grant = await grantFor(db,key,authority);
  if (!grant) return {outcome:'denied'};
  const state = await db.prepare('SELECT published_run, published_seq, available FROM scope WHERE scope_key = ?').bind(key).first();
  if (!state?.published_run || !state.available) {
    if (await grantFor(db,key,authority) !== grant) return {outcome:'denied'};
    return {outcome:state?.published_run ? 'unavailable' : 'not_indexed'};
  }
  const fence = () => db.prepare(`INSERT INTO lease_fence(ok) SELECT 0 WHERE NOT EXISTS (
    SELECT 1 FROM scope s JOIN review_grant g USING(scope_key) WHERE s.scope_key=? AND s.published_run=? AND s.published_seq=?
    AND s.available=1 AND g.grant_id=?)`).bind(key,state.published_run,state.published_seq,grant);
  const sources = typeof authorize.sources === 'function' ? await authorize.sources() : new Set([key]);
  if (!(sources instanceof Set)) return { outcome: 'denied' };
  const index = await buildAliasIndex(await loadCatalog(db, sources), { authorized: sources, rulesVersion });
  const aliasDigest = await digestOf(['aliases-1', [...index.aliases.keys()].sort()], 24);
  const configDigest = await digestOf(['config-1', configuration, limits], 24);
  const token = viewToken(state.published_run, state.published_seq);
  let run = resume ? await db.prepare('SELECT * FROM recognition_run WHERE recognition_id = ? AND scope_key = ?').bind(resume, key).first() : null;
  if (resume && (!run || run.status !== 'running' || viewToken(run.run_key, run.seq) !== token)) return { outcome: 'changed' };
  const recognitionId = run?.recognition_id ?? requested ?? 'rec:' + crypto.randomUUID();
  if (!run) {
    try {
      await db.batch([approvalFence(db, key, owner), fence(), ...budgetReservation(db,8,now(),budget), db.prepare(`INSERT INTO recognition_run (recognition_id, scope_key, run_key, seq, recognizer, rules, contract,
        config_digest, alias_digest, status, started_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 'running', ?)`)
        .bind(recognitionId, key, state.published_run, state.published_seq, recognizerVersion, rulesVersion, configDigest, aliasDigest, now())]);
    } catch (error) {
      if (/review_quota/.test(String(error?.message))) return {outcome:'waiting_quota'};
      if (/lease_lost/.test(String(error?.message ?? error))) return { outcome: 'denied' };
      throw error;
    }
  }
  const started = now();
  let after = run?.cursor ?? 0;
  const totals = { examined: 0, recognized: 0, skipped: 0, writes: 0 };
  const finish = async (status, outcome) => {
    if (outcome === 'denied' || await authorize() !== true) return {outcome:'denied'};
    try {
    await db.batch([approvalFence(db, key, owner), fence(), ...budgetReservation(db,8,now(),budget), db.prepare(`UPDATE recognition_run SET status = ?, finished_at = ?, examined = examined + ?, recognized = recognized + ?,
      skipped = skipped + ?, cursor = ? WHERE recognition_id = ?`).bind(status, status === 'running' ? null : now(), totals.examined, totals.recognized,
      totals.skipped, after, recognitionId)]);
    } catch (error) {
      if (/review_quota/.test(String(error?.message))) return {outcome:'waiting_quota'};
      if (/lease_lost/.test(String(error?.message))) return {outcome:'changed'};
      throw error;
    }
    if (await grantFor(db,key,authority) !== grant) return {outcome:'denied'};
    return { outcome, recognitionId, ...totals, next: outcome === 'in_progress' ? after : null };
  };
  for (;;) {
    const page = await scopePage(db, scope, { run: token, after });
    if (page.state !== 'ok') return finish('interrupted', page.state === 'changed' ? 'changed' : page.state);
    if (!page.items.length) return finish('completed', 'completed');
    const occurrences = page.items.map(item => ({ origin: scope.origin, channelId: scope.channelId, topicId: scope.topicId, messageId: item.messageId,
      kind: item.kind, filename: item.filename, sizeBytes: item.sizeBytes, albumId: item.albumId }));
    const digests = new Map();
    for (const occurrence of occurrences) digests.set(occurrence.messageId, await evidenceDigest(occurrence));
    const inputs = await inputsFor(db, key, [...digests.keys()]);
    const todo = occurrences.filter(occurrence => {
      const input = inputs.get(occurrence.messageId);
      return !input || input.evidence_digest !== digests.get(occurrence.messageId) || input.recognizer !== recognizerVersion ||
        input.rules !== rulesVersion || input.alias_digest !== 'current';
    });
    totals.examined += occurrences.length;
    totals.skipped += occurrences.length - todo.length;
    let revision = (await db.prepare('SELECT revision FROM annotation_revision WHERE scope_key=?').bind(key).first('revision')) ?? 0;
    const rejections = await rejectionsFor(db, key, new Map(todo.map(item => [item.messageId, digests.get(item.messageId)])));
    const heads = await headsFor(db, key, todo.map(item => item.messageId));
    const groups = [];
    let writes = 0;
    const at = now();
    for (const occurrence of todo) {
      const parsed = parseName(occurrence.filename ?? '', { limits });
      const rejected = rejections.get(occurrence.messageId);
      const generated = parsed.ok ? generateCandidates(parsed, index) : { candidates: [] };
      // Rejected values are stored as JSON text; the ranking compares work keys.
      const rejectedWorks = new Set([...(rejected.same.get('work') ?? [])].map(value => JSON.parse(value)));
      const ranking = parsed.ok ? rankCandidates(generated, parsed, index, { rejected: rejectedWorks }) :
        { outcome: 'none', reason: 'invalid', ranked: [] };
      const result = await interpret({ scopeKey: key, run: state.published_run, seq: state.published_seq, occurrence, parsed, ranking, index,
        rejected: rejected.same, rejectedEarlier: rejected.earlier });
      const built = await interpretationStatements(db, { scopeKey: key, recognitionId, occurrence, result, heads: heads.get(occurrence.messageId),
        at, rules: rulesVersion, recognizer: recognizerVersion });
      groups.push(built);
      writes += built.writes;
    }
    if (todo.length) {
      // Revocation during recognition: checked again just before writing, and fenced inside the batch.
      if (await authorize() !== true) return finish('interrupted', 'denied');
      // Each batch: approval fence, whole occurrences, revision bump. Atomic per batch; a retry re-derives the same
      // rows (deterministic ids), so a batch that did not land is simply written next time.
      const bump = () => db.prepare(`INSERT INTO annotation_revision (scope_key, revision, updated_at) VALUES (?, 1, ?)
        ON CONFLICT (scope_key) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at`).bind(key, at);
      const batches = [];
      let current = {statements:[], reserve:8};
      for (const group of groups) {
        if (current.statements.length && current.statements.length+group.statements.length > limits.statementsPerBatch-7) {
          batches.push(current);
          current={statements:[],reserve:8};
        }
        current.statements.push(...group.statements);
        current.reserve += 6*group.writes + 12;
      }
      if (current.statements.length) batches.push(current);
      for (const batch of batches) {
        try {
          if (await authorize() !== true) return finish('interrupted','denied');
          await db.batch([approvalFence(db, key, owner), fence(), db.prepare(`INSERT INTO lease_fence(ok)
            SELECT 0 WHERE coalesce((SELECT revision FROM annotation_revision WHERE scope_key=?),0)<>?`).bind(key,revision),
            ...budgetReservation(db,batch.reserve,at,budget), ...batch.statements, bump()]);
          revision++;
        } catch (error) {
          if (/review_quota/.test(String(error?.message))) return {outcome:'waiting_quota'};
          if (/lease_lost/.test(String(error?.message ?? error))) return finish('interrupted', await authorize() === true ? 'changed' : 'denied');
          throw error;
        }
      }
      totals.recognized += todo.length;
      totals.writes += writes;
    }
    after = page.items.at(-1).messageId;
    if (page.next === null) return finish('completed', 'completed');
    if (totals.examined >= limits.itemsPerCall || now() - started > limits.maxMillis) return finish('running', 'in_progress');
  }
}
