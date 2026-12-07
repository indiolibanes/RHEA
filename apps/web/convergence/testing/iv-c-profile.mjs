// Synthetic Node-only measurements. Use a fresh process with --expose-gc.
import assert from 'node:assert/strict';
import { localD1 } from './local-d1.mjs';
import { searchTitles } from '../recognition/search.mjs';
import { meteredDb } from '../ingestion.mjs';
import { benchCatalog, benchName } from '../recognition/bench.mjs';
import { buildAliasIndex } from '../recognition/aliases.mjs';
import { clearIndexCache, interpretOccurrence } from '../recognition/computed.mjs';
import { join } from 'node:path';
const scope = {kind:'publications',origin:'primary',channelId:'83',topicId:1};
const key = 'publications:primary:83:1';
async function measure(label, fn) {
  global.gc?.();
  const heap = process.memoryUsage().heapUsed;
  const cpu = process.cpuUsage();
  const start = performance.now();
  const result = await fn();
  const cost = process.cpuUsage(cpu);
  const wallMs = performance.now()-start;
  global.gc?.();
  console.log(JSON.stringify({label,wallMs,cpuMs:(cost.user+cost.system)/1000,retainedHeapDelta:process.memoryUsage().heapUsed-heap,rss:process.memoryUsage().rss}));
  return result;
}
const catalog = await measure('fixture-6000',()=>benchCatalog(scope,6000));
const index = await measure('alias-index-6000',()=>buildAliasIndex(catalog,{authorized:new Set([key])}));
async function page(offset) {
  for(let messageId=offset;messageId<offset+100;messageId++) await interpretOccurrence({
    scopeKey:key,run:'fixture',seq:0,index,occurrence:{origin:'primary',channelId:'83',topicId:1,messageId,
      kind:'document',filename:benchName(messageId,catalog)}});
}
await measure('first-100',()=>page(1));
await measure('warm-100',()=>page(1));
await measure('another-1000',async()=>{for(let n=101;n<1101;n+=100) await page(n);});
await measure('clear-results',()=>clearIndexCache());
const local=localD1({migrations:join(import.meta.dirname,'../migrations'),queriesPerInvocation:1e8});
const keys=[];
for(let i=1;i<=200;i++) {
  const id='publications:primary:83:'+i;
  keys.push(id);
  local.sqlite.prepare('INSERT INTO approved_scope(scope_key,approved_at,approved_by) VALUES(?,1,?)').run(id,'owner');
  local.sqlite.prepare("INSERT INTO scope(scope_key,kind,origin,channel_id,topic_id) VALUES(?,'publications','primary','83',?)").run(id,i);
  local.sqlite.prepare("INSERT INTO import_run(run_key,scope_key,evidence_run,generation,head,status,started_at,completed_at,coverage,expected_pages,expected_count) VALUES(?,?,?,1,?,'published',1,1,'empty',1,0)").run(id,id,'run','a'.repeat(64));
  local.sqlite.prepare('UPDATE scope SET published_run=?,history_run=? WHERE scope_key=?').run(id,id,id);
}
for(const n of [1,8,50,100,200,201]){
  const meter=meteredDb(local.db);
  let accessChecks=0;
  const response=await searchTitles(meter.db,{scopes:[...keys,'excess'].slice(0,n),query:'sample'},{owner:'owner',principal:'reviewer',authorized:async()=>{accessChecks++;return true;}});
  assert.equal(response.state,n===201?'invalid_request':'ok');
  if(n<=200)assert.equal(response.scopesRead,n);
  console.log(JSON.stringify({scopes:n,accessChecks,state:response.state,sqlStatements:meter.totals.statements,bindingCalls:meter.totals.queries}));
}
local.close();
