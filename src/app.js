import {isValidSlug,normalizeFavs,writeFavs,migrateLegacyFavs,periodFromButton,HiddenRepos,FilterPresets,VisitTracker,RefreshSchedule} from "./favorites.js";
import {fields,forms,classifyRepo,defaultState,parseState,serializeState,matchesRepo,sortRepos,activityHealth} from "./filters.js";
import {SUPPORTED_LOCALES,createI18n} from "./i18n.js";
import {tooltipLayout,periodGain,badgeModel,touchCardAction,sidebarMode,SIDEBAR_HOVER_CLOSE_DELAY_MS,resolveSidebarGroup,startEdgeGesture,updateEdgeGesture,finishEdgeGesture,cancelEdgeGesture} from "./ui-motion.js";
import {historyHtml,load as loadStarHistory} from "./star-history.js";

const $=id=>document.getElementById(id);
const on=(el,ev,fn,opts)=>el.addEventListener(ev,fn,opts);
const attr=(el,k,v)=>el.setAttribute(k,String(v));
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const fmt=n=>n>=10000?`${(n/1000).toFixed(0)}k`:n>=1000?`${(n/1000).toFixed(1)}k`:String(n);
const HEX_COLOR_RE=/^#[0-9a-f]{6}$/i,README_SHA_RE=/^[a-f0-9]{40}$/i,README_HASH_RE=/^[a-f0-9]{64}$/i;
const README_VARIANT_LABELS=new Map([["en","English"],["ko","한국어"],["zh-CN","简体中文"],["es","Español"],["ja","日本語"]]);
const FIELD_MESSAGE_KEYS=new Map([["ai-ml","field.aiMl"],["web-app","field.webApp"],["dev-tools","field.devTools"],["data","field.data"],["devops","field.devops"],["security","field.security"],["productivity","field.productivity"],["systems","field.systems"],["learning","field.learning"],["unclassified","field.unclassified"]]);
const FORM_MESSAGE_KEYS=new Map([["agent","form.agent"],["mcp","form.mcp"],["plugin-skill","form.pluginSkill"],["ide","form.ide"],["library","form.library"],["framework","form.framework"],["cli","form.cli"]]);
const SIDEBAR_GROUP_ARIA_KEYS={account:"nav.ariaAccount",explore:"nav.ariaExplore",history:"nav.ariaHistory",export:"nav.ariaExport"};
const SIDEBAR_SHORTCUT_GROUPS={e:"explore",a:"account",h:"history",x:"export"};
const SHORTCUTS_DISABLED_KEY="gi.shortcuts.disabled",COMPACT_VIEW_KEY="gi.view.compact",ACCOUNT_MARKER_KEY="gi.account.known";

const storage=localStorage;
const siteI18n=createI18n({document,storage,navigator});
const tr=(key,params)=>siteI18n.t(key,params);
globalThis.pageI18n=siteI18n;

const badgeGuideEl=$("badgeGuide");
if(badgeGuideEl&&matchMedia("(max-width:560px)").matches)badgeGuideEl.open=false;

let REPOS=[],repoIndexBySlug=new Map(),LANGUAGES=[],catalogGeneratedAt=null,catalogRefDate=new Date().toISOString().slice(0,10);
let currentExited=[],currentVisibleRepos=[],historyBySlug=null,historyLoadError=false,exportModPromise=null,readmeModPromise=null,lastRefreshValue=null;
const SIGNALS=new Map(),MEMBERSHIP_STATUS=new Map(),summariesByLocale=new Map(),summariesState=new Map(),summariesInflight=new Map(),readmeMetaCache=new Map();

let filterState=parseState(location.search,LANGUAGES),period=filterState.period,favOnly=filterState.favOnly;
let hiddenSet=new Set(HiddenRepos.read(storage)),lastHiddenSlug=null;
let visitSummary={previousVisitAt:null,newSlugs:[],seen:[]},newSinceLastVisit=new Set();

let compactView=false;
try{compactView=storage.getItem(COMPACT_VIEW_KEY)==="1"}catch{}
function applyCompactView(){document.body.classList.toggle("compact",compactView);attr($("compactToggle"),"aria-pressed",compactView)}
applyCompactView();

let guestFavorites=[];
try{guestFavorites=migrateLegacyFavs(storage)}catch{}
let favSet=new Set(guestFavorites),favoriteBusy=false;

globalThis.applyFavoriteState=({favorites,busy})=>{
  favSet=new Set(normalizeFavs(favorites));favoriteBusy=Boolean(busy);
  if(REPOS.length)render();
  document.querySelectorAll(".favbtn").forEach(b=>{b.disabled=favoriteBusy});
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

const themeBtn=$("themeBtn"),themeColorMeta=$("themeColorMeta"),ICONS={light:"☀️",dark:"🌙"};
function setTheme(t){
  document.documentElement.dataset.theme=t;
  try{storage.setItem("gh-theme",t)}catch{}
  themeBtn.textContent=ICONS[t];attr(themeBtn,"aria-pressed",t==="dark");
  if(themeColorMeta)themeColorMeta.content=t==="dark"?"#282828":"#f5f5f7";
}
on(themeBtn,"click",()=>setTheme(document.documentElement.dataset.theme==="dark"?"light":"dark"));
let initTheme=null;try{initTheme=storage.getItem("gh-theme")}catch{}
setTheme(initTheme==="dark"||initTheme==="light"?initTheme:(matchMedia("(prefers-color-scheme:dark)").matches?"dark":"light"));
on(matchMedia("(prefers-color-scheme:dark)"),"change",e=>{try{if(!storage.getItem("gh-theme"))setTheme(e.matches?"dark":"light")}catch{}});

const langSel=$("lang"),sortSel=$("sortSelect"),sidebar=$("filterSidebar"),sidebarScrim=$("sidebarScrim"),pageMain=document.querySelector(".wrap");
const navRail=$("navRail"),mobileNavToggle=$("mobileNavToggle"),sidebarClose=$("sidebarClose"),navToggle=$("navToggle");
const railToggles=[$("navAccountToggle"),navToggle,$("navHistoryToggle"),$("navExportToggle")],sidebarToggles=[...railToggles,mobileNavToggle];
const sidebarGroupSeg=$("sidebarGroupSeg"),sidebarGroupSegButtons=[...sidebarGroupSeg.querySelectorAll("button[data-group]")],sidebarGroups=[...sidebar.querySelectorAll(":scope>[data-group]")];
const sidebarHoverMedia=matchMedia("(hover:hover) and (pointer:fine)"),sidebarRailVisibleMedia=matchMedia("(hover:hover) and (pointer:fine) and (not (max-width:720px))");
const sidebarCoarseMedia=matchMedia("(hover:none), (pointer:coarse)"),sidebarMobileAccessMedia=matchMedia("(max-width:720px), (hover:none), (pointer:coarse)");
const reducedMotion=()=>matchMedia("(prefers-reduced-motion:reduce)").matches,touchLayout=()=>sidebarCoarseMedia.matches;
const sidebarGroupSegVisible=mode=>mode==="modal"&&!sidebarRailVisibleMedia.matches;
let sidebarTrigger=null,railPointerInside=false,sidebarPointerInside=false,hoverCloseTimer=null;

function focusableIn(c){return [...c.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])')].filter(el=>!el.hidden&&!el.closest("[hidden]"))}
function trapFocus(c,e){
  if(e.key!=="Tab")return;
  const f=focusableIn(c);if(!f.length)return;
  const first=f[0],last=f[f.length-1];
  if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus()}
  else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}
}
const setSidebarExpanded=expanded=>sidebarToggles.forEach(t=>attr(t,"aria-expanded",expanded));
function setModalOverlay(el,scrim,open){
  el.classList.toggle("open",open);attr(el,"aria-hidden",!open);el.inert=!open;
  if(scrim)scrim.classList.toggle("on",open);
  pageMain.inert=open;
}
function syncBodyOverlay(){
  if(!sidebar.classList.contains("open")&&!$("readmePanel").classList.contains("open")&&!shortcutHelp.classList.contains("open")&&!tipModal)document.body.classList.remove("overlay-open");
}

