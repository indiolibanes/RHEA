// Read-only projection. The host supplies a verified actor, an operator-selected scope set,
// and a fresh membership verifier. No request argument can select a physical scope.
import { scopeKey, validScope, maxLayers } from './importer.mjs';
import { scopePage, viewToken } from './view.mjs';

export const collectionContract = 'rhea-collection-v1';
const maxScopes = 8;
const pageSize = 24;
const maxWindows = 2;
const cursorLifetime = 5 * 60_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer' };
const categories = ['series', 'movie', 'ova', 'special', 'unclassified'];
const origins = ['primary', 'backup', 'optional'];
const identities = ['confirmed', 'provisional', 'ambiguous', 'unclassified'];
const respond = (status, body) => Response.json({ contract: collectionContract, ...body }, { status, headers });
const base64 = value => btoa(String.fromCharCode(...new Uint8Array(value))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const bytes = value => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
const fold = value => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();
const letter = value => {
  const first = fold(value)[0]?.toUpperCase();
  return /^[A-Z]$/.test(first ?? '') ? first : /^[0-9]$/.test(first ?? '') ? '#' : null;
};
const clean = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 240) : null;
const ordinal = value => Number.isSafeInteger(value) && value > 0 ? value : null;

function filtersFrom(params) {
  const keys = ['q', 'category', 'letter', 'origin', 'identity', 'availability', 'update', 'cursor'];
  for (const name of params.keys()) if (!keys.includes(name) || params.getAll(name).length !== 1) return null;
  const options = Object.fromEntries(keys.map(name => [name, params.get(name) ?? '']));
  const { q, category, letter, origin, identity, availability, update, cursor } = options;
  if (q.length > 80 || cursor.length > 1024 || (category && !categories.includes(category)) ||
      (letter && !/^[A-Z#]$/.test(letter)) || (origin && !origins.includes(origin)) ||
      (identity && !identities.includes(identity)) || (availability && availability !== 'last_observed') ||
      (update && !['recent', 'history_pending'].includes(update))) return null;
  return { filters: { q: fold(q), category, letter, origin, identity, availability, update }, cursor };
}

async function stamp(value) {
  return base64(await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(value))));
}

async function cursorKey(secret) {
  return crypto.subtle.importKey('raw', bytes(secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(key, payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(payload)));
  return base64(iv) + '.' + base64(data);
}

async function open(key, token) {
  try {
    if (!/^[\w-]+\.[\w-]+$/.test(token)) return null;
    const [iv, data] = token.split('.').map(bytes);
    return JSON.parse(decoder.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data)));
  } catch {
    return null;
  }
}

async function approvedScopes({ db, scopes, actor }) {
  const keys = scopes.map(scopeKey);
  if (!keys.length) return [];
  const marks = keys.map(() => '?').join(',');
  const rows = await db.prepare(`SELECT a.scope_key,a.approved_at,s.available,s.published_run,s.published_seq,
      s.history_run,s.history_seq,s.synced_at,s.delta_gap,a.paused_at,r.completed_at,r.coverage,r.reconciled_at
    FROM approved_scope a LEFT JOIN scope s ON s.scope_key=a.scope_key
    LEFT JOIN import_run r ON r.run_key=s.published_run AND r.scope_key=a.scope_key
    WHERE a.approved_by=? AND a.revoked_at IS NULL AND a.scope_key IN (${marks})`).bind(actor, ...keys).all();
  const candidates = new Map(rows.results.map(row => [row.scope_key, row]));
  return scopes.flatMap(scope => {
    const row = candidates.get(scopeKey(scope));
    return row ? [{ row, scope, token: row.published_run ? viewToken(row.published_run, row.published_seq) : null }] : [];
  });
}

async function authorizedScopes(security) {
  const visible = [];
  for (const source of await approvedScopes(security)) {
    const access = await security.membership(source.scope, security.actor);
    if (typeof access !== 'boolean') throw new Error('Membership could not be verified');
    if (access) visible.push(source);
  }
  return visible;
}

// The published annotation revision of each scope joins the fingerprint (Foundation IV-A): a search started before
// a correction ends with 'changed' instead of mixing semantic results of two revisions.
const generation = async (visible, actor, filters, revisions = null) => stamp([collectionContract, actor, filters, 'origin_scope_item',
  visible.map(({ row, token }) => [row.scope_key, row.approved_at, row.available, token, row.history_run, row.history_seq]), revisions]);

