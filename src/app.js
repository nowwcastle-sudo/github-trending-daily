import {isValidSlug,normalizeFavs,writeFavs,migrateLegacyFavs,periodFromButton,HiddenRepos,FilterPresets,VisitTracker,RefreshSchedule} from "./favorites.js";
import {fields,forms,classifyRepo,defaultState,parseState,serializeState,matchesRepo,sortRepos,multiSignalHealth,computeFacetCounts} from "./filters.js";
import {SUPPORTED_LOCALES,createI18n} from "./i18n.js";
import {periodGain,badgeModel,extractCliCommand,formatInlineCode} from "./ui-motion.js";
import {compactSparklineHtml,inspectorTrajectoryHtml,load as loadStarHistory} from "./star-history.js";

const $=id=>document.getElementById(id);
const on=(el,ev,fn,opts)=>el.addEventListener(ev,fn,opts);
const attr=(el,k,v)=>el.setAttribute(k,String(v));
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const fmtNum=n=>Number.isFinite(n)?new Intl.NumberFormat("en-US").format(Math.round(n)):"0";
const HEX_COLOR_RE=/^#[0-9a-f]{6}$/i,README_SHA_RE=/^[a-f0-9]{40}$/i,README_HASH_RE=/^[a-f0-9]{64}$/i;
const README_VARIANT_LABELS=new Map([["en","English"],["ko","한국어"],["zh-CN","简体中文"],["es","Español"],["ja","日本語"]]);
const FIELD_MESSAGE_KEYS=new Map([["ai-ml","field.aiMl"],["web-app","field.webApp"],["dev-tools","field.devTools"],["data","field.data"],["devops","field.devops"],["security","field.security"],["productivity","field.productivity"],["systems","field.systems"],["learning","field.learning"],["unclassified","field.unclassified"]]);
const FORM_MESSAGE_KEYS=new Map([["agent","form.agent"],["mcp","form.mcp"],["plugin-skill","form.pluginSkill"],["ide","form.ide"],["library","form.library"],["framework","form.framework"],["cli","form.cli"]]);
const SHORTCUTS_DISABLED_KEY="gi.shortcuts.disabled",ACCOUNT_MARKER_KEY="gi.account.known",LENS_KEY="gi.lens",PINNED_KEY="gi.pinned",SPLIT_RATIO_KEY="gi.split.ratio",DENSITY_KEY="gi.density",SPLIT_DEFAULT=43,SPLIT_MIN=30,SPLIT_MAX=68;
const VALID_LENSES=new Set(["goal","fit","cons","cli"]);

const SVG_STAR_OUTLINE='<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 2.5l1.7 3.5 3.8.5-2.7 2.7.6 3.8L8 11.2 4.6 13l.6-3.8L2.5 6.5l3.8-.5L8 2.5z" stroke-linejoin="round"/></svg>';
const SVG_STAR_FILLED='<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 2.5l1.7 3.5 3.8.5-2.7 2.7.6 3.8L8 11.2 4.6 13l.6-3.8L2.5 6.5l3.8-.5L8 2.5z"/></svg>';
const SVG_STAR_MINI='<svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 2.5l1.7 3.5 3.8.5-2.7 2.7.6 3.8L8 11.2 4.6 13l.6-3.8L2.5 6.5l3.8-.5L8 2.5z"/></svg>';
const SVG_PIN='<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M4 5h8M4 11h8" stroke-linecap="round"/></svg>';
const SVG_STREAK='<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8.5 2C10 4.5 12 6.2 12 9a4 4 0 1 1-8 0c0-1.6.7-3 1.8-4 .2 1.2 1 2 1.8 2-.2-1.8.2-3.5.9-5z" stroke-linejoin="round"/></svg>';
const SVG_COPY='<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1"/><path d="M3 11V3h8" stroke-linecap="round"/></svg>';
const SVG_CLOSE='<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke-linecap="round"/></svg>';

const storage=localStorage;
const siteI18n=createI18n({document,storage,navigator});
const tr=(key,params)=>siteI18n.t(key,params);
globalThis.pageI18n=siteI18n;

let REPOS=[],repoIndexBySlug=new Map(),LANGUAGES=[],catalogGeneratedAt=null,catalogRefDate=new Date().toISOString().slice(0,10);
let currentExited=[],currentVisibleRepos=[],historyBySlug=null,historyLoadError=false,exportModPromise=null,readmeModPromise=null,lastRefreshValue=null;
const SIGNALS=new Map(),MEMBERSHIP_STATUS=new Map(),summariesByLocale=new Map(),summariesState=new Map(),summariesInflight=new Map(),readmeMetaCache=new Map(),readmeHtmlCache=new Map();
const rowNodeCache=new Map();

let filterState=parseState(location.search,LANGUAGES),period=filterState.period,favOnly=filterState.favOnly;
let hiddenSet=new Set(HiddenRepos.read(storage)),lastHiddenSlug=null;
let visitSummary={previousVisitAt:null,newSlugs:[],seen:[]},newSinceLastVisit=new Set();

let activeLens="goal";
try{const savedLens=sessionStorage.getItem(LENS_KEY);if(VALID_LENSES.has(savedLens))activeLens=savedLens}catch{}
let pinnedSlugs=[];
try{const rawPins=JSON.parse(sessionStorage.getItem(PINNED_KEY)||"[]");if(Array.isArray(rawPins))pinnedSlugs=[...new Set(rawPins.filter(isValidSlug))].slice(0,3)}catch{}
let selectedSlug=null,activeInspectorTab="summary",matrixPeekSingle=false,pinLimitNotice=false,lastMatrixExportMsg="";
let activeReadmeState=null,activeTransition=null;

const reducedMotion=()=>matchMedia("(prefers-reduced-motion:reduce)").matches;
const isMobileViewport=()=>matchMedia("(max-width:1023px)").matches;
let wasMobileViewport=isMobileViewport();

function runViewUpdate(fn,animate=false){
  if(!animate||typeof document.startViewTransition!=="function"||reducedMotion()){fn();return}
  try{
    if(activeTransition&&typeof activeTransition.skipTransition==="function")activeTransition.skipTransition();
    activeTransition=document.startViewTransition(()=>{fn()});
    activeTransition.finished?.catch(()=>{}).finally(()=>{activeTransition=null});
  }catch{fn()}
}

let guestFavorites=[];
try{guestFavorites=migrateLegacyFavs(storage)}catch{}
let favSet=new Set(guestFavorites),favoriteBusy=false;

globalThis.applyFavoriteState=({favorites,busy})=>{
  favSet=new Set(normalizeFavs(favorites));favoriteBusy=Boolean(busy);
  if(REPOS.length)render({animate:false});
  document.querySelectorAll(".favbtn,.ins-fav-btn").forEach(b=>{b.disabled=favoriteBusy});
};
globalThis.favoriteController={
  favorites:()=>[...favSet],mode:()=>"guest",
  async toggle(slug){
    if(!isValidSlug(slug))throw new Error("invalid favorite slug");
    const before=[...favSet],adding=!favSet.has(slug);
    if(adding&&before.length>=500)throw new Error("favorites cannot exceed 500");
    const next=adding?[...before,slug]:before.filter(v=>v!==slug);
    try{const saved=writeFavs(storage,"gh-favs-guest",next);globalThis.applyFavoriteState({favorites:saved,busy:false});return adding}
    catch(e){globalThis.applyFavoriteState({favorites:before,busy:false});throw e}
  },
};

const themeBtn=$("themeBtn"),themeColorMeta=$("themeColorMeta");
function setTheme(t){
  document.documentElement.dataset.theme=t;
  try{storage.setItem("gh-theme",t)}catch{}
  attr(themeBtn,"aria-pressed",t==="dark");
  if(themeColorMeta)themeColorMeta.content=t==="dark"?"#031427":"#F8F9FF";
}
on(themeBtn,"click",()=>setTheme(document.documentElement.dataset.theme==="dark"?"light":"dark"));
let initTheme=null;try{initTheme=storage.getItem("gh-theme")}catch{}
setTheme(initTheme==="dark"||initTheme==="light"?initTheme:(matchMedia("(prefers-color-scheme:dark)").matches?"dark":"light"));
on(matchMedia("(prefers-color-scheme:dark)"),"change",e=>{try{if(!storage.getItem("gh-theme"))setTheme(e.matches?"dark":"light")}catch{}});

const langSel=$("lang"),sortSel=$("sortSelect"),seg=$("periodSeg"),lensSeg=$("lensSeg"),localeGroup=$("localeGroup");
const cmdHeader=$("cmdHeader"),workspace=$("workspace"),listPane=$("listPane"),paneResizer=$("paneResizer"),densityBtn=$("densityBtn"),searchClearBtn=$("searchClearBtn");
const list=$("list"),empty=$("empty"),inspectorPane=$("inspectorPane"),inspectorContent=$("inspectorContent"),sheetScrim=$("sheetScrim");
const popoverScrim=$("popoverScrim"),shortcutHelp=$("shortcutHelp"),shortcutHelpScrim=$("shortcutHelpScrim"),shortcutHelpClose=$("shortcutHelpClose"),navHelpToggle=$("navHelpToggle"),shortcutDisableToggle=$("shortcutDisableToggle");

function syncHeaderHeight(){
  if(!cmdHeader)return;
  const h=Math.round(cmdHeader.offsetHeight||cmdHeader.getBoundingClientRect().height);
  if(h>0)document.documentElement.style.setProperty("--header-height",`${h}px`);
}
if(typeof ResizeObserver==="function"&&cmdHeader){
  new ResizeObserver(()=>syncHeaderHeight()).observe(cmdHeader);
}
syncHeaderHeight();

function clampSplitRatio(v){
  const n=Number(v);
  if(!Number.isFinite(n))return SPLIT_DEFAULT;
  return Math.round(Math.min(SPLIT_MAX,Math.max(SPLIT_MIN,n))*10)/10;
}
let splitRatio=SPLIT_DEFAULT;
try{const savedRatio=storage.getItem(SPLIT_RATIO_KEY);if(savedRatio!==null&&savedRatio!=="")splitRatio=clampSplitRatio(savedRatio)}catch{}
function applySplitRatio(pct,persist=false){
  splitRatio=clampSplitRatio(pct);
  if(workspace)workspace.style.setProperty("--split-left",`${splitRatio}%`);
  if(paneResizer)attr(paneResizer,"aria-valuenow",splitRatio);
  if(persist){try{storage.setItem(SPLIT_RATIO_KEY,String(splitRatio))}catch{}}
}
applySplitRatio(splitRatio,false);

if(paneResizer&&workspace){
  let dragActive=false,dragPointerId=null;
  const stopDrag=(persist=true)=>{
    if(!dragActive)return;
    dragActive=false;
    if(dragPointerId!==null){try{paneResizer.releasePointerCapture?.(dragPointerId)}catch{}}
    dragPointerId=null;
    paneResizer.classList.remove("is-dragging");
    document.body.classList.remove("is-resizing");
    if(persist)applySplitRatio(splitRatio,true);
  };
  on(paneResizer,"pointerdown",e=>{
    if(e.pointerType==="mouse"&&e.button!==0)return;
    e.preventDefault();
    dragActive=true;dragPointerId=e.pointerId;
    paneResizer.setPointerCapture?.(e.pointerId);
    paneResizer.classList.add("is-dragging");
    document.body.classList.add("is-resizing");
  });
  on(paneResizer,"pointermove",e=>{
    if(!dragActive)return;
    const rect=workspace.getBoundingClientRect();
    if(!rect.width)return;
    applySplitRatio(((e.clientX-rect.left)/rect.width)*100,false);
  });
  on(paneResizer,"pointerup",()=>stopDrag(true));
  on(paneResizer,"pointercancel",()=>stopDrag(true));
  on(paneResizer,"lostpointercapture",()=>stopDrag(true));
  on(paneResizer,"dblclick",e=>{e.preventDefault();applySplitRatio(SPLIT_DEFAULT,true)});
  on(paneResizer,"keydown",e=>{
    const step=e.shiftKey?5:2;
    let next=null;
    if(e.key==="ArrowLeft")next=splitRatio-step;
    else if(e.key==="ArrowRight")next=splitRatio+step;
    else if(e.key==="Home")next=SPLIT_MIN;
    else if(e.key==="End")next=SPLIT_MAX;
    if(next===null)return;
    e.preventDefault();
    applySplitRatio(next,true);
  });
}

