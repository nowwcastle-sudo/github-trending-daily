const FAV_LIMIT=500,SLUG_RE=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,HIDDEN_KEY="gh-hidden-repos-v1",PRESETS_KEY="gi.presets",PRESET_LIMIT=20,NAME_LIMIT=40,QUERY_LIMIT=512,LAST_VISIT_KEY="gi.visit.lastAt",SEEN_KEY="gi.visit.seen",SEEN_LIMIT=1000,TIME_RE=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,REFRESH_UTC_HOURS=[3,9,15,21],REFRESH_UTC_MINUTE=7;

export function isValidSlug(v){return typeof v==="string"&&v.length<=201&&SLUG_RE.test(v)}
export function normalizeFavs(v){return Array.isArray(v)?[...new Set(v.filter(isValidSlug))].slice(0,FAV_LIMIT):[]}
export function readFavs(s,k){try{return normalizeFavs(JSON.parse(s.getItem(k)||"[]"))}catch{return []}}
export function writeFavs(s,k,v){const n=normalizeFavs(v);s.setItem(k,JSON.stringify(n));return n}
export function migrateLegacyFavs(s){
  let has;try{has=s.getItem("gh-favs-guest")!==null}catch{return []}
  return has?readFavs(s,"gh-favs-guest"):writeFavs(s,"gh-favs-guest",readFavs(s,"gh-favs"));
}
export function parseFavs(s){return readFavs(s,"gh-favs")}
export function isFav(s,slug){return parseFavs(s).includes(slug)}
export function toggleFav(s,slug){
  if(!isValidSlug(slug))return false;
  const f=parseFavs(s),i=f.indexOf(slug);
  if(i>=0)f.splice(i,1);else f.push(slug);
  const saved=writeFavs(s,"gh-favs",f);
  return i<0&&saved.includes(slug);
}
export function filterRepos(repos,favSet,favOnly){return favOnly?repos.filter(r=>favSet.has(r.slug)):repos}
export function periodFromButton(b){return b?.dataset?.period||null}

export function readHidden(s){return readFavs(s,HIDDEN_KEY)}
export function writeHidden(s,v){return writeFavs(s,HIDDEN_KEY,v)}
export function hideRepo(s,slug){
  if(!isValidSlug(slug))throw new Error("invalid hidden repository slug");
  const h=readHidden(s);
  if(h.includes(slug))return h;
  if(h.length>=FAV_LIMIT)throw new Error("hidden repositories cannot exceed 500");
  return writeHidden(s,[...h,slug]);
}
export function restoreRepo(s,slug){
  if(!isValidSlug(slug))throw new Error("invalid hidden repository slug");
  return writeHidden(s,readHidden(s).filter(v=>v!==slug));
}
export function restoreAllHidden(s){return writeHidden(s,[])}
export function filterHiddenRepos(repos,hiddenSet){return repos.filter(r=>!hiddenSet.has(r.slug))}
export const HiddenRepos=Object.freeze({read:readHidden,write:writeHidden,hide:hideRepo,restore:restoreRepo,restoreAll:restoreAllHidden,filterRepos:filterHiddenRepos});

export function normalizePresetName(v){return typeof v==="string"?v.trim().replace(/\s+/g," ").slice(0,NAME_LIMIT):""}
export function isValidPresetQuery(v){return typeof v==="string"&&v.length<=QUERY_LIMIT&&(v===""||v.startsWith("?"))}
function normalizePresetList(v){
  if(!Array.isArray(v))return [];
  const seen=new Set(),out=[];
  for(const e of v){
    const name=normalizePresetName(e?.name);
    if(!name||seen.has(name)||!isValidPresetQuery(e?.query))return [];
    seen.add(name);out.push({name,query:e.query});
  }
  return out.slice(0,PRESET_LIMIT);
}
export function readPresets(s){try{return normalizePresetList(JSON.parse(s.getItem(PRESETS_KEY)||"[]"))}catch{return []}}
export function writePresets(s,p){s.setItem(PRESETS_KEY,JSON.stringify(p));return p}
export function savePreset(s,{name,query}){
  const cn=normalizePresetName(name);
  if(!cn)throw new Error("preset name is required");
  if(!isValidPresetQuery(query))throw new Error("invalid preset query");
  const p=readPresets(s),i=p.findIndex(x=>x.name===cn);
  if(i>=0)return writePresets(s,p.map((x,pos)=>pos===i?{name:cn,query}:x));
  if(p.length>=PRESET_LIMIT)throw new Error("presets cannot exceed 20");
  return writePresets(s,[...p,{name:cn,query}]);
}
export function removePreset(s,name){const cn=normalizePresetName(name);return writePresets(s,readPresets(s).filter(x=>x.name!==cn))}
export const FilterPresets=Object.freeze({PRESETS_KEY,PRESET_LIMIT,NAME_LIMIT,QUERY_LIMIT,normalizeName:normalizePresetName,isValidQuery:isValidPresetQuery,read:readPresets,write:writePresets,save:savePreset,remove:removePreset});

function checkedTime(v){return typeof v==="string"&&TIME_RE.test(v)&&new Date(v).toISOString()===v?v:null}
export function normalizeVisitSlugs(v){return Array.isArray(v)?[...new Set(v.filter(isValidSlug))].slice(-SEEN_LIMIT):[]}
export function readVisits(s){try{return normalizeVisitSlugs(JSON.parse(s.getItem(SEEN_KEY)||"[]"))}catch{return []}}
export function writeVisits(s,v){const n=normalizeVisitSlugs(v);s.setItem(SEEN_KEY,JSON.stringify(n));return n}
export function readLastVisit(s){try{return checkedTime(s.getItem(LAST_VISIT_KEY))}catch{return null}}
export function newVisitSlugs({slugs,seen}){const k=new Set(normalizeVisitSlugs(seen));return normalizeVisitSlugs(slugs).filter(x=>!k.has(x))}
export function recordVisit(s,{slugs,now}){
  const cur=normalizeVisitSlugs(slugs),prev=readLastVisit(s),seen=readVisits(s),fresh=prev===null?[]:newVisitSlugs({slugs:cur,seen});
  const cs=new Set(cur),merged=normalizeVisitSlugs([...seen.filter(x=>!cs.has(x)),...cur]),stamp=checkedTime(now);
  try{s.setItem(SEEN_KEY,JSON.stringify(merged));if(stamp)s.setItem(LAST_VISIT_KEY,stamp)}catch{}
  return {previousVisitAt:prev,newSlugs:fresh,seen:merged};
}
export const VisitTracker=Object.freeze({LAST_VISIT_KEY,SEEN_KEY,SEEN_LIMIT,isValidSlug,normalizeSlugs:normalizeVisitSlugs,readSeen:readVisits,readLastVisit,newSlugs:newVisitSlugs,recordVisit});

export const REFRESH_CRON=`${REFRESH_UTC_MINUTE} ${REFRESH_UTC_HOURS.join(",")} * * *`;
export function nextRefreshTime(nowMs){
  if(!Number.isFinite(nowMs))throw new Error("current time must be finite");
  for(const h of REFRESH_UTC_HOURS){
    const c=new Date(nowMs);c.setUTCHours(h,REFRESH_UTC_MINUTE,0,0);
    if(c.getTime()>nowMs)return c;
  }
  const n=new Date(nowMs);n.setUTCHours(REFRESH_UTC_HOURS[0],REFRESH_UTC_MINUTE,0,0);n.setUTCDate(n.getUTCDate()+1);return n;
}
export const RefreshSchedule=Object.freeze({cron:REFRESH_CRON,nextRefreshTime});
