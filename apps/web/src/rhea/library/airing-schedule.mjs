// Called only by the existing same-origin, authenticated Pages handler.
const validId = n => Number.isSafeInteger(n) && n>0 && n<=2147483647;
const formats = new Set(['TV','TV_SHORT','ONA']);
const status = new Set(['RELEASING','FINISHED','HIATUS','CANCELLED','NOT_YET_RELEASED']);
const query = `query($id:Int,$malId:Int,$page:Int){Media(id:$id,idMal:$malId,type:ANIME){id idMal isAdult format status airingSchedule(notYetAired:false,page:$page,perPage:25){pageInfo{hasNextPage} nodes{episode airingAt}}}}`;
export async function fetchAiringSchedule(input,{fetcher=fetch,readJson=r=>r.json(),now=Date.now(),signal}={}) {
  if (!input || !['mal','anilist'].includes(input.provider) || !validId(input.id)) throw new TypeError('invalid catalogue identity');
  const variables = input.provider==='mal'?{malId:input.id}:{id:input.id};
  const entries=[]; let identity; let truncated=false;
  for(let page=1;page<=8;page++) {
    const response=await fetcher('https://graphql.anilist.co',{method:'POST',redirect:'manual',
      headers:{'Content-Type':'application/json',Accept:'application/json'},
      signal:signal ?? AbortSignal.timeout(5000),body:JSON.stringify({query,variables:{...variables,page}})});
    if(!response.ok) throw new Error('provider unavailable');
    const payload=await readJson(response);
    const media=payload?.data?.Media;
    if(payload?.errors?.length || !media || media.isAdult!==false || !validId(media.id) ||
      (input.provider==='mal'?media.idMal!==input.id:media.id!==input.id) ||
      !formats.has(media.format) || !status.has(media.status)) throw new Error('unverified identity');
    const key=JSON.stringify([media.id,media.idMal,media.format,media.status]);
    if(identity && identity.key!==key) throw new Error('inconsistent schedule');
    identity={key,id:media.id,malId:media.idMal,format:media.format,status:media.status};
    const connection=media.airingSchedule;
    if(!Array.isArray(connection?.nodes)||connection.nodes.length>25||typeof connection.pageInfo?.hasNextPage!=='boolean') throw new Error('invalid schedule');
    for(const node of connection.nodes) {
      const airedAt=node?.airingAt*1000;
      if(validId(node?.episode)&&Number.isSafeInteger(node?.airingAt)&&Number.isSafeInteger(airedAt)&&airedAt>0&&airedAt<=now) entries.push({episode:node.episode,airedAt});
    }
    truncated=connection.pageInfo.hasNextPage;
    if(!truncated) break;
  }
  // The bounded history is intentionally partial; never extrapolate from the largest number.
  const {key,...media}=identity;
  return {provider:'anilist',...media,checkedAt:now,entries,truncated};
}