let densityMode="comfortable";
try{const d=storage.getItem(DENSITY_KEY);if(d==="compact"||d==="comfortable")densityMode=d}catch{}
function updateDensityUi(){
  if(listPane)listPane.dataset.density=densityMode;
  if(densityBtn){
    attr(densityBtn,"aria-pressed",densityMode==="compact");
    densityBtn.textContent=tr(densityMode==="compact"?"filter.comfortable":"filter.compact");
  }
}
updateDensityUi();
if(densityBtn){
  on(densityBtn,"click",()=>{
    densityMode=densityMode==="compact"?"comfortable":"compact";
    try{storage.setItem(DENSITY_KEY,densityMode)}catch{}
    updateDensityUi();
  });
}

function focusableIn(c){return [...c.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])')].filter(el=>!el.hidden&&!el.closest("[hidden]")&&!el.inert)}
function trapFocus(c,e){
  if(e.key!=="Tab")return;
  const f=focusableIn(c);if(!f.length)return;
  const first=f[0],last=f[f.length-1];
  if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus()}
  else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}
}
const usableEl=el=>el instanceof HTMLElement&&el.isConnected!==false&&!el.inert&&el.offsetParent!==null;

const POPOVER_TRIGGERS={
  accountPopover:"syncTriggerBtn",
  exportPopover:"exportTriggerBtn",
  presetsPopover:"presetsTriggerBtn",
  historyPopover:"historyTriggerBtn",
  formPopover:"formFacetBtn",
  fieldPopover:"fieldFacetBtn",
};
let activePopoverId=null,popoverTrigger=null,sheetTrigger=null,shortcutHelpTrigger=null;

function syncOverlayBodyClass(){
  const anyOpen=Boolean(activePopoverId)||inspectorPane.classList.contains("sheet-open")||shortcutHelp.classList.contains("open");
  document.body.classList.toggle("overlay-open",anyOpen);
}
function closePopover(restoreFocus=true){
  if(!activePopoverId)return;
  const pop=$(activePopoverId),trgId=POPOVER_TRIGGERS[activePopoverId],trg=$(trgId);
  activePopoverId=null;
  if(pop){pop.hidden=true;pop.inert=true;attr(pop,"aria-hidden",true)}
  if(trg)attr(trg,"aria-expanded",false);
  popoverScrim.hidden=true;
  syncOverlayBodyClass();
  const focusTarget=restoreFocus?(usableEl(popoverTrigger)?popoverTrigger:trg):null;
  popoverTrigger=null;
  if(focusTarget&&usableEl(focusTarget))focusTarget.focus();
}
function openPopover(id,trigger){
  if(activePopoverId===id){closePopover();return}
  closePopover(false);
  closeShortcutHelp(false);
  closeMobileSheet(false);
  const pop=$(id);if(!pop)return;
  activePopoverId=id;
  popoverTrigger=usableEl(trigger)?trigger:$(POPOVER_TRIGGERS[id]);
  const trg=$(POPOVER_TRIGGERS[id]);if(trg)attr(trg,"aria-expanded",true);
  popoverScrim.hidden=false;pop.hidden=false;pop.inert=false;attr(pop,"aria-hidden",false);
  syncOverlayBodyClass();
  if(id==="accountPopover")prefetchAuth();
  if(id==="exportPopover")loadExportModule();
  if(id==="historyPopover"){updateHiddenManager();renderRecentExits(currentExited)}
  if(id==="presetsPopover")renderPresets();
  requestAnimationFrame(()=>{const f=focusableIn(pop);(f[0]||pop).focus()});
}
on(popoverScrim,"click",()=>closePopover());
for(const [popId,trgId] of Object.entries(POPOVER_TRIGGERS)){
  on($(trgId),"click",e=>openPopover(popId,e.currentTarget));
  on($(popId),"keydown",e=>{if(activePopoverId===popId)trapFocus($(popId),e)});
}
document.querySelectorAll("[data-close-popover]").forEach(b=>on(b,"click",()=>closePopover()));

function openMobileSheet(trigger){
  if(!isMobileViewport())return;
  closePopover(false);closeShortcutHelp(false);
  sheetTrigger=usableEl(trigger)?trigger:document.activeElement;
  inspectorPane.classList.add("sheet-open");attr(inspectorPane,"aria-modal",true);
  sheetScrim.classList.add("on");
  syncOverlayBodyClass();
  requestAnimationFrame(()=>($("inspectorCloseBtn")||focusableIn(inspectorPane)[0])?.focus());
}
function closeMobileSheet(restoreFocus=true){
  if(!inspectorPane.classList.contains("sheet-open"))return;
  inspectorPane.classList.remove("sheet-open");inspectorPane.removeAttribute("aria-modal");
  sheetScrim.classList.remove("on");
  syncOverlayBodyClass();
  const trg=sheetTrigger;sheetTrigger=null;
  if(restoreFocus&&usableEl(trg))trg.focus();
}
on(sheetScrim,"click",()=>closeMobileSheet());
on(inspectorPane,"keydown",e=>{if(inspectorPane.classList.contains("sheet-open"))trapFocus(inspectorPane,e)});
on(window,"resize",()=>{
  syncHeaderHeight();
  const nowMobile=isMobileViewport();
  if(!nowMobile&&inspectorPane.classList.contains("sheet-open"))closeMobileSheet(false);
  if(nowMobile!==wasMobileViewport){
    wasMobileViewport=nowMobile;
    for(const row of rowNodeCache.values())delete row.dataset.renderSig;
    if(REPOS.length)render({animate:false});
  }
});

let shortcutsDisabled=false;try{shortcutsDisabled=storage.getItem(SHORTCUTS_DISABLED_KEY)==="1"}catch{}
shortcutDisableToggle.checked=shortcutsDisabled;
function openShortcutHelp(trigger){
  if(shortcutHelp.classList.contains("open"))return;
  closePopover(false);closeMobileSheet(false);
  shortcutHelpTrigger=usableEl(trigger)?trigger:document.activeElement;
  shortcutHelp.classList.add("open");attr(shortcutHelp,"aria-hidden",false);shortcutHelp.inert=false;
  shortcutHelpScrim.classList.add("on");attr(navHelpToggle,"aria-expanded",true);
  syncOverlayBodyClass();shortcutHelpClose.focus();
}
function closeShortcutHelp(restoreFocus=true){
  if(!shortcutHelp.classList.contains("open"))return;
  shortcutHelp.classList.remove("open");attr(shortcutHelp,"aria-hidden",true);shortcutHelp.inert=true;
  shortcutHelpScrim.classList.remove("on");attr(navHelpToggle,"aria-expanded",false);
  syncOverlayBodyClass();
  const trg=shortcutHelpTrigger;shortcutHelpTrigger=null;
  if(restoreFocus&&usableEl(trg))trg.focus();
}
on(navHelpToggle,"click",e=>shortcutHelp.classList.contains("open")?closeShortcutHelp():openShortcutHelp(e.currentTarget));
on(shortcutHelpClose,"click",()=>closeShortcutHelp());
on(shortcutHelpScrim,"click",()=>closeShortcutHelp());
on(shortcutHelp,"keydown",e=>trapFocus(shortcutHelp,e));
on(shortcutDisableToggle,"change",e=>{shortcutsDisabled=e.currentTarget.checked;try{storage.setItem(SHORTCUTS_DISABLED_KEY,shortcutsDisabled?"1":"0")}catch{}});

on(document,"keydown",e=>{
  if(e.key==="Escape"){
    if(shortcutHelp.classList.contains("open")){e.preventDefault();closeShortcutHelp();return}
    if(activePopoverId){e.preventDefault();closePopover();return}
    if(inspectorPane.classList.contains("sheet-open")){e.preventDefault();closeMobileSheet();return}
  }
});

function syncUrl(mode="push"){
  const next=serializeState({...filterState,period,favOnly});
  if(next===location.search)return;
  const href=location.pathname+next+location.hash;
  if(mode==="replace")history.replaceState(null,"",href);else history.pushState(null,"",href);
}
function toggleFilter(key,id){
  const sel=new Set(filterState[key]);if(sel.has(id))sel.delete(id);else sel.add(id);
  filterState={...filterState,[key]:[...sel]};updateFilterUi();syncUrl();render({animate:true,resetScroll:true});
}
function renderFilterGroup(container,defs,key){
  container.innerHTML=defs.map(({id})=>`<button class="filter-chip" type="button" data-filter-id="${esc(id)}" aria-pressed="false"></button>`).join("");
  on(container,"click",e=>{const b=e.target.closest("[data-filter-id]");if(b)toggleFilter(key,b.dataset.filterId)});
}
const filterLabel=(kind,id)=>tr((kind==="fields"?FIELD_MESSAGE_KEYS:FORM_MESSAGE_KEYS).get(id));
renderFilterGroup($("fieldFilters"),fields,"fields");renderFilterGroup($("formFilters"),forms,"forms");

function activeFilterPillModel(){
  const pills=[];
  for(const id of filterState.fields)pills.push({kind:"fields",id,label:filterLabel("fields",id)});
  for(const id of filterState.forms)pills.push({kind:"forms",id,label:filterLabel("forms",id)});
  if(filterState.lang)pills.push({kind:"lang",id:filterState.lang,label:filterLabelLang(filterState.lang)});
  if(filterState.excludeAi)pills.push({kind:"excludeAi",id:"excludeAi",label:tr("field.excludeAi")});
  if(filterState.excludeDocs)pills.push({kind:"excludeDocs",id:"excludeDocs",label:tr("field.excludeDocs")});
  if(filterState.newOnly)pills.push({kind:"newOnly",id:"newOnly",label:tr("field.newOnly")});
  return pills;
}
const filterLabelLang=v=>v;
function renderActiveFilterPills(){
  const pills=activeFilterPillModel();
  const html=pills.map(p=>`<button type="button" class="filter-pill" data-remove-filter="${esc(p.kind)}" data-remove-id="${esc(p.id)}" aria-label="${esc(tr("filter.removePill",{name:p.label}))}"><span aria-hidden="true">${esc(p.label)}</span><span aria-hidden="true">×</span></button>`).join("");
  $("activeFilterPills").innerHTML=html;$("emptyFilterPills").innerHTML=html;
  $("activeFilterPillsBar").hidden=pills.length===0;
}
function removeActiveFilter(kind,id){
  if(kind==="fields"||kind==="forms"){toggleFilter(kind,id);return}
  if(kind==="lang")filterState={...filterState,lang:""};
  else if(kind==="excludeAi")filterState={...filterState,excludeAi:false};
  else if(kind==="excludeDocs")filterState={...filterState,excludeDocs:false};
  else if(kind==="newOnly")filterState={...filterState,newOnly:false};
  else return;
  updateFilterUi();syncUrl();render({animate:true,resetScroll:true});
}

