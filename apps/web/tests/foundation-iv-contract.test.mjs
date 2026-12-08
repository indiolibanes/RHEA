import assert from 'node:assert/strict';
import test from 'node:test';
import {eligibleField,validateAnnotation} from '../../../docs/contracts/foundation-iv-annotation.mjs';

test('annotation publication requires compatible scope, history, evidence and decision head', () => {
  const row = {schema:1,id:'a1',scope:'publications:primary:1001:2',run:'fixture',seq:3,message:4,
    candidate:'work-one',field:'absoluteEpisode',value:14,state:'confirmed',confidence:0.92,
    provenance:{method:'human-reviewed-parser',version:'1',evidence:'synthetic-page-1'},
    decision:{id:'d2',at:10,reviewer:'fixture-reviewer',previous:'d1'}};
  const view = {authorized:true,scope:row.scope,run:'fixture',seq:3,historyRun:'fixture',historySeq:3,message:4,head:'d2'};
  assert.equal(eligibleField(row,view),true);
  for (const mismatch of [{authorized:false},{scope:'other'},{run:'new'},{seq:4},{message:3},{historySeq:2},{head:'d3'}]) {
    assert.equal(eligibleField(row,{...view,...mismatch}),false);
  }
  assert.equal(eligibleField({...row,state:'rejected'},view),false);
  assert.equal(validateAnnotation({...row,state:'confirmed',decision:{...row.decision,reviewer:null}}),false);
  assert.equal(validateAnnotation({...row,confidence:1.2}),false);
  assert.equal(validateAnnotation({...row,state:'ambiguous'}),true);
});
