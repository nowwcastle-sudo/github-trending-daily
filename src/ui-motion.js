export const SIDEBAR_GROUPS=Object.freeze(["account","explore","history","export"]);
export const SIDEBAR_HOVER_CLOSE_DELAY_MS=500;

const CLI_CMD_RE=/^(?:(?:npm|npx|pnpm|yarn|bun|pip|pip3|uv|uvx|poetry|cargo|brew|docker|curl|irm|winget|choco|apt|helm|kubectl|cmake|make|python3?|node|claude|gemini|\/plugin)|(?:go\s+(?:install|run)|git\s+clone))\s+\S+/;
const BACKTICK_RE=/`([^`\r\n]+)`/g;
const defaultEsc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);

export function periodGain(repo,period){
  const k=period==="daily"?"stars_daily":period==="weekly"?"stars_weekly":period==="monthly"?"stars_monthly":null;
  return k&&Number.isFinite(repo?.[k])?repo[k]:null;
}
export function badgeModel(repo,signal,period){
  return {
    streakDays:Number.isSafeInteger(signal?.streakDays)&&signal.streakDays>=2?signal.streakDays:null,
    starsChange:Number.isSafeInteger(signal?.starsChange)&&Math.abs(signal.starsChange)>=100?signal.starsChange:null,
    hot:periodGain(repo,period)>=1000,
  };
}
export function sidebarMode({hoverCapable,trigger}){return hoverCapable&&trigger==="pointer"?"hover":"modal"}
export function resolveSidebarGroup(v){return SIDEBAR_GROUPS.includes(v)?v:"explore"}

function cleanCliCandidate(raw){
  if(typeof raw!=="string")return null;
  let cmd=raw.trim();
  if(!cmd||/[\r\n]/.test(cmd)||cmd.length>240)return null;
  cmd=cmd.replace(/^(?:\$|>\s*)\s*/,"").trim();
  return CLI_CMD_RE.test(cmd)?cmd:null;
}
export function extractCliCommand(repo,summary){
  const direct=typeof repo?.install_command==="string"?repo.install_command.trim():"";
  if(direct)return direct;
  const usage=typeof summary?.usage==="string"?summary.usage:"";
  if(!usage.trim())return null;
  BACKTICK_RE.lastIndex=0;
  let m;
  while((m=BACKTICK_RE.exec(usage))!==null){
    const hit=cleanCliCandidate(m[1]);
    if(hit)return hit;
  }
  for(const line of usage.split(/\r?\n/)){
    const hit=cleanCliCandidate(line);
    if(hit)return hit;
  }
  return null;
}
export function formatInlineCode(text,escFn){
  const esc=typeof escFn==="function"?escFn:defaultEsc;
  const raw=String(text??"");
  if(!raw)return "";
  let out="",last=0,m;
  const re=/`([^`\r\n]+)`/g;
  while((m=re.exec(raw))!==null){
    if(m.index>last)out+=esc(raw.slice(last,m.index));
    out+=`<code>${esc(m[1])}</code>`;
    last=m.index+m[0].length;
  }
  if(last<raw.length)out+=esc(raw.slice(last));
  return out;
}