function updateFacetCountsUi(){
  const sumMap=summariesByLocale.get(siteI18n.locale)||null;
  const counts=computeFacetCounts(REPOS,{...filterState,period,favOnly},favSet,hiddenSet,sumMap);
  $("excludeAiCount").textContent=`(${counts.excludeAi})`;
  $("excludeDocsCount").textContent=`(${counts.excludeDocs})`;
  $("newOnlyCount").textContent=`(${counts.newOnly})`;
  $("favOnlyCount").textContent=`(${counts.favorites})`;
  document.querySelectorAll("#fieldFilters [data-filter-id]").forEach(b=>{
    const id=b.dataset.filterId;
    b.textContent=`${filterLabel("fields",id)} (${counts.fields[id]??0})`;
  });
  document.querySelectorAll("#formFilters [data-filter-id]").forEach(b=>{
    const id=b.dataset.filterId;
    b.textContent=`${filterLabel("forms",id)} (${counts.forms[id]??0})`;
  });
}

const setConflict=(btn,c,key)=>{btn.disabled=c;btn.title=c?tr(key):""};
const clearFilterBarStatus=()=>{const s=$("filterBarStatus");s.textContent="";delete s.dataset.tone};
function updateFilterUi(){
  $("q").value=filterState.q;langSel.value=filterState.lang;sortSel.value=filterState.sort;
  sortSel.querySelector('[value="gain"]').disabled=period==="all";
  attr($("excludeAi"),"aria-pressed",filterState.excludeAi);
  attr($("excludeDocs"),"aria-pressed",filterState.excludeDocs);
  attr($("newOnly"),"aria-pressed",filterState.newOnly);
  attr($("favOnlyBtn"),"aria-pressed",favOnly);
  const aiSel=filterState.fields.includes("ai-ml");
  setConflict($("excludeAi"),aiSel&&!filterState.excludeAi,"filter.conflictExcludeAi");
  document.querySelectorAll("[data-filter-id]").forEach(b=>{
    const key=b.closest("#fieldFilters")?"fields":"forms";
    attr(b,"aria-pressed",filterState[key].includes(b.dataset.filterId));
    setConflict(b,key==="fields"&&b.dataset.filterId==="ai-ml"&&filterState.excludeAi&&!aiSel,"filter.conflictAiField");
  });
  seg.querySelectorAll("button").forEach(b=>attr(b,"aria-pressed",b.dataset.period===period));
  lensSeg.querySelectorAll("button").forEach(b=>attr(b,"aria-pressed",b.dataset.lens===activeLens));
  const fCount=filterState.forms.length,flCount=filterState.fields.length;
  $("formFacetCount").hidden=!fCount;$("formFacetCount").textContent=fCount?String(fCount):"";
  attr($("formFacetBtn"),"aria-pressed",fCount>0);
  $("fieldFacetCount").hidden=!flCount;$("fieldFacetCount").textContent=flCount?String(flCount):"";
  attr($("fieldFacetBtn"),"aria-pressed",flCount>0);
  if(searchClearBtn)searchClearBtn.hidden=!filterState.q;
  renderActiveFilterPills();updateFacetCountsUi();clearFilterBarStatus();syncHeaderHeight();
}
function applyFilterState(next){filterState=next;period=next.period;favOnly=next.favOnly;updateFilterUi();render({animate:true,resetScroll:true})}

function setPeriod(p){
  const nextSort=p==="all"&&filterState.sort==="gain"?"trending":filterState.sort;
  period=p;filterState={...filterState,period:p,sort:nextSort};
  updateFilterUi();syncUrl();render({animate:true,resetScroll:true});
}
on(seg,"click",e=>{const next=periodFromButton(e.target.closest("button"));if(next)setPeriod(next)});
on(lensSeg,"click",e=>{
  const b=e.target.closest("button[data-lens]");if(!b)return;
  const next=b.dataset.lens;if(!VALID_LENSES.has(next)||next===activeLens)return;
  activeLens=next;try{sessionStorage.setItem(LENS_KEY,next)}catch{}
  ensureSummaries(siteI18n.locale);
  updateFilterUi();
  render({animate:true});
});

const repoLabel=slug=>{const idx=repoIndexBySlug.get(slug);return idx!==undefined?REPOS[idx].name:slug};
function updateHiddenManager(){
  const slugs=[...hiddenSet];
  $("hiddenRepoCount").textContent=tr("hidden.count",{count:slugs.length});
  $("restoreAllHiddenBtn").disabled=!slugs.length;
  $("hiddenRepoList").innerHTML=slugs.map(slug=>`<div class="hidden-repo-row"><span class="hidden-repo-name">${esc(repoLabel(slug))}</span><button class="hidden-restore" type="button" data-restore-hidden="${esc(slug)}" aria-label="${esc(tr("hidden.restoreRepo",{name:repoLabel(slug)}))}">${esc(tr("common.restore"))}</button></div>`).join("");
  const badge=$("hiddenCountBadge");badge.hidden=!slugs.length;badge.textContent=slugs.length?String(slugs.length):"";
}
function renderRecentExits(exited=currentExited){
  currentExited=Array.isArray(exited)?exited:[];
  const valid=currentExited.filter(item=>isValidSlug(item?.slug));
  $("recentExitsList").innerHTML=valid.length?valid.map(item=>`<a class="recent-exit-link" href="https://github.com/${esc(item.slug)}" target="_blank" rel="noopener">${esc(repoLabel(item.slug))} ↗</a>`).join(""):`<p class="popover-note">${esc(tr("exits.empty"))}</p>`;
}
function showHiddenNotice(msg,{undoSlug=null,tone=""}={}){
  const n=$("hiddenNotice");lastHiddenSlug=undoSlug;$("hiddenNoticeText").textContent=msg;
  $("undoHideBtn").hidden=!undoSlug;n.dataset.tone=tone;n.hidden=false;scheduleScrollTopUpdate();
}
function dismissHiddenNotice(){lastHiddenSlug=null;$("hiddenNotice").hidden=true;scheduleScrollTopUpdate()}
function hideRepository(slug,focusUndo=false){
  const idx=repoIndexBySlug.get(slug);if(idx===undefined)return;
  try{
    const already=hiddenSet.has(slug),saved=HiddenRepos.hide(storage,slug);hiddenSet=new Set(saved);if(already)return;
    if(pinnedSlugs.includes(slug)){pinnedSlugs=pinnedSlugs.filter(s=>s!==slug);persistPins()}
    if(selectedSlug===slug)selectedSlug=null;
    pinLimitNotice=false;
    if(isMobileViewport())closeMobileSheet(false);
    render({animate:true});
    showHiddenNotice(tr("hidden.didHide",{name:REPOS[idx].name}),{undoSlug:slug});
    if(focusUndo)requestAnimationFrame(()=>$("undoHideBtn").focus());
  }catch{showHiddenNotice(tr("hidden.saveError"),{tone:"error"})}
}
function restoreRepository(slug,{focusRow=false,focusManager=false}={}){
  try{
    hiddenSet=new Set(HiddenRepos.restore(storage,slug));
    render({animate:true});
    if(focusRow)dismissHiddenNotice();else showHiddenNotice(tr("hidden.didRestore",{name:repoLabel(slug)}));
    requestAnimationFrame(()=>{
      if(focusRow){
        selectedSlug=slug;pinLimitNotice=false;renderInspector();
        const row=rowNodeCache.get(slug);if(row?.isConnected)row.focus();
      }else if(focusManager)(document.querySelector(".hidden-restore")||document.querySelector("#historyPopover .popover-close")).focus();
    });
  }catch{showHiddenNotice(tr("hidden.saveError"),{tone:"error"})}
}

const summaryAvailable=s=>Boolean(s&&["goal","usage","pros","cons","fit"].every(k=>typeof s[k]==="string"&&s[k].trim()));
function ensureSummaries(locale){
  const target=SUPPORTED_LOCALES.includes(locale)?locale:"en";
  if(summariesByLocale.has(target))return Promise.resolve(summariesByLocale.get(target));
  if(summariesInflight.has(target))return summariesInflight.get(target);
  summariesState.set(target,"loading");
  const req=fetch(`data/summaries/${target}.json`)
    .then(res=>res.ok?res.json():Promise.reject(new Error(`summaries HTTP ${res.status}`)))
    .then(p=>{
      const map=p?.summaries&&typeof p.summaries==="object"?p.summaries:{};
      summariesByLocale.set(target,map);summariesState.set(target,"ready");
      if(target===siteI18n.locale&&REPOS.length){render({animate:false})}
      return map;
    })
    .catch(()=>{summariesState.set(target,"error");if(target===siteI18n.locale&&REPOS.length)renderInspector();return null})
    .finally(()=>summariesInflight.delete(target));
  summariesInflight.set(target,req);return req;
}

function lensProjection(repo){
  const locale=siteI18n.locale,sum=summariesByLocale.get(locale)?.[repo.slug],held=repo.summary_status==="held";
  const loading=summariesState.get(locale)==="loading";
  if(activeLens==="goal"){
    const text=(!held&&typeof sum?.goal==="string"&&sum.goal.trim())?sum.goal:(repo.desc||"");
    return {text,isCli:false,isMuted:!text};
  }
  if(activeLens==="fit"){
    if(held)return {text:tr("summary.heldShort"),isCli:false,isMuted:true};
    if(typeof sum?.fit==="string"&&sum.fit.trim())return {text:sum.fit,isCli:false,isMuted:false};
    return {text:tr(loading?"tooltip.loading":"summary.unavailableShort"),isCli:false,isMuted:true};
  }
  if(activeLens==="cons"){
    if(held)return {text:tr("summary.heldShort"),isCli:false,isMuted:true};
    if(typeof sum?.cons==="string"&&sum.cons.trim())return {text:sum.cons,isCli:false,isMuted:false};
    return {text:tr(loading?"tooltip.loading":"summary.unavailableShort"),isCli:false,isMuted:true};
  }
  const cli=extractCliCommand(repo,held?null:sum);
  return cli?{text:cli,isCli:true,isMuted:false}:{text:tr("lens.cliUnavailable"),isCli:false,isMuted:true};
}

function formatHealthParts(repo){
  const h=multiSignalHealth(repo,catalogRefDate);
  const relTag=typeof repo.release_tag==="string"&&repo.release_tag.trim()?repo.release_tag.trim():null;
  const relText=relTag||(h.releaseText?tr("repo.releaseDate",{date:h.releaseText}):null);
  const statusBase=tr(`health.${h.tier}`);
  const statusText=h.score!==null?tr("inspector.healthScore",{status:statusBase,score:h.score}):statusBase;
  const licenseText=h.licenseText||tr("inspector.noLicense");
  return {tier:h.tier,relText,licenseText,statusBase,statusText,isDocsList:h.isDocsList,pushedAt:h.pushedAt};
}

function persistPins(){
  try{sessionStorage.setItem(PINNED_KEY,JSON.stringify(pinnedSlugs))}catch{}
}
function togglePin(slug){
  if(!isValidSlug(slug))return;
  pinLimitNotice=false;
  if(pinnedSlugs.includes(slug)){
    pinnedSlugs=pinnedSlugs.filter(s=>s!==slug);
    persistPins();
    render({animate:false});
    return;
  }
  if(pinnedSlugs.length>=3){
    pinLimitNotice=true;
    renderInspector();
    showHiddenNotice(tr("inspector.pinLimit"));
    return;
  }
  pinnedSlugs=[...pinnedSlugs,slug];
  if(pinnedSlugs.length>=2)matrixPeekSingle=false;
  persistPins();
  render({animate:false});
}

