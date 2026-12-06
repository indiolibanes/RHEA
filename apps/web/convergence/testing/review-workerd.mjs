// Two named Worker bindings address the same local workerd D1. The harness controls service read/write barriers.
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {reviewUpgrade} from './review-upgrade.mjs';
import {reviewMatrix} from './review-matrix.mjs';
const require=createRequire(join(process.env.MINIFLARE_DIR ?? process.cwd(),'package.json'));
const {Miniflare}=require('miniflare');
const mf=new Miniflare({workers:['left','right'].map(name=>({name,modules:true,compatibilityDate:'2025-06-01',
  script:'export default { fetch() { return new Response(null,{status:404}); } }',d1Databases:{INDEX:'synthetic-shared'}}))});
try {
  const a=await mf.getD1Database('INDEX','left'), b=await mf.getD1Database('INDEX','right');
  await reviewUpgrade(a);
  console.log(JSON.stringify(await reviewMatrix(a,b),null,2));
} finally { await mf.dispose(); }