function setSidebarGroup(group,open=Boolean(sidebar.dataset.openMode)){
  const next=resolveSidebarGroup(group),focused=document.activeElement;
  const focusedSection=focused instanceof HTMLElement?sidebarGroups.find(s=>s===focused||s.contains(focused)):null;
  sidebar.dataset.group=next;sidebar.dataset.i18nAriaLabel=SIDEBAR_GROUP_ARIA_KEYS[next];
  attr(sidebar,"aria-label",tr(SIDEBAR_GROUP_ARIA_KEYS[next]));
  sidebarGroups.forEach(s=>{s.hidden=s.dataset.group!==next});
  railToggles.forEach(t=>{if(open&&t.dataset.group===next)attr(t,"aria-current","true");else t.removeAttribute("aria-current")});
  sidebarGroupSegButtons.forEach(b=>attr(b,"aria-pressed",b.dataset.group===next));
  if(next==="export")exportModPromise??=import("./export.js");
  if(sidebar.dataset.openMode==="modal"&&focused instanceof HTMLElement){
    if((focusedSection&&focusedSection.hidden)||((focused===sidebar||sidebar.contains(focused))&&!focusableIn(sidebar).includes(focused))){
      const target=sidebarGroupSegButtons.find(b=>b.dataset.group===next);
      if(target)target.focus();
      if(document.activeElement!==target)sidebarClose.focus();
    }
  }
  return next;
}
const sidebarOpenerUsable=el=>el instanceof HTMLElement&&el.isConnected!==false&&!el.inert&&el.offsetParent!==null;
function restoreSidebarFocus(group){
  for(const c of [sidebarTrigger,railToggles.find(t=>t.dataset.group===group),mobileNavToggle]){
    if(!sidebarOpenerUsable(c))continue;c.focus();if(document.activeElement===c)return;
  }
  pageMain.focus({preventScroll:true});
}
function cancelHoverClose(){if(hoverCloseTimer!==null){clearTimeout(hoverCloseTimer);hoverCloseTimer=null}}
function closeSidebar(restoreFocus=true){
  cancelHoverClose();const mode=sidebar.dataset.openMode;if(!mode)return;
  const group=sidebar.dataset.group;
  sidebar.classList.remove("open");attr(sidebar,"aria-hidden",true);sidebar.inert=true;sidebar.removeAttribute("aria-modal");
  setSidebarExpanded(false);delete sidebar.dataset.openMode;
  sidebarGroupSeg.hidden=!sidebarGroupSegVisible(undefined);
  railToggles.forEach(t=>t.removeAttribute("aria-current"));
  if(mode==="modal"){
    sidebarScrim.classList.remove("on");pageMain.inert=false;syncBodyOverlay();
    if(restoreFocus)restoreSidebarFocus(group);
  }
  scheduleScrollTopUpdate();
}
function openSidebar(mode,trigger,group){
  cancelHoverClose();const cur=sidebar.dataset.openMode;if(cur==="modal"||cur===mode)return;
  if(mode==="hover"&&$("tipLayer").matches(":focus-within"))return;
  const readme=$("readmePanel");if(mode==="hover"&&readme.classList.contains("open"))return;
  if(readme.classList.contains("open"))closeReadme(false);
  if(shortcutHelp.classList.contains("open"))closeShortcutHelp(false);
  hideTip(false);setSidebarGroup(group??sidebar.dataset.group,true);
  sidebar.inert=false;sidebar.classList.add("open");attr(sidebar,"aria-hidden",false);
  sidebar.dataset.openMode=mode;sidebarGroupSeg.hidden=!sidebarGroupSegVisible(mode);
  if(mode==="modal"){
    sidebarTrigger=trigger instanceof HTMLElement?trigger:document.activeElement;
    attr(sidebar,"aria-modal",true);sidebarScrim.classList.add("on");setSidebarExpanded(true);
    pageMain.inert=true;document.body.classList.add("overlay-open");sidebarClose.focus();hideScrollTopImmediately();
  }else{
    sidebar.removeAttribute("aria-modal");setSidebarExpanded(true);scheduleScrollTopUpdate();
  }
}
const sidebarOwnsTarget=t=>Boolean(t&&(t===sidebar||sidebar.contains(t)||(navRail&&(t===navRail||navRail.contains(t)))||railToggles.some(x=>t===x||x.contains(t))));
const hoverShouldStay=rt=>sidebar.dataset.openMode!=="hover"||sidebarOwnsTarget(rt)||railPointerInside||sidebarPointerInside||sidebar.matches(":focus-within")||railToggles.some(x=>x.matches(":focus"));
function closeHoverNow(rt=null){if(!hoverShouldStay(rt)){cancelHoverClose();closeSidebar(false)}}
function closeHoverSoon(rt=null){if(!hoverShouldStay(rt)){cancelHoverClose();hoverCloseTimer=setTimeout(()=>{hoverCloseTimer=null;closeHoverNow()},SIDEBAR_HOVER_CLOSE_DELAY_MS)}}
function activateSidebar(e){
  const g=resolveSidebarGroup(e.currentTarget?.dataset?.group);
  if(sidebar.dataset.openMode==="modal"){if(sidebar.dataset.group===g){closeSidebar();return}sidebarTrigger=e.currentTarget;setSidebarGroup(g);return}
  openSidebar(sidebarMode({hoverCapable:sidebarHoverMedia.matches,trigger:e.detail===0?"keyboard":"click"}),e.currentTarget,g);
}
railToggles.forEach(t=>{
  on(t,"pointerenter",()=>{
    if(!sidebarHoverMedia.matches)return;cancelHoverClose();railPointerInside=true;
    const g=resolveSidebarGroup(t.dataset.group);
    if(sidebar.dataset.openMode==="hover")setSidebarGroup(g);else openSidebar("hover",t,g);
  });
  on(t,"pointerleave",e=>{railPointerInside=false;closeHoverSoon(e.relatedTarget)});
  on(t,"focusout",e=>closeHoverNow(e.relatedTarget));
  on(t,"click",activateSidebar);
});
on(sidebar,"pointerenter",()=>{if(sidebarHoverMedia.matches){cancelHoverClose();sidebarPointerInside=true}});
on(sidebar,"pointerleave",e=>{sidebarPointerInside=false;closeHoverSoon(e.relatedTarget)});
on(sidebar,"focusout",e=>closeHoverNow(e.relatedTarget));
on(mobileNavToggle,"click",activateSidebar);
sidebarGroupSegButtons.forEach(b=>on(b,"click",()=>setSidebarGroup(b.dataset.group)));
on(sidebarClose,"click",()=>{
  if(sidebar.dataset.openMode==="hover"){
    const op=railToggles.find(t=>t.dataset.group===sidebar.dataset.group)||navToggle;
    if(!sidebarOpenerUsable(op)||(op.focus(),document.activeElement!==op))restoreSidebarFocus(sidebar.dataset.group);
  }
  closeSidebar();
});
on(sidebarScrim,"click",()=>closeSidebar());
on(sidebar,"keydown",e=>{if(sidebar.dataset.openMode==="modal")trapFocus(sidebar,e)});
on(document,"keydown",e=>{
  if(e.key!=="Escape")return;
  const m=sidebar.dataset.openMode;
  if(m==="modal"){closeSidebar();return}
  if(m==="hover"&&sidebar.matches(":focus-within")){
    const op=railToggles.find(t=>t.dataset.group===sidebar.dataset.group)||navToggle;
    if(!sidebarOpenerUsable(op)||(op.focus(),document.activeElement!==op))restoreSidebarFocus(sidebar.dataset.group);
    closeSidebar(false);
  }
});
function updateMobileNavAccess(){
  const ok=sidebarMobileAccessMedia.matches;
  mobileNavToggle.tabIndex=ok?0:-1;mobileNavToggle.inert=!ok;attr(mobileNavToggle,"aria-hidden",!ok);
}
updateMobileNavAccess();
sidebarMobileAccessMedia.addEventListener?.("change",updateMobileNavAccess);
sidebarRailVisibleMedia.addEventListener?.("change",()=>{sidebarGroupSeg.hidden=!sidebarGroupSegVisible(sidebar.dataset.openMode)});