function applyStaticPlaceholders(){
  const total=REPOS.length;
  $("pulseVisible").textContent=tr("pulse.repos",{visible:total?currentVisibleRepos.length:"00",total:total||"00"});
  if(!total){
    $("pulseNew").textContent=tr("pulse.newEntries",{count:0});
    $("pulseNonAi").textContent=tr("pulse.nonAi",{count:"00"});
    $("pulseTopGain").textContent=tr("pulse.topGain",{gain:"0,000"});
    $("compareBadgeBtn").textContent=tr("pulse.ranked",{count:"00"});
  }
  const qInput=$("q");
  qInput.placeholder=total?tr("header.searchPlaceholder").replace("repos",`${total} repos`):tr("header.searchPlaceholder");
}

function updatePulseStrip(visibleItems){
  const total=REPOS.length,visible=visibleItems.length;
  const newCount=REPOS.filter(r=>r.membership_status==="new").length;
  const nonAiCount=REPOS.filter(r=>matchesRepo(r,{excludeAi:true})).length;
  const gainPeriod=period==="all"?"daily":period;
  const gains=REPOS.map(r=>periodGain(r,gainPeriod)).filter(v=>Number.isFinite(v));
  const maxGain=gains.length?Math.max(...gains):0;
  $("pulseVisible").textContent=tr("pulse.repos",{visible,total});
  $("pulseNew").textContent=tr("pulse.newEntries",{count:newCount});
  $("pulseNonAi").textContent=tr("pulse.nonAi",{count:nonAiCount});
  $("pulseTopGain").textContent=tr("pulse.topGain",{gain:fmtNum(maxGain)});
  const cmpBtn=$("compareBadgeBtn");
  if(pinnedSlugs.length>=2){
    cmpBtn.textContent=tr("matrix.compareBtn",{count:pinnedSlugs.length});
    cmpBtn.dataset.hasPins="true";
  }else if(pinnedSlugs.length===1){
    cmpBtn.textContent=tr("pulse.pinnedCount",{count:1});
    cmpBtn.dataset.hasPins="true";
  }else{
    cmpBtn.textContent=tr("pulse.ranked",{count:visible});
    cmpBtn.dataset.hasPins="false";
  }
  const qInput=$("q");
  qInput.placeholder=total?tr("header.searchPlaceholder").replace("repos",`${total} repos`):tr("header.searchPlaceholder");
}

function updateVisitHeading(){
  const h=$("listHeading");
  if(!visitSummary.previousVisitAt||!currentVisibleRepos.length){h.textContent=tr("visit.heading");return}
  const date=visitSummary.previousVisitAt.slice(0,10);
  h.textContent=visitSummary.newSlugs.length?tr("visit.newSince",{count:visitSummary.newSlugs.length,date}):tr("visit.noneSince",{date});
}

function buildRowHtml(repo,rankNum,gainVal,unit,faved,pinIdx,entry){
  const mem=MEMBERSHIP_STATUS.get(repo.slug.toLowerCase());
  const badges=badgeModel(repo,SIGNALS.get(repo.slug)||repo.signal||null,period);
  const h=formatHealthParts(repo);
  const proj=lensProjection(repo);
  const safeColor=HEX_COLOR_RE.test(repo.color||"")?repo.color:"#8D90A0";
  const cls=classifyRepo(repo);
  const tags=[];
  if(repo.lang)tags.push(`<span class="mono-tag"><svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true"><circle cx="4" cy="4" r="4" fill="${esc(safeColor)}"/></svg><span class="mono-tag-text">${esc(repo.lang)}</span></span>`);
  for(const fId of cls.forms)tags.push(`<span class="mono-tag"><span class="mono-tag-text">${esc(filterLabel("forms",fId))}</span></span>`);
  for(const flId of cls.fields)if(flId!=="ai-ml")tags.push(`<span class="mono-tag"><span class="mono-tag-text">${esc(filterLabel("fields",flId))}</span></span>`);
  const visibleTags=tags.slice(0,2),extraCount=tags.length-visibleTags.length;
  const sparkW=isMobileViewport()?52:78,sparkH=isMobileViewport()?20:22;
  const deltaText=Number.isFinite(gainVal)?`+${fmtNum(gainVal)}`:"-";
  const pinLabel=pinIdx>=0?tr("inspector.unpin"):tr("inspector.pin");
  const favLabel=tr(faved?"repo.favoriteRemove":"repo.favoriteAdd",{name:repo.name});
  const statusBadges=[];
  if(pinIdx>=0)statusBadges.push(`<span class="badge-pill badge-pin">PIN ${pinIdx+1}</span>`);
  if(mem==="new")statusBadges.push(`<span class="badge-pill badge-new">${esc(tr("badges.newLabel"))}</span>`);
  else if(mem==="reentered")statusBadges.push(`<span class="badge-pill badge-reentered">${esc(tr("badges.reenteredLabel"))}</span>`);
  if(badges.hot)statusBadges.push(`<span class="badge-pill badge-hot">HOT</span>`);
  if(newSinceLastVisit.has(repo.slug))statusBadges.push(`<span class="badge-pill badge-visit">${esc(tr("visit.badge"))}</span>`);
  if(badges.streakDays)statusBadges.push(`<span class="badge-pill badge-streak">${SVG_STREAK}${badges.streakDays}</span>`);
  const visibleBadges=statusBadges.slice(0,2);
  return `<div class="row-main"><div class="row-top"><span class="row-rank">#${String(rankNum).padStart(2,"0")}</span>${visibleBadges.join("")}<span class="row-name" lang="en">${esc(repo.slug)}</span><span class="row-health" data-tier="${esc(h.tier)}">${esc(h.relText?`${h.relText} · ${h.statusBase}`:h.statusBase)}</span></div><p class="row-lens-line${proj.isCli?" is-cli":""}${proj.isMuted?" is-muted":""}">${esc(proj.text)}</p><div class="row-tags">${visibleTags.join("")}${extraCount>0?`<span class="mono-tag mono-tag-overflow">+${extraCount}</span>`:""}</div></div><div class="row-right"><div class="row-spark-slot" data-spark-slug="${esc(repo.slug)}">${compactSparklineHtml(entry,repo,sparkW,sparkH,tr)}</div><div class="row-stats"><div class="row-delta${Number.isFinite(gainVal)?"":" is-empty"}" title="${esc(unit)}">${esc(deltaText)}</div><div class="row-stars">${fmtNum(repo.stars)} ${SVG_STAR_MINI}</div></div><div class="row-actions"><button type="button" class="row-action-btn pin-btn" data-pin-slug="${esc(repo.slug)}" aria-label="${esc(pinLabel)} ${esc(repo.slug)}" aria-pressed="${pinIdx>=0}">${SVG_PIN}</button><button type="button" class="row-action-btn favbtn" data-slug="${esc(repo.slug)}" aria-label="${esc(favLabel)}" aria-pressed="${faved}"${favoriteBusy?" disabled":""}>${faved?SVG_STAR_FILLED:SVG_STAR_OUTLINE}</button></div></div>`;
}

function getOrUpdateRowNode(repo,rankNum,gainPeriod,unit){
  const slug=repo.slug;
  let el=rowNodeCache.get(slug);
  if(!el){
    el=document.createElement("article");
    el.className="repo-row";
    el.tabIndex=0;
    el.dataset.slug=slug;
    rowNodeCache.set(slug,el);
  }
  const idx=repoIndexBySlug.get(slug);
  el.dataset.idx=String(idx);
  const faved=favSet.has(slug),pinIdx=pinnedSlugs.indexOf(slug),isSelected=selectedSlug===slug;
  const gainVal=periodGain(repo,gainPeriod),entry=historyBySlug?historyBySlug.get(slug):null;
  el.classList.toggle("is-selected",isSelected);
  el.classList.toggle("is-pinned",pinIdx>=0);
  attr(el,"aria-current",isSelected?"true":"false");
  attr(el,"aria-label",tr("repo.aria",{name:repo.name}));
  attr(el,"aria-keyshortcuts","Delete");
  const sig=[siteI18n.locale,activeLens,period,rankNum,faved,pinIdx,isSelected,favoriteBusy,Boolean(entry),isMobileViewport(),summariesState.get(siteI18n.locale)||""].join("|");
  if(el.dataset.renderSig!==sig){
    el.innerHTML=buildRowHtml(repo,rankNum,gainVal,unit,faved,pinIdx,entry);
    el.dataset.renderSig=sig;
  }
  return el;
}

function renderHist(){
  const sparkW=isMobileViewport()?52:78,sparkH=isMobileViewport()?20:22;
  for(const el of list.querySelectorAll(".row-spark-slot[data-spark-slug]")){
    const slug=el.dataset.sparkSlug,idx=repoIndexBySlug.get(slug),repo=idx!==undefined?REPOS[idx]:null;
    if(!repo)continue;
    el.innerHTML=compactSparklineHtml(historyBySlug?.get(slug),repo,sparkW,sparkH,tr);
    const row=el.closest(".repo-row");if(row)delete row.dataset.renderSig;
  }
  renderInspector();
}

function render({animate=false,resetScroll=false}={}){
  list.classList.add("rendered");
  const sumMap=summariesByLocale.get(siteI18n.locale)||null;
  let items=REPOS.filter(r=>matchesRepo(r,filterState,sumMap?.[r.slug]||null));
  if(favOnly)items=items.filter(r=>favSet.has(r.slug));
  const matched=items.length;
  items=sortRepos(HiddenRepos.filterRepos(items,hiddenSet),filterState.sort,period);
  currentVisibleRepos=items;

  if(!selectedSlug||!items.some(r=>r.slug===selectedSlug)){
    selectedSlug=items[0]?.slug||null;
  }

  const hiddenOnly=!items.length&&matched>0;
  empty.hidden=items.length>0;
  $("emptyText").textContent=hiddenOnly?tr("empty.hiddenAll"):tr("empty.default");
  $("emptyResetBtn").hidden=hiddenOnly;
  $("emptyManageHiddenBtn").hidden=!hiddenOnly;

  updateHiddenManager();
  updateFacetCountsUi();
  updatePulseStrip(items);
  updateVisitHeading();

  const gainPeriod=period==="all"?"daily":period;
  const unit=tr(gainPeriod==="daily"?"period.today":gainPeriod==="weekly"?"period.thisWeek":"period.thisMonth");
  const nodes=items.map((r,i)=>getOrUpdateRowNode(r,i+1,gainPeriod,unit));

  runViewUpdate(()=>{list.replaceChildren(...nodes);if(resetScroll){const pl=list.closest(".pane-list");if(pl)pl.scrollTop=0;if(typeof window.scrollTo==="function"&&window.scrollY>0)window.scrollTo(0,0)}},animate);
  renderInspector();
}

