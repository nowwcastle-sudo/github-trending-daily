const REPO_RE=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,TIME_RE=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,ANCHOR_SOURCES=["github_created_at","github_trending_gain_daily","github_trending_gain_weekly","github_trending_gain_monthly"],OBSERVED_SOURCE="github_rest",MAX_ANCHORS=4,MAX_OBSERVED=2000,GAP_MS=1296e5,DAY_MS=864e5;
const translator=tr=>typeof tr==="function"?tr:k=>k;
const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const formatStars=v=>v>=10000?`${(v/1000).toFixed(0)}k`:v>=1000?`${(v/1000).toFixed(1)}k`:String(v);
const signedStars=v=>`${v<0?"-":"+"}${formatStars(Math.abs(v))}`;

function trendLabel(points,tr){
  const obs=points.filter(p=>p.kind==="observed"),m=obs.length>=2?obs:points,last=points[points.length-1];
  const days=Math.max(1,Math.round((Date.parse(m[m.length-1].at)-Date.parse(m[0].at))/DAY_MS));
  return tr("history.ariaSummary",{total:formatStars(last.stars),gain:signedStars(m[m.length-1].stars-m[0].stars),span:days===1?tr("history.ariaSpanDay"):tr("history.ariaSpanDays",{days})});
}
function validTime(v){
  if(typeof v!=="string"||!TIME_RE.test(v))return false;
  const p=Date.parse(v);return Number.isFinite(p)&&new Date(p).toISOString().replace(/\.\d{3}Z$/,"Z")===v;
}
const exactKeys=(v,e)=>v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).sort().join("\0")===[...e].sort().join("\0");
const validPoint=(p,s)=>exactKeys(p,["at","stars","source"])&&validTime(p.at)&&Number.isSafeInteger(p.stars)&&p.stars>=0&&s.includes(p.source);
const validOrdered=(pts,max,s)=>Array.isArray(pts)&&pts.length<=max&&pts.every((p,i)=>validPoint(p,s)&&(i===0||pts[i-1].at<p.at));