let shortcutsDisabled=false;try{shortcutsDisabled=storage.getItem(SHORTCUTS_DISABLED_KEY)==="1"}catch{}
const shortcutHelp=$("shortcutHelp"),shortcutHelpScrim=$("shortcutHelpScrim"),shortcutHelpClose=$("shortcutHelpClose"),navHelpToggle=$("navHelpToggle"),shortcutDisableToggle=$("shortcutDisableToggle");
let shortcutHelpTrigger=null;shortcutDisableToggle.checked=shortcutsDisabled;
function openShortcutHelp(trigger){
  if(shortcutHelp.classList.contains("open"))return;
  if($("readmePanel").classList.contains("open"))closeReadme(false);
  closeSidebar(false);hideTip(false);
  shortcutHelpTrigger=sidebarOpenerUsable(trigger)?trigger:document.activeElement;
  setModalOverlay(shortcutHelp,shortcutHelpScrim,true);document.body.classList.add("overlay-open");
  attr(navHelpToggle,"aria-expanded",true);shortcutHelpClose.focus();
}
function closeShortcutHelp(restoreFocus=true){
  if(!shortcutHelp.classList.contains("open"))return;
  setModalOverlay(shortcutHelp,shortcutHelpScrim,false);attr(navHelpToggle,"aria-expanded",false);syncBodyOverlay();
  if(restoreFocus&&shortcutHelpTrigger instanceof HTMLElement)shortcutHelpTrigger.focus();
}
on(navHelpToggle,"click",e=>openShortcutHelp(e.currentTarget));
on(shortcutHelpClose,"click",()=>closeShortcutHelp());
on(shortcutHelpScrim,"click",()=>closeShortcutHelp());
on(shortcutHelp,"keydown",e=>trapFocus(shortcutHelp,e));
on(document,"keydown",e=>{if(e.key==="Escape")closeShortcutHelp()});
on(shortcutDisableToggle,"change",e=>{shortcutsDisabled=e.currentTarget.checked;try{storage.setItem(SHORTCUTS_DISABLED_KEY,shortcutsDisabled?"1":"0")}catch{}});
function shortcutSuppressed(e){
  if(e.repeat||e.isComposing||e.key==="Process"||e.altKey||e.ctrlKey||e.metaKey)return true;
  if($("readmePanel").classList.contains("open")||shortcutHelp.classList.contains("open"))return true;
  if(shortcutsDisabled&&e.key.length===1&&Object.hasOwn(SIDEBAR_SHORTCUT_GROUPS,e.key.toLowerCase()))return true;
  const t=e.target,tag=String(t?.tagName||"").toLowerCase();
  return tag==="input"||tag==="select"||tag==="textarea"||t?.isContentEditable===true;
}
on(document,"keydown",e=>{
  if(shortcutSuppressed(e))return;
  const modalOpen=sidebar.dataset.openMode==="modal";
  if(e.key==="/"){if(!modalOpen){e.preventDefault();$("q").focus()}return}
  if(e.key==="?"){e.preventDefault();openShortcutHelp(navHelpToggle);return}
  const g=e.key.length===1?SIDEBAR_SHORTCUT_GROUPS[e.key.toLowerCase()]:undefined;
  if(!g)return;
  e.preventDefault();
  if(modalOpen){setSidebarGroup(g);return}
  openSidebar("modal",sidebarMobileAccessMedia.matches?mobileNavToggle:railToggles.find(t=>t.dataset.group===g),g);
});

const sidebarGestureInteractive='button,a,input,select,textarea,[role="button"]';
let sidebarGesture=null,sidebarGesturePointerId=null,sidebarGestureTarget=null,sidebarGestureClaimed=false,sidebarGestureClickGuard=null;
function armClickGuard(pid,target){
  const guard={pid,target,expiresAt:performance.now()+500};sidebarGestureClickGuard=guard;
  setTimeout(()=>{if(sidebarGestureClickGuard===guard)sidebarGestureClickGuard=null},500);
}
function completeGesture(res,arm=false){
  const g=sidebarGesture,pid=sidebarGesturePointerId,target=sidebarGestureTarget,claimed=sidebarGestureClaimed;
  sidebarGesture=null;sidebarGesturePointerId=null;sidebarGestureTarget=null;sidebarGestureClaimed=false;
  sidebar.classList.remove("dragging");sidebar.style.removeProperty("transform");
  if(arm&&claimed)armClickGuard(pid,target);
  if(target?.hasPointerCapture?.(pid))target.releasePointerCapture(pid);
  if(res==="open"){if(g.trigger===pageMain)pageMain.tabIndex=-1;openSidebar("modal",g.trigger)}
  else if(res==="close")closeSidebar();
}
function cancelGesture(){if(sidebarGesture){cancelEdgeGesture(sidebarGesture);completeGesture("cancel")}}
on(document,"pointerdown",e=>{
  if(!sidebarCoarseMedia.matches||sidebarGesture||e.isPrimary===false||e.button!==0||e.pointerType==="mouse")return;
  if(e.target?.closest?.(sidebarGestureInteractive))return;
  const open=sidebar.dataset.openMode==="modal";
  const g=startEdgeGesture({x:e.clientX,y:e.clientY,sidebarOpen:open,withinSidebar:sidebar.contains(e.target),sidebarWidth:sidebar.getBoundingClientRect().width});
  if(!g)return;
  if(!open)g.trigger=e.target instanceof HTMLElement?(e.target.closest("[tabindex],a,button,input,select,textarea")||pageMain):pageMain;
  sidebarGesture=g;sidebarGesturePointerId=e.pointerId;sidebarGestureTarget=typeof e.target?.setPointerCapture==="function"?e.target:sidebar;sidebarGestureClaimed=false;
},true);
on(document,"pointermove",e=>{
  if(!sidebarGesture||e.pointerId!==sidebarGesturePointerId)return;
  const u=updateEdgeGesture(sidebarGesture,{x:e.clientX,y:e.clientY});
  if(u.state==="cancelled"){cancelGesture();return}
  if(u.state!=="horizontal")return;
  e.preventDefault();
  if(!sidebarGestureClaimed){sidebarGestureClaimed=true;sidebarGestureTarget.setPointerCapture(e.pointerId)}
  const w=sidebarGesture.sidebarWidth,off=sidebarGesture.sidebarOpen?Math.max(-w,Math.min(0,sidebarGesture.dx)):-w+Math.max(0,Math.min(w,sidebarGesture.dx));
  sidebar.classList.add("dragging");sidebar.style.transform=`translate3d(${off}px,0,0)`;
},{passive:false});
on(document,"pointerup",e=>{if(sidebarGesture&&e.pointerId===sidebarGesturePointerId){if(sidebarGestureClaimed)e.preventDefault();completeGesture(finishEdgeGesture(sidebarGesture),true)}});
const onGestureCancel=e=>{if(sidebarGesture&&e.pointerId===sidebarGesturePointerId)cancelGesture()};
on(document,"pointercancel",onGestureCancel);on(document,"lostpointercapture",onGestureCancel);
on(document,"click",e=>{
  const g=sidebarGestureClickGuard;if(!g)return;sidebarGestureClickGuard=null;
  if(performance.now()>g.expiresAt||(e.pointerId!==undefined&&e.pointerId!==g.pid)||g.target?.isConnected===false)return;
  const p=typeof e.composedPath==="function"?e.composedPath():[];
  if(e.target!==g.target&&!g.target?.contains?.(e.target)&&!p.includes(g.target))return;
  e.preventDefault();e.stopImmediatePropagation();
},true);
on(window,"resize",cancelGesture);on(window,"orientationchange",cancelGesture);

function syncUrl(mode="push"){
  const next=serializeState({...filterState,period,favOnly});
  if(next===location.search)return;
  const href=location.pathname+next+location.hash;
  if(mode==="replace")history.replaceState(null,"",href);else history.pushState(null,"",href);
}
function toggleFilter(key,id){
  const sel=new Set(filterState[key]);if(sel.has(id))sel.delete(id);else sel.add(id);
  filterState={...filterState,[key]:[...sel]};updateFilterUi();syncUrl();render();
}
function renderFilterGroup(container,defs,key){
  container.innerHTML=defs.map(({id})=>`<button class="filter-chip" type="button" data-filter-id="${esc(id)}" aria-pressed="false"></button>`).join("");
  on(container,"click",e=>{const b=e.target.closest("[data-filter-id]");if(b)toggleFilter(key,b.dataset.filterId)});
}
const filterLabel=(kind,id)=>tr((kind==="fields"?FIELD_MESSAGE_KEYS:FORM_MESSAGE_KEYS).get(id));
function updateFilterLabels(){
  document.querySelectorAll("#fieldFilters [data-filter-id]").forEach(b=>{b.textContent=filterLabel("fields",b.dataset.filterId)});
  document.querySelectorAll("#formFilters [data-filter-id]").forEach(b=>{b.textContent=filterLabel("forms",b.dataset.filterId)});
}
renderFilterGroup($("fieldFilters"),fields,"fields");renderFilterGroup($("formFilters"),forms,"forms");updateFilterLabels();