function buildDossierHtml(repo){
  const locale=siteI18n.locale,bundle=summariesByLocale.get(locale),s=bundle?.[repo.slug];
  const held=repo.summary_status==="held";
  const cli=extractCliCommand(repo,held?null:s);
  const cliBar=cli
    ?`<div class="cli-bar"><code class="cli-code">${esc(cli)}</code><button type="button" class="cli-copy-btn" id="copyCliBtn" data-cli="${esc(cli)}">${SVG_COPY}<span>${esc(tr("inspector.copyCli"))}</span></button></div>`
    :"";

  let dossierCards="";
  if(held){
    dossierCards=`<div class="dossier-grid"><div class="dossier-card dossier-card-held" role="status"><span class="dossier-label dossier-label-cons">${esc(tr("summary.heldShort"))}</span><p class="dossier-prose">${esc(tr("tooltip.held"))} ${esc(tr("tooltip.heldRetry"))}</p></div><div class="dossier-card dossier-card-full dossier-card-goal"><span class="dossier-label">${esc(tr("tooltip.goal"))}</span><p class="dossier-prose">${formatInlineCode(repo.desc||"",esc)}</p></div></div>`;
  }else if(!bundle&&summariesState.get(locale)==="loading"){
    dossierCards=`<div class="dossier-grid"><div class="dossier-card dossier-card-full"><p class="dossier-prose" role="status">${esc(tr("tooltip.loading"))}</p></div></div>`;
  }else if(!summaryAvailable(s)){
    dossierCards=`<div class="dossier-grid"><div class="dossier-card dossier-card-full dossier-card-goal"><span class="dossier-label">${esc(tr("tooltip.goal"))}</span><p class="dossier-prose">${formatInlineCode(repo.desc||tr("tooltip.unavailable"),esc)}</p></div></div>`;
  }else{
    dossierCards=`<div class="dossier-grid"><div class="dossier-card dossier-card-full dossier-card-goal"><span class="dossier-label">${esc(tr("tooltip.goal"))}</span><p class="dossier-prose">${formatInlineCode(s.goal,esc)}</p></div><div class="dossier-card"><span class="dossier-label">${esc(tr("tooltip.usage"))}</span><p class="dossier-prose">${formatInlineCode(s.usage,esc)}</p></div><div class="dossier-card"><span class="dossier-label dossier-label-pros">${esc(tr("tooltip.pros"))}</span><p class="dossier-prose">${formatInlineCode(s.pros,esc)}</p></div><div class="dossier-card"><span class="dossier-label dossier-label-cons">${esc(tr("tooltip.cons"))}</span><p class="dossier-prose">${formatInlineCode(s.cons,esc)}</p></div><div class="dossier-card"><span class="dossier-label">${esc(tr("tooltip.fit"))}</span><p class="dossier-prose">${formatInlineCode(s.fit,esc)}</p></div></div><p class="dossier-ai-note">${esc(tr("tooltip.aiNote"))}</p>`;
  }

  const entry=historyBySlug?historyBySlug.get(repo.slug):null;
  const traj=historyLoadError
    ?`<div class="trajectory-card trajectory-card-empty"><div class="trajectory-head"><span class="trajectory-title">${esc(tr("inspector.trajectoryTitle"))}</span><span class="trajectory-metrics">${esc(tr("history.failed"))}</span></div></div>`
    :inspectorTrajectoryHtml(repo.slug,entry,repo,period,tr);

  return `${cliBar}${dossierCards}${traj}`;
}

function buildSingleInspectorHtml(repo){
  const rankIdx=currentVisibleRepos.findIndex(r=>r.slug===repo.slug);
  const rankStr=rankIdx>=0?`#${String(rankIdx+1).padStart(2,"0")}`:"";
  const h=formatHealthParts(repo);
  const pinIdx=pinnedSlugs.indexOf(repo.slug),isPinned=pinIdx>=0,faved=favSet.has(repo.slug);
  const gainPeriod=period==="all"?"daily":period,gainVal=periodGain(repo,gainPeriod);
  const metaBits=[
    repo.lang||null,
    h.relText||tr("inspector.noRelease"),
    h.licenseText,
    h.isDocsList?tr("inspector.docsList"):null,
    `${fmtNum(repo.stars)} ${tr("repo.totalStars")}`,
    Number.isFinite(gainVal)?`+${fmtNum(gainVal)}`:null,
    `${fmtNum(repo.forks)} ${tr("repo.forks")}`,
  ].filter(Boolean);

  const tabSumActive=activeInspectorTab==="summary";
  const bodyHtml=tabSumActive
    ?buildDossierHtml(repo)
    :`<div class="readme-toolbar"><div class="readme-variant-tabs" id="readmeVariantTabs"></div><a class="ins-btn" id="readmeDirectLink" href="https://github.com/${esc(repo.slug)}" target="_blank" rel="noopener noreferrer">${esc(tr("readme.direct"))}</a></div><div class="readme-body" id="readmeBody" role="region" aria-live="polite">${esc(tr("readme.loading"))}</div>`;

  return `<div class="inspector-head"><div class="inspector-title-row"><div class="inspector-title-wrap"><div class="inspector-heading-line">${rankStr?`<span class="inspector-rank">${esc(rankStr)}</span>`:""}<h2 class="inspector-title" lang="en">${esc(repo.slug)}</h2><button type="button" class="slug-copy-btn" id="copySlugBtn" data-copy-slug="${esc(repo.slug)}" aria-label="${esc(tr("inspector.copySlug"))}" title="${esc(tr("inspector.copySlug"))}">${SVG_COPY}<span class="slug-copy-label" hidden>${esc(tr("inspector.copiedSlug"))}</span></button><span class="inspector-health-pill" data-tier="${esc(h.tier)}">${esc(h.statusText)}</span></div><div class="inspector-meta-line">${metaBits.map(b=>`<span>${esc(b)}</span>`).join('<span aria-hidden="true">·</span>')}</div></div><div class="inspector-actions"><button type="button" class="ins-btn" id="insPinBtn" data-pin-slug="${esc(repo.slug)}" aria-pressed="${isPinned}">${SVG_PIN}<span>${esc(isPinned?`${tr("inspector.unpin")} (${pinIdx+1}/3)`:`${tr("inspector.pin")} (${pinnedSlugs.length}/3)`)}</span></button><button type="button" class="ins-btn ins-fav-btn" id="insFavBtn" data-slug="${esc(repo.slug)}" aria-pressed="${faved}"${favoriteBusy?" disabled":""}>${faved?SVG_STAR_FILLED:SVG_STAR_OUTLINE}<span>${esc(tr("repo.favorite"))}</span></button><button type="button" class="ins-btn" id="insHideBtn" data-hide-slug="${esc(repo.slug)}">${esc(tr("inspector.hide"))}</button><a class="ins-btn ins-btn-primary" href="https://github.com/${esc(repo.slug)}" target="_blank" rel="noopener noreferrer">${esc(tr("readme.github"))}</a><button type="button" class="ins-btn ins-close-btn" id="inspectorCloseBtn" aria-label="${esc(tr("tooltip.close"))}">${SVG_CLOSE}</button></div></div><div class="inspector-tabs-row"><div class="inspector-tablist" role="tablist" aria-label="${esc(tr("tooltip.dialog"))}"><button type="button" class="inspector-tab" role="tab" data-inspector-tab="summary" aria-selected="${tabSumActive}">${esc(tr("inspector.tabSummary"))}</button><button type="button" class="inspector-tab" role="tab" data-inspector-tab="readme" aria-selected="${!tabSumActive}">${esc(tr("inspector.tabReadme"))}</button></div><span class="inspector-source-note">${esc(repo.pushed_at?`${tr("repo.commit")} ${repo.pushed_at}`:"")}</span></div></div><div class="inspector-body">${pinLimitNotice?`<div class="inspector-notice" role="status">${esc(tr("inspector.pinLimit"))}</div>`:""}${bodyHtml}</div>`;
}

function buildMatrixHtml(pinnedRepos){
  const locale=siteI18n.locale,sumMap=summariesByLocale.get(locale)||{};
  const gainPeriod=period==="all"?"daily":period;
  const cols=pinnedRepos.map(r=>{
    const rankIdx=currentVisibleRepos.findIndex(v=>v.slug===r.slug);
    const rankStr=rankIdx>=0?`#${String(rankIdx+1).padStart(2,"0")}`:"-";
    const held=r.summary_status==="held",s=held?null:(sumMap[r.slug]||null);
    const cli=extractCliCommand(r,s);
    const h=formatHealthParts(r);
    const gainVal=periodGain(r,gainPeriod);
    const entry=historyBySlug?historyBySlug.get(r.slug):null;
    const fallbackText=held?tr("summary.heldShort"):(summariesState.get(locale)==="loading"?tr("tooltip.loading"):tr("summary.unavailableShort"));
    return {
      repo:r,rankStr,cli,
      goal:(s?.goal&&!held)?s.goal:(r.desc||fallbackText),
      pros:(s?.pros&&!held)?s.pros:fallbackText,
      cons:(s?.cons&&!held)?s.cons:fallbackText,
      fit:(s?.fit&&!held)?s.fit:fallbackText,
      health:h,gainVal,entry,
    };
  });

  const colHeads=cols.map(c=>`<th scope="col" class="matrix-col-head"><div class="matrix-col-head-inner"><div><div class="matrix-col-rank">${esc(c.rankStr)}</div><div class="matrix-col-slug" lang="en">${esc(c.repo.slug)}</div></div><div class="matrix-col-tools"><a class="matrix-col-link" href="https://github.com/${esc(c.repo.slug)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(c.repo.slug)} ${esc(tr("readme.github"))}">↗</a><button type="button" class="matrix-unpin-btn" data-pin-slug="${esc(c.repo.slug)}" aria-label="${esc(tr("inspector.unpin"))} ${esc(c.repo.slug)}">×</button></div></div></th>`).join("");

  return `<div class="matrix-wrap"><div class="matrix-head"><div class="matrix-title-cluster"><h2 class="matrix-title">${esc(tr("matrix.title"))}</h2><span class="matrix-pinned-badge">${esc(tr("matrix.pinnedBadge",{count:cols.length}))}</span></div><div class="matrix-actions"><button type="button" class="ins-btn" id="matrixBackSingleBtn">${esc(tr("matrix.backToSingle"))}</button><button type="button" class="ins-btn" id="matrixClearPinsBtn">${esc(tr("matrix.clearPins"))}</button><button type="button" class="ins-btn ins-btn-primary" id="matrixExportBtn">${esc(tr("matrix.export"))}</button><button type="button" class="ins-btn ins-close-btn" id="inspectorCloseBtn" aria-label="${esc(tr("tooltip.close"))}">${SVG_CLOSE}</button></div></div><p class="matrix-status" id="matrixStatus" role="status" aria-live="polite" ${lastMatrixExportMsg?"":"hidden"}>${esc(lastMatrixExportMsg)}</p><div class="matrix-scroll"><table class="matrix-table"><thead><tr><th scope="col" class="matrix-th-dim">${esc(tr("matrix.dimension"))}</th>${colHeads}</tr></thead><tbody><tr><th scope="row" class="matrix-th-dim">${esc(tr("matrix.cli"))}</th>${cols.map(c=>`<td>${c.cli?`<div class="matrix-cli-cell"><code class="matrix-cli-code">${esc(c.cli)}</code><button type="button" class="cli-copy-btn matrix-copy-btn" data-cli="${esc(c.cli)}">${SVG_COPY}<span>${esc(tr("inspector.copyCli"))}</span></button></div>`:`<span class="pulse-muted">${esc(tr("lens.cliUnavailable"))}</span>`}</td>`).join("")}</tr><tr><th scope="row" class="matrix-th-dim">${esc(tr("matrix.goal"))}</th>${cols.map(c=>`<td>${formatInlineCode(c.goal,esc)}</td>`).join("")}</tr><tr><th scope="row" class="matrix-th-dim matrix-th-pros">${esc(tr("matrix.pros"))}</th>${cols.map(c=>`<td>${formatInlineCode(c.pros,esc)}</td>`).join("")}</tr><tr><th scope="row" class="matrix-th-dim matrix-th-cons">${esc(tr("matrix.cons"))}</th>${cols.map(c=>`<td>${formatInlineCode(c.cons,esc)}</td>`).join("")}</tr><tr><th scope="row" class="matrix-th-dim">${esc(tr("matrix.fit"))}</th>${cols.map(c=>`<td>${formatInlineCode(c.fit,esc)}</td>`).join("")}</tr><tr><th scope="row" class="matrix-th-dim">${esc(tr("matrix.releaseLicense"))}</th>${cols.map(c=>`<td><div class="matrix-health-main">${esc(c.health.relText||tr("inspector.noRelease"))} · ${esc(c.health.statusText)}</div><div class="matrix-health-sub">${esc(c.health.licenseText)}${c.health.pushedAt?` · ${esc(c.health.pushedAt)}`:""}</div></td>`).join("")}</tr><tr><th scope="row" class="matrix-th-dim">${esc(tr("matrix.trajectory"))}</th>${cols.map(c=>`<td><div class="matrix-traj-cell">${compactSparklineHtml(c.entry,c.repo,104,28,tr)}<div class="matrix-traj-nums"><div class="row-delta">${Number.isFinite(c.gainVal)?`+${fmtNum(c.gainVal)}`:"-"}</div><div class="row-stars">${fmtNum(c.repo.stars)} ${SVG_STAR_MINI}</div></div></div></td>`).join("")}</tr></tbody></table></div></div>`;
}

