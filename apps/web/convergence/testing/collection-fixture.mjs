import { fileURLToPath } from 'node:url';
import { localD1 } from './local-d1.mjs';
import { scopeKey } from '../importer.mjs';

const migrations = fileURLToPath(new URL('../migrations', import.meta.url));
const arch = (origin, channelId, topicId) => ({ kind: 'publications', origin, channelId, topicId });
const fs = (id, filename, metadata) => ({ id, filename, metadata });
const fullAt = Date.UTC(2026, 11, 1, 10);
const syncAt = Date.UTC(2026, 11, 2, 11);

export async function collectionFixture({ scale = 0, layers = 1, unavailable = false, empty = false } = {}) {
  const { reader: db, sqlite, metrics, invocation: beginInvocation } = localD1({ migrations });
  const actor = 'synthetic-owner';
  const scopes = [arch('primary', '900000001', 101), arch('backup', '900000002', 102), arch('optional', '900000003', 103)];
  const access = new Set(scopes.slice(0, 2).map(scopeKey));
  const annotations = new Map();
  const series = { workKey: 'observatory', title: 'Amber Observatory', alternateTitle: 'The Lantern Station',
    category: 'series', identity: 'confirmed', season: 2 };
  const samples = [
    fs(1001, 'Observatory-S02E01-Archive.mkv', { ...series, episode: 1, slotKey: 's2-e1', episodeTitle: 'First Light', release: 'Archive release', releaseKey: 's2-e1-archive' }),
    fs(1002, 'Observatory-S02E01-Restored.mkv', { ...series, episode: 1, slotKey: 's2-e1', episodeTitle: 'First Light', release: 'Restored release' }),
    fs(1003, 'Observatory-Unknown.mkv', { ...series, season: null, identity: 'provisional', release: 'Unnumbered release' }),
    fs(1004, 'Tide-Film.mkv', { workKey: 'tide', title: 'Blue Tide', category: 'movie', identity: 'confirmed', edition: 'Festival cut' }),
    fs(1005, 'Night-Work.mkv', { workKey: 'night', title: 'Night Workshop', category: 'ova', identity: 'provisional', release: 'Disc edition' }),
    fs(1006, 'River-Special.mkv', { workKey: 'river', title: 'River Interlude', category: 'special', identity: 'confirmed' }),
    fs(1007, 'Signal-Edition-A.mkv', { workKey: 'signal-a', title: 'Signal Garden', category: 'unclassified', identity: 'ambiguous' }),
    fs(1008, 'Signal-Edition-B.mkv', { workKey: 'signal-b', title: 'Signal Gardens', category: 'unclassified', identity: 'ambiguous' }),
    fs(1009, '7-Stars-Unknown.mkv', { title: '7 Stars', identity: 'unclassified' }),
    fs(1010, 'Unknown-Fragment.mkv', null),
  ];
  const initScope = sqlite.prepare(`INSERT INTO scope(scope_key,kind,origin,channel_id,topic_id,available)
    VALUES(?,?,?,?,?,?)`);
  const initApproval = sqlite.prepare('INSERT INTO approved_scope(scope_key,approved_at,approved_by) VALUES(?,?,?)');
  const initRun = sqlite.prepare(`INSERT INTO import_run(run_key,scope_key,evidence_run,generation,head,
    completed_at,coverage,expected_pages,expected_count,status,started_at,finished_at,reconciled_at) VALUES(?,?,?,?,?,?,?,?,?,'published',?,?,?)`);
  const initItem = sqlite.prepare(`INSERT INTO snapshot_item(run_key,item_id,page,kind,filename,size_bytes)
    VALUES(?,?,0,'video',?,?)`);
  sqlite.exec('BEGIN');
  scopes.forEach((scope, i) => {
    const key = scopeKey(scope);
    const run = key + '|synthetic|1|test';
    const rows = empty ? [] : i === 0 ? samples : i === 1 ?
      [fs(1101, 'Observatory-S02E01-Backup.mkv', { ...series, episode: 1, slotKey: 's2-e1', episodeTitle: 'First Light', release: 'Archive release', releaseKey: 's2-e1-archive' })] :
      [fs(1201, 'Unauthorized-Terracotta.mkv', { title: 'Unauthorized Terracotta', alternateTitle: 'Hidden suggestion' })];
    const total = rows.length + (i === 0 ? scale : 0);
    initScope.run(key, scope.kind, scope.origin, scope.channelId, scope.topicId, unavailable ? 0 : 1);
    initApproval.run(key, fullAt, actor);
    initRun.run(run, key, 'synthetic', 1, 'test', fullAt, total ? 'verified' : 'empty', total ? 1 : 0, total, fullAt, fullAt + 1, fullAt + 2);
    for (const item of rows) initItem.run(run, item.id, item.filename, 12_450_000);
    if (i === 0) for (let j = 0; j < scale; j++) initItem.run(run, 5000 + j, 'Synthetic-volume-' + j + '.mkv', 8000);
    const seq = i === 0 && !empty ? layers : 0;
    sqlite.prepare('UPDATE scope SET published_run=?,history_run=?,published_seq=?,history_seq=?,synced_at=? WHERE scope_key=?')
      .run(run, run, seq, 0, seq ? syncAt : null, key);
    let prior = null;
    for (let step = 1; step <= seq; step++) {
      const id = 'synthetic-layer-' + step;
      sqlite.prepare(`INSERT INTO delta_layer(delta_id,run_key,seq,prev_delta,range_after,range_through,completed_at,
        expected_pages,expected_count,expected_added,added,status,started_at,published_at) VALUES(?,?,?,?,0,?,?,?,?,?,?,'published',?,?)`)
        .run(id, run, step, prior, 100_000 + step, syncAt, 1, step === 1 ? 2 : 0, step === 1 ? 1 : 0, step === 1 ? 1 : 0, syncAt, syncAt + 1);
      if (step === 1) {
        const add = sqlite.prepare('INSERT INTO delta_item(delta_id,run_key,layer_seq,item_id,page,kind,filename) VALUES(?,?,?,?,0,\'video\',?)');
        add.run(id, run, step, 1001, 'Observatory-S02E01-Archive-revised.mkv');
        add.run(id, run, step, 100_001, 'Observatory-S02E02-New.mkv');
      }
      prior = id;
    }
    const token = seq ? run + '#' + seq : run;
    const meta = new Map(rows.map(item => [item.id, item.metadata]));
    if (seq) meta.set(100_001, { ...series, episode: 2, slotKey: 's2-e2', episodeTitle: 'Afterglow', release: 'Archive release', releaseKey: 's2-e1-archive' });
    annotations.set(token, meta);
  });
  if (!empty && !unavailable) {
    const insertJob = sqlite.prepare(`INSERT INTO ingestion_job(job_id,scope_key,operation_id,evidence_run,generation,head,
      kind,delta_id,pages,count,state,version,created_at,updated_at,next_run_at,reason)
      VALUES(?,?,'synthetic-operation','synthetic',1,'test',?,?,1,2,?,4,?,?,?,?)`);
    insertJob.run('synthetic-registry', scopeKey(scopes[0]), 'full', '', 'reconciling', fullAt, syncAt, syncAt + 60_000, 'delta_gap');
    if (layers) insertJob.run('synthetic-ingestion', scopeKey(scopes[0]), 'delta', 'synthetic-layer-1',
      'waiting_quota', fullAt, syncAt, syncAt + 120_000, 'quota');
  }
  sqlite.exec('COMMIT');
  const sourceOptions = { enabled: true, owner: actor, actor, db, scopes, secret: Buffer.alloc(32, 91).toString('base64url'),
    membership: async scope => access.has(scopeKey(scope)),
    annotation: (_scope, token, id) => annotations.get(token)?.get(id) };
  return { ...sourceOptions, sqlite, metrics, beginInvocation, access };
}