function occurrence(item, source, annotation, materialized) {
  const { scope, row, token } = source;
  const ref = item.messageId ?? item.topicId;
  const isMessage = item.messageId != null;
  // Seeded annotations are only accepted from a private, generation-pinned source; materialized ones only from
  // the Foundation IV-A provider (eligible at the published generation).
  // Real registry identity is deliberately not joined by title or by an unpinned work ID.
  const meta = item.messageId && (materialized ? materialized.get(item.messageId) : annotation?.(scope, token, ref));
  const category = categories.includes(meta?.category) ? meta.category : 'unclassified';
  const identity = identities.includes(meta?.identity) ? meta.identity : 'unclassified';
  const title = clean(meta?.title) ?? clean(item.title) ?? clean(item.filename) ?? 'Untitled publication';
  return {
    key: [scope.origin, scope.channelId, scope.topicId ?? 'directory', ref].join(':'),
    workKey: clean(meta?.workKey) ?? [scope.origin, scope.channelId, scope.topicId ?? 'directory', ref].join(':'),
    title, alternateTitle: clean(meta?.alternateTitle), category, identity, letter: letter(title),
    season: meta?.season === 0 ? 0 : ordinal(meta?.season), episode: ordinal(meta?.episode), episodeTitle: clean(meta?.episodeTitle),
    release: clean(meta?.release), releaseKey: clean(meta?.releaseKey),
    edition: clean(meta?.edition), slotKey: clean(meta?.slotKey), filename: clean(item.filename),
    sizeBytes: ordinal(item.sizeBytes), recent: item.recent === true,
    origin: scope.origin, availability: 'last_observed',
    historyPending: row.history_run !== row.published_run || row.history_seq !== row.published_seq,
    // Foundation IV-B: fields whose human decision the current rules would read differently (never replaced).
    ...(Array.isArray(meta?.reevaluation) && meta.reevaluation.length && {
      reevaluation: meta.reevaluation.filter(name => ['work', 'category', 'season', 'episode', 'absoluteEpisode', 'edition', 'release'].includes(name)) }),
    ...(isMessage && typeof item.link === 'string' && { telegram: item.link }),
  };
}

function matches(item, filters) {
  if (filters.q && ![item.title, item.alternateTitle].some(value => value && fold(value).includes(filters.q))) return false;
  for (const name of ['category', 'letter', 'origin', 'identity', 'availability']) {
    if (filters[name] && item[name] !== filters[name]) return false;
  }
  return (!filters.update || filters.update === 'recent' && item.recent ||
    filters.update === 'history_pending' && item.historyPending);
}

function statusOf(visible) {
  return origins.flatMap(origin => {
    const rows = visible.filter(({ scope }) => scope.origin === origin).map(({ row }) => row);
    if (!rows.length) return [];
    const latest = key => Math.max(0, ...rows.map(row => row[key] ?? 0)) || null;
    return [{ origin, indexed: rows.some(row => row.published_run && row.available),
      sourceUnavailable: rows.some(row => row.available === 0), paused: rows.some(row => row.paused_at),
      historyPending: rows.some(row => row.published_run && (row.history_run !== row.published_run || row.history_seq !== row.published_seq)),
      layerLimit: rows.some(row => row.published_seq >= maxLayers), needsFull: rows.some(row => row.delta_gap), lastFullAt: latest('completed_at'),
      lastSyncAt: latest('synced_at'), lastReconciledAt: latest('reconciled_at') }];
  });
}

const jobStates = new Set(['queued', 'running', 'waiting_evidence', 'waiting_quota', 'waiting_connector',
  'paused', 'interrupted', 'reconciling', 'completed', 'cancelled', 'failed']);
const waitReasons = new Set(['needs_full', 'delta_gap', 'layer_limit', 'quota', 'source_unavailable']);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

async function operationReadout(db, visible, readerStatus) {
  const keys = visible.map(({ row }) => row.scope_key);
  // jobSummary initializes the daily budget row. Select its display fields in a
  // bounded read-only join instead; visiting the Cloud must never create state.
  const jobs = await db.prepare(`WITH selected AS MATERIALIZED (
      SELECT job.job_id,job.scope_key,job.kind,job.delta_id,job.evidence_run,job.generation,job.head,job.state,job.version,job.count,job.updated_at,job.next_run_at,job.reason FROM json_each(?) AS k
      CROSS JOIN json_each((SELECT json_group_array(job_id) FROM (
        SELECT job_id FROM ingestion_job INDEXED BY ingestion_job_recent WHERE scope_key=k.value
        ORDER BY updated_at DESC,job_id LIMIT 4
      ))) AS ids
      CROSS JOIN ingestion_job job ON job.job_id=ids.value
      ORDER BY job.updated_at DESC,job.job_id LIMIT 4
    )
    SELECT j.*,s.origin,
      CASE WHEN j.kind='delta' THEN d.pages_staged ELSE r.pages_staged END AS pages_staged,
      CASE WHEN j.kind='delta' THEN d.rows_staged ELSE r.rows_staged END AS rows_staged
    FROM selected j JOIN scope s ON s.scope_key=j.scope_key
    LEFT JOIN import_run r ON r.run_key=j.scope_key || '|' || j.evidence_run || '|' || j.generation || '|' || j.head
    LEFT JOIN delta_layer d ON d.delta_id=j.delta_id AND d.run_key=r.run_key
    ORDER BY j.updated_at DESC,j.job_id`).bind(JSON.stringify(keys)).all();
  const operations = jobs.results.filter(job => jobStates.has(job.state)).map(job => ({
    type: job.state === 'reconciling' ? 'registry' : 'ingestion', evidence: job.kind,
    origin: job.origin, state: job.state, version: count(job.version),
    pages: count(job.pages_staged), records: count(job.rows_staged), expected: count(job.count),
    updatedAt: count(job.updated_at), nextRunAt: count(job.next_run_at),
    reason: waitReasons.has(job.reason) ? job.reason : null,
  }));
  if (readerStatus) {
    const authorized = visible.map(({ scope }) => scope);
    // The reader adapter must use stored synchronization status, never start a read on Telegram.
    const statuses = await readerStatus(authorized);
    if (!Array.isArray(statuses) || statuses.length > maxScopes) throw new Error('Invalid reader status');
    for (const summary of statuses) {
      const scope = authorized.find(candidate => validScope(summary?.scope) && scopeKey(candidate) === scopeKey(summary.scope));
      if (!scope || !summary.sync) continue;
      const state = summary.sync.state === 'waiting_telegram' ? 'waiting_connector' : summary.sync.state;
      if (!jobStates.has(state)) continue;
      operations.push({ type: 'incremental', origin: scope.origin, state, pages: count(summary.sync.pages),
        nextRunAt: count(summary.sync.waitUntil ?? summary.nextDue) });
    }
  }
  return operations;
}