const activeDiscoveryCount=()=>filterState.fields.length+filterState.forms.length+(filterState.lang?1:0)+(filterState.excludeAi?1:0)+(filterState.excludeDocs?1:0)+(filterState.newOnly?1:0);
const filterBarSummary=c=>{const a=activeDiscoveryCount();return a?`${tr("result.count",{count:c})} · ${tr("result.filters",{count:a})}`:tr("result.count",{count:c})};
function activeFilterPillModel(){
  const pills=[];
  for(const id of filterState.fields)pills.push({kind:"fields",id,label:filterLabel("fields",id)});
  for(const id of filterState.forms)pills.push({kind:"forms",id,label:filterLabel("forms",id)});
  if(filterState.lang)pills.push({kind:"lang",id:filterState.lang,label:filterState.lang});
  if(filterState.excludeAi)pills.push({kind:"excludeAi",id:"excludeAi",label:tr("field.excludeAi")});
  if(filterState.excludeDocs)pills.push({kind:"excludeDocs",id:"excludeDocs",label:tr("field.excludeDocs")});
  if(filterState.newOnly)pills.push({kind:"newOnly",id:"newOnly",label:tr("field.newOnly")});
  return pills;
}
function renderActiveFilterPills(){
  const html=activeFilterPillModel().map(p=>`<button type="button" class="filter-toggle filter-pill" data-remove-filter="${esc(p.kind)}" data-remove-id="${esc(p.id)}" aria-label="${esc(tr("filter.removePill",{name:p.label}))}"><span aria-hidden="true">${esc(p.label)}</span><span class="filter-pill-x" aria-hidden="true">✕</span></button>`).join("");
  for(const id of ["activeFilterPills","emptyFilterPills"]){const box=$(id);if(box)box.innerHTML=html}
}
function removeActiveFilter(kind,id){
  if(kind==="fields"||kind==="forms"){toggleFilter(kind,id);return}
  if(kind==="lang")filterState={...filterState,lang:""};
  else if(kind==="excludeAi")filterState={...filterState,excludeAi:false};
  else if(kind==="excludeDocs")filterState={...filterState,excludeDocs:false};
  else if(kind==="newOnly")filterState={...filterState,newOnly:false};
  else return;
  updateFilterUi();syncUrl();render();
}
const setConflict=(btn,c,key)=>{btn.disabled=c;btn.title=c?tr(key):""};
const setFilterBarStatus=(msg,tone="")=>{const s=$("filterBarStatus");s.textContent=msg;s.dataset.tone=tone};
function updateFilterUi(){
  $("q").value=filterState.q;langSel.value=filterState.lang;sortSel.value=filterState.sort;
  sortSel.querySelector('[value="gain"]').disabled=period==="all";
  attr($("excludeAi"),"aria-pressed",filterState.excludeAi);attr($("excludeDocs"),"aria-pressed",filterState.excludeDocs);attr($("newOnly"),"aria-pressed",filterState.newOnly);
  const aiSel=filterState.fields.includes("ai-ml");
  setConflict($("excludeAi"),aiSel&&!filterState.excludeAi,"filter.conflictExcludeAi");
  document.querySelectorAll("[data-filter-id]").forEach(b=>{
    const key=b.closest("#fieldFilters")?"fields":"forms";
    attr(b,"aria-pressed",filterState[key].includes(b.dataset.filterId));
    setConflict(b,key==="fields"&&b.dataset.filterId==="ai-ml"&&filterState.excludeAi&&!aiSel,"filter.conflictAiField");
  });
  attr($("allReposBtn"),"aria-pressed",!favOnly);attr($("favOnlyBtn"),"aria-pressed",favOnly);
  seg.querySelectorAll("button").forEach(b=>attr(b,"aria-pressed",b.dataset.period===period));
  const count=activeDiscoveryCount();$("filterCount").hidden=!count;$("filterCountValue").textContent=count?String(count):"";
  renderActiveFilterPills();setFilterBarStatus("");
}
function applyFilterState(next){filterState=next;period=next.period;favOnly=next.favOnly;updateFilterUi();moveThumb();render()}

const seg=$("periodSeg"),thumb=$("segThumb");
function moveThumb(){const b=seg.querySelector(`[data-period="${period}"]`);if(b){thumb.style.width=`${b.offsetWidth}px`;thumb.style.transform=`translateX(${b.offsetLeft-2.5}px)`}}
function setPeriod(p){
  const nextSort=p==="all"&&filterState.sort==="gain"?"trending":filterState.sort;
  period=p;favOnly=false;filterState={...filterState,period:p,sort:nextSort,favOnly:false};
  updateFilterUi();moveThumb();syncUrl();render();
}
on(seg,"click",e=>{const next=periodFromButton(e.target.closest("button"));if(next)setPeriod(next)});
on(window,"resize",moveThumb);
if(typeof ResizeObserver==="function")new ResizeObserver(moveThumb).observe(seg);

const repoLabel=slug=>{const idx=repoIndexBySlug.get(slug);return idx!==undefined?REPOS[idx].name:slug};
function updateHiddenManager(){
  const slugs=[...hiddenSet];$("hiddenRepoSection").hidden=sidebar.dataset.group!=="history";
  $("hiddenRepoCount").textContent=tr("hidden.count",{count:slugs.length});
  $("restoreAllHiddenBtn").disabled=!slugs.length;
  $("hiddenRepoList").innerHTML=slugs.map(slug=>`<div class="hidden-repo-row"><span class="hidden-repo-name">${esc(repoLabel(slug))}</span><button class="hidden-restore" type="button" data-restore-hidden="${esc(slug)}" aria-label="${esc(tr("hidden.restoreRepo",{name:repoLabel(slug)}))}">${esc(tr("common.restore"))}</button></div>`).join("");
}
function renderRecentExits(exited=currentExited){
  currentExited=Array.isArray(exited)?exited:[];$("recentExitsSection").hidden=sidebar.dataset.group!=="history";
  const valid=currentExited.filter(item=>isValidSlug(item?.slug));
  $("recentExitsList").innerHTML=valid.length?valid.map(item=>`<a class="recent-exit-link" href="https://github.com/${esc(item.slug)}" target="_blank" rel="noopener">${esc(repoLabel(item.slug))} ↗</a>`).join(""):`<p class="sidebar-note">${esc(tr("exits.empty"))}</p>`;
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
    hideTip(false);render();showHiddenNotice(tr("hidden.didHide",{name:REPOS[idx].name}),{undoSlug:slug});
    if(focusUndo)requestAnimationFrame(()=>$("undoHideBtn").focus());
  }catch{showHiddenNotice(tr("hidden.saveError"),{tone:"error"})}
}
function restoreRepository(slug,{focusCard=false,focusManager=false}={}){
  try{
    hiddenSet=new Set(HiddenRepos.restore(storage,slug));render();
    if(focusCard)dismissHiddenNotice();else showHiddenNotice(tr("hidden.didRestore",{name:repoLabel(slug)}));
    requestAnimationFrame(()=>{
      if(focusCard){const i=repoIndexBySlug.get(slug);if(i!==undefined)document.querySelector(`.card[data-idx="${i}"]`)?.focus()}
      else if(focusManager)(document.querySelector(".hidden-restore")||sidebarClose).focus();
    });
  }catch{showHiddenNotice(tr("hidden.saveError"),{tone:"error"})}
}

const summaryAvailable=s=>Boolean(s&&["goal","usage","pros","cons","fit"].every(k=>typeof s[k]==="string"&&s[k].trim()));
function ensureSummaries(locale){
  const target=SUPPORTED_LOCALES.includes(locale)?locale:"en";
  if(summariesByLocale.has(target))return Promise.resolve(summariesByLocale.get(target));
  if(summariesInflight.has(target))return summariesInflight.get(target);
  summariesState.set(target,"loading");
  const refreshOpenTip=()=>{
    if(target===siteI18n.locale&&activeTipIndex!==null&&tipLayer.classList.contains("on")){
      const repo=REPOS[activeTipIndex];if(repo){tipLayer.innerHTML=tipHTML(repo,tipModal);if(tipModal)focusTipHead()}
    }
  };
  const req=fetch(`data/summaries/${target}.json`)
    .then(res=>res.ok?res.json():Promise.reject(new Error(`summaries HTTP ${res.status}`)))
    .then(p=>{
      const map=p?.summaries&&typeof p.summaries==="object"?p.summaries:{};
      summariesByLocale.set(target,map);summariesState.set(target,"ready");
      if(target===siteI18n.locale&&filterState.q)render();
      refreshOpenTip();return map;
    })
    .catch(()=>{summariesState.set(target,"error");refreshOpenTip();return null})
    .finally(()=>summariesInflight.delete(target));
  summariesInflight.set(target,req);return req;
}

