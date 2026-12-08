import { readBytes } from './limits.mjs';
import { crawlPolicy, crawlerAgent } from './crawl-policy.mjs';

export class IrisError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function webUrl(value, base) {
  if (typeof value !== 'string' || !value || value.length > 1500) return null;
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href.length > 1500) return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

const hostName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const internalSuffix = /(?:^|\.)(?:arpa|localhost|local|internal|lan|home|test|invalid|onion|example|alt)$/i;
const redirectStatus = new Set([301, 302, 303, 307, 308]);
const originError = () => new IrisError(422, 'A Íris só consulta endereços públicos HTTPS.');

function publicHostname(host) {
  return hostName.test(host) && /\.[a-z][a-z0-9-]*$/i.test(host) && !internalSuffix.test(host);
}

function publicIpv4(value) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) return false;
  const [a, b, c, d] = value.split('.').map(Number);
  return Math.max(a, b, c, d) <= 255 && a > 0 && a < 224 &&
    a !== 10 && a !== 127 && !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}

function publicIpv6(value) {
  // Allow global unicast and reject special-purpose and tunneling prefixes.
  if (!/^[23][\da-f]{3}:[\da-f:]+$/i.test(value)) return false;
  try { new URL('https://[' + value + ']'); } catch { return false; }
  const [first, second = '0'] = value.split(':').map(part => part ? Number.parseInt(part, 16) : 0);
  return first !== 0x2002 && first !== 0x3fff &&
    !(first === 0x2001 && (second <= 0x01ff || second === 0x0db8));
}

export function publicNetwork(host, fetcher = fetch, protectedDomains = '') {
  const denied = new Set(['horologiarius.com', 'indiolibanes.dev', host, ...protectedDomains.split(',').map(value => value.trim().toLowerCase())]);
  const restricted = name => [...denied].some(domain => domain && (name === domain || name.endsWith('.' + domain)));
  const lookups = new Map();

  function url(value, base) {
    const target = webUrl(value, base);
    if (!target || !publicHostname(target.hostname) || restricted(target.hostname)) return null;
    return target;
  }

  async function lookup(name, type, signal) {
    const endpoint = 'https://cloudflare-dns.com/dns-query?' + new URLSearchParams({ name, type: String(type) });
    const response = await fetcher(endpoint, { redirect: 'manual', headers: { Accept: 'application/dns-json' }, signal });
    if (!response.ok) {
      await response.body?.cancel();
      throw originError();
    }
    const answer = JSON.parse(await (await readBytes(response, 16 * 1024, signal)).text());
    if (answer.Status !== 0 || answer.TC) throw originError();
    const records = answer.Answer ?? [];
    if (!Array.isArray(records)) throw originError();
    for (const record of records) {
      const value = typeof record.data === 'string' ? record.data.toLowerCase() : '';
      if (record.type === 5 && !url('https://' + value.replace(/\.$/, ''))) throw originError();
      if ((record.type === 1 && !publicIpv4(value)) || (record.type === 28 && !publicIpv6(value))) throw originError();
    }
    return records.some(record => record.type === type);
  }

  async function resolve(target, signal) {
    if (!lookups.has(target.hostname)) {
      lookups.set(target.hostname, Promise.all([
        lookup(target.hostname, 1, signal),
        lookup(target.hostname, 28, signal),
      ]).then(records => {
        if (!records.includes(true)) throw originError();
      }).catch(() => { throw originError(); }));
    }
    await lookups.get(target.hostname);
  }

  async function rawRead(start, accept, signal, allowRedirect = () => true, guard = null, limit = 7500) {
    const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(limit)]) : AbortSignal.timeout(limit);
    let target = url(start.href);
    for (let hop = 0; hop < 4; hop++) {
      if (!target) throw originError();
      await resolve(target, deadline);
      if (guard) await guard(target, deadline);
      let response;
      try {
        response = await fetcher(target.href, {
          redirect: 'manual', credentials: 'omit', signal: deadline,
          headers: { Accept: accept, 'User-Agent': crawlerAgent }, cf: { cacheTtl: 0 },
        });
      } catch {
        signal?.throwIfAborted();
        throw new IrisError(502, 'A fonte está indisponível no momento.');
      }
      if (!redirectStatus.has(response.status)) return { response, url: target };
      const next = url(response.headers.get('Location'), target);
      await response.body?.cancel();
      if (!next || !allowRedirect(next, target)) throw originError();
      target = next;
    }
    throw new IrisError(502, 'A fonte redirecionou a consulta vezes demais.');
  }

  const assertAllowed = crawlPolicy(rawRead, (status, message) => new IrisError(status, message));
  const read = (start, accept, signal, allowRedirect, limit) => rawRead(start, accept, signal, allowRedirect, assertAllowed, limit);
  return { url, read };
}
