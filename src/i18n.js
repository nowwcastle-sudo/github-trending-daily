export const STORAGE_KEY="github-trending-site-locale-v1";
export const SUPPORTED_LOCALES=Object.freeze(["en","ko","zh-CN","es","ja"]);

export function normalizeLocale(v){
  const s=String(v||"").trim().replaceAll("_","-").toLowerCase();
  if(!s)return null;
  if(s==="zh"||s.startsWith("zh-"))return "zh-CN";
  return SUPPORTED_LOCALES.find(l=>s===l.toLowerCase()||s.startsWith(`${l.toLowerCase()}-`))||null;
}
export function resolveLocale(storage,nav){
  try{const saved=normalizeLocale(storage?.getItem?.(STORAGE_KEY));if(saved)return saved}catch{}
  const list=Array.isArray(nav?.languages)?nav.languages:[nav?.language];
  for(const c of list){const l=normalizeLocale(c);if(l)return l}
  return "en";
}
export function interpolate(v,p={}){
  return String(v).replace(/\{([A-Za-z0-9_]+)\}/g,(_,k)=>Object.hasOwn(p,k)?String(p[k]):`{${k}}`);
}
export function createI18n({document:doc=globalThis.document,storage=globalThis.localStorage,navigator:nav=globalThis.navigator,fetchImpl=globalThis.fetch,initialMessages=null,baseUrl="data/i18n"}={}){
  const cache=new Map(),inflight=new Map();
  if(initialMessages&&typeof initialMessages==="object")for(const [k,v] of Object.entries(initialMessages))if(v&&typeof v==="object")cache.set(k,v);
  let locale=resolveLocale(storage,nav);
  const t=(k,p)=>interpolate(cache.get(locale)?.[k]??cache.get("en")?.[k]??k,p);
  function applyDom(notify=false){
    if(!doc)return;
    doc.documentElement?.setAttribute?.("lang",locale);
    if("title" in doc&&cache.has(locale))doc.title=t("document.title");
    if(cache.has(locale)){
      doc.querySelectorAll?.("[data-i18n]").forEach(n=>{n.textContent=t(n.dataset.i18n)});
      for(const a of ["aria-label","title","placeholder"]){
        const dn=`i18n${a.split("-").map(x=>x[0].toUpperCase()+x.slice(1)).join("")}`;
        doc.querySelectorAll?.(`[data-i18n-${a}]`).forEach(n=>n.setAttribute(a,t(n.dataset[dn])));
      }
    }
    const sel=doc.getElementById?.("siteLocale");if(sel)sel.value=locale;
    doc.querySelectorAll?.("#localeGroup [data-locale]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.locale===locale)));
    if(notify&&typeof globalThis.CustomEvent==="function")doc.dispatchEvent?.(new globalThis.CustomEvent("site-locale-change",{detail:{locale}}));
  }
  function loadLocale(target){
    const loc=normalizeLocale(target)||"en";
    if(cache.has(loc))return Promise.resolve(cache.get(loc));
    if(inflight.has(loc))return inflight.get(loc);
    if(typeof fetchImpl!=="function")return Promise.resolve(null);
    const req=fetchImpl(`${baseUrl}/${loc}.json`).then(r=>r?.ok?r.json():Promise.reject()).then(d=>{if(d&&typeof d==="object")cache.set(loc,d);return d||null}).catch(()=>null).finally(()=>{inflight.delete(loc)});
    inflight.set(loc,req);return req;
  }
  function apply(next=locale,{persist=false,notify=false}={}){
    locale=normalizeLocale(next)||"en";
    if(persist){try{storage?.setItem?.(STORAGE_KEY,locale)}catch{}}
    applyDom(notify);
    if(!cache.has(locale))return loadLocale(locale).then(d=>{if(d&&locale===(normalizeLocale(next)||"en"))applyDom(notify);return locale});
    return Promise.resolve(locale);
  }
  const ready=apply(locale);
  return Object.freeze({get locale(){return locale},t,setLocale(n){return apply(n,{persist:true,notify:true})},apply,loadLocale,ready});
}