function tipHTML(r,head=false){
  const locale=siteI18n.locale,bundle=summariesByLocale.get(locale),s=bundle?.[r.slug];
  const title=head?`<div class="rp-head"><h2 lang="en">${esc(r.name)}</h2><button type="button" class="rp-close" id="tipCloseBtn" aria-label="${esc(tr("tooltip.close"))}">✕</button></div>`:`<h2 lang="en">${esc(r.name)}</h2>`;
  const heading=`${title}<p class="tsub">${fmt(r.stars)} ★ · ⑂ ${fmt(r.forks)} · 👥 ${fmt(r.contributors||0)} ${esc(tr("repo.contributors"))} · ◎ ${fmt(r.issues||0)} ${esc(tr("repo.issues"))} · ${esc(r.lang||"")}</p>`;
  const readme=`<div class="tip-readme-row"><button type="button" class="rdbtn js-readme" data-slug="${esc(r.slug)}" data-name="${esc(r.name)}">${esc(tr("readme.view"))}</button></div>`;
  const actions=`<p class="thint tip-actions"><button type="button" class="rdbtn js-hide-repo" data-slug="${esc(r.slug)}">${esc(tr("tooltip.hide"))}</button></p>`;
  if(r.summary_status==="held")return `${heading}${readme}<div id="tipSummaryBody"><p class="tip-unavailable" role="status">${esc(tr("tooltip.held"))}</p><p class="thint tip-held-retry">${esc(tr("tooltip.heldRetry"))}</p></div>${actions}`;
  if(!bundle&&summariesState.get(locale)==="loading")return `${heading}${readme}<div id="tipSummaryBody"><p class="tip-unavailable" role="status">${esc(tr("tooltip.loading"))}</p></div>${actions}`;
  if(!summaryAvailable(s))return `${heading}${readme}<div id="tipSummaryBody"><p class="tip-unavailable" role="status">${esc(tr("tooltip.unavailable"))}</p></div>${actions}`;
  return `${heading}${readme}<div id="tipSummaryBody"><div class="trow"><span class="tlabel">🎯 ${esc(tr("tooltip.goal"))}</span><p>${esc(s.goal)}</p></div><div class="trow"><span class="tlabel">🛠 ${esc(tr("tooltip.usage"))}</span><p>${esc(s.usage)}</p></div><div class="trow"><span class="tlabel">👍 ${esc(tr("tooltip.pros"))}</span><p>${esc(s.pros)}</p></div><div class="trow"><span class="tlabel">👎 ${esc(tr("tooltip.cons"))}</span><p>${esc(s.cons)}</p></div><div class="trow"><span class="tlabel">💡 ${esc(tr("tooltip.fit"))}</span><p>${esc(s.fit)}</p></div><p class="tip-ai-note">${esc(tr("tooltip.aiNote"))}</p></div>${actions}`;
}

const categoryBadgeGroup=(cat,label,vals)=>vals.length?`<div class="category-group" data-category-group="${esc(cat)}"><span class="category-label">${esc(label)}:</span>${vals.map(v=>`<span class="badge category-badge" data-category="${esc(cat)}">${esc(v)}</span>`).join("")}</div>`:"";
function classificationBadges(repo){
  const {forms:rf,fields:rfl}=classifyRepo(repo);
  return `${categoryBadgeGroup("form",tr("classification.form"),rf.map(id=>filterLabel("forms",id)))}${categoryBadgeGroup("field",tr("classification.field"),rfl.filter(id=>id!=="ai-ml").map(id=>filterLabel("fields",id)))}${rfl.includes("ai-ml")?categoryBadgeGroup("ai",tr("classification.ai"),["AI"]):""}`;
}

const list=$("list"),empty=$("empty");
const histHtml=slug=>historyLoadError?`<p class="histnote">${esc(tr("history.failed"))}</p>`:!historyBySlug?`<p class="histnote">${esc(tr("history.loading"))}</p>`:historyHtml(slug,historyBySlug.get(slug),tr);
function updateVisitHeading(){
  const h=$("listHeading");
  if(!visitSummary.previousVisitAt||!currentVisibleRepos.length){h.textContent=tr("visit.heading");return}
  const date=visitSummary.previousVisitAt.slice(0,10);
  h.textContent=visitSummary.newSlugs.length?tr("visit.newSince",{count:visitSummary.newSlugs.length,date}):tr("visit.noneSince",{date});
}
function render(){
  list.classList?.add("rendered");
  const vp=period,gainOf=r=>periodGain(r,vp),dailyGainOf=r=>periodGain(r,"daily"),showPer=vp!=="all",sumMap=summariesByLocale.get(siteI18n.locale)||null;
  let items=REPOS.filter(r=>matchesRepo(r,filterState,sumMap?.[r.slug]||null));
  if(favOnly)items=items.filter(r=>favSet.has(r.slug));
  const matched=items.length;
  items=sortRepos(HiddenRepos.filterRepos(items,hiddenSet),filterState.sort,vp);
  currentVisibleRepos=items;
  const hiddenOnly=!items.length&&matched>0;
  empty.style.display=items.length?"none":"grid";
  $("emptyText").textContent=hiddenOnly?tr("empty.hiddenAll"):tr("empty.default");
  $("emptyResetBtn").hidden=hiddenOnly;$("emptyManageHiddenBtn").hidden=!hiddenOnly;
  const activeCount=activeDiscoveryCount(),sortLabel=tr(`sort.${filterState.sort==="trending"?"original":filterState.sort}`);
  $("filterSummary").textContent=[tr("result.count",{count:items.length}),sortLabel,...(activeCount?[tr("result.filters",{count:activeCount})]:[]),...(favOnly?[tr("result.favorites")]:[]),...(hiddenSet.size?[tr("result.hidden",{count:hiddenSet.size})]:[])].join(" · ");
  setFilterBarStatus(filterBarSummary(items.length));updateHiddenManager();
  const maxT=showPer?Math.max(...items.map(gainOf),1):1;
  list.innerHTML=items.map((r,i)=>{
    if(!isValidSlug(r.slug))return "";
    const idx=repoIndexBySlug.get(r.slug),unit=showPer?tr(vp==="daily"?"period.today":vp==="weekly"?"period.thisWeek":"period.thisMonth"):"",faved=favSet.has(r.slug);
    const badges=badgeModel(r,SIGNALS.get(r.slug)||r.signal||null,vp),mem=MEMBERSHIP_STATUS.get(r.slug.toLowerCase());
    const memBadge=mem==="new"?`<span class="badge membership-new" title="${esc(tr("badges.new"))}">${esc(tr("badges.newLabel"))}</span>`:mem==="reentered"?`<span class="badge membership-reentered" title="${esc(tr("badges.reentered"))}">${esc(tr("badges.reenteredLabel"))}</span>`:"";
    const visitBadge=newSinceLastVisit.has(r.slug)?`<span class="badge visit-new" title="${esc(tr("visit.badgeTitle"))}">${esc(tr("visit.badge"))}</span>`:"";
    const health=activityHealth(r.pushed_at,catalogRefDate),hLabel=tr(health.labelKey),hTitle=tr("health.badgeTitle",{status:hLabel,date:r.pushed_at||tr("refresh.unknown")});
    const safeColor=HEX_COLOR_RE.test(r.color||"")?r.color:"#888888",dailyGain=dailyGainOf(r),gainPct=showPer?Math.max(4,(gainOf(r)/maxT)*100):0;
    return `<article class="card" tabindex="0" data-idx="${idx}" data-href="https://github.com/${esc(r.slug)}" aria-label="${esc(tr("repo.aria",{name:r.name}))}" aria-keyshortcuts="Delete"><button type="button" class="favbtn${faved?" on":""}" data-slug="${esc(r.slug)}" title="${esc(tr("repo.favorite"))}" aria-label="${esc(tr(faved?"repo.favoriteRemove":"repo.favoriteAdd",{name:r.name}))}" aria-pressed="${faved}"${favoriteBusy?" disabled":""}>${faved?"★":"☆"}</button><div class="rank">${i+1}</div><div class="cbody"><div class="cname"><a class="repo-link" lang="en" href="https://github.com/${esc(r.slug)}" target="_blank" rel="noopener">${esc(r.name)}</a>${memBadge}${visitBadge}<span class="badge health-badge" data-health="${esc(health.tier)}" title="${esc(hTitle)}">${esc(hLabel)}</span>${badges.streakDays?`<span class="badge" title="${esc(tr("badges.streak"))}">🔥 ${badges.streakDays}</span>`:""}${badges.starsChange!==null?`<span class="rankchg" title="${esc(tr("badges.change"))}">${badges.starsChange>0?"↑":"↓"}${fmt(Math.abs(badges.starsChange))}</span>`:""}${badges.hot?`<span class="badge" title="${esc(tr("badges.hot"))}">HOT</span>`:""}</div><div class="category-badges">${classificationBadges(r)}</div><p class="cdesc">${esc(r.desc)}</p><div class="cmeta">${r.lang?`<span><i class="dot" data-color="${esc(safeColor)}"></i>${esc(r.lang)}</span>`:""}<span>⑂ ${fmt(r.forks)} ${esc(tr("repo.forks"))}</span><span>👥 ${fmt(r.contributors||0)} ${esc(tr("repo.contributors"))}</span><span>◎ ${fmt(r.issues||0)} ${esc(tr("repo.issues"))}</span>${r.pushed_at?`<span>🕒 ${esc(tr("repo.commit"))} ${esc(r.pushed_at)}</span>`:""}${r.latest_release?`<span>🏷 ${esc(tr("repo.release"))} ${esc(r.latest_release)}</span>`:""}${showPer?`<span class="today">★ +${fmt(gainOf(r))} <span class="today-unit">${esc(unit)}</span></span>`:dailyGain===null?"":`<span class="today">★ +${fmt(dailyGain)} <span class="today-unit">${esc(tr("period.today"))}</span></span>`}</div>${showPer?`<div class="spark"><i data-width="${gainPct.toFixed(1)}"></i></div>`:""}<div class="sparkhist" data-slug="${esc(r.slug)}">${histHtml(r.slug)}</div></div><div class="cstat"><div class="stars">${fmt(r.stars)}</div><div class="slabel">${esc(tr("repo.totalStars"))}</div></div></article>`;
  }).join("");
  list.querySelectorAll(".dot[data-color]").forEach(el=>{el.style.backgroundColor=el.dataset.color});
  list.querySelectorAll(".spark i[data-width]").forEach(el=>{el.style.width=`${el.dataset.width}%`});
  refreshTipDescription();updateVisitHeading();
}
const renderHist=()=>document.querySelectorAll(".sparkhist[data-slug]").forEach(el=>{const h=histHtml(el.dataset.slug);if(el.innerHTML!==h)el.innerHTML=h});