function renderInspector(){
  if(!REPOS.length)return;
  const validPinnedRepos=pinnedSlugs.map(slug=>{const i=repoIndexBySlug.get(slug);return i!==undefined&&!hiddenSet.has(slug)?REPOS[i]:null}).filter(Boolean);
  const matrixMode=validPinnedRepos.length>=2&&!matrixPeekSingle;
  if(matrixMode){
    const pinRanks=validPinnedRepos.map(r=>currentVisibleRepos.findIndex(v=>v.slug===r.slug)).join(",");
    const mSig=["matrix",siteI18n.locale,period,validPinnedRepos.map(r=>r.slug).join(","),pinRanks,Boolean(historyBySlug),summariesState.get(siteI18n.locale)||"",lastMatrixExportMsg].join("|");
    if(inspectorContent.dataset.renderedSig===mSig)return;
    inspectorContent.dataset.renderedSig=mSig;
    inspectorContent.innerHTML=buildMatrixHtml(validPinnedRepos);
    return;
  }
  const idx=selectedSlug?repoIndexBySlug.get(selectedSlug):undefined;
  const repo=(idx!==undefined&&!hiddenSet.has(selectedSlug))?REPOS[idx]:currentVisibleRepos[0]||null;
  if(!repo){
    inspectorContent.dataset.renderedSig="empty";
    inspectorContent.innerHTML=`<div class="inspector-body"><p class="popover-note">${esc(tr("empty.default"))}</p></div>`;
    return;
  }
  selectedSlug=repo.slug;
  const rankIdx=currentVisibleRepos.findIndex(r=>r.slug===repo.slug);
  const rSig=["single",repo.slug,rankIdx,siteI18n.locale,period,activeInspectorTab,favSet.has(repo.slug),pinnedSlugs.join(","),favoriteBusy,Boolean(historyBySlug),historyLoadError,summariesState.get(siteI18n.locale)||"",pinLimitNotice].join("|");
  if(inspectorContent.dataset.renderedSig===rSig)return;
  inspectorContent.dataset.renderedSig=rSig;
  inspectorContent.innerHTML=buildSingleInspectorHtml(repo);
  if(activeInspectorTab==="readme")void loadReadmeIntoInspector(repo.slug);
}

const validReadmePath=p=>typeof p==="string"&&p.length>0&&!p.startsWith("/")&&!p.split("/").some(x=>!x||x==="."||x==="..");
function normalizeReadmePayload(p){
  if(!p||!isValidSlug(p.slug)||!README_SHA_RE.test(p.defaultBranchHeadSha||""))return null;
  const c=p.canonical;if(!c||!validReadmePath(c.path)||!README_SHA_RE.test(c.blobSha||"")||!README_HASH_RE.test(c.contentSha256||""))return null;
  const canonical={id:"default",locale:SUPPORTED_LOCALES.includes(c.locale)?c.locale:null,path:c.path,blobSha:c.blobSha,contentSha256:c.contentSha256,markdown:typeof c.markdown==="string"?c.markdown:null};
  const seen=new Set(canonical.locale?[canonical.locale]:[]),variants=[];
  for(const v of Array.isArray(p.variants)?p.variants:[]){
    if(!v||!SUPPORTED_LOCALES.includes(v.locale)||seen.has(v.locale)||!validReadmePath(v.path)||!README_SHA_RE.test(v.blobSha||"")||!README_HASH_RE.test(v.contentSha256||""))return null;
    seen.add(v.locale);variants.push({id:v.locale,locale:v.locale,path:v.path,blobSha:v.blobSha,contentSha256:v.contentSha256,markdown:typeof v.markdown==="string"?v.markdown:null});
  }
  return {defaultBranchHeadSha:p.defaultBranchHeadSha,canonical,variants:[canonical,...variants]};
}
const encodeReadmePath=p=>p.split("/").map(encodeURIComponent).join("/");
async function verifyReadmeContent(md,expected){
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(md));
  const actual=[...new Uint8Array(digest)].map(v=>v.toString(16).padStart(2,"0")).join("");
  if(actual!==expected.toLowerCase())throw new Error("README content hash mismatch");
}
const readmeVariantLabel=v=>v.locale?README_VARIANT_LABELS.get(v.locale):tr("readme.default");
const selectedReadmeVariant=(m,pref=siteI18n.locale)=>m.variants.find(v=>v.locale===pref)||m.canonical;
const readmeGithubUrl=(slug,meta,v)=>`https://github.com/${slug}/blob/${meta.defaultBranchHeadSha}/${encodeReadmePath(v.path)}`;
function readmeCacheUrl(slug){const [o,r]=slug.split("/");return `data/readmes/${encodeURIComponent(o)}__${encodeURIComponent(r)}.json`}

function renderReadmeVariantTabs(state){
  const tabs=$("readmeVariantTabs");if(!tabs)return;
  tabs.innerHTML=state.metadata.variants.map(v=>`<button type="button" data-readme-variant="${esc(v.id)}" aria-pressed="${v.id===state.currentId}">${esc(readmeVariantLabel(v))}</button>`).join("");
}

async function showReadmeVariantInInspector(id){
  const state=activeReadmeState,v=state?.metadata.variants.find(x=>x.id===id);
  const body=$("readmeBody"),directLink=$("readmeDirectLink");
  if(!state||!v||!body)return;
  state.currentId=id;renderReadmeVariantTabs(state);
  body.lang=v.locale||"en";
  if(directLink)directLink.href=readmeGithubUrl(state.slug,state.metadata,v);
  const cacheKey=`${state.slug}:${id}`;
  if(readmeHtmlCache.has(cacheKey)){body.innerHTML=readmeHtmlCache.get(cacheKey);return}
  body.textContent=tr("readme.loading");
  try{
    let md=v.markdown;
    if(!md){const res=await fetch(`https://raw.githubusercontent.com/${state.slug}/${state.metadata.defaultBranchHeadSha}/${encodeReadmePath(v.path)}`);if(!res.ok)throw new Error(String(res.status));md=await res.text()}
    await verifyReadmeContent(md,v.contentSha256);
    const {renderMarkdown}=await (readmeModPromise??=import("./readme-markdown.js"));
    const html=renderMarkdown(md,{repoBaseUrl:`https://github.com/${state.slug}/blob/${state.metadata.defaultBranchHeadSha}`,rawBaseUrl:`https://raw.githubusercontent.com/${state.slug}/${state.metadata.defaultBranchHeadSha}`,t:tr});
    readmeHtmlCache.set(cacheKey,html);
    if(activeReadmeState===state&&state.currentId===id&&$("readmeBody")===body)body.innerHTML=html;
  }catch{
    if(activeReadmeState===state&&state.currentId===id&&$("readmeBody")===body){
      body.innerHTML=`<p>${esc(tr("readme.unavailable"))}</p><p><a href="${esc(readmeGithubUrl(state.slug,state.metadata,v))}" target="_blank" rel="noopener noreferrer">${esc(tr("readme.direct"))}</a></p>`;
    }
  }
}

async function loadReadmeIntoInspector(slug){
  if(!isValidSlug(slug))return;
  const body=$("readmeBody");if(!body)return;
  let meta=readmeMetaCache.get(slug)||null;
  if(!meta){
    try{const res=await fetch(readmeCacheUrl(slug));if(res.ok)meta=normalizeReadmePayload(await res.json());if(meta)readmeMetaCache.set(slug,meta)}catch{}
  }
  if(selectedSlug!==slug||activeInspectorTab!=="readme")return;
  if(!meta){
    activeReadmeState=null;
    const tabs=$("readmeVariantTabs");if(tabs)tabs.innerHTML="";
    if($("readmeBody"))body.innerHTML=`<p>${esc(tr("readme.unavailable"))}</p><p><a href="https://github.com/${esc(slug)}" target="_blank" rel="noopener noreferrer">${esc(tr("readme.direct"))}</a></p>`;
    return;
  }
  const sel=selectedReadmeVariant(meta);
  activeReadmeState={slug,metadata:meta,currentId:sel.id};
  renderReadmeVariantTabs(activeReadmeState);
  await showReadmeVariantInInspector(sel.id);
}

on(list,"click",async e=>{
  const favBtn=e.target.closest(".favbtn");
  if(favBtn){
    e.preventDefault();e.stopPropagation();
    const slug=favBtn.dataset.slug;
    try{await globalThis.favoriteController.toggle(slug)}catch{}
    const nextBtn=rowNodeCache.get(slug)?.querySelector(".favbtn");
    if(nextBtn&&nextBtn.isConnected&&document.activeElement!==nextBtn)nextBtn.focus({preventScroll:true});
    return;
  }
  const pinBtn=e.target.closest("[data-pin-slug]");
  if(pinBtn){
    e.preventDefault();e.stopPropagation();
    const slug=pinBtn.dataset.pinSlug;
    togglePin(slug);
    const nextBtn=rowNodeCache.get(slug)?.querySelector(".pin-btn");
    if(nextBtn&&nextBtn.isConnected&&document.activeElement!==nextBtn)nextBtn.focus({preventScroll:true});
    return;
  }
  if(e.target.closest("button,a"))return;
  const row=e.target.closest(".repo-row");if(!row)return;
  const slug=row.dataset.slug;if(!slug)return;
  selectedSlug=slug;pinLimitNotice=false;matrixPeekSingle=pinnedSlugs.length>=2;
  render({animate:false});
  if(isMobileViewport())openMobileSheet(row);
});

on(list,"keydown",e=>{
  const row=e.target.closest(".repo-row");if(!row)return;
  if((e.key==="Enter"||e.key===" ")&&e.target===row){
    e.preventDefault();
    selectedSlug=row.dataset.slug;pinLimitNotice=false;matrixPeekSingle=pinnedSlugs.length>=2;
    render({animate:false});
    if(isMobileViewport())openMobileSheet(row);
  }
});

async function copyRepoSlug(slug){
  if(!slug)return;
  try{
    await navigator.clipboard.writeText(slug);
    const btn=$("copySlugBtn");
    if(btn&&btn.dataset.copySlug===slug){
      btn.dataset.copied="true";
      const lbl=btn.querySelector(".slug-copy-label");
      if(lbl){lbl.textContent=tr("inspector.copiedSlug");lbl.hidden=false}
      const prevTimer=Number(btn.dataset.timerId||0);
      if(prevTimer)clearTimeout(prevTimer);
      btn.dataset.timerId=String(setTimeout(()=>{
        if(!btn.isConnected)return;
        delete btn.dataset.copied;
        delete btn.dataset.timerId;
        const sp=btn.querySelector(".slug-copy-label");
        if(sp)sp.hidden=true;
      },1800));
    }
  }catch{}
}

