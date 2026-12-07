// Run the same service-level interleavings against two connections to a shared database.
import assert from 'node:assert/strict';
import { collectionImporter, scopeKey } from '../importer.mjs';
import { meteredDb } from '../ingestion.mjs';
import { recognizeScope } from '../recognition/recognize.mjs';
import { reviewItem } from '../recognition/review.mjs';
import { decide, fieldHistory } from '../recognition/store.mjs';
import { scopePage } from '../view.mjs';
import { materializePage } from '../recognition/project.mjs';

const owner = 'fixture-owner';
const auth = principal => ({ owner, principal, authorized: async () => true, now: () => 200 });
const same = (a,b) => assert.deepEqual(a,b);
const count = (db,table) => db.prepare('SELECT count(*) AS n FROM '+table).first('n');

function barrier(db, at = 1) {
  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  let calls = 0;
  return { reached:reached.promise, release:resume.resolve, db:{
    prepare:sql=>db.prepare(sql),
    batch:async statements=>{
      if (++calls === at) { reached.resolve(); await resume.promise; }
      return db.batch(statements);
    },
  }};
}

export async function reviewMatrix(a,b) {
  const results = [], costs = {};
  let generation = 0;
  const scopes = [71,72].map(topicId=>({kind:'publications',origin:'primary',channelId:'888',topicId}));
  const key = scopeKey(scopes[0]);
  async function measure(label,db,operation) {
    const tables=['annotation','annotation_decision','annotation_head','review_receipt','review_transition','annotation_rejection','annotation_revision'];
    const cardinality=()=>Promise.all(tables.map(table=>count(db,table)));
    const initial=await cardinality();
    const m = meteredDb(db);
    const before = await db.prepare('SELECT sum(estimated) AS n FROM budget_day').first('n');
    const result = await operation(m.db);
    const after = await db.prepare('SELECT sum(estimated) AS n FROM budget_day').first('n');
    costs[label] = {...m.totals,reservation:(after??0)-(before??0)};
    const final=await cardinality();
    costs[label].committedRowCountDelta=Object.fromEntries(tables.map((table,i)=>[table,final[i]-initial[i]]));
    if (!m.totals.reported || m.totals.measuredStatements!==m.totals.statements) {
      costs[label].rowsWritten=null;
      costs[label].rowsRead=null;
    }
    return result;
  }
  const run = (db,scope=scopes[0])=>recognizeScope({db,owner,scope,authorize:async()=>true,now:()=>200,mode:'persisted'});
  async function publish(scope,name='Fixture S01E02.mkv') {
    const g=++generation, key=scopeKey(scope);
    const observations = name ? [{origin:scope.origin,channelId:scope.channelId,topicId:scope.topicId,messageId:11,
      kind:'document',filename:name,sizeBytes:50}] : [];
    const evidence = async()=>({format:'rhea-inventory-evidence-v2',scope,watermark:{runId:'s'+g,generation:g,head:'a'.repeat(64),completedAt:100+g},
      coverage:name?'verified':'empty',count:observations.length,pages:1,page:0,next:null,occurrences:observations});
    const r=await collectionImporter({db:b,evidence,access:async()=>true,now:()=>1000+g}).importScope({scope,operationId:'op'+g});
    assert.equal(r.outcome,'published',JSON.stringify({key,r}));
  }
  for (const scope of scopes) {
    await a.prepare('INSERT INTO approved_scope(scope_key,approved_at,approved_by) VALUES(?,1,?)').bind(scopeKey(scope),owner).run();
    await publish(scope);
    const r=await measure('recognizer',a,db=>run(db,scope));
    assert.equal(r.outcome,'completed');
  }
  async function request(scope=scopes[0],field='episode') {
    const k=scopeKey(scope);
    const h=await a.prepare(`SELECT h.decision_id,d.annotation_id FROM annotation_head h JOIN annotation_decision d USING(decision_id)
      WHERE h.scope_key=? AND h.field=? AND h.message_id=11`).bind(k,field).first();
    return {scopeKey:k,messageId:11,field,action:'confirm',expected:h.decision_id,annotationId:h.annotation_id,decisionId:'dec:client'};
  }
  const first=await request(), second=await request(scopes[1]);
  const alice=auth('alice'), bob=auth('bob');
  const c=await measure('confirm',a,db=>decide(db,first,alice));
  assert.equal(c.outcome,'applied',JSON.stringify(c));
  assert.notEqual(c.decision,first.decisionId);
  same(await measure('replay',a,db=>decide(db,first,alice)),{outcome:'applied',decision:c.decision,replay:true});
  same(await measure('incompatible',a,db=>decide(db,{...first,reason:'different'},alice)),{error:'invalid_request'});
  const left=barrier(a);
  const across=decide(left.db,second,alice);
  await left.reached;
  const differentPrincipal=await decide(b,{...first,expected:c.decision},bob);
  left.release(); const differentScope=await across;
  assert.equal(differentScope.outcome,'applied');
  assert.equal(differentPrincipal.outcome,'applied');
  assert.equal(new Set([c.decision,differentPrincipal.decision,differentScope.decision]).size,3);
  same((await decide(a,first,alice)).outcome,'superseded');
  results.push('retry, content mismatch, independent namespaces, overlapping namespaces, superseded replay');
  const deny={...alice,authorized:async()=>false};
  same(await decide(a,first,deny),await decide(a,{...first,decisionId:'dec:absent'},deny));
  same(await decide(a,{...first,reviewer:'bob'},alice),{error:'invalid_request'});
  const current=await request();
  const pin=await a.prepare('SELECT published_run FROM scope WHERE scope_key=?').bind(key).first('published_run');
  const correction={scopeKey:key,messageId:11,field:'episode',expected:current.expected,action:'correct',value:9,
    run:pin,seq:0,candidate:'fixture',decisionId:'dec:correct'};
  const waiting=barrier(a);
  const loser=measure('concurrentConflict',waiting.db,db=>decide(db,{...current,decisionId:'dec:loser'},bob));
  await waiting.reached;
  const corrected=await measure('correct',b,db=>decide(db,correction,alice));
  waiting.release();
  same(await loser,{error:'conflict'});
  assert.equal(corrected.outcome,'applied');
  const history=await fieldHistory(b,key,11,'episode',alice);
  same(history.at(-1).previous,current.expected);
  assert.equal(history.filter(x=>x.previous===current.expected).length,1);
  same(await a.prepare("SELECT count(*) AS n FROM review_receipt WHERE client_key='dec:loser'").first('n'),0);
  results.push('same-head confirmation versus correction; atomic loser');
  const fault={prepare:sql=>a.prepare(sql),batch:stmts=>a.batch([...stmts,a.prepare('INSERT INTO lease_fence(ok) VALUES(0)')])};
  const next={...await request(),action:'reject',decisionId:'dec:rejection'};
  const tables=['review_receipt','annotation','annotation_decision','review_transition','annotation_rejection'];
  const snapshot=async()=>[...await Promise.all(tables.map(t=>count(b,t))),await b.prepare('SELECT sum(revision) AS n FROM annotation_revision').first('n'),
    await b.prepare('SELECT sum(estimated) AS n FROM budget_day').first('n')];
  const before=await snapshot();
  same(await decide(fault,next,bob),{error:'conflict'});
  same(await snapshot(),before);
  const stale=barrier(a,2);
  await a.prepare("UPDATE recognition_input SET alias_digest='stale' WHERE scope_key=?").bind(key).run();
  const rec=run(stale.db);
  await stale.reached;
  const reject=await measure('reject',b,db=>decide(db,next,bob));
  assert.equal(reject.outcome,'applied');
  stale.release();
  assert.equal((await rec).outcome,'changed');
  assert.equal((await request()).expected,reject.decision);
  const n=await count(b,'review_transition');
  assert.equal((await run(b)).outcome,'completed');
  assert.equal((await request()).expected,reject.decision);
  assert.equal(await count(b,'review_transition'),n);
  results.push('rollback after final statement; stale recognizer cannot undo human rejection');
  const revoke=async db=>db.prepare('UPDATE approved_scope SET revoked_at=8 WHERE scope_key=?').bind(key).run();
  const restore=()=>b.prepare('UPDATE approved_scope SET revoked_at=NULL WHERE scope_key=?').bind(key).run();
  const during=barrier(a);
  const raced=decide(during.db,{...await request(),decisionId:'dec:revoked'},alice);
  await during.reached;
  await measure('revocation',b,revoke);
  same(await decide(b,first,alice),{error:'denied'});
  await restore();
  during.release(); same(await raced,{error:'denied'});
  same(await decide(b,first,alice),{error:'denied'});
  let checks=0;
  same(await decide(b,{...first,decisionId:'dec:stale-conflict'},{...alice,authorized:async()=>{
    if (++checks===2) await revoke(a);
    return true;
  }}),{error:'denied'});
  await restore();
  results.push('revocation and reapproval across CAS, replay and closing conflict read');
  const latest=await request();
  const evidenceGate=barrier(a);
  const old=decide(evidenceGate.db,{...latest,decisionId:'dec:old'},alice);
  await evidenceGate.reached;
  await measure('observationUpdate',b,db=>db.prepare('UPDATE occurrence SET last_seen_at=last_seen_at+1 WHERE scope_key=?').bind(key).run());
  evidenceGate.release(); same(await old,{error:'conflict'});
  for (const [label,name] of [['preserved','Fixture S01E02.mkv'],['renamed','Fixture S02E08.mkv'],['removed',null]]) {
    await a.prepare("UPDATE recognition_input SET alias_digest='stale' WHERE scope_key=?").bind(key).run();
    const gate=barrier(a,2), task=run(gate.db);
    await gate.reached; await publish(scopes[0],name); gate.release();
    assert.equal((await task).outcome,'changed');
    const {items}=await scopePage(b,scopes[0]);
    const visible=await materializePage(b,{scope:scopes[0],items,authorized:true,sources:new Set([key])});
    if (label==='removed') assert.equal(items.length,0);
    if (label==='renamed') assert.equal(visible.size,0);
    await run(b);
  }
  await publish(scopes[0]); await run(b);
  assert.equal((await request()).expected,reject.decision);
  results.push('observation fence; FULL preserved, renamed, removed and reappeared');
  // An old reviewer reads generation N with the prior head before recognition updates it.
  const scopeB=scopes[1], keyB=scopeKey(scopeB);
  await publish(scopeB,'Fixture S04E03.mkv');
  const pinB=await b.prepare('SELECT published_run FROM scope WHERE scope_key=?').bind(keyB).first('published_run');
  const oldSeason=await b.prepare("SELECT decision_id FROM annotation_head WHERE scope_key=? AND field='season'").bind(keyB).first('decision_id');
  const inverse=barrier(a);
  const oldReviewer=decide(inverse.db,{field:'season',scopeKey:keyB,messageId:11,expected:oldSeason,action:'correct',
    candidate:'fixture',value:4,run:pinB,seq:0,decisionId:'dec:inverse'},bob);
  await inverse.reached;
  assert.equal((await run(b,scopeB)).outcome,'completed');
  inverse.release(); same(await oldReviewer,{error:'conflict'});
  results.push('recognizer commits before stale reviewer');
  const state=await b.prepare('SELECT published_run FROM scope WHERE scope_key=?').bind(key).first('published_run');
  const [,runId,generationText,head]=state.split('|');
  let prev=null;
  for (const [scenario,filename] of [['preserved','Fixture S01E02.mkv'],['altered','Fixture S08E08.mkv'],['revoked','Fixture S09E09.mkv']]) {
    await a.prepare("UPDATE recognition_input SET alias_digest='stale' WHERE scope_key=?").bind(key).run();
    const gate=barrier(a,2), pending=run(gate.db);
    await gate.reached;
    const deltaId=crypto.randomUUID();
    const delta={format:'rhea-inventory-delta-v1',kind:'delta',scope:scopes[0],base:{runId,generation:Number(generationText),head},
      deltaId,prev,range:{after:11,through:11},count:1,added:0,pages:1,page:0,next:null,completedAt:300,
      occurrences:[{origin:'primary',channelId:'888',topicId:71,messageId:11,kind:'document',sizeBytes:50,filename}]};
    const importer=collectionImporter({db:b,evidence:async()=>null,deltaEvidence:async()=>delta,access:async()=>true});
    assert.equal((await importer.applyDelta({operationId:'delta',deltaId,scope:scopes[0]})).outcome,'published');
    if (scenario==='revoked') await revoke(b);
    gate.release();
    assert.ok(['changed','denied'].includes((await pending).outcome));
    if (scenario==='revoked') { same(await decide(b,first,alice),{error:'denied'}); await restore(); }
    const {items}=await scopePage(b,scopes[0]);
    assert.equal(items[0].filename,filename);
    const visible=await materializePage(b,{scope:scopes[0],items,authorized:true,sources:new Set([key])});
    if (scenario!=='preserved') assert.equal(visible.size,0);
    await run(b);
    prev=deltaId;
  }
  results.push('DELTA preserved, altered and concurrent revocation');
  // The mutation may commit despite a lost / denied response. Recovery must not reapply it.
  let authorizations=0;
  const lost={...await request(scopeB,'season'),decisionId:'dec:lost-response'};
  const withheld=await decide(a,lost,{...alice,authorized:async()=>++authorizations<3});
  same(withheld,{error:'denied'});
  const recovered=await decide(b,lost,alice);
  assert.equal(recovered.replay,true);
  const limited={...await request(scopeB,'season'),decisionId:'dec:no-budget'};
  const beforeQuota=await snapshot();
  same(await decide(a,limited,{...alice,budget:{dailyRows:1,reserve:0}}),{error:'waiting_quota'});
  same(await snapshot(),beforeQuota);
  const identical={...await request(scopeB,'season'),decisionId:'dec:single-write'};
  const overlapping=barrier(a);
  const follower=decide(overlapping.db,identical,bob);
  await overlapping.reached;
  const winner=await decide(b,identical,bob);
  overlapping.release();
  same(await follower,{outcome:'applied',decision:winner.decision,replay:true});
  const afterFailure={...await request(scopeB,'season'),decisionId:'dec:fail-then-deny'};
  const afterCas={prepare:sql=>a.prepare(sql),batch:async stmts=>{
    try { return await a.batch([...stmts,a.prepare('INSERT INTO lease_fence(ok) VALUES(0)')]); }
    finally { await b.prepare('UPDATE approved_scope SET revoked_at=5 WHERE scope_key=?').bind(keyB).run(); }
  }};
  same(await decide(afterCas,afterFailure,alice),{error:'denied'});
  same(await decide(b,identical,bob),await decide(b,{...identical,decisionId:'dec:never-seen'},bob));
  same(await fieldHistory(b,keyB,11,'season',bob),{error:'denied'});
  results.push('concurrent identical delivery; D1-only revocation after failed CAS; hidden key parity');
  results.push('committed response withheld and recovered; budget exhaustion rolls back');
  const computedScope = {...scopes[0], topicId: 73};
  const computedKey = scopeKey(computedScope);
  await b.prepare('INSERT INTO approved_scope(scope_key,approved_at,approved_by) VALUES(?,1,?)').bind(computedKey,owner).run();
  await publish(computedScope);
  const authorized = Object.assign(async () => true, { sources: async () => new Set([computedKey]) });
  const recognition = await recognizeScope({db:b,owner,scope:computedScope,authorize:authorized,mode:'computed',now:()=>200});
  assert.equal(recognition.outcome,'completed');
  const reviewer = {...alice,sources:new Set([computedKey])};
  const lazyHead = (await reviewItem(b,computedKey,11,reviewer)).fields.episode.head;
  assert.equal(lazyHead.computed,true);
  const common = {scopeKey:computedKey,messageId:11,field:'episode',expected:lazyHead.decision};
  const confirm = {...common,action:'confirm',annotationId:lazyHead.annotation,decisionId:'dec:lazy-confirm'};
  const runKey = await b.prepare('SELECT published_run FROM scope WHERE scope_key=?').bind(computedKey).first('published_run');
  const suspended = barrier(a);
  const correcting = decide(suspended.db,{...common,action:'correct',value:4,candidate:'fixture',run:runKey,
    seq:0,decisionId:'dec:lazy-correct'},{...reviewer,principal:'bob'});
  await suspended.reached;
  let applied;
  try { applied = await decide(b,confirm,reviewer); } finally { suspended.release(); }
  same(await correcting,{error:'conflict'});
  assert.equal(applied.outcome,'applied');
  same(await decide(a,confirm,reviewer),{outcome:'applied',decision:applied.decision,replay:true});
  same((await fieldHistory(b,computedKey,11,'episode',reviewer)).map(entry=>entry.kind),['recognizer','confirm']);
  assert.equal(await b.prepare("SELECT count(*) AS n FROM review_receipt WHERE client_key='dec:lazy-correct'").first('n'),0);
  results.push('computed head: concurrent correction suspended before batch; confirmation commits; losing materialization rolls back; lost response replays');
  same((await b.prepare('PRAGMA foreign_key_check').all()).results,[]);
  let integrityCheck='PASS';
  try { assert.equal(await b.prepare('PRAGMA integrity_check').first('integrity_check'),'ok'); }
  catch (error) {
    if (!/SQLITE_AUTH/.test(String(error))) throw error;
    integrityCheck='BLOCKED: workerd denies PRAGMA integrity_check';
  }
  costs.concurrentConflict.committedRowCountDelta=null;
  costs.concurrentConflict.reservation=null; // Global ledger delta includes the concurrent winner.
  results.push({foreignKeys:'PASS',integrityCheck});
  return {results,costs};
}