on(list,"click",async e=>{
  const btn=e.target.closest(".favbtn");
  if(btn){e.preventDefault();e.stopPropagation();try{await globalThis.favoriteController.toggle(btn.dataset.slug)}catch{}return}
  if(e.target.closest(".favbtn,.js-readme,.js-hide-repo,button,a"))return;
  const card=e.target.closest(".card");if(!card)return;
  if(!touchLayout()){window.open(card.dataset.href,"_blank","noopener");return}
  if(touchCardAction({activeIndex:activeTipIndex,cardIndex:+card.dataset.idx,tooltipOpen:tipLayer.classList.contains("on")})==="show"){e.preventDefault();showTip(card)}
});
on(list,"keydown",e=>{
  const card=e.target.closest(".card");if(!card)return;
  if(e.key==="Delete"&&e.target===card){e.preventDefault();const r=REPOS[+card.dataset.idx];if(r)hideRepository(r.slug,true);return}
  if((e.key!=="Enter"&&e.key!==" ")||e.target!==card)return;
  e.preventDefault();window.open(card.dataset.href,"_blank","noopener");
});

const setFavoriteView=en=>{favOnly=en;filterState={...filterState,favOnly:en};updateFilterUi();syncUrl();render()};
on($("allReposBtn"),"click",()=>setFavoriteView(false));
on($("favOnlyBtn"),"click",()=>setFavoriteView(true));

let qDebounceTimer=null;const qInput=$("q");
function flushSearchInput(){
  if(qDebounceTimer!==null){clearTimeout(qDebounceTimer);qDebounceTimer=null}
  if(filterState.q!==qInput.value){filterState={...filterState,q:qInput.value};syncUrl("replace")}
  render();
}
on(qInput,"input",()=>{
  ensureSummaries(siteI18n.locale);
  if(qDebounceTimer!==null)clearTimeout(qDebounceTimer);
  qDebounceTimer=setTimeout(()=>{qDebounceTimer=null;flushSearchInput()},150);
});
on(qInput,"keydown",e=>{if(e.key==="Enter")flushSearchInput()});
on(langSel,"change",()=>{filterState={...filterState,lang:langSel.value};updateFilterUi();syncUrl();render()});
on(sortSel,"change",()=>{const sort=period==="all"&&sortSel.value==="gain"?"trending":sortSel.value;filterState={...filterState,sort};updateFilterUi();syncUrl();render()});
on($("excludeAi"),"click",()=>{filterState={...filterState,excludeAi:!filterState.excludeAi};updateFilterUi();syncUrl();render()});
on($("excludeDocs"),"click",()=>{filterState={...filterState,excludeDocs:!filterState.excludeDocs};updateFilterUi();syncUrl();render()});
on($("newOnly"),"click",()=>{filterState={...filterState,newOnly:!filterState.newOnly};updateFilterUi();syncUrl();render()});
on($("clearFiltersBtn"),"click",()=>{
  if(qDebounceTimer!==null){clearTimeout(qDebounceTimer);qDebounceTimer=null}
  filterState={...filterState,lang:"",fields:[],forms:[],excludeAi:false,excludeDocs:false,newOnly:false};
  updateFilterUi();syncUrl();render();
});

for(const cid of ["activeFilterPills","emptyFilterPills"]){
  on($(cid),"click",e=>{
    const pill=e.target.closest("[data-remove-filter]");if(!pill)return;
    const box=pill.parentElement,idx=box?Array.prototype.indexOf.call(box.children,pill):-1;
    removeActiveFilter(pill.dataset.removeFilter,pill.dataset.removeId);
    if(box)(box.children[Math.min(idx,box.children.length-1)]||box.closest?.(".filter-bar,.empty")?.querySelector("button:not([disabled]),input")||$("q"))?.focus?.();
  });
}
on($("hiddenRepoList"),"click",e=>{const b=e.target.closest("[data-restore-hidden]");if(b)restoreRepository(b.dataset.restoreHidden,{focusManager:true})});
on($("restoreAllHiddenBtn"),"click",()=>{try{hiddenSet=new Set(HiddenRepos.restoreAll(storage));render();showHiddenNotice(tr("hidden.restoreAll"));sidebarClose.focus()}catch{showHiddenNotice(tr("hidden.saveError"),{tone:"error"})}});
on($("undoHideBtn"),"click",()=>{if(lastHiddenSlug)restoreRepository(lastHiddenSlug,{focusCard:true})});
on($("dismissHiddenNoticeBtn"),"click",dismissHiddenNotice);
on($("emptyManageHiddenBtn"),"click",e=>{openSidebar("modal",e.currentTarget,"history");requestAnimationFrame(()=>document.querySelector(".hidden-restore")?.focus())});
on(window,"popstate",()=>{if(qDebounceTimer!==null){clearTimeout(qDebounceTimer);qDebounceTimer=null}applyFilterState(parseState(location.search,LANGUAGES))});

const setPresetStatus=m=>{$("presetStatus").textContent=m};
function renderPresets(){
  const presets=FilterPresets.read(storage);
  $("presetList").innerHTML=presets.length?presets.map(p=>`<div class="preset-row"><button class="preset-apply" type="button" data-apply-preset="${esc(p.name)}" aria-label="${esc(tr("preset.apply",{name:p.name}))}">${esc(p.name)}</button><button class="preset-delete" type="button" data-delete-preset="${esc(p.name)}" aria-label="${esc(tr("preset.delete",{name:p.name}))}">✕</button></div>`).join(""):`<p class="sidebar-note">${esc(tr("preset.empty"))}</p>`;
}
on($("presetForm"),"submit",e=>{
  e.preventDefault();const f=$("presetName");
  try{FilterPresets.save(storage,{name:f.value,query:serializeState(currentExportState())});const name=FilterPresets.normalizeName(f.value);f.value="";renderPresets();setPresetStatus(tr("preset.saved",{name}))}
  catch(err){setPresetStatus(err.message==="presets cannot exceed 20"?tr("preset.limit"):err.message==="preset name is required"?tr("preset.nameRequired"):tr("preset.saveError"))}
});
on($("presetList"),"click",e=>{
  const appBtn=e.target.closest("[data-apply-preset]");
  if(appBtn){const p=FilterPresets.read(storage).find(v=>v.name===appBtn.dataset.applyPreset);if(p){applyFilterState(parseState(p.query,LANGUAGES));syncUrl();setPresetStatus("")}return}
  const delBtn=e.target.closest("[data-delete-preset]");if(!delBtn)return;
  const name=delBtn.dataset.deletePreset;
  try{FilterPresets.remove(storage,name);renderPresets();setPresetStatus(tr("preset.deleted",{name}));(document.querySelector(".preset-delete")||$("presetName")).focus()}
  catch{setPresetStatus(tr("preset.saveError"))}
});
renderPresets();

const currentExportState=()=>({...filterState,period,favOnly});
const loadExportModule=()=>exportModPromise??=import("./export.js");
const setExportStatus=(m,tone="")=>{const s=$("exportStatus");s.textContent=m;s.dataset.tone=tone};
on($("copyLinkBtn"),"click",async()=>{try{const exp=await loadExportModule();await exp.copyText(exp.buildSourceUrl(location,currentExportState(),serializeState));setFilterBarStatus(tr("export.linkCopied"),"success")}catch{setFilterBarStatus(tr("export.copyFailed"),"error")}});
on($("compactToggle"),"click",()=>{compactView=!compactView;try{storage.setItem(COMPACT_VIEW_KEY,compactView?"1":"0")}catch{}applyCompactView()});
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

