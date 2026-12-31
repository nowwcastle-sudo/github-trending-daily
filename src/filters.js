const TAG_RULE_VERSION=2,DAY_MS=864e5;
const FIELD_DEFS=[["ai-ml","AI·머신러닝"],["web-app","웹·앱 개발"],["dev-tools","개발 도구"],["data","데이터·DB"],["devops","DevOps·인프라"],["security","보안·프라이버시"],["productivity","앱·생산성"],["systems","시스템·하드웨어"],["learning","학습·자료"],["unclassified","미분류"]];
const FORM_DEFS=[["agent","Agent"],["mcp","MCP"],["plugin-skill","Plugin·Skill"],["ide","IDE·코딩 도구"],["library","Library·SDK"],["framework","Framework"],["cli","CLI·Automation"]];
const SORT_DEFS=[["trending","Trending 원래 순서"],["gain","선택 기간 스타 증가"],["stars","총 스타"],["pushed","최근 푸시"],["release","최근 릴리스"]];
const FIELD_IDS=new Set(FIELD_DEFS.map(([id])=>id)),FORM_IDS=new Set(FORM_DEFS.map(([id])=>id)),FIELD_ORDER=new Map(FIELD_DEFS.map(([id],i)=>[id,i])),FORM_ORDER=new Map(FORM_DEFS.map(([id],i)=>[id,i])),PERIODS=new Set(["all","daily","weekly","monthly"]),SORT_IDS=new Set(SORT_DEFS.map(([id])=>id)),DOCS_TOPICS=new Set(["awesome","awesome-list","cheatsheet","roadmap","curated-list","resources"]),BUILD_FORMS=new Set(["cli","library","framework","ide","mcp"]);

export const fields=FIELD_DEFS.map(([id,label])=>({id,label}));
export const forms=FORM_DEFS.map(([id,label])=>({id,label}));
export const sorts=SORT_DEFS.map(([id,label])=>({id,label}));