on(inspectorContent,"click",async e=>{
  const extBtn=e.target.closest(".readme-ext-img");
  if(extBtn){
    e.preventDefault();e.stopPropagation();
    let safeUrl;try{const u=new URL(extBtn.dataset.extImg||"");if(u.protocol!=="https:"&&u.protocol!=="http:")return;safeUrl=u.href}catch{return}
    const a=document.createElement("a");a.className="readme-ext-img-link";a.href=safeUrl;a.target="_blank";a.rel="noopener noreferrer";a.textContent=extBtn.dataset.extAlt?`${extBtn.dataset.extAlt} ↗`:safeUrl;
    const outer=extBtn.closest("a");
    if(outer){outer.insertAdjacentElement("afterend",a);extBtn.remove()}else extBtn.replaceWith(a);
    return;
  }
  if(e.target.closest("#inspectorCloseBtn")){e.preventDefault();closeMobileSheet();return}
  const tabBtn=e.target.closest("[data-inspector-tab]");
  if(tabBtn){
    const nextTab=tabBtn.dataset.inspectorTab;
    if(nextTab==="summary"||nextTab==="readme"){activeInspectorTab=nextTab;pinLimitNotice=false;renderInspector()}
    return;
  }
  const varBtn=e.target.closest("[data-readme-variant]");
  if(varBtn){void showReadmeVariantInInspector(varBtn.dataset.readmeVariant);return}
  const copySlugBtn=e.target.closest("#copySlugBtn");
  if(copySlugBtn){void copyRepoSlug(copySlugBtn.dataset.copySlug||"");return}
  const copyBtn=e.target.closest(".cli-copy-btn[data-cli]");
  if(copyBtn){
    const cmd=copyBtn.dataset.cli||"";if(!cmd)return;
    try{
      await navigator.clipboard.writeText(cmd);
      copyBtn.dataset.copied="true";
      const label=copyBtn.querySelector("span");if(label)label.textContent=tr("inspector.copiedCli");
      const prevTimer=Number(copyBtn.dataset.timerId||0);
      if(prevTimer)clearTimeout(prevTimer);
      copyBtn.dataset.timerId=String(setTimeout(()=>{
        if(!copyBtn.isConnected)return;
        delete copyBtn.dataset.copied;
        delete copyBtn.dataset.timerId;
        const sp=copyBtn.querySelector("span");if(sp)sp.textContent=tr("inspector.copyCli");
      },1800));
    }catch{}
    return;
  }
  const pinBtn=e.target.closest("[data-pin-slug]");
  if(pinBtn){togglePin(pinBtn.dataset.pinSlug);return}
  const favBtn=e.target.closest(".ins-fav-btn");
  if(favBtn){try{await globalThis.favoriteController.toggle(favBtn.dataset.slug)}catch{}return}
  const hideBtn=e.target.closest("[data-hide-slug]");
  if(hideBtn){hideRepository(hideBtn.dataset.hideSlug,e.detail===0);return}
  if(e.target.closest("#matrixBackSingleBtn")){matrixPeekSingle=true;renderInspector();return}
  if(e.target.closest("#matrixClearPinsBtn")){pinnedSlugs=[];matrixPeekSingle=false;lastMatrixExportMsg="";pinLimitNotice=false;persistPins();render({animate:false});return}
  if(e.target.closest("#matrixExportBtn")){
    try{
      const exp=await loadExportModule();
      const pinnedRepos=pinnedSlugs.map(slug=>{const i=repoIndexBySlug.get(slug);return i!==undefined?REPOS[i]:null}).filter(Boolean);
      const sumMap=summariesByLocale.get(siteI18n.locale)||{};
      const st=currentExportState();
      const model=exp.buildMatrixModel({repositories:pinnedRepos,summaries:sumMap,period,sourceUrl:exp.buildSourceUrl(location,st,serializeState),exportedAt:new Date().toISOString(),gainOf:r=>periodGain(r,period)});
      exp.downloadText({text:exp.matrixToCsv(model),filename:exp.matrixFileName("csv",model.exportedAt),mimeType:"text/csv;charset=utf-8"});
      lastMatrixExportMsg=tr("matrix.exported",{format:"CSV"});
      renderInspector();
    }catch{}
  }
});

on($("compareBadgeBtn"),"click",e=>{
  if(pinnedSlugs.length>=2){
    matrixPeekSingle=false;renderInspector();
    if(isMobileViewport())openMobileSheet(e.currentTarget);
  }else if(selectedSlug&&isMobileViewport()){
    openMobileSheet(e.currentTarget);
  }
});

function selectRelativeRepo(delta){
  if(!currentVisibleRepos.length)return;
  const curIdx=currentVisibleRepos.findIndex(r=>r.slug===selectedSlug);
  const nextIdx=curIdx<0?0:Math.max(0,Math.min(currentVisibleRepos.length-1,curIdx+delta));
  const nextRepo=currentVisibleRepos[nextIdx];if(!nextRepo)return;
  selectedSlug=nextRepo.slug;pinLimitNotice=false;matrixPeekSingle=pinnedSlugs.length>=2;
  render({animate:false});
  const row=rowNodeCache.get(nextRepo.slug);
  if(row?.isConnected){row.scrollIntoView({block:"nearest"});row.focus({preventScroll:true})}
}

function shortcutSuppressed(e){
  if(e.repeat||e.isComposing||e.key==="Process"||e.altKey||e.ctrlKey||e.metaKey)return true;
  if(shortcutHelp.classList.contains("open")||activePopoverId!==null)return true;
  const t=e.target,tag=String(t?.tagName||"").toLowerCase();
  return tag==="input"||tag==="select"||tag==="textarea"||t?.isContentEditable===true;
}
on(document,"keydown",e=>{
  if(shortcutSuppressed(e))return;
  if(e.key==="Delete"){
    const row=e.target?.closest?.(".repo-row");
    const slug=row?.dataset?.slug||(selectedSlug&&currentVisibleRepos.some(r=>r.slug===selectedSlug)?selectedSlug:null);
    if(slug){e.preventDefault();hideRepository(slug,true)}
    return;
  }
  if(e.key==="/"){e.preventDefault();$("q").focus();return}
  if(e.key==="?"){e.preventDefault();openShortcutHelp(navHelpToggle);return}
  if(e.key==="ArrowDown"){e.preventDefault();selectRelativeRepo(1);return}
  if(e.key==="ArrowUp"){e.preventDefault();selectRelativeRepo(-1);return}
  if(e.key.length!==1||shortcutsDisabled)return;
  const k=e.key.toLowerCase();
  if(k==="j"){e.preventDefault();selectRelativeRepo(1);return}
  if(k==="k"){e.preventDefault();selectRelativeRepo(-1);return}
  if(k==="p"&&selectedSlug){e.preventDefault();togglePin(selectedSlug);return}
  if(k==="f"&&selectedSlug){e.preventDefault();void globalThis.favoriteController.toggle(selectedSlug).catch(()=>{});return}
  if(k==="r"&&selectedSlug){e.preventDefault();activeInspectorTab=activeInspectorTab==="readme"?"summary":"readme";pinLimitNotice=false;matrixPeekSingle=pinnedSlugs.length>=2;renderInspector();return}
  if(k==="c"&&selectedSlug){e.preventDefault();void copyRepoSlug(selectedSlug);return}
});

const setFavoriteView=en=>{favOnly=en;filterState={...filterState,favOnly:en};updateFilterUi();syncUrl();render({animate:true,resetScroll:true})};
on($("favOnlyBtn"),"click",()=>setFavoriteView(!favOnly));

let qDebounceTimer=null;const qInput=$("q");
function flushSearchInput(){
  if(qDebounceTimer!==null){clearTimeout(qDebounceTimer);qDebounceTimer=null}
  if(filterState.q!==qInput.value){filterState={...filterState,q:qInput.value};syncUrl("replace")}
  updateFilterUi();render({animate:true,resetScroll:true});
}
on(qInput,"input",()=>{
  if(searchClearBtn)searchClearBtn.hidden=!qInput.value;
  ensureSummaries(siteI18n.locale);
  if(qDebounceTimer!==null)clearTimeout(qDebounceTimer);
  qDebounceTimer=setTimeout(()=>{qDebounceTimer=null;flushSearchInput()},150);
});
if(searchClearBtn){
  on(searchClearBtn,"click",()=>{
    if(qDebounceTimer!==null){clearTimeout(qDebounceTimer);qDebounceTimer=null}
    qInput.value="";
    filterState={...filterState,q:""};
    updateFilterUi();syncUrl();render({animate:true,resetScroll:true});
    qInput.focus();
  });
}
on(qInput,"keydown",e=>{if(e.key==="Enter")flushSearchInput()});
on(langSel,"change",()=>{filterState={...filterState,lang:langSel.value};updateFilterUi();syncUrl();render({animate:true,resetScroll:true})});
on(sortSel,"change",()=>{const sort=period==="all"&&sortSel.value==="gain"?"trending":sortSel.value;filterState={...filterState,sort};updateFilterUi();syncUrl();render({animate:true,resetScroll:true})});
on($("excludeAi"),"click",()=>{filterState={...filterState,excludeAi:!filterState.excludeAi};updateFilterUi();syncUrl();render({animate:true,resetScroll:true})});
on($("excludeDocs"),"click",()=>{filterState={...filterState,excludeDocs:!filterState.excludeDocs};updateFilterUi();syncUrl();render({animate:true,resetScroll:true})});
on($("newOnly"),"click",()=>{filterState={...filterState,newOnly:!filterState.newOnly};updateFilterUi();syncUrl();render({animate:true,resetScroll:true})});
on($("formClearBtn"),"click",()=>{filterState={...filterState,forms:[]};updateFilterUi();syncUrl();render({animate:true,resetScroll:true})});
on($("fieldClearBtn"),"click",()=>{filterState={...filterState,fields:[]};updateFilterUi();syncUrl();render({animate:true,resetScroll:true})});

function clearAllFilters(){
  if(qDebounceTimer!==null){clearTimeout(qDebounceTimer);qDebounceTimer=null}
  filterState={...filterState,q:"",lang:"",fields:[],forms:[],excludeAi:false,excludeDocs:false,newOnly:false,favOnly:false};
  favOnly=false;
  updateFilterUi();syncUrl();render({animate:true,resetScroll:true});
}
on($("clearFiltersBtn"),"click",clearAllFilters);

for(const cid of ["activeFilterPills","emptyFilterPills"]){
  on($(cid),"click",e=>{
    const pill=e.target.closest("[data-remove-filter]");if(!pill)return;
    removeActiveFilter(pill.dataset.removeFilter,pill.dataset.removeId);
  });
}
on($("hiddenRepoList"),"click",e=>{const b=e.target.closest("[data-restore-hidden]");if(b)restoreRepository(b.dataset.restoreHidden,{focusManager:true})});
on($("restoreAllHiddenBtn"),"click",()=>{try{hiddenSet=new Set(HiddenRepos.restoreAll(storage));render({animate:true});showHiddenNotice(tr("hidden.restoreAll"));closePopover()}catch{showHiddenNotice(tr("hidden.saveError"),{tone:"error"})}});
on($("undoHideBtn"),"click",()=>{if(lastHiddenSlug)restoreRepository(lastHiddenSlug,{focusRow:true})});
on($("dismissHiddenNoticeBtn"),"click",dismissHiddenNotice);
on($("emptyManageHiddenBtn"),"click",e=>openPopover("historyPopover",e.currentTarget));
on(window,"popstate",()=>{if(qDebounceTimer!==null){clearTimeout(qDebounceTimer);qDebounceTimer=null}applyFilterState(parseState(location.search,LANGUAGES))});