const panel=$("readmePanel"),scrim=$("readmeScrim"),readmeBody=$("readmeBody"),readmeVariantTabs=$("readmeVariantTabs");
let readmeTrigger=null,currentReadme=null;
function setReadmeBody(html,immediate=false){
  readmeBody.innerHTML=html;
  if(!immediate&&!reducedMotion()&&readmeBody.animate)readmeBody.animate([{opacity:.35,transform:"translate3d(0,6px,0)"},{opacity:1,transform:"translate3d(0,0,0)"}],{duration:220,easing:"cubic-bezier(.16,1,.3,1)"});
}
function closeReadme(restoreFocus=true){
  if(!panel.classList.contains("open"))return;
  setModalOverlay(panel,scrim,false);pageMain.classList.remove("reading");syncBodyOverlay();
  if(restoreFocus&&readmeTrigger instanceof HTMLElement)readmeTrigger.focus();
  scheduleScrollTopUpdate();
}
on($("rpClose"),"click",()=>closeReadme());on(scrim,"click",()=>closeReadme());
on(document,"keydown",e=>{if(e.key==="Escape")closeReadme()});
on(panel,"keydown",e=>trapFocus(panel,e));
on(readmeBody,"click",e=>{
  const btn=e.target.closest(".readme-ext-img");if(!btn)return;
  e.preventDefault();e.stopPropagation();
  let safeUrl;try{const u=new URL(btn.dataset.extImg||"");if(u.protocol!=="https:"&&u.protocol!=="http:")return;safeUrl=u.href}catch{return}
  const a=document.createElement("a");a.className="readme-ext-img-link";a.href=safeUrl;a.target="_blank";a.rel="noopener noreferrer";a.textContent=btn.dataset.extAlt?`${btn.dataset.extAlt} ↗`:safeUrl;
  const outerLink=btn.closest("a");
  if(outerLink){outerLink.insertAdjacentElement("afterend",a);btn.remove()}
  else btn.replaceWith(a);
});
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
const renderReadmeVariantTabs=st=>{readmeVariantTabs.innerHTML=st.metadata.variants.map(v=>`<button type="button" data-readme-variant="${esc(v.id)}" aria-pressed="${v.id===st.currentId}">${esc(readmeVariantLabel(v))}</button>`).join("")};
const selectedReadmeVariant=(m,pref=siteI18n.locale)=>m.variants.find(v=>v.locale===pref)||m.canonical;
const readmeGithubUrl=(st,v)=>`https://github.com/${st.slug}/blob/${st.metadata.defaultBranchHeadSha}/${encodeReadmePath(v.path)}`;
function readmeCacheUrl(slug){const [o,r]=slug.split("/");return `data/readmes/${encodeURIComponent(o)}__${encodeURIComponent(r)}.json`}
async function showReadmeVariant(id,{focus=false}={}){
  const state=currentReadme,v=state?.metadata.variants.find(x=>x.id===id);if(!state||!v)return;
  readmeBody.lang=v.locale||"en";state.currentId=id;renderReadmeVariantTabs(state);
  $("rpOpenGithub").onclick=()=>window.open(readmeGithubUrl(state,v),"_blank","noopener");
  if(focus)readmeVariantTabs.querySelector(`[data-readme-variant="${CSS.escape(id)}"]`)?.focus();
  if(state.cache.has(id)){setReadmeBody(state.cache.get(id));return}
  setReadmeBody(tr("readme.loading"),true);
  try{
    let md=v.markdown;
    if(!md){const res=await fetch(`https://raw.githubusercontent.com/${state.slug}/${state.metadata.defaultBranchHeadSha}/${encodeReadmePath(v.path)}`);if(!res.ok)throw new Error(String(res.status));md=await res.text()}
    await verifyReadmeContent(md,v.contentSha256);
    const {renderMarkdown}=await (readmeModPromise??=import("./readme-markdown.js"));
    const html=renderMarkdown(md,{repoBaseUrl:`https://github.com/${state.slug}/blob/${state.metadata.defaultBranchHeadSha}`,rawBaseUrl:`https://raw.githubusercontent.com/${state.slug}/${state.metadata.defaultBranchHeadSha}`,t:tr});
    if(currentReadme!==state)return;
    state.cache.set(id,html);if(state.currentId===id)setReadmeBody(html);
  }catch{
    if(currentReadme!==state||state.currentId!==id)return;
    setReadmeBody(`<p>${esc(tr("readme.unavailable"))}</p><p><a class="readme-direct-link" href="${esc(readmeGithubUrl(state,v))}" target="_blank" rel="noopener noreferrer">${esc(tr("readme.direct"))}</a></p>`);
  }
}
async function openReadme(slug,name){
  if(!isValidSlug(slug))return;
  const idx=repoIndexBySlug.get(slug);
  readmeTrigger=(idx!==undefined&&document.querySelector(`.card[data-idx="${idx}"]`))||document.activeElement;
  if(shortcutHelp.classList.contains("open"))closeShortcutHelp(false);
  closeSidebar(false);hideTip(false);
  $("rpTitle").textContent=name;readmeBody.lang="";setReadmeBody(tr("readme.loading"),true);
  setModalOverlay(panel,scrim,true);pageMain.classList.add("reading");document.body.classList.add("overlay-open");$("rpClose").focus();hideScrollTopImmediately();
  let meta=readmeMetaCache.get(slug)||null;
  if(!meta){try{const res=await fetch(readmeCacheUrl(slug));if(res.ok)meta=normalizeReadmePayload(await res.json());if(meta)readmeMetaCache.set(slug,meta)}catch{}}
  if(!meta){
    currentReadme=null;readmeVariantTabs.innerHTML="";$("rpOpenGithub").onclick=()=>window.open(`https://github.com/${slug}`,"_blank","noopener");
    setReadmeBody(`<p>${esc(tr("readme.unavailable"))}</p><p><a class="readme-direct-link" href="https://github.com/${esc(slug)}" target="_blank" rel="noopener noreferrer">${esc(tr("readme.direct"))}</a></p>`);
    return;
  }
  const sel=selectedReadmeVariant(meta);currentReadme={slug,name,metadata:meta,currentId:sel.id,cache:new Map()};
  renderReadmeVariantTabs(currentReadme);await showReadmeVariant(sel.id);
}
on(readmeVariantTabs,"click",e=>{const b=e.target.closest("[data-readme-variant]");if(b)showReadmeVariant(b.dataset.readmeVariant,{focus:true})});

function resetAllState(scroll=true){
  if(qDebounceTimer!==null){clearTimeout(qDebounceTimer);qDebounceTimer=null}
  applyFilterState(defaultState());syncUrl();closeSidebar(false);
  if(scroll)window.scrollTo({top:0,behavior:reducedMotion()?"auto":"smooth"});
}
on($("resetBtn"),"click",()=>resetAllState());on($("emptyResetBtn"),"click",()=>resetAllState(false));

const scrollTopButton=$("scrollTopBtn"),hiddenNotice=$("hiddenNotice");let scrollTopFrame=null;
const scrollTopBlocked=()=>sidebar.dataset.openMode==="modal"||sidebarScrim.classList.contains("on")||panel.classList.contains("open")||scrim.classList.contains("on");
const scrollTopOffset=()=>hiddenNotice.hidden?16:Math.max(16,Math.ceil(window.innerHeight-hiddenNotice.getBoundingClientRect().top+16));
function setScrollTopVisible(vis){
  if(!vis){scrollTopButton.classList.remove("visible");scrollTopButton.hidden=true;scrollTopButton.inert=true;scrollTopButton.tabIndex=-1;return}
  const ent=scrollTopButton.hidden;scrollTopButton.hidden=false;scrollTopButton.inert=false;scrollTopButton.tabIndex=0;
  if(ent){scrollTopButton.classList.remove("visible");scrollTopButton.getBoundingClientRect()}
  scrollTopButton.classList.add("visible");
}
const hideScrollTopImmediately=()=>setScrollTopVisible(false);
function updateScrollTopButton(){scrollTopFrame=null;scrollTopButton.style.setProperty("--scroll-top-offset",`${scrollTopOffset()}px`);setScrollTopVisible(window.scrollY>window.innerHeight&&!scrollTopBlocked())}
function scheduleScrollTopUpdate(){if(scrollTopFrame===null)scrollTopFrame=requestAnimationFrame(updateScrollTopButton)}
for(const ev of ["scroll","resize","orientationchange"])on(window,ev,scheduleScrollTopUpdate,{passive:true});
on(scrollTopButton,"click",()=>window.scrollTo({top:0,behavior:reducedMotion()?"auto":"smooth"}));
scheduleScrollTopUpdate();