export function normalizeCache(v){
  if(!exactKeys(v,["version","generatedAt","repositories"])||v.version!==2||!validTime(v.generatedAt)||!Array.isArray(v.repositories)||v.repositories.length>75)throw new Error("invalid cache schema");
  const seen=new Set(),res=new Map();
  for(const e of v.repositories){
    if(!exactKeys(e,["slug","anchors","observed"])||typeof e.slug!=="string"||!REPO_RE.test(e.slug)||!validOrdered(e.anchors,MAX_ANCHORS,ANCHOR_SOURCES)||!validOrdered(e.observed,MAX_OBSERVED,[OBSERVED_SOURCE]))throw new Error("invalid cache schema");
    const k=e.slug.toLowerCase();if(seen.has(k))throw new Error("invalid cache schema");
    seen.add(k);
    res.set(e.slug,{slug:e.slug,anchors:e.anchors.map(({at,stars,source})=>({at,stars,source})),observed:e.observed.map(({at,stars,source})=>({at,stars,source}))});
  }
  return res;
}
export function displayPoints(e){
  if(!e)return [];
  const pts=[];
  for(const p of e.anchors||[])if(validPoint(p,ANCHOR_SOURCES))pts.push({at:p.at,stars:p.stars,kind:"anchor"});
  for(const p of e.observed||[])if(validPoint(p,[OBSERVED_SOURCE]))pts.push({at:p.at,stars:p.stars,kind:"observed"});
  return pts.sort((a,b)=>a.at.localeCompare(b.at));
}
function buildSvgParts(points,w,h,padY=2){
  if(!Array.isArray(points)||points.length<2)return null;
  const times=points.map(p=>Date.parse(p.at)),vals=points.map(p=>p.stars);
  if(times.some(x=>!Number.isFinite(x))||vals.some(v=>!Number.isSafeInteger(v)||v<0))return null;
  const tMin=Math.min(...times),tSpan=Math.max(Math.max(...times)-tMin,1),min=Math.min(...vals),span=Math.max(Math.max(...vals)-min,1);
  const innerH=Math.max(1,h-padY*2);
  const coord=i=>({x:Number((((times[i]-tMin)/tSpan)*w).toFixed(1)),y:Number((h-((vals[i]-min)/span)*innerH-padY).toFixed(1))});
  const pair=i=>{const {x,y}=coord(i);return `${x},${y}`};
  const parts=[],aIdx=points.map((p,i)=>p.kind==="anchor"?i:-1).filter(i=>i>=0),firstObs=points.findIndex(p=>p.kind==="observed");
  const aLine=firstObs>=0?[...aIdx.filter(i=>i<firstObs),firstObs]:aIdx;
  if(aLine.length>=2)parts.push(`<polyline class="hist-anchor" points="${aLine.map(pair).join(" ")}" fill="none" stroke="var(--text-3)" stroke-width="1.5" stroke-dasharray="3 3"/>`);
  for(const i of aIdx){const {x,y}=coord(i);parts.push(`<circle class="hist-anchor-dot" cx="${x}" cy="${y}" r="2.5" fill="none" stroke="var(--text-3)" stroke-width="1.5"/>`)}
  let seg=[];
  const flush=()=>{
    if(seg.length>=2)parts.push(`<polyline class="hist-observed" points="${seg.map(pair).join(" ")}" fill="none" stroke="var(--secondary)" stroke-width="2" stroke-linejoin="round"/>`);
    else if(seg.length===1){const {x,y}=coord(seg[0]);parts.push(`<circle class="hist-observed-dot" cx="${x}" cy="${y}" r="2" fill="var(--secondary)"/>`)}
    seg=[];
  };
  for(let i=0;i<points.length;i+=1){
    if(points[i].kind!=="observed")continue;
    if(seg.length>0&&times[i]-times[seg[seg.length-1]]>GAP_MS)flush();
    seg.push(i);
  }
  flush();
  return {parts,times,vals};
}
export function sparkline(points,width=220,height=40,tr){
  const t=translator(tr);
  const w=Number.isFinite(width)&&width>0?width:220,h=Number.isFinite(height)&&height>0?height:40;
  const built=buildSvgParts(points,w,h,2);
  if(!built)return "";
  return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(trendLabel(points,t))}">${built.parts.join("")}</svg>`;
}
export function historyHtml(slug,entry,tr){
  const t=translator(tr),pts=displayPoints(entry),obsCount=pts.filter(p=>p.kind==="observed").length;
  if(pts.length===0||(obsCount===0&&pts.length<2))return `<p class="histnote">${esc(t("history.waiting"))}</p>`;
  const first=pts.find(p=>p.kind==="observed"),since=first?`${t("history.observedSince")} ${first.at.slice(0,10)} ${first.at.slice(11,16)} UTC`:"";
  if(pts.length===1)return `<p class="histnote">${esc(t("history.singleObservation"))}${since?` · ${esc(since)}`:""}</p>`;
  return `<p class="histnote" aria-hidden="true">${esc(t("history.title"))}</p>${sparkline(pts,220,40,tr)}`;
}
export function compactSparklineHtml(entry,repo,width=96,height=28,tr){
  const t=translator(tr);
  const w=Number.isFinite(width)&&width>0?width:96,h=Number.isFinite(height)&&height>0?height:28;
  const pts=displayPoints(entry);
  const built=buildSvgParts(pts,w,h,2);
  if(!built){
    const midY=(h/2).toFixed(1);
    return `<svg class="spark-svg spark-svg-empty" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><line class="hist-baseline" x1="0" y1="${midY}" x2="${w}" y2="${midY}" fill="none" stroke="var(--outline-variant)" stroke-width="1" stroke-dasharray="2 2"/></svg>`;
  }
  return `<svg class="spark-svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(trendLabel(pts,t))}">${built.parts.join("")}</svg>`;
}
export function inspectorTrajectoryHtml(slug,entry,repo,period,tr){
  const t=translator(tr),pts=displayPoints(entry);
  const w=320,h=64;
  const built=buildSvgParts(pts,w,h,4);
  if(!built){
    const single=pts.length===1?pts[0]:null;
    const statusText=single?`${t("history.singleObservation")} · ${single.at.slice(0,10)}`:t("history.waiting");
    const axisLeft=single?single.at.slice(0,10):t("history.waiting");
    const axisRight=single?formatStars(single.stars):"";
    return `<div class="trajectory-card trajectory-card-empty" data-slug="${esc(slug||"")}"><div class="trajectory-head"><span class="trajectory-title">${esc(t("inspector.trajectoryTitle"))}</span><span class="trajectory-metrics">${esc(statusText)}</span></div><div class="trajectory-chart"><svg class="trajectory-svg trajectory-svg-empty" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><line class="hist-baseline" x1="0" y1="${h/2}" x2="${w}" y2="${h/2}" fill="none" stroke="var(--outline-variant)" stroke-width="1" stroke-dasharray="3 3"/></svg></div><div class="trajectory-axis"><span>${esc(axisLeft)}</span><span>${esc(axisRight)}</span></div></div>`;
  }
  const {parts,times,vals}=built;
  const tStart=times[0],tEnd=times[times.length-1],tMid=Math.round((tStart+tEnd)/2);
  const startDate=pts[0].at.slice(0,10),midDate=new Date(tMid).toISOString().slice(0,10),endDate=pts[pts.length-1].at.slice(0,10);
  const peakStars=Math.max(...vals);
  const spanDays=Math.max(1,Math.round((tEnd-tStart)/DAY_MS));
  const totalDelta=vals[vals.length-1]-vals[0];
  const avgDaily=totalDelta>0?Math.round(totalDelta/spanDays):0;
  const avgText=avgDaily>0?`+${formatStars(avgDaily)}`:"0";
  return `<div class="trajectory-card" data-slug="${esc(slug||"")}"><div class="trajectory-head"><span class="trajectory-title">${esc(t("inspector.trajectoryTitle"))}</span><span class="trajectory-metrics"><span>${esc(t("inspector.trajectoryPeak",{value:formatStars(peakStars)}))}</span><span>${esc(t("inspector.trajectoryAvg",{value:avgText}))}</span><span>${esc(t("inspector.trajectorySpan",{days:spanDays}))}</span></span></div><div class="trajectory-chart"><svg class="trajectory-svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(trendLabel(pts,t))}">${parts.join("")}</svg></div><div class="trajectory-axis"><span>${esc(startDate)}</span><span>${esc(midDate)}</span><span>${esc(endDate)}</span></div></div>`;
}
export async function load(url,fetchImpl){
  let res;try{res=await fetchImpl(url)}catch{throw new Error("star history request failed")}
  if(!res?.ok)throw new Error(`star history HTTP${Number.isInteger(res?.status)?` ${res.status}`:""}`);
  let v;try{v=await res.json()}catch{throw new Error("star history JSON")}
  try{return normalizeCache(v)}catch(e){throw new Error(`star history schema: ${e.message}`)}
}

