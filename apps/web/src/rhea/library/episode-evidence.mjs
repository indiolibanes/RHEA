const DAY = 86400000;
const MAX = 99999;
export const regularNumber = n => Number.isSafeInteger(n) && n > 0 && n <= MAX;
const ms = n => Number.isSafeInteger(n) && n > 0;
const trusted = new Set(['exact', 'title', 'infoanime', 'selected']);
export const trustedCandidate = c => Boolean(c && trusted.has(c.match) && Number.isSafeInteger(c.id) && c.id > 0 && c.id <= 2147483647 && ['mal', 'anilist', undefined].includes(c.provider));
const unique = xs => [...new Set(xs)].sort((a,b) => a-b);
export function ranges(xs) {
  const result = [];
  for (const n of unique(xs)) {
    if (result.at(-1)?.[1] === n-1) result.at(-1)[1] = n;
    else result.push([n,n]);
  }
  return result;
}
// Inputs are catalogue episode numbers, never inferred from a weekly cadence.
export function airedEvidence(candidate, schedule, { now = Date.now(), ttl = DAY } = {}) {
  const result = new Map();
  if (!trustedCandidate(candidate) || !schedule || schedule.provider !== 'anilist' ||
      !ms(schedule.checkedAt) || schedule.checkedAt > now || now-schedule.checkedAt > ttl ||
      (candidate.provider === 'mal' ? schedule.malId !== candidate.id : schedule.id !== candidate.id) ||
      schedule.format !== candidate.format || !['RELEASING','FINISHED','HIATUS','CANCELLED'].includes(schedule.status)) return result;
  if (!Array.isArray(schedule.entries)) return result;
  const conflict = new Set();
  for (const item of schedule.entries) {
    const {episode, airedAt} = item ?? {};
    if (!regularNumber(episode) || !ms(airedAt) || airedAt > schedule.checkedAt || airedAt > now) continue;
    if (regularNumber(candidate.episodes) && episode > candidate.episodes) continue;
    if (result.has(episode) && result.get(episode) !== airedAt) conflict.add(episode);
    result.set(episode,airedAt);
  }
  for (const episode of conflict) result.delete(episode);
  return result;
}
// No offset is guessed from the minimum episode. Later seasons need an explicit mapping
// unless independently established as season-local by the caller.
export function numberingFor({season, numbering, observed, total}) {
  if (numbering?.mode === 'absolute' && Number.isSafeInteger(numbering.offset) && numbering.offset >= 0 &&
      numbering.offset < MAX && (!regularNumber(total) || numbering.offset+total <= MAX) &&
      observed.every(n => n > numbering.offset && (!regularNumber(total) || n <= numbering.offset+total))) return numbering.offset;
  if (numbering?.mode === 'season' && observed.every(n => !regularNumber(total) || n <= total)) return 0;
  if (!numbering && season === 1 && observed.every(n => !regularNumber(total) || n <= total)) return 0;
  return undefined;
}
export function compareEpisodes({season=1, candidate, schedule, numbering, posts=[], releases=[], complete=false,
  copyMissingIds, now=Date.now(), graceDays=7, abandonDays=60, abandonEpisodes=3}) {
  if (![graceDays,abandonDays].every(n=>Number.isFinite(n)&&n>=0) || abandonDays < graceDays || !regularNumber(abandonEpisodes)) throw new RangeError('invalid coverage policy');
  const observed = unique(posts.map(p=>p.episode).filter(regularNumber));
  const offset = numberingFor({season,numbering,observed,total:candidate?.episodes});
  const dates = airedEvidence(candidate,schedule,{now});
  const expected = new Map();
  if (offset !== undefined) for (const [n,t] of dates) if (n+offset<=MAX) expected.set(n+offset,t);
  // A completed MAL total can supply known episode numbers but never invent dates.
  if (offset !== undefined && trustedCandidate(candidate) && candidate.provider === 'mal' && candidate.status === 'finished_airing' && regularNumber(candidate.episodes)) {
    for (let n=1;n<=candidate.episodes;n++) if (n+offset<=MAX && !expected.has(n+offset)) expected.set(n+offset,undefined);
  }
  const missingIds = Array.isArray(copyMissingIds) ? new Set(copyMissingIds) : undefined;
  const analyze = (files, uncertain=false) => {
    const seen = new Set(files.map(p=>p.episode).filter(regularNumber));
    const unknown = uncertain || files.some(p=>!Number.isFinite(p.episode) || p.episode === 0 || Number.isFinite(p.part) || /\.(?:zip|rar|7z)(?:\.\d+)?$/i.test(p.filename ?? ''));
    const absent = [...expected.keys()].filter(n=>!seen.has(n)).sort((a,b)=>a-b);
    const overdue = absent.filter(n=>ms(expected.get(n)) && now-expected.get(n)>=graceDays*DAY);
    const max = [...seen].reduce((a,b)=>Math.max(a,b),0);
    const tail = overdue.filter(n=>n>max);
    const oldest = tail.length ? Math.min(...tail.map(n=>expected.get(n))) : undefined;
    const certainty = complete && !unknown;
    const copy = missingIds ? files.filter(p=>regularNumber(p.episode)&&missingIds.has(p.id)) : [];
    return {present:seen.size, absent, overdue, recent:absent.filter(n=>ms(expected.get(n))&&!overdue.includes(n)),
      undated:absent.filter(n=>!ms(expected.get(n))), tail, oldestTailDays: oldest === undefined ? undefined : Math.floor((now-oldest)/DAY), uncertain:!certainty,
      possibleAbandonment:certainty && seen.size>0 && tail.length>=abandonEpisodes && now-oldest>=abandonDays*DAY,
      copyMissing:copy.map(p=>({episode:p.episode,id:p.id}))};
  };
  const overall=analyze(posts);
  return {expected:expected.size, dated:dates.size, offset, checkedAt:dates.size?schedule.checkedAt:undefined, truncated: Boolean(dates.size && schedule.truncated),
    overall, releases:releases.filter(r=>r.name).map(r=>({name:r.name,...analyze(r.posts,r.uncertain)}))};
}
const formatRanges = xs => ranges(xs).map(([a,b])=>a===b?String(a).padStart(2,'0'):String(a).padStart(2,'0')+'–'+String(b).padStart(2,'0')).join(', ');
export function evidenceLines(report, {origin=false}={}) {
  const lines=[];
  if (report.offset===undefined) lines.push('Numeração da temporada não confirmada; comparação com a exibição indisponível.');
  else if (!report.expected) lines.push('Exibição ainda não verificada; ausência de lacunas não comprova atualização.');
  else lines.push(`${report.expected} episódios de referência (${report.dated} com data no catálogo)${report.checkedAt?' · AniList consultado em '+new Date(report.checkedAt).toISOString().slice(0,10):''}.`);
  if(report.truncated) lines.push('Calendário parcial; o total de episódios transmitidos pode ser maior.');
  const describe=(r,prefix='')=>{
    if (r.absent.length) lines.push(prefix+(r.uncertain?'Possíveis ausências':'Ausentes')+(origin?' na origem':' no histórico lido')+': '+formatRanges(r.absent)+'.');
    if (r.overdue.length) lines.push(prefix+(r.uncertain||!origin?'Possível atraso':'Atraso no acervo de origem')+': '+formatRanges(r.overdue)+'.');
    if (r.recent.length) lines.push(prefix+'Dentro do prazo de tolerância: '+formatRanges(r.recent)+'.');
    if (r.possibleAbandonment && origin) lines.push(prefix+'Possível abandono da edição no acervo: '+r.tail.length+' episódios finais em atraso, o mais antigo há '+r.oldestTailDays+' dias; não confirma drop pelo fansub.');
    if (r.copyMissing.length) lines.push(prefix+'Publicações de origem ausentes no destino: '+r.copyMissing.map(p=>'ep. '+p.episode+' (#'+p.id+')').join(', ')+'.');
  };
  describe(report.overall);
  for(const release of report.releases) describe(release,release.name+' · ');
  return lines;
}