const tipLayer=$("tipLayer"),tipScrim=$("tipScrim"),listStage=$("listStage");
let hideTimer=null,activeTipIndex=null,tipModal=false,tipTrigger=null,describedCard=null;
function setTipDescription(card){if(describedCard&&describedCard!==card)describedCard.removeAttribute("aria-describedby");describedCard=card||null;if(card)attr(card,"aria-describedby","tipSummaryBody")}
function refreshTipDescription(){
  if(!tipLayer.classList.contains("on")||activeTipIndex===null)return;
  const card=document.querySelector(`.card[data-idx="${activeTipIndex}"]`);if(!card)return;
  setTipDescription(card);if(tipModal)tipTrigger=card;
}
const focusTipHead=()=>$("tipCloseBtn")?.focus();
function currentListShift(){const v=getComputedStyle(listStage).transform;return !v||v==="none"?0:new DOMMatrixReadOnly(v).m41}
function positionTip(card){
  const rect=card.getBoundingClientRect(),sh=currentListShift();
  tipLayer.style.maxHeight="";const m=tipLayer.getBoundingClientRect();
  const pos=tooltipLayout({card:{left:rect.left-sh,right:rect.right-sh,top:rect.top,bottom:rect.bottom,width:rect.width,height:rect.height},viewport:{width:innerWidth,height:innerHeight},tooltip:{width:tipLayer.offsetWidth||m.width,height:tipLayer.offsetHeight||m.height||360}});
  listStage.style.transform=pos.shift?`translate3d(${pos.shift}px,0,0)`:"";
  tipLayer.style.maxHeight=pos.mode==="rail"&&pos.shift<0?`${Math.max(120,innerHeight-pos.y-12)}px`:"";
  tipLayer.style.left=`${pos.x}px`;tipLayer.style.top=`${pos.y}px`;
}
function showTip(card){
  if(sidebar.dataset.openMode==="hover"){if(sidebar.matches(":focus-within")||navToggle.matches(":focus"))return;closeSidebar(false)}
  clearTimeout(hideTimer);const idx=+card.dataset.idx,r=REPOS[idx];if(!r)return;
  ensureSummaries(siteI18n.locale);
  if(activeTipIndex===idx&&tipLayer.classList.contains("on")){positionTip(card);return}
  activeTipIndex=idx;const modal=touchLayout();
  tipLayer.innerHTML=tipHTML(r,modal);positionTip(card);tipLayer.classList.add("on");tipLayer.inert=false;attr(tipLayer,"aria-hidden",false);setTipDescription(card);
  if(!modal)return;
  tipModal=true;tipTrigger=card;attr(tipLayer,"aria-modal",true);tipScrim.classList.add("on");pageMain.inert=true;document.body.classList.add("overlay-open");hideScrollTopImmediately();focusTipHead();
}
function hideTip(restoreFocus=true){
  setTipDescription(null);tipLayer.classList.remove("on");attr(tipLayer,"aria-hidden",true);tipLayer.inert=true;activeTipIndex=null;listStage.style.transform="";
  if(!tipModal)return;
  tipModal=false;tipLayer.removeAttribute("aria-modal");tipScrim.classList.remove("on");pageMain.inert=false;syncBodyOverlay();
  const trg=tipTrigger;tipTrigger=null;if(restoreFocus&&trg instanceof HTMLElement&&trg.isConnected)trg.focus();
  scheduleScrollTopUpdate();
}
on(list,"mouseover",e=>{if(touchLayout())return;const c=e.target.closest(".card");if(c&&!(e.relatedTarget&&c.contains(e.relatedTarget)))showTip(c)});
on(list,"focusin",e=>{if(!touchLayout()){const c=e.target.closest(".card");if(c)showTip(c)}});
on(list,"focusout",()=>{hideTimer=setTimeout(()=>hideTip(),120)});
on(list,"mouseleave",e=>{if(!e.relatedTarget?.closest?.("#tipLayer"))hideTimer=setTimeout(()=>hideTip(),120)});
on(tipLayer,"mouseenter",()=>clearTimeout(hideTimer));
on(tipLayer,"mouseleave",()=>{hideTimer=setTimeout(()=>hideTip(),150)});
on(tipLayer,"click",e=>{
  if(e.target.closest("#tipCloseBtn")){e.preventDefault();hideTip();return}
  const hb=e.target.closest(".js-hide-repo");if(hb){e.preventDefault();hideRepository(hb.dataset.slug,e.detail===0);return}
  const rb=e.target.closest(".js-readme");if(rb){e.preventDefault();openReadme(rb.dataset.slug,rb.dataset.name)}
});
on(tipLayer,"keydown",e=>{if(tipModal)trapFocus(tipLayer,e)});
on(tipScrim,"click",()=>hideTip());
on(document,"keydown",e=>{if(e.key==="Escape"&&tipModal)hideTip()});
on(document,"click",e=>{if(touchLayout()&&tipLayer.classList.contains("on")&&!e.target.closest("#tipLayer")&&!e.target.closest(".card"))hideTip()});
on(window,"scroll",()=>{const c=activeTipIndex===null?null:document.querySelector(`.card[data-idx="${activeTipIndex}"]`);if(c&&tipLayer.classList.contains("on"))positionTip(c)},{passive:true});
on(window,"resize",()=>hideTip());

function updateRefreshStatus(next){
  if(next!==undefined)lastRefreshValue=next;
  if(!$("refreshStatus"))return;
  const f=new Intl.DateTimeFormat(siteI18n.locale,{timeZone:"Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false});
  const lastText=Number.isFinite(lastRefreshValue)?f.format(new Date(lastRefreshValue)):(lastRefreshValue||tr("refresh.unknown"));
  $("luLast").textContent=tr("refresh.lastAt",{time:lastText});
  $("luNext").textContent=tr("refresh.nextAt",{time:f.format(RefreshSchedule.nextRefreshTime(Date.now()))});
  $("luCadence").textContent=tr("refresh.cadence");
}
on($("siteLocale"),"change",e=>siteI18n.setLocale(e.currentTarget.value));
on(document,"site-locale-change",()=>{
  ensureSummaries(siteI18n.locale);updateFilterLabels();renderActiveFilterPills();
  if(REPOS.length)render();
  if(activeTipIndex!==null&&tipLayer.classList.contains("on")){const r=REPOS[activeTipIndex];if(r){tipLayer.innerHTML=tipHTML(r,tipModal);if(tipModal)focusTipHead()}}
  updateRefreshStatus();renderRecentExits(currentExited);updateVisitHeading();renderPresets();
});

const syncStatusEl=$("syncStatus"),loginBtn=$("loginBtn"),logoutBtn=$("logoutBtn");
function setSyncMessage(key,tone){
  const msg=tr(key);syncStatusEl.dataset.i18n=key;syncStatusEl.dataset.i18nTitle=key;
  syncStatusEl.textContent=msg;syncStatusEl.title=msg;attr(syncStatusEl,"aria-label",tr("account.syncLabel",{message:msg}));syncStatusEl.dataset.tone=tone;
}
function keepGuestMode(){
  setSyncMessage("account.unavailable","error");loginBtn.hidden=true;logoutBtn.hidden=true;
  globalThis.applyFavoriteState({favorites:globalThis.favoriteController.favorites(),busy:false});
}
let hasAcc=false;try{hasAcc=storage.getItem(ACCOUNT_MARKER_KEY)==="1"}catch{}
if(hasAcc){
  import("./firebase-client.js").catch(keepGuestMode);
}else{
  setSyncMessage("account.guest","notice");loginBtn.disabled=false;
  let cp=null,pub=false;
  const prep=(fromClick=false)=>(cp??=import("./firebase-client.js")).then(async c=>{
    const r=await c.ready;
    if(r===true&&!loginBtn.hidden){pub=true;loginBtn.disabled=false;if(fromClick)setSyncMessage("account.retry","notice")}
    return r;
  });
  const prefetch=()=>{prep(false).catch(()=>{})};
  on(loginBtn,"pointerenter",prefetch,{once:true});on(loginBtn,"focus",prefetch,{once:true});
  on(loginBtn,"click",()=>{if(pub)return;setSyncMessage("account.preparing","notice");loginBtn.disabled=true;prep(true).catch(keepGuestMode)},{once:true});
}

setSidebarGroup(sidebar.dataset.group);
Promise.all([
  fetch("data/catalog.json").then(r=>r.ok?r.json():Promise.reject(new Error(`catalog HTTP ${r.status}`))),
  siteI18n.ready,
]).then(([catalog])=>{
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
  updateFilterLabels();updateFilterUi();
  requestAnimationFrame(()=>{moveThumb();render()});
  loadStarHistory("star-history.json",fetch).then(m=>{historyBySlug=m;renderHist()}).catch(()=>{historyLoadError=true;renderHist()});
  const prefetchSum=()=>ensureSummaries(siteI18n.locale);
  if(typeof requestIdleCallback==="function")requestIdleCallback(prefetchSum,{timeout:1500});else setTimeout(prefetchSum,250);
}).catch(()=>{updateFilterUi();render()});
