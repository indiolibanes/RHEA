import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { onRequest } from '../functions/api/rhea/[action].js';

const api = readFileSync(new URL('../functions/api/rhea/[action].js', import.meta.url), 'utf8');
const call = (action, method = 'GET', env = {}, query = '') => onRequest({
  request: new Request('https://rhea.test/api/rhea/' + action + query, { method }), env,
  data: { cloudflareAccess: { JWT: { payload: { sub: 'owner-sub' } } } }, params: { action },
});

test('new Drive actions accept only their own HTTP method', async () => {
  for (const action of ['mobile-drive-trash', 'mobile-drive-folder', 'mobile-drive-copy', 'mobile-drive-star']) {
    assert.equal((await call(action, 'GET')).status, 405, action + ' must reject GET');
    assert.equal((await call(action, 'POST')).status, 503, action + ' needs the full-drive setup');
  }
  for (const action of ['mobile-drive-info', 'mobile-drive-image', 'mobile-drive-characters', 'mobile-drive-reference', 'mobile-drive-pixiv']) {
    assert.equal((await call(action, 'POST')).status, 405, action + ' must reject POST');
    assert.equal((await call(action, 'GET')).status, 503, action + ' needs the full-drive setup');
  }
});

test('without the Access identity nothing is served', async () => {
  const response = await onRequest({ request: new Request('https://rhea.test/api/rhea/mobile-drive-info'), env: {}, data: {}, params: { action: 'mobile-drive-info' } });
  assert.equal(response.status, 401);
});

test('the setup message tells the owner what is missing instead of failing silently', async () => {
  const response = await call('mobile-drive', 'GET', {}, '?list=1');
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.configured, false);
  assert.match(body.error, /acesso completo ao Drive/);
});

test('the OAuth return goes to the dedicated page only when asked, and failures return there too', () => {
  assert.match(api, /from === 'gdrive' \? 'gdrive' : from === 'web'/);
  assert.match(api, /gdrive: '\/rhea\/gdrive'/);
  assert.equal(api.match(/redirect\('\/rhea\/arquivos/g), null, 'return targets come from webTarget only');
  assert.match(api, /webTarget\(proof\.web, reason\)/);
  assert.match(api, /webTarget\(proof\.web, 'connected'\)/);
});

test('every write action compares the account the page was showing', () => {
  const block = api.slice(api.indexOf("const writes = { 'mobile-drive-trash'"), api.indexOf("if (action === 'mobile-drive-info')"));
  assert.match(block, /input\?\.account !== session\.account/);
  for (const name of ['trash', 'createFolder', 'copy', 'star']) assert.ok(block.includes("'" + name + "'"), name);
});
