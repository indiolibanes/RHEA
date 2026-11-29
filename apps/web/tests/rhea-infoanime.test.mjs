import assert from 'node:assert/strict';
import { test } from 'node:test';
import { infoAnime, parseWork, parseWorkList } from '../functions/api/rhea/infoanime.js';
import { crossCheck, fansubListed, fansubOf } from '../src/rhea/library/infoanime-check.mjs';

// Synthetic HTML shaped like InfoAnime's pages (work links "dados?obra=ID", fansub links "fansub?fansub=Name",
// one MyAnimeList link per work). No page of the real site is stored here.
const listPage = `<ul><li><a href="https://infoanime.com.br/dados?obra=501">Kaguya-sama wa Kokurasetai?: Tensai-tachi no Renai Zunousen</a></li>
<li><a href="dados?obra=502">Koori Zokusei Danshi to Cool na Douryou Joshi</a></li>
<li><a href="/dados?obra=503">Kusuriya no Hitorigoto</a></li><li><a href="dados?obra=504">Kusuriya no Hitorigoto 2</a></li></ul>`;
const workPage = (title, mal, fansubs) => `<html><head><title>${title} - Info Anime</title></head><body>
<p>Outros Títulos: Alt One, Alt Two</p><p>Formato: TV</p>
<a href="https://myanimelist.net/anime/${mal}/x">MyAnimeList</a>
<table>${fansubs.map(name => `<tr><td><a href="https://infoanime.com.br/fansub?fansub=${encodeURIComponent(name).replace(/%20/g, '+')}">${name.replace('&', '&amp;')}</a></td></tr>`).join('')}</table></body></html>`;
const pages = {
  '/listageral?t=a': listPage,
  '/listafansubs': '<a href="fansub?fansub=Otto+Fansub">Otto Fansub</a><a href="fansub?fansub=Boteco">Boteco</a>',
  '/dados?obra=501': workPage('Kaguya-sama wa Kokurasetai?: Tensai-tachi no Renai Zunousen', 40591, ['Boteco', 'Fênix Fansub']),
  '/dados?obra=502': workPage('Koori Zokusei Danshi to Cool na Douryou Joshi', 52405, ['Otto Fansub']),
  '/dados?obra=503': workPage('Kusuriya no Hitorigoto', 54492, ['WF']),
  '/dados?obra=504': workPage('Kusuriya no Hitorigoto 2', 58514, ['WF']),
};
const site = async (url, init) => {
  assert.equal(init.redirect, 'manual');
  const path = url.replace('https://infoanime.com.br', '');
  return pages[path] ? new Response(pages[path], { headers: { 'Content-Type': 'text/html; charset=utf-8' } }) : new Response('', { status: 404 });
};
const data = { cloudflareAccess: { JWT: { payload: { sub: 'operator' } } } };
const call = (query, headers = { 'Sec-Fetch-Site': 'same-origin' }) =>
  infoAnime({ request: new Request('https://private.example/api/rhea/infoanime?' + query, { headers }), data }, site, null);

test('parses work lists, work pages and fansub links', () => {
  assert.deepEqual(parseWorkList(listPage).map(work => work.id), [501, 502, 503, 504]);
  const work = parseWork(pages['/dados?obra=501'], 501);
  assert.equal(work.title, 'Kaguya-sama wa Kokurasetai?: Tensai-tachi no Renai Zunousen');
  assert.equal(work.malId, 40591);
  assert.deepEqual(work.fansubs, ['Boteco', 'Fênix Fansub']);
  assert.deepEqual(work.titles, ['Alt One', 'Alt Two']);
});

test('the endpoint reads only fixed InfoAnime pages, same-origin, for an Access session', async () => {
  const search = await (await call('op=search&title=' + encodeURIComponent('Kusuriya no Hitorigoto'))).json();
  assert.deepEqual(search.works.map(work => work.id), [503], 'an exact title wins over longer titles');
  assert.deepEqual((await (await call('op=search&title=Kusuriya')).json()).works.map(work => work.id), [503, 504]);
  assert.equal((await (await call('op=work&id=502')).json()).work.malId, 52405);
  assert.deepEqual((await (await call('op=fansubs')).json()).fansubs, ['Otto Fansub', 'Boteco']);
  assert.equal((await call('op=work&id=abc')).status, 400);
  assert.equal((await call('op=search&title=K&extra=1')).status, 400);
  assert.equal((await call('op=work&id=1', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await call('op=work&id=1', { Origin: 'https://elsewhere.example' })).status, 403);
  const anonymous = await infoAnime({ request: new Request('https://private.example/api/rhea/infoanime?op=fansubs'), data: {} }, site, null);
  assert.equal(anonymous.status, 401);
  assert.equal((await (await call('op=work&id=999')).json()).state, 'unavailable');
});

const tv = (id, titles) => ({ id, provider: 'mal', titles, format: 'TV', year: 2020, episodes: 12 });
const group = (key, title, name, extra = {}) => ({ key, title, posts: [{ id: 1, referenceName: name }], ...extra });

test('confirms the MyAnimeList entry and the fansub, flags a conflict and fills a missing entry', async () => {
  const groups = [
    group('a', 'Kaguya-sama wa Kokurasetai', '[Boteco] Kaguya-sama wa Kokurasetai 2nd - 01 [BD]', {
      referenceTitle: 'Kaguya-sama wa Kokurasetai?: Tensai-tachi no Renai Zunousen', season: 2 }),
    group('b', 'Kusuriya no Hitorigoto', '[WF] Kusuriya no Hitorigoto - 19 [BD]'),
    group('c', 'Koori Zokusei Danshi to Cool na Douryou Joshi', 'ottofansub_Koori_Zokusei_Danshi_01.mkv'),
  ];
  groups[2].posts[0] = { id: 3, filename: '[Otto Fansub] Koori Zokusei Danshi to Cool na Douryou Joshi - 01.mkv' };
  const imported = new Map([['a', tv(40591, ['x'])], ['b', tv(99999, ['Kusuriya no Hitorigoto'])]]);
  const api = query => async value => (await call(query + '=' + encodeURIComponent(value))).json();
  const byId = [];
  const { results } = await crossCheck(groups, imported, {
    search: api('op=search&title'), work: api('op=work&id'),
    lookupById: async malId => { byId.push(malId); return { state: 'candidates', candidates: [tv(malId, ['Koori Zokusei Danshi to Cool na Douryou Joshi'])] }; },
  });
  assert.deepEqual([results.get('a').state, results.get('a').fansub], ['confirmed', 'Boteco']);
  assert.equal(results.get('b').state, 'conflict');
  assert.equal(results.get('c').state, 'filled');
  assert.equal(results.get('c').candidate.id, 52405);
  assert.deepEqual(byId, [52405]);
});

test('reads the fansub from the release name and matches groups listed separately', () => {
  assert.equal(fansubOf({ posts: [{ referenceName: '[EmmidSubs & Ot4co] T01 E01 - Karakai Jouzu no Takagi-san' }] }), 'EmmidSubs & Ot4co');
  assert.equal(fansubListed('EmmidSubs & Ot4co', ['Ot4co Fansub']), true);
  assert.equal(fansubListed('Fênix Fansub', ['FenixFansub']), true);
  assert.equal(fansubListed('Boteco', ['Fênix Fansub']), false);
});
