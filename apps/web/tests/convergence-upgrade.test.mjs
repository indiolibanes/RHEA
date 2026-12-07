// Upgrade an occupied three-migration schema and compare every pre-existing column.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

test('migration 0004 preserves physical, logical and operational state', () => {
  const db = new DatabaseSync(':memory:');
  const migrate = file => db.exec(readFileSync(new URL('../convergence/migrations/' + file, import.meta.url),'utf8'));
  for (const file of ['0001_collection_index.sql','0002_logical_identity.sql','0003_ingestion.sql']) migrate(file);
  db.exec(`
    INSERT INTO scope(scope_key,kind,origin,channel_id,topic_id) VALUES ('publications:primary:41:7','publications','primary','41',7);
    INSERT INTO import_run(run_key,scope_key,evidence_run,generation,head,completed_at,coverage,expected_pages,expected_count,status,started_at)
      VALUES ('r','publications:primary:41:7','f',1,'h',1,'verified',1,1,'published',1),
             ('s','publications:primary:41:7','g',2,'i',2,'verified',1,1,'staging',2);
    UPDATE scope SET published_run='r',history_run='r';
    INSERT INTO snapshot_item(run_key,item_id,page,kind) VALUES ('r',77,0,'document');
    INSERT INTO staged_page VALUES ('r',0,1,'digest');
    INSERT INTO occurrence(origin,channel_id,topic_id,message_id,scope_key,first_run,first_seen_at,last_run,last_seen_at)
      VALUES ('primary','41',7,77,'publications:primary:41:7','r',1,'r',1);
    INSERT INTO item_history VALUES ('publications:primary:41:7',77,'r','appeared',1,NULL);
    INSERT INTO work(work_id,title,created_at) VALUES (1,'Synthetic',1);
    INSERT INTO edition(edition_id,work_id,kind,label) VALUES (1,1,'season','S1');
    INSERT INTO release(release_id,edition_id,label) VALUES (1,1,'Synthetic');
    INSERT INTO occurrence_link VALUES ('primary','41',7,77,1,'confirmed','owner',1,NULL,1);
    INSERT INTO topic_identity VALUES ('primary','41',7,1,'confirmed','owner',1);
    INSERT INTO identity_history VALUES (1,'w','confirmed','kept','owner',1);
    INSERT INTO approved_scope(scope_key,approved_at,approved_by,revoked_at) VALUES ('publications:primary:41:7',1,'owner',2);
    INSERT INTO pilot_permit VALUES ('p','publications:primary:41:7','owner','op','r',3,2,'tick_finished');
    INSERT INTO budget_day(day,limit_rows,estimated,reported,updated_at) VALUES ('2026-12-06',5000,123,101,3);
    INSERT INTO ingestion_job(job_id,scope_key,operation_id,evidence_run,generation,head,pages,count,state,version,created_at,updated_at,next_run_at)
      VALUES ('j','publications:primary:41:7','op','g',2,'i',1,1,'interrupted',11,2,3,4);
  `);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const snapshots = tables.map(({name}) => {
    const columns = db.prepare('PRAGMA table_info('+name+')').all().map(x=>x.name);
    const query = 'SELECT '+columns.join(',')+' FROM '+name+' ORDER BY '+columns.join(',');
    return [query,db.prepare(query).all()];
  });
  assert.throws(()=>db.prepare('SELECT published_seq FROM scope'),/no such column/);
  migrate('0004_incremental.sql');
  for (const [query,rows] of snapshots) assert.deepEqual(db.prepare(query).all(),rows,query);
  assert.deepEqual({...db.prepare('SELECT published_seq,history_seq,synced_at,delta_gap FROM scope').get()},
    {published_seq:0,history_seq:0,synced_at:null,delta_gap:0});
  assert.deepEqual({...db.prepare('SELECT kind,delta_id FROM ingestion_job').get()},{kind:'full',delta_id:''});
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  db.close();
});