const setPresetStatus=m=>{$("presetStatus").textContent=m};
function renderPresets(){
  const presets=FilterPresets.read(storage);
  $("presetList").innerHTML=presets.length?presets.map(p=>`<div class="preset-row"><button class="preset-apply" type="button" data-apply-preset="${esc(p.name)}" aria-label="${esc(tr("preset.apply",{name:p.name}))}">${esc(p.name)}</button><button class="preset-delete" type="button" data-delete-preset="${esc(p.name)}" aria-label="${esc(tr("preset.delete",{name:p.name}))}">×</button></div>`).join(""):`<p class="popover-note">${esc(tr("preset.empty"))}</p>`;
  const badge=$("presetsCountBadge");badge.hidden=!presets.length;badge.textContent=presets.length?String(presets.length):"";
}
on($("presetForm"),"submit",e=>{
  e.preventDefault();const f=$("presetName");
  try{FilterPresets.save(storage,{name:f.value,query:serializeState(currentExportState())});const name=FilterPresets.normalizeName(f.value);f.value="";renderPresets();setPresetStatus(tr("preset.saved",{name}))}
  catch(err){setPresetStatus(err.message==="presets cannot exceed 20"?tr("preset.limit"):err.message==="preset name is required"?tr("preset.nameRequired"):tr("preset.saveError"))}
});
on($("presetList"),"click",e=>{
  const appBtn=e.target.closest("[data-apply-preset]");
  if(appBtn){const p=FilterPresets.read(storage).find(v=>v.name===appBtn.dataset.applyPreset);if(p){applyFilterState(parseState(p.query,LANGUAGES));syncUrl();setPresetStatus("");closePopover()}return}
  const delBtn=e.target.closest("[data-delete-preset]");if(!delBtn)return;
  const name=delBtn.dataset.deletePreset;
  try{FilterPresets.remove(storage,name);renderPresets();setPresetStatus(tr("preset.deleted",{name}));(document.querySelector(".preset-delete")||$("presetName")).focus()}
  catch{setPresetStatus(tr("preset.saveError"))}
});
renderPresets();

const currentExportState=()=>({...filterState,period,favOnly});
const loadExportModule=()=>exportModPromise??=import("./export.js");
const setExportStatus=(m,tone="")=>{const s=$("exportStatus");s.textContent=m;s.dataset.tone=tone};
async function downloadCurrentView(type){
  try{
    const exp=await loadExportModule(),st=currentExportState();
    const model=exp.buildModel({repositories:currentVisibleRepos,state:st,sourceUrl:exp.buildSourceUrl(location,st,serializeState),exportedAt:new Date().toISOString(),membershipStatus:MEMBERSHIP_STATUS,gainOf:r=>periodGain(r,period)});
    exp.downloadText({text:type==="csv"?exp.toCsv(model):exp.toJson(model),filename:exp.fileName(type,model.exportedAt),mimeType:type==="csv"?"text/csv;charset=utf-8":"application/json;charset=utf-8"});
    setExportStatus(tr("export.downloaded",{format:type.toUpperCase()}),"success");
  }catch{setExportStatus(tr("export.downloadFailed"),"error")}
}
on($("exportCsvBtn"),"click",()=>downloadCurrentView("csv"));
on($("exportJsonBtn"),"click",()=>downloadCurrentView("json"));
on($("copyViewUrlBtn"),"click",async()=>{try{const exp=await loadExportModule();await exp.copyText(exp.buildSourceUrl(location,currentExportState(),serializeState));setExportStatus(tr("export.linkCopied"),"success")}catch{setExportStatus(tr("export.copyFailed"),"error")}});
on($("exportFavoritesBtn"),"click",()=>{setFavoriteView(true);setExportStatus("");requestAnimationFrame(()=>$("exportCsvBtn").focus())});

function resetAllState(scroll=true){
  if(qDebounceTimer!==null){clearTimeout(qDebounceTimer);qDebounceTimer=null}
  applyFilterState(defaultState());syncUrl();closePopover(false);
  if(scroll)window.scrollTo({top:0,behavior:reducedMotion()?"auto":"smooth"});
}
on($("resetBtn"),"click",()=>resetAllState());
on($("emptyResetBtn"),"click",()=>resetAllState(false));

const scrollTopButton=$("scrollTopBtn"),hiddenNotice=$("hiddenNotice");let scrollTopFrame=null;
const scrollTopBlocked=()=>Boolean(activePopoverId)||inspectorPane.classList.contains("sheet-open")||shortcutHelp.classList.contains("open");
function setScrollTopVisible(vis){
  if(!vis){scrollTopButton.classList.remove("visible");scrollTopButton.hidden=true;scrollTopButton.inert=true;scrollTopButton.tabIndex=-1;return}
  const ent=scrollTopButton.hidden;scrollTopButton.hidden=false;scrollTopButton.inert=false;scrollTopButton.tabIndex=0;
  if(ent){scrollTopButton.classList.remove("visible");scrollTopButton.getBoundingClientRect()}
  scrollTopButton.classList.add("visible");
}
function updateScrollTopButton(){
  scrollTopFrame=null;
  scrollTopButton.classList.toggle("above-toast",!hiddenNotice.hidden);
  setScrollTopVisible(window.scrollY>window.innerHeight&&!scrollTopBlocked());
}
function scheduleScrollTopUpdate(){if(scrollTopFrame===null)scrollTopFrame=requestAnimationFrame(updateScrollTopButton)}
for(const ev of ["scroll","resize","orientationchange"])on(window,ev,scheduleScrollTopUpdate,{passive:true});
on(scrollTopButton,"click",()=>window.scrollTo({top:0,behavior:reducedMotion()?"auto":"smooth"}));
scheduleScrollTopUpdate();

function formatNextDelta(nextDate){
  const mins=Math.max(1,Math.round((nextDate.getTime()-Date.now())/60000));
  const h=Math.floor(mins/60),m=mins%60;
  return h>0?`${h}h ${String(m).padStart(2,"0")}m`:`${m}m`;
}
function updateRefreshStatus(next){
  if(next!==undefined)lastRefreshValue=next;
  if(!$("refreshStatus"))return;
  const f=new Intl.DateTimeFormat(siteI18n.locale,{timeZone:"Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false});
  const lastText=Number.isFinite(lastRefreshValue)?f.format(new Date(lastRefreshValue)):(lastRefreshValue||tr("refresh.unknown"));
  const nextText=tr("header.nextIn",{time:formatNextDelta(RefreshSchedule.nextRefreshTime(Date.now()))});
  $("luLast").textContent=`${tr("header.updated",{time:lastText})} · ${nextText}`;
  $("luNext").textContent=nextText;
  $("luCadence").textContent=tr("refresh.cadence");
}

const syncStatusEl=$("syncStatus"),loginBtn=$("loginBtn"),logoutBtn=$("logoutBtn");
function setSyncMessage(key,tone){
  const msg=tr(key);syncStatusEl.dataset.i18n=key;syncStatusEl.dataset.i18nTitle=key;
  syncStatusEl.textContent=msg;syncStatusEl.title=msg;attr(syncStatusEl,"aria-label",tr("account.syncLabel",{message:msg}));syncStatusEl.dataset.tone=tone;
}
function refreshSyncAriaOnLocaleChange(){
  if(syncStatusEl.dataset.i18n){
    setSyncMessage(syncStatusEl.dataset.i18n,syncStatusEl.dataset.tone||"notice");
  }else if(syncStatusEl.textContent){
    attr(syncStatusEl,"aria-label",tr("account.syncLabel",{message:syncStatusEl.textContent}));
  }
}
function keepGuestMode(){
  setSyncMessage("account.unavailable","error");loginBtn.hidden=true;logoutBtn.hidden=true;
  globalThis.applyFavoriteState({favorites:globalThis.favoriteController.favorites(),busy:false});
}
let authPromise=null,authClient=null,authReady=false;
const prepAuth=()=>(authPromise??=import("./firebase-client.js").then(async c=>{
  authClient=c;
  const r=await c.ready;
  authReady=r===true;
  return r;
}));
const prefetchAuth=()=>{prepAuth().catch(()=>{})};

let hasAcc=false;try{hasAcc=storage.getItem(ACCOUNT_MARKER_KEY)==="1"}catch{}
if(hasAcc){
  prepAuth().catch(keepGuestMode);
}else{
  setSyncMessage("account.guest","notice");loginBtn.disabled=false;
  on(loginBtn,"pointerenter",prefetchAuth,{once:true});
  on(loginBtn,"focus",prefetchAuth,{once:true});
  on(loginBtn,"click",async e=>{
    if(authReady)return;
    e.preventDefault();
    setSyncMessage("account.preparing","notice");
    loginBtn.disabled=true;
    try{
      const r=await prepAuth();
      if(r===true&&!loginBtn.hidden&&typeof authClient?.signIn==="function"){
        await authClient.signIn();
      }else if(!r){
        keepGuestMode();
      }
    }catch{
      keepGuestMode();
    }
  });
}

on(localeGroup,"click",e=>{
  const b=e.target.closest("button[data-locale]");
  if(b)void siteI18n.setLocale(b.dataset.locale);
});
on($("siteLocale"),"change",e=>void siteI18n.setLocale(e.currentTarget.value));
on(document,"site-locale-change",()=>{
  ensureSummaries(siteI18n.locale);
  applyStaticPlaceholders();
  updateDensityUi();
  updateFilterUi();
  refreshSyncAriaOnLocaleChange();
  if(REPOS.length)render({animate:false});
  updateRefreshStatus();renderRecentExits(currentExited);updateVisitHeading();renderPresets();
});

const catalogPromise=fetch("data/catalog.json").then(r=>r.ok?r.json():Promise.reject(new Error(`catalog HTTP ${r.status}`)));

siteI18n.ready.then(()=>{
  applyStaticPlaceholders();
  updateDensityUi();
  updateFilterUi();
  refreshSyncAriaOnLocaleChange();
}).finally(()=>{
  delete document.documentElement.dataset.i18nPending;
});

Promise.all([catalogPromise,siteI18n.ready]).then(([catalog])=>{
  REPOS=Array.isArray(catalog?.repos)?catalog.repos:[];
  repoIndexBySlug=new Map(REPOS.map((r,i)=>[r.slug,i]));
  LANGUAGES=[...new Set(REPOS.map(r=>r.lang).filter(Boolean))].sort();
  langSel.querySelectorAll("option:not([value=''])").forEach(o=>o.remove());
  for(const lang of LANGUAGES){const option=document.createElement("option");option.value=lang;option.textContent=lang;langSel.appendChild(option)}
  SIGNALS.clear();MEMBERSHIP_STATUS.clear();
  for(const r of REPOS){
    if(r?.signal&&Number.isSafeInteger(r.signal.streakDays))SIGNALS.set(r.slug,r.signal);
    if(typeof r?.slug==="string"&&typeof r?.membership_status==="string")MEMBERSHIP_STATUS.set(r.slug.toLowerCase(),r.membership_status);
  }
  catalogGeneratedAt=catalog?.generatedAt||catalog?.statsDate||null;
  catalogRefDate=typeof catalogGeneratedAt==="string"?catalogGeneratedAt.slice(0,10):new Date().toISOString().slice(0,10);
  const ts=catalog?.generatedAt?Date.parse(catalog.generatedAt):NaN;
  updateRefreshStatus(Number.isFinite(ts)?ts:(catalog?.statsDate||tr("refresh.unknown")));
  renderRecentExits(Array.isArray(catalog?.exited)?catalog.exited:[]);
  filterState=parseState(location.search,LANGUAGES);period=filterState.period;favOnly=filterState.favOnly;
  visitSummary=VisitTracker.recordVisit(storage,{slugs:REPOS.map(r=>r.slug),now:new Date().toISOString()});
  newSinceLastVisit=new Set(visitSummary.newSlugs);
  updateFilterUi();
  render({animate:false});
  loadStarHistory("star-history.json",fetch).then(m=>{historyBySlug=m;renderHist()}).catch(()=>{historyLoadError=true;renderHist()});
  const prefetchSum=()=>ensureSummaries(siteI18n.locale);
  if(typeof requestIdleCallback==="function")requestIdleCallback(prefetchSum,{timeout:1500});else setTimeout(prefetchSum,250);
}).catch(()=>{updateFilterUi();render({animate:false})});
