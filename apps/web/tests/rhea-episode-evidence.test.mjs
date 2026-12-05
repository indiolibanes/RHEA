import test from 'node:test';
import assert from 'node:assert/strict';
import {compareEpisodes, evidenceLines} from '../src/rhea/library/episode-evidence.mjs';
import {fetchAiringSchedule} from '../src/rhea/library/airing-schedule.mjs';
const DAY=86400000, now=Date.UTC(2026,11,5);
const candidate={id:123,provider:'mal',format:'TV',status:'currently_airing',match:'exact',episodes:12};
const schedule={provider:'anilist',id:432,malId:123,format:'TV',status:'RELEASING',checkedAt:now,entries:[1,2,3,4,5,6].map((episode,i)=>({episode,airedAt:now-(100-i*14)*DAY}))};
const files=(...ns)=>ns.map(episode=>({episode,id:100+episode}));
const run=(opts={})=>compareEpisodes({candidate,schedule,now,complete:true,posts:files(1,2),...opts});
test('tail absent even if observed numbering is contiguous; planned total is not used',()=>{
  const r=run();assert.deepEqual(r.overall.absent,[3,4,5,6]);assert.equal(r.expected,6);assert.equal(r.overall.possibleAbandonment,true);
});
test('another fansub does not conceal delay',()=>{
  const r=run({posts:files(1,2,3,4,5,6),releases:[{name:'A',posts:files(1,2)},{name:'B',posts:files(1,2,3,4,5,6)}]});
  assert.deepEqual(r.overall.absent,[]);assert.deepEqual(r.releases[0].overdue,[3,4,5,6]);assert.deepEqual(r.releases[1].absent,[]);
});
test('do not invent broadcast from future, gap in schedule, or invalid ID',()=>{
  const s={...schedule,entries:[{episode:1,airedAt:now-DAY},{episode:3,airedAt:now-DAY},{episode:4,airedAt:now+DAY}]};
  assert.deepEqual(run({schedule:s,posts:files(1)}).overall.absent,[3]);assert.equal(run({schedule:{...s,malId:124}}).expected,0);
});
test('recent missing episode is not overdue',()=>{
  const r=run({schedule:{...schedule,entries:[{episode:3,airedAt:now-2*DAY}]}});assert.deepEqual(r.overall.recent,[3]);assert.deepEqual(r.overall.overdue,[]);
});
test('stale or ambiguous catalogue data does not create missing expectations',()=>{
  assert.equal(run({schedule:{...schedule,checkedAt:now-2*DAY}}).expected,0);
  assert.equal(run({candidate:{...candidate,match:'sequence'}}).expected,0);
});
test('absolute numbering must be explicit and never renumbers stored posts',()=>{
  const posts=files(25,26);assert.equal(run({season:2,posts}).expected,0);
  const r=run({season:2,posts,numbering:{mode:'absolute',offset:24}});assert.deepEqual(r.overall.absent,[27,28,29,30]);assert.equal(posts[0].episode,25);
  assert.equal(run({season:2,posts,numbering:{mode:'season'}}).expected,0);
});
test('fractional special does not satisfy regular episode; unnumbered bundle makes result uncertain',()=>{
  const r=run({posts:[...files(1,2,3.5),{filename:'batch.zip'}]});assert.deepEqual(r.overall.absent,[3,4,5,6]);assert.equal(r.overall.uncertain,true);assert.equal(r.overall.possibleAbandonment,false);
});
test('incomplete history cannot justify abandonment',()=>assert.equal(run({complete:false}).overall.possibleAbandonment,false));
test('copy failure and absence in origin are separate',()=>{
  const r=run({copyMissingIds:[102,199]});assert.deepEqual(r.overall.copyMissing,[{episode:2,id:102}]);assert.deepEqual(r.overall.absent,[3,4,5,6]);
  assert.match(evidenceLines(r,{origin:true}).join('\n'),/Publicações de origem ausentes no destino/);
});
test('finished MAL total without dates cannot establish drop or duration',()=>{
  const r=run({candidate:{...candidate,status:'finished_airing'},schedule:undefined});assert.equal(r.expected,12);assert.equal(r.overall.possibleAbandonment,false);assert.deepEqual(r.overall.undated,[3,4,5,6,7,8,9,10,11,12]);
});
test('unknown release avoids asserting possible drop',()=>{
  const r=run({releases:[{name:'A',posts:files(1,2),uncertain:true}]});assert.equal(r.releases[0].possibleAbandonment,false);
});
test('schedule uses exact MAL id and rejects future timestamps',async()=>{
  const mock=async(url,init)=>{assert.equal(url,'https://graphql.anilist.co');assert.equal(init.redirect,'manual');assert.deepEqual(JSON.parse(init.body).variables,{malId:123,page:1});return Response.json({data:{Media:{id:432,idMal:123,isAdult:false,format:'TV',status:'RELEASING',airingSchedule:{pageInfo:{hasNextPage:false},nodes:[{episode:1,airingAt:(now-DAY)/1000},{episode:2,airingAt:(now+DAY)/1000}]}}}});};
  const r=await fetchAiringSchedule({provider:'mal',id:123},{fetcher:mock,now});assert.deepEqual(r.entries,[{episode:1,airedAt:now-DAY}]);
  await assert.rejects(fetchAiringSchedule({provider:'mal',id:124},{fetcher:async()=>Response.json({data:{Media:{id:432,idMal:123,isAdult:false,format:'TV',status:'RELEASING'}}}),now}),/unverified/);
});

test('partial archive prevents abandonment classification',()=>{
  const r=run({posts:[{episode:1,part:1,filename:'episode.7z.001'}]});assert.equal(r.overall.uncertain,true);assert.equal(r.overall.possibleAbandonment,false);
});
test('truncated schedule cannot silently imply full transmission history',()=>{
  const r=run({schedule:{...schedule,truncated:true}});assert.match(evidenceLines(r).join('\n'),/Calendário parcial/);
});