function sourceText(r,summary){
  const s=summary||r?.summary;
  return [r?.slug,r?.name,r?.desc,r?.lang,...(Array.isArray(r?.topics)?r.topics:[]),s?.goal,s?.fit].filter(v=>typeof v==="string").join(" ").toLowerCase();
}
function canonicalTags(val,allowed,order,req=false){
  if(!Array.isArray(val)||(req&&!val.length))throw new Error("invalid repository classification");
  const seen=new Set();let prev=-1;
  for(const t of val){
    const pos=order.get(t);
    if(typeof t!=="string"||!allowed.has(t)||seen.has(t)||pos<=prev)throw new Error("invalid repository classification");
    seen.add(t);prev=pos;
  }
  return [...val];
}
export function classifyRepo(r){
  if(!r||r.tag_rule_version!==TAG_RULE_VERSION)throw new Error("invalid repository classification");
  const f=canonicalTags(r.field_tags,FIELD_IDS,FIELD_ORDER,true),m=canonicalTags(r.form_tags,FORM_IDS,FORM_ORDER);
  if(f.includes("unclassified")&&f.length!==1)throw new Error("invalid repository classification");
  return {fields:f,forms:m};
}
export function isDocsOrList(r){
  if(r?.is_docs_list===true)return true;
  const f=Array.isArray(r?.field_tags)?r.field_tags:[],m=Array.isArray(r?.form_tags)?r.form_tags:[];
  if(f.includes("learning")&&m.length===0)return true;
  const topics=Array.isArray(r?.topics)?r.topics:[],txt=`${r?.slug||""} ${r?.desc||""}`;
  const sig=/\bawesome[-_\s]/i.test(txt)||topics.some(t=>DOCS_TOPICS.has(String(t).toLowerCase()));
  return sig&&!m.some(x=>BUILD_FORMS.has(x));
}
const num=v=>typeof v==="number"&&Number.isFinite(v)?v:null;
function dateValue(v){
  const m=typeof v==="string"&&/^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if(!m)return null;
  const rest=v.slice(10);if(rest&&!/^T\d{2}:\d{2}/.test(rest))return null;
  const y=Number(m[1]),mo=Number(m[2]),d=Number(m[3]),t=Date.UTC(y,mo-1,d),dt=new Date(t);
  return dt.getUTCFullYear()===y&&dt.getUTCMonth()===mo-1&&dt.getUTCDate()===d?t:null;
}
export function activityHealth(pushedAt,refDate=new Date().toISOString().slice(0,10)){
  const p=dateValue(pushedAt),r=dateValue(refDate);
  if(p===null||r===null)return {tier:"stale",labelKey:"health.stale",days:null};
  const days=Math.max(0,Math.floor((r-p)/DAY_MS));
  return days<=14?{tier:"active",labelKey:"health.active",days}:days<=60?{tier:"recent",labelKey:"health.recent",days}:{tier:"stale",labelKey:"health.stale",days};
}
export function multiSignalHealth(repo,refDate=new Date().toISOString().slice(0,10)){
  const pushedAt=typeof repo?.pushed_at==="string"&&repo.pushed_at.trim()?repo.pushed_at.trim():null;
  const {tier}=activityHealth(pushedAt,refDate);
  const score=num(repo?.health_score);
  const releaseTag=typeof repo?.release_tag==="string"?repo.release_tag.trim():"";
  const releaseDate=typeof repo?.latest_release==="string"&&repo.latest_release.trim()?repo.latest_release.trim():(typeof repo?.latest_release_at==="string"&&repo.latest_release_at.trim()?repo.latest_release_at.trim():"");
  const releaseText=releaseTag||releaseDate||null;
  const rawLic=repo?.has_license!==false&&typeof repo?.license_spdx==="string"?repo.license_spdx.trim():"";
  const licenseText=rawLic&&rawLic!=="NOASSERTION"?rawLic:null;
  return {tier,score,releaseText,licenseText,isDocsList:isDocsOrList(repo),pushedAt};
}
const normList=(v,a)=>Array.isArray(v)?[...new Set(v.filter(x=>typeof x==="string"&&a.has(x)))]:[];
export function defaultState(){return {period:"all",sort:"trending",favOnly:false,q:"",lang:"",fields:[],forms:[],excludeAi:false,excludeDocs:false,newOnly:false}}
const normSort=(s,p)=>!SORT_IDS.has(s)?"trending":p==="all"&&s==="gain"?"trending":s;

