// Exercise migration 0007 after seeding a valid legacy decision under 0006, then 0008 (IV-B) over that state.
import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fieldHistory} from '../recognition/store.mjs';

export async function reviewUpgrade(db) {
  const dir=join(import.meta.dirname,'../migrations');
  const apply=async file=>{
    const sql=readFileSync(join(dir,file),'utf8').replace(/^\s*--.*$/gm,'');
    await db.batch(sql.split(/;(?!\s*END;)/i).filter(x=>x.trim()).map(x=>db.prepare(x)));
  };
  for (const file of readdirSync(dir).filter(x=>/^000[1-6]_.*\.sql$/.test(x)).sort()) await apply(file);
  await db.batch([
    db.prepare("INSERT INTO approved_scope(scope_key,approved_at,approved_by) VALUES('legacy',1,'fixture-owner')"),
    db.prepare(`INSERT INTO annotation(annotation_id,scope_key,run_key,seq,message_id,evidence_digest,candidate,field,value,state,
      confidence,method,method_version,provenance,created_at) VALUES('a0','legacy','old',0,1,'old','c','episode','1','confirmed',1,'legacy','1','{}',7)`),
    db.prepare(`INSERT INTO annotation_decision(decision_id,scope_key,message_id,field,annotation_id,kind,reviewer,at,evidence_digest)
      VALUES('d0','legacy',1,'episode','a0','confirm','legacy-reviewer',7,'old')`),
    db.prepare("INSERT INTO annotation_head VALUES('legacy',1,'episode','d0',1,7)"),
  ]);
  await apply('0007_review_transactions.sql');
  const legacy=await fieldHistory(db,'legacy',1,'episode',{owner:'fixture-owner',principal:'fixture',authorized:async()=>true});
  assert.equal(legacy.length,1);
  assert.equal(legacy[0].origin,'legacy');
  assert.equal(legacy[0].sequence,null);
  assert.equal(legacy[0].decision,'d0');
  assert.equal(await db.prepare('SELECT count(*) AS n FROM review_transition').first('n'),0);
  assert.equal(await db.prepare('SELECT count(*) AS n FROM review_receipt').first('n'),0);
  // 0008 is additive: every legacy row keeps its meaning and IV-A projection (mode 'persisted').
  const tables=['annotation','annotation_decision','annotation_head','annotation_rejection','review_legacy','review_transition'];
  const before=await Promise.all(tables.map(t=>db.prepare('SELECT count(*) AS n FROM '+t).first('n')));
  for (const file of readdirSync(dir).filter(x=>/^000[8-9]_.*\.sql$|^00[1-9]\d_.*\.sql$/.test(x)).sort()) await apply(file);
  assert.deepEqual(await Promise.all(tables.map(t=>db.prepare('SELECT count(*) AS n FROM '+t).first('n'))),before);
  assert.equal((await fieldHistory(db,'legacy',1,'episode',{owner:'fixture-owner',principal:'fixture',authorized:async()=>true}))[0].decision,'d0');
  assert.equal(await db.prepare("SELECT count(*) AS n FROM recognition_input WHERE mode<>'persisted'").first('n'),0);
}
