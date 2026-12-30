export const SIDEBAR_GROUPS=Object.freeze(["account","explore","history","export"]);
export const SIDEBAR_HOVER_CLOSE_DELAY_MS=500;
const clamp=(v,min,max)=>Math.max(min,Math.min(max,v));

export function tooltipLayout({card,viewport,tooltip}){
  const edge=16,gap=18;
  if(viewport.width>=1100){
    const missingRail=Math.max(0,card.right+gap+tooltip.width+edge-viewport.width),safeShift=Math.max(0,card.left-edge);
    if(missingRail<=safeShift){
      const shift=-Math.ceil(missingRail),x=Math.round(card.right+shift+gap);
      const y=shift<0?Math.round(clamp(card.top,12,viewport.height-Math.min(tooltip.height,240)-12)):Math.round(clamp(card.top+card.height/2-tooltip.height/2,12,viewport.height-tooltip.height-12));
      return {mode:"rail",shift,x,y};
    }
  }
  const below=card.bottom+10,above=card.top-tooltip.height-10,maxY=Math.max(8,viewport.height-tooltip.height-12);
  const y=below+tooltip.height<=viewport.height-8?below:above>=8?above:clamp(card.top,12,maxY);
  return {mode:"overlay",shift:0,x:clamp(card.right-tooltip.width,8,viewport.width-tooltip.width-8),y};
}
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
export function touchCardAction({activeIndex,cardIndex,tooltipOpen}){return tooltipOpen&&activeIndex===cardIndex?"keep":"show"}
export function sidebarMode({hoverCapable,trigger}){return hoverCapable&&trigger==="pointer"?"hover":"modal"}
export function resolveSidebarGroup(v){return SIDEBAR_GROUPS.includes(v)?v:"explore"}

export function startEdgeGesture({x,y,sidebarOpen,withinSidebar,sidebarWidth=1}){
  if(![x,y,sidebarWidth].every(Number.isFinite)||sidebarWidth<=0)return null;
  if((!sidebarOpen&&x>24)||(sidebarOpen&&!withinSidebar))return null;
  return {startX:x,startY:y,lastX:x,lastY:y,dx:0,dy:0,sidebarOpen:Boolean(sidebarOpen),sidebarWidth,state:"pending",progress:sidebarOpen?1:0,result:null};
}
export function updateEdgeGesture(g,{x,y}){
  if(!g||g.result||!Number.isFinite(x)||!Number.isFinite(y))return {state:"cancelled",progress:g?.sidebarOpen?1:0};
  g.lastX=x;g.lastY=y;g.dx=x-g.startX;g.dy=y-g.startY;
  const ax=Math.abs(g.dx),ay=Math.abs(g.dy);
  if(g.state==="pending"&&ax>8&&ax>ay*1.2)g.state=(g.sidebarOpen?g.dx<0:g.dx>0)?"horizontal":"cancelled";
  else if(g.state==="pending"&&ay>8&&ay>ax*1.2)g.state="cancelled";
  if(g.state==="horizontal")g.progress=clamp(g.sidebarOpen?1+g.dx/g.sidebarWidth:g.dx/g.sidebarWidth,0,1);
  else if(g.state==="cancelled")g.progress=g.sidebarOpen?1:0;
  return {state:g.state,progress:g.progress};
}
export function finishEdgeGesture(g){
  if(!g)return "cancel";
  if(g.result)return g.result;
  const opens=!g.sidebarOpen&&g.state==="horizontal"&&g.dx>=48,closes=g.sidebarOpen&&g.state==="horizontal"&&(g.dx<=-48||g.progress<=0.5);
  g.result=opens?"open":closes?"close":"cancel";
  if(g.result==="cancel")g.progress=g.sidebarOpen?1:0;
  return g.result;
}
export function cancelEdgeGesture(g){
  if(!g)return "cancel";
  g.state="cancelled";g.progress=g.sidebarOpen?1:0;g.result="cancel";return g.result;
}