export function parseState(search,langs=[]){
  const st=defaultState(),p=new URLSearchParams(typeof search==="string"?search:""),per=p.get("period");
  if(PERIODS.has(per))st.period=per;
  st.sort=normSort(p.get("sort"),st.period);
  st.favOnly=p.get("view")==="favorites";
  const q=p.get("q")??"";st.q=q.length<=120?q:"";
  const lang=p.get("lang")??"";st.lang=langs.includes(lang)?lang:"";
  st.fields=normList((p.get("field")??"").split(","),FIELD_IDS);
  st.forms=normList((p.get("tag")??"").split(","),FORM_IDS);
  const ex=new Set((p.get("exclude")??"").split(",").map(x=>x.trim()).filter(Boolean));
  st.excludeAi=ex.has("ai");st.excludeDocs=ex.has("docs");
  const mem=p.getAll("membership");st.newOnly=mem.length===1&&mem[0]==="new";
  return st;
}
export function serializeState(val){
  const st={...defaultState(),...val},p=new URLSearchParams(),per=PERIODS.has(st.period)?st.period:"all",sort=normSort(st.sort,per);
  if(per!=="all")p.set("period",per);
  if(sort!=="trending")p.set("sort",sort);
  if(st.favOnly)p.set("view","favorites");
  if(st.newOnly===true)p.set("membership","new");
  if(typeof st.lang==="string"&&st.lang)p.set("lang",st.lang);
  const sf=normList(st.fields,FIELD_IDS),sm=normList(st.forms,FORM_IDS);
  if(sf.length)p.set("field",sf.join(","));
  if(sm.length)p.set("tag",sm.join(","));
  const ex=[];if(st.excludeAi)ex.push("ai");if(st.excludeDocs)ex.push("docs");
  if(ex.length)p.set("exclude",ex.join(","));
  if(typeof st.q==="string"&&st.q&&st.q.length<=120)p.set("q",st.q);
  const q=p.toString();return q?`?${q}`:"";
}
export function matchesRepo(r,val={},summary=null){
  const st={...defaultState(),...val},c=classifyRepo(r),per=PERIODS.has(st.period)?st.period:"all";
  const hasPer=k=>{const rk=num(r?.[`rank_${k}`]),g=num(r?.[`stars_${k}`]);return rk!==null&&rk>0&&g!==null&&g>=0};
  if(per==="all"? !["daily","weekly","monthly"].some(hasPer):!hasPer(per))return false;
  if(st.excludeAi&&(c.fields.includes("ai-ml")||c.forms.includes("agent")||c.forms.includes("mcp")))return false;
  if(st.excludeDocs&&isDocsOrList(r))return false;
  if(st.fields?.length&&!st.fields.some(id=>c.fields.includes(id)))return false;
  if(st.forms?.length&&!st.forms.some(id=>c.forms.includes(id)))return false;
  if(st.lang&&r?.lang!==st.lang)return false;
  if(st.q&&!sourceText(r,summary).includes(st.q.toLowerCase()))return false;
  if(st.newOnly===true&&r?.membership_status!=="new")return false;
  return true;
}
export function computeFacetCounts(repos,state={},favSet=new Set(),hiddenSet=new Set(),summaryMap=null){
  const list=Array.isArray(repos)?repos:[];
  const st={...defaultState(),...(state||{})};
  const fav=favSet instanceof Set?favSet:new Set(Array.isArray(favSet)?favSet:[]);
  const hidden=hiddenSet instanceof Set?hiddenSet:new Set(Array.isArray(hiddenSet)?hiddenSet:[]);
  const sumOf=summaryMap instanceof Map?(slug=>summaryMap.get(slug)||null):(summaryMap&&typeof summaryMap==="object"?(slug=>summaryMap[slug]||null):(()=>null));
  const visible=list.filter(r=>r&&!hidden.has(r.slug));
  const countFor=(candidate,requireFav=Boolean(st.favOnly))=>{
    let count=0;
    for(const r of visible){
      if(requireFav&&!fav.has(r.slug))continue;
      if(matchesRepo(r,candidate,sumOf(r.slug)))count+=1;
    }
    return count;
  };
  const fieldCounts={},formCounts={};
  for(const [id] of FIELD_DEFS)fieldCounts[id]=countFor({...st,fields:[id]});
  for(const [id] of FORM_DEFS)formCounts[id]=countFor({...st,forms:[id]});
  return {
    excludeAi:countFor({...st,excludeAi:true}),
    excludeDocs:countFor({...st,excludeDocs:true}),
    newOnly:countFor({...st,newOnly:true}),
    favorites:countFor(st,true),
    fields:fieldCounts,
    forms:formCounts,
  };
}
export function sortRepos(repos,sort="trending",period="all"){
  const orig=Array.isArray(repos)?repos.map((repo,index)=>({repo,index})):[],per=PERIODS.has(period)?period:"all",sel=normSort(sort,per);
  if(sel==="trending"){
    if(per==="all")return orig.map(({repo})=>repo);
    return orig.sort((a,b)=>{
      const lr=num(a.repo?.[`rank_${per}`]),rr=num(b.repo?.[`rank_${per}`]);
      return lr===null&&rr!==null?1:lr!==null&&rr===null?-1:lr!==rr?lr-rr:a.index-b.index;
    }).map(({repo})=>repo);
  }
  const valOf=sel==="stars"?r=>num(r?.stars):sel==="pushed"?r=>dateValue(r?.pushed_at):sel==="release"?r=>dateValue(r?.latest_release):r=>num(r?.[per==="daily"?"stars_daily":per==="weekly"?"stars_weekly":"stars_monthly"]);
  return orig.sort((a,b)=>{
    const lv=valOf(a.repo),rv=valOf(b.repo);
    return lv===null&&rv!==null?1:lv!==null&&rv===null?-1:lv!==rv?rv-lv:a.index-b.index;
  }).map(({repo})=>repo);
}
