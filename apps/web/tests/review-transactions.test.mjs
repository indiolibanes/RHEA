import {test} from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {localD1} from '../convergence/testing/local-d1.mjs';
import {reviewUpgrade} from '../convergence/testing/review-upgrade.mjs';
import {reviewMatrix} from '../convergence/testing/review-matrix.mjs';

test('transactional review matrix across independent SQLite connections',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'rhea-review-'));
  const options={path:join(dir,'index.sqlite'),queriesPerInvocation:1e6};
  const a=localD1(options);
  const b=localD1(options);
  try { await reviewUpgrade(a.db); console.log(JSON.stringify(await reviewMatrix(a.db,b.db))); }
  finally { a.close(); b.close(); await rm(dir,{recursive:true,force:true}); }
});
