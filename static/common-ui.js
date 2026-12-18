"use strict";
const commonPages=["Notifications","Account"];
// Original Figma draft assets are served locally; no prototype navigation or
// remote image dependency is used. The form precedes decorative branding in
// document order so mobile and keyboard users reach account access first.
function authLayout(mainId,heading,description,body){
 return `<div class="login auth-layout"><main class="loginform" id="${e(mainId)}" tabindex="-1" aria-labelledby="authHeading"><div class="loginbox"><div class="login-form-logo"><img src="/static/agrigrow-logo.svg" alt=""></div><div class="login-heading"><h1 id="authHeading">${e(heading)}</h1><p class="muted">${e(description)}</p></div>${body}</div></main><section class="login-art" aria-label="About AgriGrow"><img class="login-photo" src="/static/agrigrow-login.jpg" alt=""><div class="login-art-content"><div class="login-brand-logo"><img src="/static/agrigrow-logo.svg" alt=""></div><p class="login-brand-name">AgriGrow Solutions</p><p class="login-art-title">Supply Chain Management System</p><p class="login-art-description">Inventory monitoring, procurement, order tracking and delivery in one centralized platform for farmers and agricultural stores.</p></div></section></div>`;
}
function recoveryScreen(){
 app.innerHTML=authLayout("recoveryMain","Reset your password","Account recovery",`<div class="banner" role="status">Self-service password reset is not connected yet. No recovery email can be sent from this version.</div><p>Contact your authorized store administrator or platform administrator for help with your account. If you know your current password, sign in and change it from Account.</p>${btn("Back to sign in","back-sign-in")}`);
 document.querySelector("#recoveryMain")?.focus();
}
function notificationRows(items,mode="all"){
 if(!items.length)return '<div class="empty"><h3>'+({unread:"No unread notifications",read:"No read notifications"}[mode]||"No notifications")+'</h3><p>'+(mode==="all"?"You’re up to date.":"Try another inbox filter.")+'</p></div>';
 return items.map(n=>{const match=String(n.message||"").match(/\bORD-(\d+)\b/);const orderId=match?Number(match[1]):0;
 return `<article class="notification-item ${n.read?"":"notification-unread"}"><div class="notice-icon" aria-hidden="true">${orderId?"▣":"◉"}</div><div class="notice-main"><strong>${e(n.message)}</strong><div class="notice-meta"><time datetime="${e(n.created)}">${e(date(n.created))}</time>${pill(n.read?"Read":"Unread")}</div></div>${orderId&&user.role!=="admin"&&Number.isSafeInteger(orderId)&&orderId>0?btn("View order","order:"+orderId,"secondary","View "+orderRef(orderId)):""}</article>`;}).join("");
}
function filterNotifications(mode){
 const list=document.querySelector("#noticeList");if(!list)return;
 if(page!=="Notifications"||state.notificationVersion!==renderId||!["all","unread","read"].includes(mode)||!Array.isArray(state.notifications))return;
 state.notificationMode=mode;
 list.innerHTML=notificationRows(state.notifications.filter(n=>mode==="all"||(mode==="unread"?!n.read:!!n.read)),mode);
 document.querySelectorAll("#notificationFilters [data-notice-mode]").forEach(b=>{b.setAttribute("aria-pressed",String(b.dataset.noticeMode===mode));b.classList.toggle("active",b.dataset.noticeMode===mode)});
}
async function commonScreen(){
 if(page==="Notifications"){
  const requestToken=token, version=renderId;
  const rows=await api("/notifications");
  if(requestToken!==token||version!==renderId||page!=="Notifications")return "";
  if(!Array.isArray(rows))throw Error("The inbox response could not be read.");
  state.notifications=rows;state.notificationVersion=version;const unread=rows.filter(x=>!x.read).length;
  const mode=state.notificationMode||"all", pending=state.noticeWrite?.inFlight===true;
  return title("Notifications","Review updates from your workspace.",'<div class="actions">'+btn("Refresh inbox","notice-refresh","secondary")+(unread?'<button type="button" class="secondary" data-act="read" '+(pending?"disabled":"")+'>Mark all read</button>':"")+'</div>')+
  `<section class="card fields"><div class="sectionhead"><div><h2>Inbox</h2><p id="noticeCount" role="status">${fmt(unread)} unread · ${fmt(rows.length)} total</p></div></div><p class="muted">Mark all read applies to every notification currently on the server.</p><p id="noticeStatus" class="notice-status muted" role="status">${e(pending?"Updating read status…":state.noticeMessage||"")}</p><div id="notificationFilters" class="notice-filters" role="group" aria-label="Filter notifications">${[["all","All"],["unread","Unread"],["read","Read"]].map(([v,l])=>`<button type="button" class="secondary ${mode===v?"active":""}" data-notice-mode="${v}" aria-pressed="${mode===v}">${l}</button>`).join("")}</div><div id="noticeList">${notificationRows(rows.filter(n=>mode==="all"||(mode==="unread"?!n.read:!!n.read)),mode)}</div></section>`;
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
async function markNotificationsRead(){
 if(!user||page!=="Notifications"||state.noticeWrite?.inFlight||state.notificationVersion!==renderId||!state.notifications?.some(n=>!n.read))return;
 const requestToken=token, scope=state;
 const write={inFlight:true};scope.noticeWrite=write;
 scope.noticeMessage="";
 const status=document.querySelector("#noticeStatus");if(status)status.textContent="Updating read status…";
 try{
  const result=await api("/notifications/read","POST");
  if(result?.ok!==true)throw Error("Read status was not confirmed.");
  if(token!==requestToken||scope!==state)return;
  scope.noticeMessage="Read status updated.";
  // Only refresh the active inbox. Do not navigate away from a newer screen.
  write.inFlight=false;
  if(page==="Notifications")await render();
 }catch(err){
  if(token!==requestToken||scope!==state)return;
  scope.noticeMessage="Read status could not be confirmed. Refresh the inbox or try again.";
  write.inFlight=false;
  if(page==="Notifications"){
   const msg=document.querySelector("#noticeStatus");if(msg)msg.textContent=scope.noticeMessage;
   const button=document.querySelector('[data-act="read"]');if(button)button.disabled=false;
  }
 }finally{if(scope===state&&scope.noticeWrite===write)write.inFlight=false;}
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
 if(op==="notice-refresh"){if(user&&page==="Notifications"){if(!state.noticeWrite?.inFlight)state.noticeMessage="";await render(true);}return true}
 return false;
}
function workspaceError(err){
 const code=err.status, titleText=code===403?"Access denied":code===404?"Record not found":code===503?"Service unavailable":"Unable to load this screen";
 const destination=user?.role==="farmer"?"Browse":"Overview";
 return `<section class="card fields workspace-error"><div class="notice-icon" aria-hidden="true">!</div><h1>${titleText}</h1><p role="alert">${e(err.message||"The workspace could not be loaded.")}</p><div class="actions">${code===403||code===404?"":btn("Retry","reload")}${btn("Go to "+destination,"nav:"+destination,"secondary")}</div></section>`;
}
