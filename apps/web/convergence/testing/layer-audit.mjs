// Synthetic local workerd only. Seed adversarial layers directly to isolate the read path cost.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { collectionImporter } from '../importer.mjs';
import { scopePage } from '../view.mjs';
import { meteredDb } from '../ingestion.mjs';
const { Miniflare } = createRequire(resolve(process.env.MINIFLARE_DIR, 'package.json'))('miniflare');
const mf = new Miniflare({ modules: true, script:'export default {}', d1Databases:['DB'], compatibilityDate:'2026-08-01' });
try {
  const db = await mf.getD1Database('DB');
  const folder = join(import.meta.dirname, '../migrations');
  for (const file of readdirSync(folder).sort()) {
    for (const sql of readFileSync(join(folder,file),'utf8').replace(/^\s*--.*$/gm,'').split(/;(?!\s*END;)/i).filter(s=>s.trim())) await db.prepare(sql).run();
  }
  const scope = {kind:'publications',origin:'primary',channelId:'41',topicId:7};
  const key = 'publications:primary:41:7';
  await db.prepare("INSERT INTO scope(scope_key,kind,origin,channel_id,topic_id) VALUES (?,'publications','primary','41',7)").bind(key).run();
  await db.prepare("INSERT INTO import_run(run_key,scope_key,evidence_run,generation,head,completed_at,coverage,expected_pages,expected_count,status,started_at) VALUES ('r',?,'f',1,'h',1,'verified',5,300,'published',1)").bind(key).run();
  await db.prepare("UPDATE scope SET published_run='r'").run();
  await db.prepare("WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<300) INSERT INTO snapshot_item(run_key,item_id,page,kind,filename,size_bytes) SELECT 'r',i,0,'document','base',i FROM ids").run();
  const distinct=process.argv.includes('--distinct');
  const width=process.argv.includes('--small') ? 1 : 300;
  const oracle=new Map(Array.from({length:300},(_,i)=>[i+1,'base']));
  const sample = new Set([1,8,16,32,63,64]);
  for (let seq=1;seq<=64;seq++) {
    const id = 'layer-'+seq;
    const label = id + '.' + 'metadata'.repeat(64);
    const offset = distinct ? 300+(seq-1)*width : 0;
    for(let n=1;n<=width;n++) oracle.set(offset+n,label);
    await db.batch([
      db.prepare("INSERT INTO delta_layer(delta_id,run_key,seq,range_after,range_through,completed_at,expected_pages,expected_count,expected_added,added,status,started_at) VALUES (?,'r',?,?,?,1,?,?,?,?, 'published',1)").bind(id,seq,distinct?offset:300,distinct?offset+width:300,Math.ceil(width/60),width,distinct?width:0,distinct?width:0),
      db.prepare("WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<?) INSERT INTO delta_item(delta_id,run_key,layer_seq,item_id,page,kind,filename,size_bytes) SELECT ?,'r',?,i+?,0,'document',?,i+? FROM ids").bind(width,id,seq,offset,label,offset),
      db.prepare("UPDATE scope SET published_seq=?").bind(seq)
    ]);
    if(seq===64 && distinct) {
      const meter=meteredDb(db);
      const old=await scopePage(meter.db,scope,{after:300+width,run:'r#1'});
      assert.equal(old.items.length,0);
      assert.ok(meter.totals.rowsRead < 500, 'Old pins must skip later additions beyond their frontier');
      console.log(JSON.stringify({oldPinEmptyReads:meter.totals.rowsRead}));
    }
    if (!sample.has(seq)) continue;
    const reads=[];
    const total=oracle.size;
    const lastPage=Math.floor((total-1)/100)*100;
    for (const after of [0,Math.floor(total/200)*100,lastPage,total-1,total]) {
      const meter=meteredDb(db);
      const page=await scopePage(meter.db,scope,{after});
      assert.deepEqual(page.items.map(x=>[x.messageId,x.filename,x.sizeBytes]),Array.from({length:Math.min(100,total-after)},(_,i)=>[after+i+1,oracle.get(after+i+1),after+i+1]));
      reads.push(meter.totals.rowsRead);
    }
    assert.ok(reads[0]<6000, 'bounded first-page reads');
    const meter=meteredDb(db);
    let cursor=0, shown=0;
    do {
      const page=await scopePage(meter.db,scope,{after:cursor,run:'r#'+seq});
      for(const row of page.items) {
        assert.equal(row.messageId,++shown);
        assert.equal(row.filename,oracle.get(shown));
        assert.equal(row.sizeBytes,shown);
      }
      cursor=page.next;
    } while(cursor!==null);
    assert.equal(shown,total);
    console.log(JSON.stringify({seq,distinct,width,reads,allReads:meter.totals.rowsRead}));
  }
  // Drive the real importer one transaction at a time on a separate scope.
  const incrementalScope = {...scope, topicId:8};
  const watermark = {runId:crypto.randomUUID(),generation:1,head:'a'.repeat(64),completedAt:1};
  const occurrences = Array.from({length:201}, (_,i)=>({origin:'primary',channelId:'41',topicId:8,
    messageId:i+1,kind:'document',filename:'base'+i,sizeBytes:i}));
  const evidence = async (_op,{page=0}={})=>({format:'rhea-inventory-evidence-v2', scope:incrementalScope,watermark,
    coverage:'verified',count:201,pages:4,page,next:page<3?page+1:null,occurrences:occurrences.slice(page*60,page*60+60)});
  const deltaId=crypto.randomUUID();
  const changes=[{...occurrences[150],filename:'revised'},{...occurrences[0],messageId:202}];
  const deltaEvidence=async (_op,_id,{page=0})=>({format:'rhea-inventory-delta-v1',kind:'delta',base:watermark,scope:incrementalScope,
    deltaId,prev:null,range:{after:201,through:202},count:2,pages:2,added:1,page,next:page===0?1:null,completedAt:2,occurrences:[changes[page]]});
  const options={db,evidence,deltaEvidence,access:async()=>true};
  const input={scope:incrementalScope,operationId:'op',deltaId};
  assert.equal((await collectionImporter(options).importScope(input)).outcome,'published');
  const pin=(await scopePage(db,incrementalScope)).run;
  const writer=collectionImporter({...options,separatePhases:true});
  for (let page=0;page<2;page++) {
    assert.equal((await writer.applyDelta(input)).outcome,'in_progress');
    const old=await scopePage(db,incrementalScope,{after:150});
    assert.equal(old.count,201);
    assert.equal(old.items[0].filename,'base150');
  }
  assert.equal((await writer.applyDelta(input)).outcome,'published');
  assert.equal((await scopePage(db,incrementalScope,{after:150,run:pin})).items[0].filename,'base150');
  assert.equal((await scopePage(db,incrementalScope,{after:150})).items[0].filename,'revised');
  console.log(JSON.stringify({workerdAtomicPublication:'pass'}));
} finally {await mf.dispose();}
