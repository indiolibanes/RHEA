import { episodeCoverage, episodeCoverageLines } from './episode-coverage.mjs';
import { compareEpisodes, evidenceLines, trustedCandidate } from './episode-evidence.mjs';

// Read-only control; no eager lookups on list rendering and no dependency on rebuild authorization.
export function appendEpisodeAudit(container, report, {origin=false, complete=false, endpoint, copyMissingIds}={}) {
  const doc=container.ownerDocument;
  const block=doc.createElement('section');
  const locations=doc.createElement('a');
  locations.href='/rhea/acervo/#'+new URLSearchParams({consulta:report.title});
  locations.textContent='Conferir localizações na Nuvem';
  block.append(locations);
  const initial=doc.createElement('p');
  initial.textContent=episodeCoverageLines(report).join(' ');
  block.append(initial);
  const result=doc.createElement('div'); result.setAttribute('aria-live','polite');
  const candidate=report.candidate;
  let numbering=report.numbering;
  let schedule;
  const update=()=>{
    const audit=compareEpisodes({season:report.season,candidate,schedule,numbering,posts:report.posts,
      releases:report.releaseFiles,complete,copyMissingIds});
    result.replaceChildren(...evidenceLines(audit,{origin}).map(line=>{const p=doc.createElement('p');p.textContent=line;return p;}));
  };
  if(!numbering && (report.season>1 || report.posts.some(p=>p.episode>candidate?.episodes))) {
    const label=doc.createElement('label'); label.textContent='Deslocamento absoluto confirmado (0 = numeração local): ';
    const field=doc.createElement('input'); field.type='number'; field.min='0';field.max='99998';field.step='1';
    const apply=doc.createElement('button');apply.type='button';apply.textContent='Conferir numeração';
    label.append(field); block.append(label,apply);
    apply.addEventListener('click',()=>{const n=field.valueAsNumber;if(!Number.isSafeInteger(n)||n<0||n>99998)return;
      numbering=n?{mode:'absolute',offset:n}:{mode:'season'}; update();});
  }
  if(endpoint && trustedCandidate(candidate)) {
    const button=doc.createElement('button');button.type='button';button.textContent='Conferir exibição (AniList)';
    button.addEventListener('click',async()=>{
      button.disabled=true; schedule=undefined;update();
      const status=doc.createElement('p');status.textContent='Consultando calendário…';result.append(status);
      try {
        const response=await fetch(endpoint,{method:'POST',credentials:'same-origin',redirect:'manual',cache:'no-store',
          headers:{'Content-Type':'application/json'},body:JSON.stringify({airing:{provider:candidate.provider??'anilist',id:candidate.id}}),signal:AbortSignal.timeout(45000)});
        if(!response.ok)throw new Error('lookup');
        const data=await response.json();if(data.state!=='airing_schedule')throw new Error('lookup');
        schedule=data.schedule;update();
      }catch{status.textContent='Não foi possível verificar a exibição. A cobertura permanece indeterminada.';}
      finally{button.disabled=false;}
    });
    block.append(button);
  }
  block.append(result); container.append(block);update();
}

export function catalogEpisodeReports(entry, rows) {
  const groups=new Map();
  for(const row of rows) {
    if(row.kind!=='episode'||!row.filename||row.season==null) continue;
    if(!groups.has(row.season))groups.set(row.season,{title:entry.title,season:row.season,posts:[]});
    groups.get(row.season).posts.push(row);
  }
  return episodeCoverage([...groups.values()],{candidateFor:({season})=>{
    const candidates=(entry.metadata??[]).filter(m=>!m.edition&&(m.season??1)===season).map(m=>m.candidate).filter(Boolean);
    return candidates.length&&candidates.every(c=>c.id===candidates[0].id&&c.provider===candidates[0].provider)?candidates[0]:undefined;
  }});
}
