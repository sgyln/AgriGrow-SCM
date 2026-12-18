"use strict";
const app=document.querySelector("#app"), dialog=document.querySelector("#modal"), mb=document.querySelector("#modalbody");
let token=sessionStorage.getItem("agri_token"), user=null, page="", cart=[], state={}, renderId=0;
let config={demo:false,database:"Database"}, configUnavailable=false;
const escapeHtml=x=>String(x??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const e=escapeHtml, money=x=>new Intl.NumberFormat("en-PH",{style:"currency",currency:"PHP",maximumFractionDigits:2}).format(Number(x||0)/100), date=x=>x?new Date(x).toLocaleDateString("en-PH",{month:"short",day:"numeric",year:"numeric",timeZone:"Asia/Manila"}):"—";
const fmt=x=>new Intl.NumberFormat("en-PH").format(x??0);
const key=()=>globalThis.crypto?.randomUUID?.()||Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join("");
function clearSession(){token=null;sessionStorage.removeItem("agri_token");user=null;cart=[];state={};++renderId;clearRoute();}
async function api(path,method="GET",body,idem){
 const requestToken=token;const res=await fetch("/api/v1"+path,{method,headers:{"Content-Type":"application/json",...(requestToken?{Authorization:"Bearer "+requestToken}:{}),...(idem?{"Idempotency-Key":idem}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 if(requestToken!==token)throw Error("Your session changed. Reload the current screen.");
 if(!res.ok){const j=await res.json().catch(()=>({}));if(res.status===401&&user&&token===requestToken){clearSession();if(dialog.open)dialog.close();login();}const err=new Error(typeof j.detail==="string"?j.detail:"Please check the request and try again.");err.status=res.status;throw err;}
 const result=await res.json();if(requestToken!==token)throw Error("Your session changed. Reload the current screen.");return result;
}
function toast(msg){const t=document.querySelector("#toast");t.className="toast";t.textContent=msg;clearTimeout(toast.timer);toast.timer=setTimeout(()=>{t.className="";t.textContent=""},4000);}
const roleName=()=>({manager:"Store manager",staff:"Store staff",farmer:"Farmer",admin:"Platform admin"}[user.role]);
const manager=()=>user.role==="manager";
const title=(name,sub,action="")=>`<div class="pagehead"><div><h1>${e(name)}</h1><p>${e(sub)}</p></div>${action}</div>`;
const btn=(label,act,cls="",aria="")=>`<button type="button" class="${cls}" data-act="${e(act)}"${aria?' aria-label="'+e(aria)+'"':""}>${e(label)}</button>`;
const pill=s=>`<span class="pill ${["Low stock","Partial","Unpaid","Draft","Submitted"].includes(s)?"warn":["Out of stock","Cancelled"].includes(s)?"bad":["Confirmed","Approved","Ready"].includes(s)?"info":""}">${e(s)}</span>`;
const table=(heads,items)=>items.length?`<div class="tablebox" tabindex="0" role="region" aria-label="Scrollable data table"><table><thead><tr>${heads.map(h=>`<th scope="col">${e(h)}</th>`).join("")}</tr></thead><tbody>${items.map(x=>`<tr>${x.map((v,i)=>`<td${i===x.length-1?' class="last"':''}>${v}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`:'<div class="empty">No records yet.</div>';
const field=(label,name,type="text",value="",extra="")=>`<label class="field">${e(label)}<input name="${e(name)}" type="${type}" value="${e(value)}" ${extra}></label>`;
const select=(label,name,options,value="")=>`<label class="field">${e(label)}<select name="${e(name)}">${options.map(x=>{const [v,l]=Array.isArray(x)?x:[x,x];return `<option value="${e(v)}" ${String(v)===String(value)?"selected":""}>${e(l)}</option>`}).join("")}</select></label>`;
const amount=v=>Math.round(Number(v)*100);
function formModal(name,fields,submit,label="Save",successMessage="Saved successfully"){
 dialog.setAttribute("aria-labelledby","dialog-title");
 mb.innerHTML=`<form id="dialogform"><h2 id="dialog-title">${e(name)}</h2><div class="fields">${fields}</div><div class="error" id="ferror" role="alert"></div><div class="dialogfooter">${btn("Cancel","modalclose","secondary")}<button type="submit">${e(label)}</button></div></form>`;
 const f=mb.querySelector("form"), cancel=f.querySelector('[data-act="modalclose"]');cancel.type="button";const idem=key();f.addEventListener("submit",async ev=>{ev.preventDefault();const b=f.querySelector('[type="submit"]');b.disabled=true;cancel.disabled=true;try{const result=await submit(Object.fromEntries(new FormData(f)),idem);f.reset();dialog.close();toast(typeof successMessage==="function"?successMessage(result):successMessage);await render();}catch(err){if(f.isConnected){f.querySelector("#ferror").textContent=err.message;b.disabled=false;cancel.disabled=false;}}});
 if(f.querySelector('input[type="password"]'))dialog.addEventListener("close",()=>{f.querySelectorAll('input[type="password"]').forEach(input=>input.value="");},{once:true});
 dialog.showModal();
}
dialog.addEventListener("cancel",ev=>{if(mb.querySelector('button[type="submit"]:disabled'))ev.preventDefault();});
function infoModal(name,html){dialog.setAttribute("aria-labelledby","dialog-title");mb.innerHTML=`<h2 id="dialog-title">${e(name)}</h2>${html}<div class="dialogfooter">${btn("Close","modalclose","secondary")}</div>`;dialog.showModal()}
function login(){
 app.innerHTML=`<div class="login"><section class="login-art"><div class="brand"><span class="brand-mark" aria-hidden="true">✿</span>AgriGrow SCM</div><div><h1>Agricultural supply chain management</h1><p>Manage purchases, inventory and farmer orders in one workspace.</p></div></section><main class="loginform"><div class="loginbox"><div><h2>Sign in</h2><p class="muted">Use your AgriGrow account to continue.</p></div>${configUnavailable?'<div class="banner" role="status">Workspace configuration could not be loaded. Demo access is unavailable.</div>':""}<form id="loginform" class="fields">${field("Email address","email","email","","required autocomplete=username")}<div class="login-password">${field("Password","password","password","","required autocomplete=current-password")}<button type="button" class="secondary" data-act="toggle-login-password" aria-label="Toggle password visibility" aria-pressed="false">Show</button></div><div class="login-extras">${btn("Forgot password?","forgot-password","text-button")}</div><div class="error" id="loginerror" role="alert"></div><button type="submit">Sign in</button></form>${config.demo===true?`<div class="demo"><strong>Local demo accounts</strong><small>Choose a role to sign in with test data.</small><div class="demo-grid">${["manager","farmer","staff","admin"].map(x=>btn(x[0].toUpperCase()+x.slice(1),"demo:"+x,"secondary")).join("")}</div></div>`:""}</div></main></div>`;
 document.querySelector("#loginform").onsubmit=async ev=>{ev.preventDefault();const f=ev.target, b=f.querySelector('[type="submit"]');b.disabled=true;f.querySelector("#loginerror").textContent="";const data=Object.fromEntries(new FormData(f));try{await signIn(data)}catch(err){if(f.isConnected){f.querySelector("#loginerror").textContent=err.message;b.disabled=false;}}};
}
async function establishSession(r){
 if(typeof r?.token!=="string"||!r.token)throw Error("No sign-in session was returned.");
 token=r.token;sessionStorage.setItem("agri_token",token);
 try{user=await api("/me");page=navDefault();cart=[];state={};await render(true,true);}
 catch(err){token=null;sessionStorage.removeItem("agri_token");user=null;throw err;}
}
async function signIn(data){await establishSession(await api("/auth/sign-in","POST",data));}
const icons={"Overview":"⌂","Inventory":"▤","Catalog":"▦","Suppliers":"♧","Purchase orders":"▧","Orders":"▣","Reports":"▥","Audit":"◷","Staff":"♙","Stores":"⌂","Users":"♙","Browse":"▦","Cart":"🛒","Notifications":"◉","Account":"○"};
function navs(){switch(user.role){case "farmer":return [["Shop",["Browse","Cart","Orders"]],["Account",["Notifications","Account"]]];case "manager":return [["Workspace",["Overview","Inventory","Catalog","Stock alerts","Orders"]],["Procurement",["Suppliers","Purchase orders"]],["Business intelligence",["Reports","Audit"]],["Administration",["Adjustment review","Store settings","Staff","Notifications","Account"]]];case "staff":return [["Workspace",["Overview","Inventory","Stock alerts","Orders","Purchase orders"]],["Account",["Notifications","Account"]]];default:return [["Platform",["Overview","Stores","Users","Reports","Audit"]],["Account",["Notifications","Account"]]]}}
function shell(){
 const farmer=user.role==="farmer", active=navParent(), count=cart.reduce((n,x)=>n+Number(x.qty||0),0);
 const navButton=x=>`<button type="button" class="nav ${active===x?'active':''}" data-act="nav:${e(x)}" ${active===x?'aria-current="page"':''}><i aria-hidden="true">${icons[x]||"•"}</i><span>${e(x)}${x==="Cart"&&count?" ("+count+")":""}</span></button>`;
 const brand='<div class="brand"><span class="brand-mark" aria-hidden="true">✿</span>AgriGrow SCM</div>';
 if(farmer)return `<div class="farmer-shell"><a class="skip-link" href="#main">Skip to content</a><header class="farmer-topbar">${brand}<nav aria-label="Farmer navigation" class="farmer-desktop-nav">${["Browse","Orders","Cart","Notifications","Account"].map(navButton).join("")}</nav><div class="farmer-user"><div class="avatar" aria-hidden="true">${e(user.name.split(/\s+/).map(x=>x[0]||"").slice(0,2).join(""))}</div><strong>${e(user.name)}</strong></div></header>${config.demo===true?'<div class="demo-label">Local demo environment</div>':""}<main class="main farmer-main" id="main" tabindex="-1" aria-busy="true"><p class="muted" role="status">Loading…</p></main><nav class="farmer-bottom-nav" aria-label="Mobile farmer navigation">${["Browse","Cart","Orders","Notifications","Account"].map(navButton).join("")}</nav></div>`;
 return `<div class="shell"><a class="skip-link" href="#main">Skip to content</a><button type="button" class="nav-scrim" data-act="menuclose" aria-label="Close navigation" tabindex="-1" hidden></button><aside class="sidebar" id="sidebar"><button type="button" class="drawer-close mobile" data-act="menuclose">Close navigation <span aria-hidden="true">×</span></button>${brand}<div class="workspace"><small>Workspace</small><strong>${e(roleName())}${user.store_id?' · '+e(user.store_name||user.store_id):""}</strong></div><nav class="navgroup" aria-label="Workspace navigation">${navs().map(([n,items])=>`<div class="nav-label">${e(n)}</div>${items.map(navButton).join("")}`).join("")}</nav><div class="bottom">${config.demo===true?'<small>Local demo environment</small>':""}${btn("Sign out","logout","secondary")}</div></aside><div class="content"><header class="topbar"><button type="button" class="mobile secondary" data-act="menu" aria-label="Open navigation" aria-expanded="false" aria-controls="sidebar">☰</button><strong>${e(page)}</strong><div class="right"><button class="secondary" data-act="nav:Notifications" aria-label="Notifications">◉ Alerts</button><div class="avatar" aria-hidden="true">${e(user.name.split(/\s+/).map(x=>x[0]||"").slice(0,2).join(""))}</div><div class="usertext"><strong>${e(user.name)}</strong><div class="muted">${e(roleName())}</div></div></div></header><main class="main" id="main" tabindex="-1" aria-busy="true"><p class="muted" role="status">Loading…</p></main></div></div>`
}
const card=(heading,value,sub,icon)=>`<div class="card kpi"><div class="labelrow"><span class="label">${heading}</span><span class="icon" aria-hidden="true">${icon}</span></div><div class="value">${value}</div><small>${sub}</small></div>`;
function chart(r){const max=Math.max(1,...r.trend.map(x=>x.sales));return r.trend.length?`<div class="chart" role="img" aria-label="Net sales by date">${r.trend.map(x=>`<div class="barcell"><strong>${money(x.sales)}</strong><div class="bar" style="height:${Math.max(2,x.sales/max*75)}%"></div><span>${e(x.date.slice(5))}</span></div>`).join("")}</div>`:'<div class="empty">No completed sales for this period.</div>'}
const orderRef=id=>"ORD-"+String(id).padStart(4,"0"), poRef=id=>"PO-"+String(id).padStart(4,"0");
function setDrawer(open,restoreFocus=true){
 const sidebar=document.querySelector("#sidebar"), toggle=document.querySelector('[data-act="menu"]'), scrim=document.querySelector(".nav-scrim"), content=document.querySelector(".content");
 if(!sidebar||!toggle||!scrim)return;
 sidebar.classList.toggle("open",open);scrim.hidden=!open;if(content)content.inert=open;const skip=document.querySelector(".shell .skip-link");if(skip)skip.inert=open;if(open){sidebar.setAttribute("role","dialog");sidebar.setAttribute("aria-modal","true");sidebar.setAttribute("aria-label","Workspace navigation");}else{sidebar.removeAttribute("role");sidebar.removeAttribute("aria-modal");sidebar.removeAttribute("aria-label");}toggle.setAttribute("aria-expanded",String(open));toggle.setAttribute("aria-label",open?"Close navigation":"Open navigation");
 if(open){sidebar.querySelector(".drawer-close")?.focus();}
 else if(restoreFocus){toggle.focus();}
}
const mobileLayout=matchMedia("(max-width: 850px)");
mobileLayout.addEventListener("change",()=>setDrawer(false,false));
async function render(focusPage=false,replaceRoute=false){
 const ver=++renderId;if(!user){login();return}if(user.role==="farmer")farmerState();syncRoute(replaceRoute);app.innerHTML=shell();const main=document.querySelector("#main");
 try{let html=await screen(ver);if(ver===renderId){main.innerHTML=html??workspaceError(Error("This screen is unavailable."));main.removeAttribute("aria-busy");for(const bind of [farmerBind,orderBind,managementBind,biBind,procurementBind,commonBind])bind();if(focusPage)main.focus({preventScroll:true});}}
 catch(err){if(ver===renderId&&user){main.innerHTML=workspaceError(err);main.removeAttribute("aria-busy");if(focusPage)main.focus({preventScroll:true});}}
}
async function screen(ver=renderId){
 for(const view of [farmerScreen,orderScreen,managementScreen,biScreen,procurementScreen,commonScreen]){if(ver!==renderId)return "";const html=await view();if(html!==null&&html!==undefined)return html;}
 if(page==="Overview"){
  if(user.role==="staff"){const [inv,ords,pos]=await Promise.all([api("/inventory"),api("/orders"),api("/purchase-orders")]);return title("Store overview","Your daily operational tasks")+`<div class="kpis">${card("Active listings",inv.length,"Inventory records","▦")}${card("Orders to prepare",ords.filter(o=>o.status==="Confirmed").length,"Confirmed orders","▣")}${card("Open purchase orders",pos.filter(p=>["Approved","Partial"].includes(p.status)).length,"Awaiting receipt","▧")}${card("Stock alerts",inv.filter(x=>x.available<=x.threshold).length,"At or below threshold","!")}</div><div class="card"><h2>Orders</h2>${ordersTable(ords)}</div>`}
  const r=await api("/reports");state.report=r;const total=r.orders.reduce((a,x)=>a+x.count,0),complete=r.orders.find(x=>x.status==="Completed")?.count||0;
  const risk=r.inventory.filter(x=>x.available<=x.threshold);
  const ords=user.role==="manager"?await api("/orders"):[];
  return title(user.role==="admin"?"Platform overview":"Store overview",user.role==="admin"?"Aggregate supply chain performance":"Monitor your supply chain and take action.",btn("View reports","nav:Reports","secondary"))+`<div class="banner">${config.demo===true?"Local demo data · ":""}Updated ${e(date(r.refreshed_at))} · PHP</div><div class="kpis">${card("Net sales",money(r.sales),"Completed orders less accepted returns","₱")}${card("Total orders",fmt(total),complete+" completed","▣")}${card("Active listings",fmt(r.inventory.length),"Current catalog","▦")}${card("Low-stock items",fmt(r.low_stock),"Available at or below threshold","!")}</div><div class="split"><section class="card"><div class="sectionhead"><div><h2>Net sales</h2><p>Completed orders, by completion date</p></div><span class="pill">All recorded data</span></div>${chart(r)}${table(["Date","Net sales","Units"],r.trend.map(x=>[e(x.date),money(x.sales),fmt(x.units)]))}</section><section class="card"><div class="sectionhead"><div><h2>Stock risks</h2><p>Priority replenishment review</p></div>${user.role==="manager"?btn("Inventory","nav:Inventory","secondary"):""}</div>${risk.length?risk.map(x=>`<div class="lineitem"><div><strong>${e(x.name)}</strong><p>${x.available} available · threshold ${x.threshold}</p></div>${pill(x.available?"Low stock":"Out of stock")}</div>`).join(""):'<div class="empty">No low-stock alerts.</div>'}</section></div>${manager()?'<section class="card"><div class="sectionhead"><h2>Recent orders</h2>'+btn("All orders","nav:Orders","secondary")+'</div>'+ordersTable(ords.slice(0,5))+'</section>':""}`;
 }
 return workspaceError(Error("This screen is unavailable for your workspace."));
}

function poActions(p){
 if(state.procurementApprovals?.[p.id])return '<span class="muted" role="status">Waiting for approval response…</span>';
 if(state.procurementPendings?.[p.id])return state.procurementPendings[p.id].inFlight?'<span class="muted" role="status">Waiting for receipt response…</span>':btn("Recover receipt","receive:"+p.id,"secondary");
 return (p.status==="Draft"&&manager()?btn("Approve","approve:"+p.id):["Approved","Partial"].includes(p.status)?btn("Receive","receive:"+p.id):"");
}
function ordersTable(ords){return table(["Order","Date","Fulfillment","Total","Payment","Status","Action"],ords.map(o=>[orderRef(o.id),date(o.created),e(o.fulfillment),money(o.total),pill(o.payment_status),pill(o.status),btn("View","order:"+o.id,"secondary")]))}
async function action(a){let [op,val,other]=a.split(":"),id=Number(val);
 if(op==="demo"){if(config.demo!==true||!["manager","farmer","staff","admin"].includes(val))throw Error("Local demo access is disabled.");await establishSession(await api("/auth/demo-sign-in","POST",{role:val}));return}
 if(await commonAction(op,val,other))return;
 if(!user)throw Error("Sign in to continue.");
 if(op==="nav"){if(!navs().some(group=>group[1].includes(val)))throw Error("This page is unavailable for your role.");page=val;setDrawer(false,false);await render(true);return}
 for(const handle of [farmerAction,orderAction,managementAction,biAction,procurementAction])if(await handle(op,val,other))return;
 if(op==="menu"){setDrawer(!document.querySelector("#sidebar").classList.contains("open"));return}
 if(op==="menuclose"){setDrawer(false);return}
 if(op==="reload"){await render();return}
 if(op==="logout"){await api("/auth/sign-out","POST");clearSession();login();return}
 if(op==="change-password"){
  formModal("Change password",'<p class="muted">Changing your password signs you out on every device. Choose a unique password with at least 12 characters.</p>'+
    field("Current password","current_password","password","","required maxlength=256 autocomplete=current-password")+
    field("New password","new_password","password","","required minlength=12 maxlength=256 autocomplete=new-password")+
    field("Confirm new password","confirm_password","password","","required minlength=12 maxlength=256 autocomplete=new-password"),
    async v=>{
     if(v.new_password!==v.confirm_password)throw Error("New passwords do not match.");
     const requestToken=token;
     await api("/auth/change-password","POST",{current_password:v.current_password,new_password:v.new_password});
     if(token===requestToken)clearSession();
    },"Change password","Password changed. Sign in with your new password.");return
 }
 if(op==="modalclose"){dialog.close();return}
 if(op==="export"){const r=await fetch("/api/v1/reports/export?"+new URLSearchParams(state.filters||{}),{headers:{Authorization:"Bearer "+token}});if(!r.ok)throw Error("Export failed");const blob=await r.blob(),url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="agrigrow-sales.csv";a.click();URL.revokeObjectURL(url);return}
 if(op==="newstore"){formModal("Onboard store",field("Store name","name","text","","required")+field("Location","location","text","","required"),v=>api("/admin/stores","POST",v));return}
 if(op==="storestatus"){
  const store=state.stores.find(x=>String(x.id)===String(id)), active=store.active?0:1;
  formModal((active?"Activate ":"Deactivate ")+store.name,active?"<p>Restore access to this store?</p>":"<p>Deactivated stores cannot be accessed by their staff. Existing records are retained.</p>",()=>api("/admin/stores/"+id,"PATCH",{active}),active?"Activate":"Deactivate");return
 }
 if(op==="newuser"){
  const isAdmin=user.role==="admin", activeStores=(state.stores||[]).filter(s=>s.active);
  const identityFields=field("Full name","name","text","","required autocomplete=name maxlength=120")+field("Email address","email","email","","required autocomplete=email")+field("Temporary password","password","password","","required minlength=12 autocomplete=new-password");
  const assignmentFields=isAdmin?select("Account role","role",activeStores.length?[["farmer","Farmer"],["manager","Store manager"],["staff","Store staff"],["admin","Platform administrator"]]:[["farmer","Farmer"],["admin","Platform administrator"]])+select("Store assignment","store_id",[["","Not assigned"],...activeStores.map(x=>[x.id,x.name])]):"";
  formModal(isAdmin?"Create user account":"Create staff account",identityFields+assignmentFields,async v=>{
   if(isAdmin&&["manager","staff"].includes(v.role)&&!v.store_id)throw Error("Select a store for the manager or staff role.");
   if(isAdmin&&["farmer","admin"].includes(v.role)&&v.store_id)throw Error("Farmer and platform administrator accounts do not require a store.");
   await api(isAdmin?"/admin/users":"/staff","POST",isAdmin?{...v,store_id:v.store_id?Number(v.store_id):null}:v);
  },"Create account");
  if(isAdmin){
   const role=mb.querySelector('[name="role"]'), store=mb.querySelector('[name="store_id"]');
   const update=()=>{const needsStore=["manager","staff"].includes(role.value);store.disabled=!needsStore;store.required=needsStore;store.closest("label").hidden=!needsStore;if(!needsStore)store.value="";};
   role.addEventListener("change",update);update();
  }
  return
 }
 if(op==="userstatus"){
  const account=state.accounts.find(x=>String(x.id)===String(id)), active=account.active?0:1, base=user.role==="admin"?"/admin/users":"/staff";
  if(String(id)===String(user.id))throw Error("You cannot change your own account status.");
  formModal((active?"Activate ":"Deactivate ")+account.name,active?"<p>Allow this account to sign in again?</p>":"<p>This account will no longer be able to sign in. Existing records are retained.</p>",()=>api(base+"/"+id,"PATCH",{active}),active?"Activate":"Deactivate");return
 }
 if(op==="read"){await api("/notifications/read","POST");await render();return}
}
document.addEventListener("click",ev=>{const b=ev.target.closest("[data-act]");if(!b||b.disabled)return;ev.preventDefault();b.disabled=true;action(b.dataset.act).catch(err=>toast(err.message)).finally(()=>{if(b.isConnected)b.disabled=false;})});
document.addEventListener("keydown",ev=>{
 const drawer=document.querySelector("#sidebar.open");if(!drawer||dialog.open)return;
 if(ev.key==="Escape"){ev.preventDefault();setDrawer(false);return;}
 if(ev.key==="Tab"){
  const stops=Array.from(drawer.querySelectorAll('button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')).filter(el=>el.getClientRects().length);
  if(!stops.length)return;
  const first=stops[0],last=stops[stops.length-1],active=document.activeElement;
  if(!drawer.contains(active)||(ev.shiftKey&&active===first)||(!ev.shiftKey&&active===last)){
   ev.preventDefault();(ev.shiftKey?last:first).focus();
  }
 }
});
document.addEventListener("click",ev=>{if(ev.target.closest(".skip-link")){ev.preventDefault();document.querySelector("#main")?.focus();}});
bindRouteNavigation();
(async()=>{
 app.innerHTML='<main class="startup"><p role="status">Loading workspace…</p></main>';
 try{const c=await api("/config");config={demo:c?.demo===true,database:typeof c?.database==="string"?c.database:"Database"};}
 catch{configUnavailable=true;}
 if(token){try{user=await api("/me");page=navDefault();if(typeof window!=="undefined")applyRoute(window.location.hash);await render(true,true);return}catch{sessionStorage.removeItem("agri_token");token=null;user=null}}
 login();
})();
