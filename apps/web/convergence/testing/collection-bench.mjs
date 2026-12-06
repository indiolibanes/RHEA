// Measures bounded projection reads against local workerd D1, with synthetic rows only.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectionRequest } from '../collection.mjs';
import { meteredDb } from '../ingestion.mjs';

const require = createRequire(join(process.env.MINIFLARE_DIR ?? process.cwd(), 'package.json'));
const { Miniflare } = await import(pathToFileURL(require.resolve('miniflare')));
const runtime = new Miniflare({ modules: true, compatibilityDate: '2026-08-01',
  script: 'export default {fetch() { return new Response(null, {status:404}); }}',
  d1Databases: { INDEX: 'foundation-iii-g-benchmark' } });
try {
  const db = await runtime.getD1Database('INDEX');
  const directory = join(import.meta.dirname, '../migrations');
  for (const file of readdirSync(directory).filter(name => name.endsWith('.sql')).sort()) {
    const statements = readFileSync(join(directory, file), 'utf8').split('\n').filter(line => !line.trim().startsWith('--'))
      .join('\n').split(/;(?!\s*END;)/i).map(line => line.trim()).filter(Boolean);
    await db.batch(statements.map(sql => db.prepare(sql)));
  }
  const key = 'publications:primary:90001:1';
  const backup = 'publications:backup:90002:2';
  for (const [scope, origin, channel, topic] of [[key, 'primary', '90001', 1], [backup, 'backup', '90002', 2]]) {
    await db.prepare('INSERT INTO scope(scope_key,kind,origin,channel_id,topic_id) VALUES(?,\'publications\',?,?,?)').bind(scope, origin, channel, topic).run();
    await db.prepare('INSERT INTO approved_scope(scope_key,approved_at,approved_by) VALUES(?,1,\'fixture\')').bind(scope).run();
    await db.prepare(`INSERT INTO import_run(run_key,scope_key,evidence_run,generation,head,completed_at,coverage,
      expected_pages,expected_count,status,started_at) VALUES(?,?,?,1,'fixture',1,'verified',1,0,'published',1)`)
      .bind(scope + '-full', scope, origin).run();
    await db.prepare('UPDATE scope SET published_run=?, history_run=? WHERE scope_key=?').bind(scope + '-full', scope + '-full', scope).run();
  }
  await db.prepare('INSERT INTO snapshot_item(run_key,item_id,page,filename) VALUES(?,1,0,\'Backup fixture\')').bind(backup + '-full').run();
  const sizes = [500, 5000, 20_000, 50_000];
  const results = [];
  const scopes = [{ kind:'publications', origin:'primary', channelId:'90001', topicId:1 },
    { kind:'publications', origin:'backup', channelId:'90002', topicId:2 }];
  async function measure(size, layers, label, filters = {}) {
    const meter = meteredDb(db);
    let membershipChecks = 0;
    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();
    const response = await collectionRequest(new Request('https://isolated.example/read?' + new URLSearchParams(filters)), {
      enabled: true, actor: 'fixture', owner: 'fixture', membership: async () => { membershipChecks++; return true; },
      secret: Buffer.alloc(32, 17).toString('base64url'), scopes, db: meter.db,
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.ok(body.items.length <= 24 && typeof body.next === 'string');
    assert.equal(meter.totals.rowsWritten, 0);
    assert.ok(meter.totals.reported && meter.totals.measuredStatements === meter.totals.statements);
    results.push({ size, layers, label, scopes: scopes.length, membershipChecks, nodeHeapDelta: process.memoryUsage().heapUsed - heapBefore, ms: Math.round(performance.now() - started), returned: body.items.length, ...meter.totals });
    return body.next;
  }
  await db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<64)
     INSERT INTO delta_layer(delta_id,run_key,seq,range_after,range_through,completed_at,expected_pages,expected_count,
     expected_added,added,status,started_at) SELECT 'delta-'||n,?,n,0,60000,2,1,1,0,0,'published',2 FROM seq`)
    .bind(key + '-full').run();
  await db.prepare(`INSERT INTO delta_item(delta_id,run_key,layer_seq,item_id,page,filename)
     SELECT delta_id,run_key,seq,1,0,'Revised synthetic volume' FROM delta_layer`).run();
  let last = 0;
  for (const size of sizes) {
    await db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(?) UNION ALL SELECT n+1 FROM seq WHERE n<?)
      INSERT INTO snapshot_item(run_key,item_id,page,filename) SELECT ?,n,0,'Synthetic volume '||n FROM seq`)
      .bind(last + 1, size, key + '-full').run();
    await db.prepare('UPDATE import_run SET expected_count=? WHERE run_key=?').bind(size, key + '-full').run();
    await db.prepare('UPDATE scope SET published_seq=0 WHERE scope_key=?').bind(key).run();
    const next = await measure(size, 0, 'first');
    await measure(size, 0, 'continuation', { cursor: next });
    await measure(size, 0, 'sparse search', { q: 'no matching title' });
    for (const layers of [1, 8, 32, 64]) {
      await db.prepare('UPDATE scope SET published_seq=? WHERE scope_key=?').bind(layers,key).run();
      const cursor = await measure(size,layers,'layered first page');
      await measure(size,layers,'layered continuation',{cursor});
      await measure(size,layers,'layered sparse search',{q:'absent'});
    }
    last = size;
  }
  for (const count of [1, 2, 4, 8]) {
    while (scopes.length < count) {
      const topicId = scopes.length + 10;
      const scope = {kind:'publications', origin:'optional', channelId:'90009', topicId};
      const id = 'publications:optional:90009:' + topicId;
      await db.prepare("INSERT INTO scope(scope_key,kind,origin,channel_id,topic_id) VALUES(?,'publications','optional','90009',?)").bind(id, topicId).run();
      await db.prepare("INSERT INTO approved_scope(scope_key,approved_at,approved_by) VALUES(?,1,'fixture')").bind(id).run();
      scopes.push(scope);
    }
    const removed = scopes.splice(count);
    let cursor;
    for (let page = 1; page <= 4; page++) {
      cursor = await measure(50000, 64, 'successive sparse ' + page, {q:'unmatched', ...(cursor && {cursor})});
    }
    scopes.push(...removed);
  }
  for (const jobs of [4, 400, 4000]) {
    await db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<?)
      INSERT OR IGNORE INTO ingestion_job(job_id,scope_key,operation_id,evidence_run,generation,head,pages,count,state,created_at,updated_at,next_run_at)
      SELECT 'job-'||n,CASE WHEN n%3=0 THEN ? ELSE ? END,'test','old-'||n,1,'test',1,1,
        CASE WHEN n%10=0 THEN 'interrupted' ELSE 'completed' END,1,n,0 FROM seq`).bind(jobs,backup,key).run();
    const before = await db.prepare('SELECT job_id FROM ingestion_job NOT INDEXED WHERE scope_key IN (?,?) ORDER BY updated_at DESC,job_id LIMIT 4').bind(key,backup).all();
    const after = await db.prepare('SELECT job_id FROM ingestion_job INDEXED BY ingestion_job_recent WHERE scope_key=? ORDER BY updated_at DESC,job_id LIMIT 4').bind(key).all();
    const continuation = await measure(50000,64,'historical jobs ' + jobs);
    Object.assign(results.at(-1), {jobs, scanRows:before.meta.rows_read, indexedSingleScopeRows:after.meta.rows_read});
    assert.ok(after.meta.rows_read <= 6 && continuation);
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  await runtime.dispose();
}
