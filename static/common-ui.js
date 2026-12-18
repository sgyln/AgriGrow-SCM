"use strict";
const commonPages=["Notifications","Account"];
function recoveryScreen(){
 app.innerHTML=`<div class="login"><section class="login-art"><div class="brand"><span class="brand-mark" aria-hidden="true">✿</span>AgriGrow SCM</div><div><h1>Account recovery</h1><p>Regain access to your agricultural supply chain workspace.</p></div></section><main class="loginform" id="recoveryMain" tabindex="-1"><div class="loginbox"><div><h2>Reset your password</h2><p class="muted">Account recovery</p></div><div class="banner" role="status">Self-service password reset is not connected yet. No recovery email can be sent from this version.</div><p>Contact your authorized store administrator or platform administrator for help with your account. If you know your current password, sign in and change it from Account.</p>${btn("Back to sign in","back-sign-in")}</div></main></div>`;
 document.querySelector("#recoveryMain")?.focus();
}
function notificationRows(items){
 if(!items.length)return '<div class="empty"><h3>No notifications</h3><p>You’re up to date.</p></div>';
 return items.map(n=>{const match=String(n.message||"").match(/\bORD-(\d+)\b/);const orderId=match?Number(match[1]):0;
 return `<article class="notification-item ${n.read?"":"notification-unread"}"><div class="notice-icon" aria-hidden="true">${orderId?"▣":"◉"}</div><div class="notice-main"><strong>${e(n.message)}</strong><div class="notice-meta"><time datetime="${e(n.created)}">${e(date(n.created))}</time>${pill(n.read?"Read":"Unread")}</div></div>${orderId&&user.role!=="admin"&&Number.isSafeInteger(orderId)&&orderId>0?btn("View order","order:"+orderId,"secondary","View "+orderRef(orderId)):""}</article>`;}).join("");
}
function filterNotifications(mode){
 state.notificationMode=mode;
 const list=document.querySelector("#noticeList");if(!list)return;
 list.innerHTML=notificationRows((state.notifications||[]).filter(n=>mode==="all"||(mode==="unread"?!n.read:!!n.read)));
 document.querySelectorAll("#notificationFilters [data-notice-mode]").forEach(b=>{b.setAttribute("aria-pressed",String(b.dataset.noticeMode===mode));b.classList.toggle("active",b.dataset.noticeMode===mode)});
}
async function commonScreen(){
 if(page==="Notifications"){
  const rows=await api("/notifications");state.notifications=rows;const unread=rows.filter(x=>!x.read).length;
  const mode=state.notificationMode||"all";
  return title("Notifications","Review updates from your workspace.",unread?btn("Mark all read","read","secondary"):"")+
  `<section class="card fields"><div class="sectionhead"><div><h2>Inbox</h2><p>${fmt(unread)} unread · ${fmt(rows.length)} total</p></div></div><div id="notificationFilters" class="notice-filters" role="group" aria-label="Filter notifications">${[["all","All"],["unread","Unread"],["read","Read"]].map(([v,l])=>`<button type="button" class="secondary ${mode===v?"active":""}" data-notice-mode="${v}" aria-pressed="${mode===v}">${l}</button>`).join("")}</div><div id="noticeList">${notificationRows(rows.filter(n=>mode==="all"||(mode==="unread"?!n.read:!!n.read)))}</div></section>`;
 }
 if(page==="Account"){
  return title("Account settings","Manage your profile and account access.")+
  `<div class="common-account"><section class="card fields"><div class="account-profile"><div class="account-avatar" aria-hidden="true">${e(user.name.split(/\s+/).map(x=>x[0]||"").slice(0,2).join("").toUpperCase())}</div><div><h2>${e(user.name)}</h2><p class="muted">${e(roleName())}</p></div></div><dl class="account-facts"><div><dt>Email address</dt><dd>${e(user.email)}</dd></div><div><dt>Role</dt><dd>${e(roleName())}</dd></div><div><dt>Workspace</dt><dd>${e(user.store_name||(user.role==="admin"?"Platform": "Farmer account"))}</dd></div><div><dt>Account status</dt><dd>${pill(user.active?"Active":"Inactive")}</dd></div></dl><p class="muted">Contact an authorized administrator for updates to your profile or membership.</p></section><section class="card fields"><h2>Access and preferences</h2><p>Change your password or sign out of this device.</p><div class="actions">${btn("Change password","change-password")}${btn("Sign out","logout","secondary")}</div><hr><h3>Data and privacy</h3><p class="muted">Only information permitted for your assigned role and workspace is shown. Contact your administrator for account and data requests.</p><div class="lineitem"><strong>Data connection</strong><span>${e(config.database)}${config.demo===true?" (local demo)":""}</span></div></section></div>`;
 }
 return null;
}
function commonBind(){
 const notice=document.querySelector("#notificationFilters");
 if(notice)notice.querySelectorAll("[data-notice-mode]").forEach(b=>b.addEventListener("click",()=>filterNotifications(b.dataset.noticeMode)));
}
async function commonAction(op){
 if(op==="forgot-password"){if(!user)recoveryScreen();return true}
 if(op==="back-sign-in"){if(!user)login();return true}
 if(op==="toggle-login-password"){
  const p=document.querySelector('#loginform input[name="password"]'),b=document.querySelector('[data-act="toggle-login-password"]');if(p&&b){p.type=p.type==="password"?"text":"password";b.textContent=p.type==="password"?"Show":"Hide";b.setAttribute("aria-pressed",String(p.type==="text"))}return true
 }
 return false;
}
function workspaceError(err){
 const code=err.status, titleText=code===403?"Access denied":code===404?"Record not found":code===503?"Service unavailable":"Unable to load this screen";
 const destination=user?.role==="farmer"?"Browse":"Overview";
 return `<section class="card fields workspace-error"><div class="notice-icon" aria-hidden="true">!</div><h1>${titleText}</h1><p role="alert">${e(err.message||"The workspace could not be loaded.")}</p><div class="actions">${code===403||code===404?"":btn("Retry","reload")}${btn("Go to "+destination,"nav:"+destination,"secondary")}</div></section>`;
}
