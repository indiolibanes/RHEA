import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectionFixture } from './collection-fixture.mjs';
import { collectionRequest } from '../collection.mjs';
import { onRequest } from '../../functions/api/rhea/published-collection.js';

const fixtures = {
  catalog: await collectionFixture(),
  volume: await collectionFixture({ scale: 2300 }),
  empty: await collectionFixture({ empty: true }),
  unavailable: await collectionFixture({ unavailable: true }),
};
const port = Number(process.env.RHEA_DEMO_PORT ?? 4317);
const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
const contentTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.webp': 'image/webp', '.json': 'application/json' };

const server = createServer(async (incoming, outgoing) => {
  try {
    const url = new URL(incoming.url, 'http://127.0.0.1:' + port);
    if (url.pathname === '/api/rhea/published-collection') {
      const scenario = /(?:^|; *)rhea-demo=(empty|unavailable|volume)(?:;|$)/.exec(incoming.headers.cookie ?? '')?.[1] ?? 'catalog';
      const fixture = fixtures[scenario];
      fixture.beginInvocation();
      // Simulated Access and service binding on a loopback-only harness. Fixture membership never calls Telegram.
      const previewURL = new URL(url.pathname + url.search, 'https://rhea-synthetic.example');
      const request = new Request(previewURL, { method: incoming.method, headers: { 'Sec-Fetch-Site': 'same-origin' } });
      const response = await onRequest({ request, data: { cloudflareAccess: { JWT: { payload: { sub: fixture.actor } } } },
        env: { RHEA_PUBLIC_ORIGIN: previewURL.origin, RHEA_PUBLISHED_COLLECTION_MODE: 'isolated',
          RHEA_PUBLISHED_COLLECTION_OWNER: fixture.owner,
          RHEA_PUBLISHED_COLLECTION: { fetch: async internal => {
            const projected = await collectionRequest(internal, { ...fixture, actor: internal.headers.get('X-Rhea-Collection-Actor'),
              readerStatus: async scopes => scopes.filter(scope => scope.origin === 'primary').map(scope =>
                ({ scope, sync: { state: 'waiting_telegram', pages: 2, waitUntil: Date.UTC(2026, 11, 6, 16) } })) });
            const body = await projected.json();
            for (const item of body.items ?? []) delete item.telegram;
            return Response.json({ ...body, synthetic: true }, { status: projected.status, headers: projected.headers });
          } } } });
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    if (url.pathname === '/api/rhea/operations') {
      outgoing.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' });
      outgoing.end(JSON.stringify({ operations: [], next: null, active: 0 }));
      return;
    }
    if (url.pathname.startsWith('/api/')) { outgoing.writeHead(404).end(); return; }
    let path = resolve(dist, '.' + decodeURIComponent(url.pathname));
    if (!path.startsWith(dist) || path.includes(sep + '..' + sep)) { outgoing.writeHead(404).end(); return; }
    if ((await stat(path)).isDirectory()) path = resolve(path, 'index.html');
    const data = await readFile(path);
    outgoing.writeHead(200, { 'Content-Type': contentTypes[extname(path)] ?? 'application/octet-stream' });
    outgoing.end(data);
  } catch {
    outgoing.writeHead(404).end();
  }
});
server.listen(port, '127.0.0.1', () => console.log('Synthetic collection: http://127.0.0.1:' + port + '/rhea/acervo/'));
