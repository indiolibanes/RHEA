import { readBytes } from './limits.mjs';

export const crawlerAgent = 'RHEA-Iris/1.0';
const maxRobotsBytes = 128 * 1024;
const normalize = text => text.replace(/%[\da-f]{2}/gi, encoded => {
  const char = String.fromCharCode(Number.parseInt(encoded.slice(1), 16));
  return /^[a-z0-9._~-]$/i.test(char) ? char : encoded.toUpperCase();
});

// Anchored prefix matching with '*' and optional terminal '$'. Avoid regex
// backtracking on hostile robots.txt patterns.
function matches(pattern, path) {
  const exact = pattern.endsWith('$');
  const parts = (exact ? pattern.slice(0, -1) : pattern).split('*');
  if (parts.length === 1) return exact ? path === parts[0] : path.startsWith(parts[0]);
  if (!path.startsWith(parts[0])) return false;
  let offset = parts[0].length;
  const tail = exact ? parts.at(-1) : '';
  if (exact && !path.endsWith(tail)) return false;
  const end = exact ? path.length - tail.length : path.length;
  for (const part of parts.slice(1, exact ? -1 : undefined)) {
    const position = path.indexOf(part, offset);
    if (position < 0 || position + part.length > end) return false;
    offset = position + part.length;
  }
  return offset <= end;
}

export function robotsRules(text) {
  const groups = [];
  let group = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#', 1)[0].trim();
    const match = /^([a-z-]+)\s*:\s*(.*?)\s*$/i.exec(line);
    if (!match) continue;
    const [, field, value] = match;
    const key = field.toLowerCase();
    if (key === 'user-agent') {
      if (!group || group.hasRules) {
        group = { agents: [], rules: [], hasRules: false };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
    } else if (group && (key === 'allow' || key === 'disallow')) {
      group.hasRules = true;
      if (!value) continue;
      if (!value.startsWith('/')) continue;
      group.rules.push({ allow: key === 'allow', pattern: normalize(value), weight: normalize(value).replace(/[*$]/g, '').length });
    }
  }
  const specific = groups.filter(group => group.agents.includes('rhea-iris'));
  const selected = specific.length ? specific : groups.filter(group => group.agents.includes('*'));
  const rules = selected.flatMap(group => group.rules);
  return url => {
    const path = normalize(url.pathname + url.search);
    let best = null;
    for (const rule of rules) {
      if (!matches(rule.pattern, path)) continue;
      if (!best || rule.weight > best.weight || (rule.weight === best.weight && rule.allow)) best = rule;
    }
    return best?.allow ?? true;
  };
}

// A separate raw transport is used for robots.txt itself; do not recurse into
// policy checking. Cache only within the current protected request.
export function crawlPolicy(rawRead, error) {
  const cache = new Map();
  async function load(target, signal) {
    const robots = new URL('/robots.txt', target);
    const { response } = await rawRead(robots, 'text/plain', signal, next => next.origin === robots.origin);
    if ([404, 410].includes(response.status)) {
      await response.body?.cancel();
      return () => true;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) throw error(429, 'A fonte pediu uma pausa.');
      throw error(403, 'Não foi possível confirmar a política de exploração da fonte.');
    }
    const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    if (type !== 'text/plain') {
      await response.body?.cancel();
      throw error(403, 'A política de exploração da fonte não está disponível em formato válido.');
    }
    try {
      const content = await (await readBytes(response, maxRobotsBytes, signal)).text();
      if (/^\s*</.test(content)) throw new Error('Unexpected markup');
      return robotsRules(content);
    }
    catch { throw error(403, 'Não foi possível ler a política de exploração da fonte.'); }
  }
  return async function assertAllowed(target, signal) {
    if (!cache.has(target.origin)) cache.set(target.origin, load(target, signal));
    const allowed = await cache.get(target.origin);
    if (!allowed(target)) throw error(403, 'A política de exploração da fonte não permite consultar este endereço.');
  };
}
