"use strict";
const commonPages=["Notifications","Account"];
// Original Figma draft assets are served locally; no prototype navigation or
// remote image dependency is used. The form precedes decorative branding in
// document order so mobile and keyboard users reach account access first.
function authLayout(mainId,heading,description,body){
 return `<div class="login auth-layout"><main class="loginform" id="${e(mainId)}" tabindex="-1" aria-labelledby="authHeading"><div class="loginbox"><div class="login-form-logo"><img src="/static/agrigrow-logo.svg" alt=""></div><div class="login-heading"><h1 id="authHeading">${e(heading)}</h1><p class="muted">${e(description)}</p></div>${body}</div></main><section class="login-art" aria-label="About AgriGrow"><img class="login-photo" src="/static/agrigrow-login.jpg" alt=""><div class="login-art-content"><div class="login-brand-logo"><img src="/static/agrigrow-logo.svg" alt=""></div><p class="login-brand-name">AgriGrow Solutions</p><p class="login-art-title">Supply Chain Management System</p><p class="login-art-description">Inventory monitoring, procurement, order tracking and delivery in one centralized platform for farmers and agricultural stores.</p></div></section></div>`;
}
// The public landing is informational only. The ten modules reflect the
// original Figma draft; copy distinguishes currently supported tasks from
// conditional forecasting and other still-unimplemented workflow features.
let publicView="";
const landingModules=[
 ["shield","User and Access","Manage authorized accounts and use role-based workspaces."],
 ["tag","Product","Browse or manage product listings, categories and prices."],
 ["package","Inventory","Monitor available stock, reservations and stock movements."],
 ["users","Supplier","Maintain supplier information and review purchasing records."],
 ["clip","Procurement","Create purchase orders and review approval and receipt status."],
 ["cart","Order","Submit customer orders and track their status."],
 ["trend","Demand Forecasting","Planned — depends on validated demand history and forecast readiness."],
 ["truck","Delivery","Coordinate pickup or manual delivery and record handover."],
 ["bell","Supply Chain Monitoring","Review low-stock listings, pending orders and open purchases."],
 ["chart","Reports and Analytics","Analyze recorded sales, inventory, orders and procurement."]
];
const landingSteps=[
 ["Input","Farmers submit orders; authorized managers maintain listings and purchase orders."],
 ["Processing","The system updates reserved and available stock based on transactions."],
 ["Decision","Staff and managers review current stock against reorder thresholds."],
 ["Output","Review recorded stock, procurement, sales and order information."],
 ["Action","Authorized users receive stock, fulfill orders and coordinate handover."]
];
const landingBenefits=[
 ["package","Inventory visibility","Stock records and movements are available in one workspace."],
 ["bell","Stock shortage awareness","Threshold-based stock views help identify items for replenishment."],
 ["clip","Procurement planning","Supplier and purchase order records help coordinate purchases."],
 ["trend","Informed purchasing","Recorded sales and stock information support purchasing decisions."],
 ["users","Clearer order tracking","Order statuses give farmers and store teams visibility of purchases."],
 ["chart","Management insight","Reports and dashboards summarize actual supply chain records."]
];
const landingIcon=icon=>`<span class="landing-icon"><img src="/static/landing-${icon}.svg" alt="" width="22" height="22"></span>`;
const landingSignIn=(label,style="")=>`<a class="landing-button ${style}" href="#/sign-in">${e(label)}</a>`;
function landingScreen(){
 publicView="landing";
 app.innerHTML=`<div class="landing-page">
 <a class="landing-skip" href="#landingMain">Skip to content</a>
 <header class="landing-header"><div class="landing-wrap landing-header-inner">
  <a class="landing-brand" href="#/landing"><span><img src="/static/agrigrow-logo.svg" alt="" width="54" height="54"></span>AgriGrow SCM</a>
  <nav aria-label="Landing navigation"><a href="#landing-modules">Modules</a><a href="#landing-how">How it works</a><a href="#landing-benefits">Benefits</a></nav>
  <div class="landing-header-actions">${landingSignIn("Sign in","landing-outline")}${landingSignIn("Get started")}</div>
 </div></header>
 <main id="landingMain" tabindex="-1">
  <section class="landing-hero"><img class="landing-hero-image" src="/static/agrigrow-landing.jpg" alt="" width="1440" height="591" fetchpriority="high">
   <div class="landing-wrap landing-hero-inner"><div class="landing-hero-copy"><p class="landing-eyebrow">Inventory · Procurement · Orders · Delivery</p>
    <h1>Supply Chain Management System</h1><p>One centralized platform for inventory monitoring, supplier management, procurement and order tracking, built for farmers and agricultural stores.</p>
    <div class="landing-actions">${landingSignIn("Sign in to System","landing-light")}<a class="landing-button landing-hero-outline" href="#landing-modules">Explore Modules</a></div>
   </div></div>
  </section>
  <section id="landing-modules" class="landing-section" tabindex="-1" aria-labelledby="landingModulesHeading"><div class="landing-wrap">
   <div class="landing-section-heading"><h2 id="landingModulesHeading">Ten modules, one connected supply chain</h2><p>Explore available workflows and planned capabilities for farmers and agricultural stores.</p></div>
   <div class="landing-modules">${landingModules.map(([icon,name,description])=>`<article class="landing-module">${landingIcon(icon)}<h3>${e(name)}</h3><p>${e(description)}</p></article>`).join("")}</div>
  </div></section>
  <section id="landing-how" class="landing-section landing-white" tabindex="-1" aria-labelledby="landingHowHeading"><div class="landing-wrap">
   <div class="landing-section-heading"><h2 id="landingHowHeading">From stock update to delivery, in five steps</h2></div>
   <ol class="landing-steps">${landingSteps.map(([name,description],i)=>`<li class="landing-step"><span class="landing-number" aria-hidden="true">${i+1}</span><h3>${e(name)}</h3><p>${e(description)}</p></li>`).join("")}</ol>
  </div></section>
  <section id="landing-benefits" class="landing-section" tabindex="-1" aria-labelledby="landingBenefitsHeading"><div class="landing-wrap">
   <div class="landing-section-heading"><h2 id="landingBenefitsHeading">Built to keep farmers supplied and managers informed</h2></div>
   <div class="landing-benefits">${landingBenefits.map(([icon,name,description])=>`<article class="landing-benefit">${landingIcon(icon)}<div><h3>${e(name)}</h3><p>${e(description)}</p></div></article>`).join("")}</div>
  </div></section>
  <section class="landing-cta"><div class="landing-wrap"><h2>Ready to see your whole supply chain?</h2><p>Sign in with your existing account to open your assigned workspace.</p>${landingSignIn("Sign in to System","landing-light")}</div></section>
 </main>
 <footer class="landing-footer"><div class="landing-wrap"><div><strong>AgriGrow SCM</strong><p>Supply Chain Management System for AgriGrow Solutions</p></div><p>Carlos Hilado Memorial State University · College of Computer Studies</p></div></footer>
 </div>`;
}
function isLandingHash(hash){
 return ["","#/landing","#landingMain","#landing-modules","#landing-how","#landing-benefits"].includes(hash||"");
}
function setPublicHash(hash){
 if(typeof window!=="undefined"&&typeof history!=="undefined"&&window.location.hash!==hash)history.replaceState(null,"",hash);
}
function renderPublicRoute(hash="",focus=false){
 if(user)return;
 if(authFlight){setPublicHash("#/sign-in");return}
 if(isLandingHash(hash)){
  // Keep the document intact when navigating sections and preserve native
  // history/anchor behavior after initial or direct-link rendering.
  if(publicView!=="landing")landingScreen();
  if(hash.startsWith("#landing")){
   const target=document.querySelector(hash);target?.scrollIntoView?.({block:"start"});if(focus)target?.focus?.({preventScroll:true});
  }else if(focus){
   if(typeof window!=="undefined")window.scrollTo?.(0,0);
   document.querySelector("#landingMain")?.focus?.({preventScroll:true});
  }
  return;
 }
 if(hash==="#/password-reset"){
  if(publicView!=="password-reset")recoveryScreen();
 }else if(publicView!=="sign-in"){
  login();if(focus){if(typeof window!=="undefined")window.scrollTo?.(0,0);document.querySelector("#loginMain")?.focus?.({preventScroll:true});}
 }else setPublicHash("#/sign-in");
}
function recoveryScreen(){
 publicView="password-reset";setPublicHash("#/password-reset");
 app.innerHTML=authLayout("recoveryMain","Reset your password","Account recovery",`<div class="banner" role="status">Self-service password reset is not connected yet. No recovery email can be sent from this version.</div><p>Contact your authorized store administrator or platform administrator for help with your account. If you know your current password, sign in and change it from Account.</p>${btn("Back to sign in","back-sign-in")}`);
 document.querySelector("#recoveryMain")?.focus();
}
// The inbox API returns recipient-scoped rows. Validate the complete snapshot
// before displaying any of it; this is a UI integrity check, not authorization.
function noticeTimestamp(value){
 if(typeof value!=="string"||!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)||!Number.isFinite(Date.parse(value)))return false;
 const day=value.slice(0,10),midnight=new Date(day+"T00:00:00Z");
 return day.slice(0,4)!=="0000"&&Number.isFinite(midnight.getTime())&&midnight.toISOString().slice(0,10)===day;
}
function noticeSnapshot(rows,recipient){
 if(!Number.isSafeInteger(recipient)||recipient<=0||!Array.isArray(rows))return null;
 const seen=new Set(),result=[];
 for(const n of rows){
  if(!n||!Number.isSafeInteger(n.id)||n.id<=0||seen.has(n.id)||n.user_id!==recipient||typeof n.message!=="string"||!n.message.trim()||!noticeTimestamp(n.created)||![0,1].includes(n.read))return null;
  const scoped=Object.hasOwn(n,"kind")||Object.hasOwn(n,"store_id");
  if(scoped&&(n.kind!=="stock_alert"||!["manager","staff"].includes(user?.role)||!Number.isSafeInteger(n.store_id)||n.store_id<=0||n.store_id!==user.store_id))return null;
  seen.add(n.id);result.push({id:n.id,user_id:n.user_id,message:n.message,created:n.created,read:n.read,...(scoped?{kind:n.kind,store_id:n.store_id}:{})});
 }
 return result;
}
// Compare identity, not just unread count. The API has no notification
// deletion, mutable identity or read-to-unread workflow.
const noticeScope=()=>({actor:user,recipient:user.id,role:user.role,store:user.store_id,session:token});
const noticeScopeCurrent=v=>!!v&&!!user&&v.actor===user&&v.recipient===user.id&&v.role===user.role&&v.store===user.store_id&&v.session===token;
const noticeSameIdentity=(a,b)=>!!a&&!!b&&["id","user_id","message","created","kind","store_id"].every(k=>a[k]===b[k]);
function noticeBaselineState(rows,baseline){
 const current=new Map(rows.map(x=>[x.id,x]));
 const identity=baseline.every(old=>{const row=current.get(old.id);return noticeSameIdentity(row,old)&&!(old.read===1&&row.read!==1);});
 return {identity,allRead:identity&&baseline.every(old=>current.get(old.id).read===1)};
}
function noticeInboxCurrent(){
 const v=state.notificationView;
 if(!noticeScopeCurrent(v)||v.version!==renderId||page!=="Notifications"||state.notificationVersion!==renderId||v.rows!==state.notifications)return false;
 const rows=noticeSnapshot(v.rows,v.recipient);
 return rows!==null&&rows.length===v.baseline.length&&rows.every((row,i)=>noticeSameIdentity(row,v.baseline[i])&&row.read===v.baseline[i].read);
}
const noticePending=scope=>noticeScopeCurrent(scope.noticeWrite)&&scope.noticeWrite.phase!=="done"?scope.noticeWrite:null;
const noticeUnconfirmed="Read status could not be confirmed. Refresh the inbox to check current status before another update.";
function noticeReviewNeeded(scope,write){
 if(write&&scope.noticeWrite===write&&!write.inFlight&&noticeScopeCurrent(write)){
  write.phase="review";scope.noticeMessage=noticeUnconfirmed;
 }
}
function noticeComplete(scope,write,message){
 write.phase="done";write.baseline=null;scope.noticeMessage=message;
}
// Ordinary navigation uses a recipient-scoped count projection. The full
// inbox remains independently validated for mark-all-read recovery only.
// Render-scoped responses are not cached across sessions or persisted locally.
function noticeSummary(response,recipient){
 if(!response||typeof response!=="object"||Array.isArray(response)||
    Object.keys(response).length!==3||!["user_id","total","unread"].every(k=>Object.hasOwn(response,k))||
    !Number.isSafeInteger(recipient)||recipient<=0||response.user_id!==recipient||
    !Number.isSafeInteger(response.total)||!Number.isSafeInteger(response.unread)||
    response.total<0||response.unread<0||response.unread>response.total)return null;
 return {total:response.total,unread:response.unread};
}
const noticePageSize=25;
const noticeModes=["all","unread","read"];
const noticeMatches=(row,mode)=>mode==="all"||(mode==="unread"?row.read===0:row.read===1);
function noticePageResponse(response,recipient,mode,before){
 const keys=["user_id","total","unread","count","mode","limit","before_id","items","next_before_id"];
 if(!response||typeof response!=="object"||Array.isArray(response)||Object.keys(response).length!==keys.length||
    !keys.every(k=>Object.hasOwn(response,k))||response.mode!==mode||response.limit!==noticePageSize||response.before_id!==before)return null;
 const summary=noticeSummary({user_id:response.user_id,total:response.total,unread:response.unread},recipient);
 if(!summary)return null;
 const count=mode==="all"?summary.total:mode==="unread"?summary.unread:summary.total-summary.unread;
 if(response.count!==count)return null;
 const items=noticeSnapshot(response.items,recipient);
 if(!items||items.length>noticePageSize||items.length>count||
    (before===null&&items.length!==Math.min(count,noticePageSize))||
    items.some((n,i)=>!noticeMatches(n,mode)||(before!==null&&n.id>=before)||(i>0&&n.id>=items[i-1].id)))return null;
 const unread=items.filter(n=>n.read===0).length;
 if(unread>summary.unread||items.length-unread>summary.total-summary.unread)return null;
 const next=response.next_before_id;
 if(next!==null&&(items.length!==noticePageSize||next!==items.at(-1).id||count<=items.length))return null;
 if(before===null&&(count>items.length)!==(next!==null))return null;
 return {...summary,count,mode,before,next,items};
}
function noticePagePath(mode,before){
 return "/notifications/page?mode="+mode+"&limit="+noticePageSize+(before===null?"":"&before_id="+before);
}
function noticePageSelection(scope){
 const pos=scope.noticePosition;
 return pos&&noticeModes.includes(pos.mode)&&(pos.before===null||Number.isSafeInteger(pos.before)&&pos.before>0)?pos:{mode:"all",before:null};
}
// Position labels intentionally describe the current page, not a stale
// offset. New notices and read-status changes can occur across requests.
function noticePager(meta){
 if(!meta)return "";
 const label=meta.items.length?fmt(meta.items.length)+" shown · "+fmt(meta.count)+" matching":"No records on this page · "+fmt(meta.count)+" matching";
 return `<div class="sectionhead notice-pager"><div><p class="muted" role="status">${label}</p><p class="muted">Live inbox; counts may change between pages.</p></div><div class="actions">${noticeDisabledButton("Newest notifications","notice-newest",meta.before===null||!!noticePending(state))}${noticeDisabledButton("Older notifications","notice-older",meta.next===null||!!noticePending(state))}</div></div>`;
}
function noticeBadgeMarkup(){
 return '<span class="notice-nav-badge" data-notice-badge data-state="loading" aria-hidden="true" hidden></span>';
}
function noticeBadgeSet(count){
 state.noticeBadgeCount=count;
 const phase=count===undefined?"loading":count===null?"unknown":"ready";
 const label=phase==="ready"?"Notifications ("+fmt(count)+" unread)":phase==="unknown"?"Notifications (unread count unavailable)":"Notifications";
 for(const badge of document.querySelectorAll("[data-notice-badge]")){
  badge.setAttribute("data-state",phase);
  if(phase==="ready")badge.setAttribute("data-count",String(count));else badge.removeAttribute("data-count");
  badge.hidden=phase==="loading"||(phase==="ready"&&count===0);
  badge.textContent=phase==="unknown"?"?":phase==="ready"&&count>0?(count>99?"99+":fmt(count)):"";
  const button=badge.closest("button");
  button?.setAttribute("aria-label",label);
  button?.setAttribute("title",phase==="loading"?"Checking unread notifications":label);
 }
}
async function noticeBadgeRefresh(version=renderId){
 if(!user||version!==renderId||page==="Notifications")return;
 const scope=state,identity=noticeScope(),request={};
 scope.noticeBadgeFlight=request;
 noticeBadgeSet(undefined);
 // Never display a pre-write snapshot while the POST is unresolved.
 if(noticePending(scope)?.inFlight)return;
 const current=()=>scope===state&&noticeScopeCurrent(identity)&&version===renderId&&page!=="Notifications"&&scope.noticeBadgeFlight===request&&!noticePending(scope)?.inFlight;
 try{
  const write=noticePending(scope);
  const response=await api(write?"/notifications":"/notifications/summary");
  if(!current()||noticePending(scope)!==write)return;
  if(!write){
   const summary=noticeSummary(response,identity.recipient);
   noticeBadgeSet(summary===null?null:summary.unread);
   return;
  }
  // A count cannot verify earlier identities after an uncertain broad write.
  // Continue using the full scoped read here without settling the write or
  // releasing its explicit inbox review.
  const rows=noticeSnapshot(response,identity.recipient);
  const valid=rows!==null&&noticeBaselineState(rows,write.baseline).identity;
  noticeBadgeSet(valid?rows.filter(row=>!row.read).length:null);
 }catch(err){
  if(current())noticeBadgeSet(null);
 }
}
const noticeTime=value=>new Intl.DateTimeFormat("en-PH",{year:"numeric",month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZone:"Asia/Manila"}).format(new Date(value))+" PHT";
function noticeDisabledButton(label,action,disabled){
 return `<button type="button" class="secondary" data-act="${action}" ${disabled?"disabled":""}>${label}</button>`;
}
function noticeUnavailable(message,pending){
 const newest=!pending&&state.noticePageFailed&&noticePageSelection(state).before!==null?noticeDisabledButton("Newest notifications","notice-newest",false):"";
 return title("Notifications","Review updates from your workspace.",'<div class="actions">'+noticeDisabledButton("Retry inbox","notice-refresh",pending)+newest+'</div>')+
 `<section class="card fields"><h2>Inbox unavailable</h2><p role="alert">${e(message)}</p><p class="muted" id="noticeStatus" role="status">${e(pending?"Updating read status…":state.noticeMessage||"")}</p></section>`;
}
function notificationRows(items,mode="all"){
 if(!items.length)return '<div class="empty"><h3>'+({unread:"No unread notifications",read:"No read notifications"}[mode]||"No notifications")+'</h3><p>'+(mode==="all"?"You’re up to date.":"Try another inbox filter.")+'</p></div>';
 return items.map(n=>{const stock=n.kind==="stock_alert"&&["manager","staff"].includes(user.role)&&n.store_id===user.store_id;
 const match=n.kind===undefined?String(n.message||"").match(/\bORD-(\d+)\b/):null;const orderId=match?Number(match[1]):0;
 return `<article class="notification-item ${n.read?"":"notification-unread"}"><div class="notice-icon" aria-hidden="true">${stock?"▤":orderId?"▣":"◉"}</div><div class="notice-main"><strong>${e(n.message)}</strong><div class="notice-meta"><time datetime="${e(n.created)}">${e(noticeTime(n.created))}</time>${pill(n.read?"Read":"Unread")}</div></div>${stock?btn("View stock alerts","nav:Stock alerts","secondary"):orderId&&user.role!=="admin"&&Number.isSafeInteger(orderId)&&orderId>0?btn("View order","order:"+orderId,"secondary","View "+orderRef(orderId)):""}</article>`;}).join("");
}
function filterNotifications(mode){
 const list=document.querySelector("#noticeList");if(!list)return;
 if(!noticeInboxCurrent()||!["all","unread","read"].includes(mode))return;
 if(state.notificationView.paged){
  if(noticePending(state)||state.noticePreflight||state.notificationView.page.mode===mode)return;
  state.notificationMode=mode;state.noticePosition={mode,before:null};
  return noticeRender({mode});
 }
 state.notificationMode=mode;
 list.innerHTML=notificationRows(state.notifications.filter(n=>noticeMatches(n,mode)),mode);
 document.querySelectorAll("#notificationFilters [data-notice-mode]").forEach(b=>{b.setAttribute("aria-pressed",String(b.dataset.noticeMode===mode));b.classList.toggle("active",b.dataset.noticeMode===mode)});
}
async function commonScreen(){
 if(page==="Notifications"){
  const identity=noticeScope(),version=renderId,scope=state,recipient=identity.recipient;
  const write=noticePending(scope),phase=write?.phase,pendingAtStart=write?.inFlight===true;
  const current=()=>scope===state&&noticeScopeCurrent(identity)&&version===renderId&&page==="Notifications";
  // A fresh load invalidates older actionable rows. Requests that began
  // before the write settled cannot provide its readback evidence.
  scope.notifications=null;scope.notificationVersion=null;scope.notificationView=null;scope.noticeBadgeFlight=null;noticeBadgeSet(undefined);
  const unavailable=message=>{
   if(!write)scope.noticePageFailed=true;
   if(!pendingAtStart&&!noticePending(scope)?.inFlight){
    noticeBadgeSet(null);noticeReviewNeeded(scope,write);
   }
   return noticeUnavailable(message,noticePending(scope)?.inFlight===true);
  };
  let rows,meta=null,paged=false;
  scope.noticePreflight=null;scope.noticePageFailed=false;
  try{
   if(write){
    const response=await api("/notifications");
    if(!current())return "";
    rows=noticeSnapshot(response,recipient);
   }else{
    const pos=noticePageSelection(scope);
    const response=await api(noticePagePath(pos.mode,pos.before));
    if(!current())return "";
    meta=noticePageResponse(response,recipient,pos.mode,pos.before);
    rows=meta?.items??null;
    paged=!!meta&&(meta.mode!=="all"||meta.before!==null||meta.next!==null);
   }
   if(rows===null)return unavailable("The inbox response could not be verified. The notification list is hidden. Retry to check your inbox.");
  }catch(err){
   if(!current())return "";
   return unavailable("The inbox could not be loaded. Retry to check your inbox.");
  }
  if(write&&!pendingAtStart&&scope.noticeWrite===write&&write.phase===phase){
   const result=noticeBaselineState(rows,write.baseline);
   if(!result.identity)return unavailable("Earlier notification records could not be verified. The notification list is hidden. Retry to check your inbox.");
   if(write.acknowledged&&result.allRead){
    const unread=rows.some(row=>!row.read);
    noticeComplete(scope,write,unread?"Read status updated for the earlier inbox. Some notifications are still unread; use the Unread filter to review them.":"Read status updated.");
   }else if(phase==="review"){
    // A new deliberate inbox view verifies the current state, but cannot
    // assert that a malformed/lost receipt caused the observed change.
    noticeComplete(scope,write,"Read status could not be confirmed. Refreshed current inbox; review unread notifications before trying again.");
   }else noticeReviewNeeded(scope,write);
  }
  // A full legacy read is needed only for unresolved broad-write proof.
  // If that exceptional read is large, display a bounded first page too.
  if(!meta&&rows.length>noticePageSize){
   const mode=noticeModes.includes(scope.notificationMode)?scope.notificationMode:"all";
   const matching=rows.filter(n=>noticeMatches(n,mode)).sort((a,b)=>b.id-a.id),items=matching.slice(0,noticePageSize);
   meta={total:rows.length,unread:rows.filter(n=>!n.read).length,count:matching.length,mode,before:null,next:matching.length>noticePageSize?items.at(-1).id:null,items};
   rows=items;paged=true;
  }
  const unread=meta?.unread??rows.filter(x=>!x.read).length,total=meta?.total??rows.length;
  if(paged){scope.notificationMode=meta.mode;scope.noticePosition={mode:meta.mode,before:meta.before};}
  else scope.noticePosition=null;
  scope.notifications=rows;scope.notificationVersion=version;
  scope.notificationView={...identity,version,rows,baseline:rows.map(row=>({...row})),paged,page:meta};
  if(!pendingAtStart&&!noticePending(scope)?.inFlight)noticeBadgeSet(unread);
  const mode=state.notificationMode||"all",pending=noticePending(scope)?.inFlight===true,locked=!!noticePending(scope);
  const visible=paged?rows:rows.filter(n=>noticeMatches(n,mode));
  const list=paged&&!rows.length&&meta.before!==null?'<div class="empty"><h3>No notifications on this page</h3><p>Return to the newest notifications to check for changes.</p></div>':notificationRows(visible,mode);
  return title("Notifications","Review updates from your workspace.",'<div class="actions">'+noticeDisabledButton("Refresh inbox","notice-refresh",pending)+(unread&&(!locked||pending)?noticeDisabledButton("Mark all read","read",pending):"")+'</div>')+
  `<section class="card fields"><div class="sectionhead"><div><h2>Inbox</h2><p id="noticeCount" role="status">${fmt(unread)} unread · ${fmt(total)} total</p></div></div><p class="muted">Mark all read applies to every notification currently available in your inbox.</p><p id="noticeStatus" class="notice-status muted" role="status">${e(pending?"Updating read status…":state.noticeMessage||"")}</p><div id="notificationFilters" class="notice-filters" role="group" aria-label="Filter notifications">${[["all","All"],["unread","Unread"],["read","Read"]].map(([v,l])=>`<button type="button" class="secondary ${mode===v?"active":""}" data-notice-mode="${v}" aria-pressed="${mode===v}">${l}</button>`).join("")}</div><div id="noticeList">${list}</div>${paged?noticePager(meta):""}</section>`;
 }
 if(page==="Account"){
  return title("Account settings","Manage your profile and account access.")+
  `<div class="common-account"><section class="card fields"><div class="account-profile"><div class="account-avatar" aria-hidden="true">${e(user.name.split(/\s+/).map(x=>x[0]||"").slice(0,2).join("").toUpperCase())}</div><div><h2>${e(user.name)}</h2><p class="muted">${e(roleName())}</p></div></div><dl class="account-facts"><div><dt>Email address</dt><dd>${e(user.email)}</dd></div><div><dt>Role</dt><dd>${e(roleName())}</dd></div><div><dt>Workspace</dt><dd>${e(user.store_name||(user.role==="admin"?"Platform":user.role==="farmer"?"Farmer account":"Assigned store"))}</dd></div><div><dt>Account status</dt><dd>${pill(user.active?"Active":"Inactive")}</dd></div></dl><p class="muted">Contact an authorized administrator for updates to your profile or membership.</p></section><section class="card fields"><h2>Access and preferences</h2><p>Change your password or sign out of this device.</p><div class="actions">${btn("Change password","change-password")}${btn("Sign out","logout","secondary")}</div><hr><h3>Data and privacy</h3><p class="muted">Only information permitted for your assigned role and workspace is shown. Contact your administrator for account and data requests.</p><div class="lineitem"><strong>Data connection</strong><span>${e(config.database)}${config.demo===true?" (local demo)":""}</span></div></section></div>`;
 }
 return null;
}
function commonBind(){
 const notice=document.querySelector("#notificationFilters");
 if(notice)notice.querySelectorAll("[data-notice-mode]").forEach(b=>b.addEventListener("click",()=>filterNotifications(b.dataset.noticeMode)));
}
// On explicit inbox refresh, keep keyboard users in the inbox. If a user
// changes filters or moves focus during a pending write, restore that control
// rather than forcing focus back to a disappeared Mark all read button.
const noticeFocusKey=()=>({mode:document.activeElement?.dataset?.noticeMode,action:document.activeElement?.dataset?.act});
async function noticeRender(focus=noticeFocusKey()){
 const scope=state,identity=noticeScope(),version=renderId+1;
 await render();
 if(scope!==state||!noticeScopeCurrent(identity)||version!==renderId||page!=="Notifications")return;
 const main=document.querySelector("#main");
 if(document.activeElement&&document.activeElement!==document.body&&document.activeElement.isConnected)return;
 const controls=Array.from(document.querySelectorAll("[data-notice-mode], [data-act]"));
 const target=controls.find(b=>!b.disabled&&b.getClientRects?.().length&&(focus.mode?b.dataset.noticeMode===focus.mode:focus.action&&focus.action!=="read"&&b.dataset.act===focus.action));
 (target||document.querySelector('[data-act="notice-refresh"]:not([disabled])')||main)?.focus?.();
}
async function markNotificationsRead(){
 if(!noticeInboxCurrent()||noticePending(state)||state.noticePreflight)return;
 const scope=state,identity=noticeScope(),view=scope.notificationView;
 if(!(view.paged?view.page.unread:scope.notifications.some(n=>!n.read)))return;
 let baseline=view.baseline.map(row=>({...row}));
 if(view.paged){
  // A bounded page cannot establish a complete earlier-inbox baseline.
  // Read the existing full scoped snapshot only on explicit Mark all read.
  const flight={};scope.noticePreflight=flight;
  const current=()=>scope===state&&scope.noticePreflight===flight&&noticeScopeCurrent(identity)&&noticeInboxCurrent()&&scope.notificationView===view;
  const status=document.querySelector("#noticeStatus");
  if(status)status.textContent="Checking the complete inbox before updating read status…";
  document.querySelectorAll('[data-act="read"], [data-act="notice-refresh"], [data-act="notice-older"], [data-act="notice-newest"]').forEach(b=>b.disabled=true);
  let full=null;
  try{const response=await api("/notifications");if(!current())return;full=noticeSnapshot(response,identity.recipient);}catch(err){if(!current())return;}
  if(!current())return;
  scope.noticePreflight=null;
  if(!full||full.length<view.page.total||!noticeBaselineState(full,baseline).identity||!full.some(n=>!n.read)){
   scope.noticeMessage="The complete inbox could not be verified for this update. No read update was sent. Refresh the inbox before trying again.";
   scope.notificationView=null;noticeBadgeSet(null);
   if(status)status.textContent=scope.noticeMessage;
   document.querySelectorAll('[data-act="read"]').forEach(b=>{b.disabled=true;b.hidden=true;});
   document.querySelectorAll('[data-act="notice-refresh"]').forEach(b=>b.disabled=false);
   document.querySelector('[data-act="notice-refresh"]')?.focus?.();
   return;
  }
  baseline=full.map(row=>({...row}));
 }
 const write={...identity,inFlight:true,phase:"writing",acknowledged:false,baseline};
 const same=()=>scope===state&&noticeScopeCurrent(write)&&scope.noticeWrite===write;
 scope.noticeWrite=write;scope.noticeBadgeFlight=null;noticeBadgeSet(undefined);
 scope.noticeMessage="";
 const status=document.querySelector("#noticeStatus");if(status)status.textContent="Updating read status…";
 document.querySelectorAll('[data-act="read"], [data-act="notice-refresh"]').forEach(b=>b.disabled=true);
 let acknowledged=false;
 try{
  const result=await api("/notifications/read","POST");
  acknowledged=!!result&&typeof result==="object"&&!Array.isArray(result)&&Object.keys(result).length===1&&Object.prototype.hasOwnProperty.call(result,"ok")&&result.ok===true;
 }catch(err){/* A broad update may already have committed. Never replay automatically. */}
 if(!same())return;
 write.inFlight=false;write.acknowledged=acknowledged;write.phase=acknowledged?"verify":"review";
 scope.noticeMessage=acknowledged?"The server acknowledged the read update. Refresh the inbox to verify current status.":noticeUnconfirmed;
 if(page==="Notifications"){
  if(acknowledged){await noticeRender();return;}
  // Keep the old list visibly read-only until the user refreshes. The
  // shared click handler may re-enable its old button, so hide it too.
  noticeBadgeSet(null);
  const msg=document.querySelector("#noticeStatus");if(msg)msg.textContent=scope.noticeMessage+" The displayed list is the last verified inbox.";
  document.querySelectorAll('[data-act="read"]').forEach(b=>{b.disabled=true;b.hidden=true;});
  document.querySelectorAll('[data-act="notice-refresh"]').forEach(b=>b.disabled=false);
  const focus=document.activeElement;
  if(!focus||focus===document.body||focus.dataset?.act==="read")document.querySelector('[data-act="notice-refresh"]')?.focus?.();
 }else void noticeBadgeRefresh(renderId);
}
async function commonSignOut(){
 if(!user||state.signOutPending)return;
 const requestToken=token;state.signOutPending=true;
 let notice="Signed out on this device.";
 try{
  const r=await api("/auth/sign-out","POST");
  if(r?.ok!==true)throw Error("Sign-out not confirmed.");
 }catch(err){
  notice="Signed out on this device. Server sign-out could not be confirmed.";
 }
 if(token!==requestToken)return;
 clearSession();
 if(dialog.open)dialog.close();
 login(notice);
}
function commonPasswordDialog(){
 if(!user||state.passwordChangePending||dialog.open)return;
 const requestToken=token,scope=state;
 dialog.setAttribute("aria-labelledby","dialog-title");
 mb.innerHTML=`<form id="dialogform"><h2 id="dialog-title">Change password</h2><div class="fields"><p class="muted">Changing your password signs you out on every device. Choose a unique password with at least 12 characters.</p>${field("Current password","current_password","password","","required maxlength=256 autocomplete=current-password")}${field("New password","new_password","password","","required minlength=12 maxlength=256 autocomplete=new-password")}${field("Confirm new password","confirm_password","password","","required minlength=12 maxlength=256 autocomplete=new-password")}</div><div class="error" id="ferror" role="alert"></div><p class="muted login-status" id="passwordStatus" role="status"></p><div class="dialogfooter">${btn("Cancel","modalclose","secondary")}<button type="submit">Change password</button></div></form>`;
 const form=mb.querySelector("form"),error=form.querySelector("#ferror"),status=form.querySelector("#passwordStatus"),submit=form.querySelector('[type="submit"]'),cancel=form.querySelector('[data-act="modalclose"]');
 dialog.addEventListener("close",()=>form.reset(),{once:true});
 form.addEventListener("submit",async ev=>{
  ev.preventDefault();
  if(token!==requestToken||scope!==state||scope.passwordChangePending)return;
  const v=Object.fromEntries(new FormData(form));
  error.textContent="";
  if(v.new_password!==v.confirm_password){error.textContent="New passwords do not match.";return;}
  scope.passwordChangePending=true;
  submit.disabled=cancel.disabled=true;
  form.querySelectorAll("input").forEach(input=>input.disabled=true);
  status.textContent="Changing password…";
  let notice="";
  try{
   const r=await api("/auth/change-password","POST",{current_password:v.current_password,new_password:v.new_password});
   if(r?.ok!==true)throw Error("Password change not confirmed.");
   notice="Password changed. Sign in with your new password.";
  }catch(err){
   if(token!==requestToken||scope!==state)return;
   if([400,403,422,429].includes(err.status)){
    if(form.isConnected){error.textContent=err.message;form.querySelector('[name="current_password"]').value="";}
   }else{
    // The server may have committed the change and revoked this session.
    // Never retry a credential change automatically or claim success.
    notice="Password change could not be confirmed. Sign in again to check whether your new password works.";
   }
  }finally{
   if(token===requestToken&&scope===state){
    scope.passwordChangePending=false;
    if(notice){form.reset();if(dialog.open)dialog.close();clearSession();login(notice);}
    else if(form.isConnected){submit.disabled=cancel.disabled=false;form.querySelectorAll("input").forEach(input=>input.disabled=false);status.textContent="";}
   }
  }
 });
 dialog.showModal();
}
async function commonAction(op){
 if(op==="forgot-password"){if(!user&&!authFlight)recoveryScreen();return true}
 if(op==="back-sign-in"){if(!user&&!authFlight){login();document.querySelector('#loginform input[name="email"]')?.focus();}return true}
 if(op==="toggle-login-password"){
  if(authFlight)return true;
  const p=document.querySelector('#loginform input[name="password"]'),b=document.querySelector('[data-act="toggle-login-password"]');if(p&&b){p.type=p.type==="password"?"text":"password";b.textContent=p.type==="password"?"Show":"Hide";b.setAttribute("aria-pressed",String(p.type==="text"))}return true
 }
 if(op==="read"){await markNotificationsRead();return true}
 if(op==="notice-refresh"){if(user&&page==="Notifications"&&!noticePending(state)?.inFlight&&!state.noticePreflight){if(!noticePending(state))state.noticeMessage="";const pos=noticePageSelection(state);if(!state.noticePageFailed||noticePending(state))state.noticePosition={mode:pos.mode,before:null};await noticeRender();}return true}
 if(op==="notice-older"||op==="notice-newest"){
  const v=state.notificationView;
  if(user&&page==="Notifications"&&op==="notice-newest"&&state.noticePageFailed&&!noticePending(state)&&!state.noticePreflight){
   const pos=noticePageSelection(state);state.noticePosition={mode:pos.mode,before:null};await noticeRender({action:op});return true;
  }
  if(user&&noticeInboxCurrent()&&v?.paged&&!noticePending(state)&&!state.noticePreflight){
   const before=op==="notice-older"?v.page.next:null;
   if((op==="notice-older"&&before!==null)||(op==="notice-newest"&&v.page.before!==null)){
    state.noticePosition={mode:v.page.mode,before};await noticeRender({action:op});
   }
  }
  return true;
 }
 return false;
}
function workspaceError(err){
 const code=err.status, titleText=code===403?"Access denied":code===404?"Record not found":code===503?"Service unavailable":"Unable to load this screen";
 const destination=user?.role==="farmer"?"Browse":"Overview";
 return `<section class="card fields workspace-error"><div class="notice-icon" aria-hidden="true">!</div><h1>${titleText}</h1><p role="alert">${e(err.message||"The workspace could not be loaded.")}</p><div class="actions">${code===403||code===404?"":btn("Retry","reload")}${btn("Go to "+destination,"nav:"+destination,"secondary")}</div></section>`;
}