export async function collectionRequest(request, options) {
  const { actor, owner, db, membership, secret, annotation, annotations, enabled, now = Date.now } = options;
  if (!enabled) return respond(404, { state: 'unsupported' });
  if (!actor || actor !== owner) return respond(403, { state: 'access_unavailable' });
  if (request.method !== 'GET') return respond(405, { state: 'invalid_request' });
  const scopes = options.scopes;
  if (!db || !Array.isArray(scopes) || scopes.length > maxScopes || !scopes.every(validScope) ||
      new Set(scopes.map(scopeKey)).size !== scopes.length || typeof membership !== 'function' ||
      !/^[\w-]{43}$/.test(secret ?? '')) return respond(503, { state: 'unavailable' });
  if (request.url.length > 2048) return respond(400, { state: 'invalid_request' });
  const parsed = filtersFrom(new URL(request.url).searchParams);
  if (!parsed) return respond(400, { state: 'invalid_request' });
  const ordered = [...scopes].sort((a, b) => origins.indexOf(a.origin) - origins.indexOf(b.origin) ||
    (scopeKey(a) < scopeKey(b) ? -1 : 1));
  const { filters, cursor } = parsed;
  try {
    const security = { db, scopes: ordered, actor, membership };
    const visible = await authorizedScopes(security);
    if (!visible.length) return cursor ? respond(409, { state: 'changed' }) : respond(403, { state: 'access_unavailable' });
    const revisions = annotations ? await annotations.revisions(visible) : null;
    const fingerprint = await generation(visible, actor, filters, revisions);
    const key = await cursorKey(secret);
    const prior = cursor ? await open(key, cursor) : null;
    const time = now();
    if (cursor && (!prior || prior.fingerprint !== fingerprint || prior.expires <= time)) return respond(409, { state: 'changed' });
    let at = prior?.at ?? 0, after = prior?.after ?? 0;
    let windows = 0;
    const items = [];
    while (at < visible.length && windows < maxWindows && items.length < pageSize) {
      const source = visible[at];
      if (!source.token || !source.row.available || (filters.origin && filters.origin !== source.scope.origin)) {
        at++;
        after = 0;
        continue;
      }
      windows++;
      const page = await scopePage(db, source.scope, { run: source.token, after });
      if (page.state !== 'ok' || page.run !== source.token) return respond(409, { state: 'changed' });
      let consumed = 0;
      const materialized = annotations ? await annotations.forPage(source, page.items) : null;
      for (const item of page.items) {
        consumed++;
        after = item.messageId ?? item.topicId;
        const entry = occurrence(item, source, annotation, materialized);
        if (matches(entry, filters)) items.push(entry);
        if (items.length === pageSize) break;
      }
      if (consumed === page.items.length && !page.next) {
        at++;
        after = 0;
      }
    }
    const operations = cursor ? [] : await operationReadout(db, visible, options.readerStatus);
    const recheck = await authorizedScopes(security);
    if (fingerprint !== await generation(recheck, actor, filters, annotations ? await annotations.revisions(recheck) : null)) {
      return respond(409, { state: 'changed' });
    }
    // The external membership calls may have yielded while a local approval or pointer changed.
    const closing = await approvedScopes({ ...security, scopes: visible.map(source => source.scope) });
    if (fingerprint !== await generation(closing, actor, filters, annotations ? await annotations.revisions(closing) : null) ||
        (prior && prior.expires <= now())) {
      return respond(409, { state: 'changed' });
    }
    // Preserve the original expiry across continuation; the browser cannot extend a snapshot.
    const next = at < visible.length ? await seal(key, { at, after, fingerprint, expires: prior?.expires ?? time + cursorLifetime }) : null;
    const sources = statusOf(closing);
    const state = sources.some(source => source.indexed) ? 'ok' :
      sources.some(source => source.sourceUnavailable) ? 'source_unavailable' : 'not_indexed';
    return respond(200, { state, items, next, ...(!cursor && { operations }), partial: Boolean(next) || closing.some(({ row }) => !row.published_run || !row.available || row.delta_gap), sources });
  } catch {
    return respond(503, { state: 'unavailable' });
  }
}
