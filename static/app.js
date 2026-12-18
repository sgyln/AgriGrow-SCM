"use strict";
/* AgriGrow SCM single-page frontend.
   Layout and styling follow the "AgriGrow SCM - UI Design" Figma file.
   Routing uses location.hash: #/dashboard, #/orders/12, #/purchase-orders/3 … */

const $app = document.querySelector("#app");
const dlg = document.querySelector("#modal");
const dlgBody = document.querySelector("#modalbody");

let token = sessionStorage.getItem("agri_token");
let user = null;
let config = { setup: "", accounts_ready: true };
let cart = JSON.parse(sessionStorage.getItem("agri_cart") || "[]");
let renderSeq = 0;
const view = {}; // per-page UI state (filters, selected rows, loaded data)

/* ---------- helpers ---------- */
const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const peso = (cents) => {
  const v = Number(cents || 0) / 100;
  return "₱" + v.toLocaleString("en-PH", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
};
const pesoShort = (cents) => {
  const v = Number(cents || 0) / 100;
  if (v >= 1e6) return "₱" + (v / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M";
  if (v >= 1e4) return "₱" + (v / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
  return peso(cents);
};
const num = (x) => Number(x || 0).toLocaleString("en-PH");
const TZ = { timeZone: "Asia/Manila" };
const asDate = (x) => new Date(x.length === 10 ? x + "T00:00:00+08:00" : x);
const day = (x) => (x ? asDate(x).toLocaleDateString("en-PH", { month: "short", day: "numeric", ...TZ }) : "—");
const dayYear = (x) => (x ? asDate(x).toLocaleDateString("en-PH", { month: "short", day: "numeric", year: "numeric", ...TZ }) : "—");
const stamp = (x) => (x ? new Date(x).toLocaleString("en-PH", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...TZ }) : "—");
const todayISO = () => new Date().toLocaleDateString("en-CA", TZ);
const addDays = (n) => new Date(Date.now() + n * 864e5).toLocaleDateString("en-CA", TZ);
const ordNo = (id) => "#ORD-" + String(id).padStart(4, "0");
const poNo = (id) => "PO-" + String(id).padStart(4, "0");
const dlvNo = (id) => "DLV-" + String(id).padStart(4, "0");
const initials = (n) => String(n || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
const idemKey = () => (crypto.randomUUID ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""));
const toCents = (v) => Math.round(parseFloat(String(v).replace(/[₱,\s]/g, "")) * 100);
const ROLE = { manager: "Store manager", staff: "Store staff", farmer: "Farmer", admin: "Platform admin" };

async function api(path, method = "GET", body, idem) {
  const sent = token;
  const res = await fetch("/api/v1" + path, {
    method,
    headers: { "Content-Type": "application/json", ...(sent ? { Authorization: "Bearer " + sent } : {}), ...(idem ? { "Idempotency-Key": idem } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    if (res.status === 401 && token && token === sent) { signOutLocal(); go("/login"); }
    throw new Error(typeof j.detail === "string" ? j.detail : "Something went wrong. Please try again.");
  }
  return res.json();
}
async function download(path, filename) {
  const res = await fetch("/api/v1" + path, { headers: { Authorization: "Bearer " + token } });
  if (!res.ok) throw new Error("Export failed");
  saveBlob(await res.blob(), filename);
}
function saveBlob(blob, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = filename;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function csv(rows) {
  return rows.map((r) => r.map((v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(",")).join("\n");
}
function toast(msg, bad = false) {
  const t = document.querySelector("#toast");
  t.textContent = msg; t.className = bad ? "bad" : "";
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.textContent = ""; }, 4200);
}
function signOutLocal() { token = null; user = null; sessionStorage.removeItem("agri_token"); }
function saveCart() { sessionStorage.setItem("agri_cart", JSON.stringify(cart)); }
function go(path) { if (location.hash === "#" + path) render(); else location.hash = path; }

/* ---------- icons (stroke icons, 24px grid) ---------- */
const P = {
  leaf: '<path d="M5 19c0-8 6-14 15-14 0 9-6 15-14 15"/><path d="M5 19c3-4 6-7 10-9"/>',
  dash: '<rect x="3" y="3" width="7" height="8" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="15" width="7" height="6" rx="1.5"/>',
  box: '<path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/><path d="M3 17.5l9 5 9-5" opacity=".5"/>',
  truck: '<path d="M2 6h12v10H2zM14 10h4l3 3v3h-7z"/><circle cx="6" cy="18" r="2"/><circle cx="17" cy="18" r="2"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.5-3.5 3.2-5.5 6.5-5.5s6 2 6.5 5.5"/><path d="M16 4.5a3.5 3.5 0 010 7M18 14.5c2 .6 3.3 2.5 3.5 5.5"/>',
  clip: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M9 10h6M9 14h6M9 18h3"/>',
  cart: '<path d="M3 4h2l2.5 11h10.5l2-8H6.2"/><circle cx="9" cy="19.5" r="1.5"/><circle cx="17" cy="19.5" r="1.5"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  trend: '<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>',
  ucog: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.5-3.5 3.2-5.5 6.5-5.5 1.2 0 2.4.3 3.4.8"/><circle cx="18" cy="17" r="2.5"/><path d="M18 13v1.5M18 19.5V21M21.5 17H20M16 17h-1.5"/>',
  bell: '<path d="M6 16V11a6 6 0 0112 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 004 0"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5"/>',
  store: '<path d="M3 9l2-5h14l2 5"/><path d="M3 9h18v2a3 3 0 01-6 0 3 3 0 01-6 0 3 3 0 01-6 0z"/><path d="M5 13v8h14v-8M10 21v-5h4v5"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/>',
  logout: '<path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c.8-4 4-6 8-6s7.2 2 8 6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  down: '<path d="M12 4v12M6 11l6 6 6-6M4 20h16"/>',
  filter: '<path d="M3 5h18l-7 8v6l-4-2v-4z"/>',
  alert: '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18h.01"/>',
  move: '<path d="M7 4v16M3 8l4-4 4 4M17 20V4M13 16l4 4 4-4"/>',
  monitor: '<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4M6 13l3-3 3 2 5-5"/>',
  seed: '<path d="M12 21V11"/><path d="M12 11C12 7 9 4 5 4c0 4 3 7 7 7zM12 13c0-3 2.5-6 7-6 0 3.5-2.5 6-7 6z"/>',
  drop: '<path d="M12 3s6 7 6 11a6 6 0 01-12 0c0-4 6-11 6-11z"/>',
  tool: '<path d="M14.5 6.5a4 4 0 00-5.4 5.2L3 17.8V21h3.2l6.1-6.1a4 4 0 005.2-5.4l-2.6 2.6-2.4-.6-.6-2.4z"/>',
  bug: '<rect x="7" y="8" width="10" height="12" rx="5"/><path d="M12 8v12M7 12H3M21 12h-4M7 17H4M20 17h-3M9 5l1.5 3M15 5l-1.5 3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || ""}</svg>`;
const catIcon = (c) => { c = String(c || "").toLowerCase(); return c.includes("seed") ? "seed" : c.includes("fert") ? "drop" : c.includes("tool") || c.includes("equip") ? "tool" : c.includes("protect") || c.includes("pest") || c.includes("herb") ? "bug" : "box"; };

/* ---------- small UI builders ---------- */
const badge = (text, tone = "neutral") => `<span class="badge ${tone}">${esc(text)}</span>`;
const btn = (label, act, opts = {}) =>
  `<button type="button" class="btn ${opts.cls || "secondary"}" data-act="${esc(act)}"${opts.id !== undefined ? ` data-id="${esc(opts.id)}"` : ""}${opts.arg !== undefined ? ` data-arg="${esc(opts.arg)}"` : ""}${opts.disabled ? " disabled" : ""}>${opts.icon ? icon(opts.icon) : ""}${esc(label)}</button>`;
const link = (label, path, cls = "secondary", ic = "") => `<a class="btn ${cls}" href="#${esc(path)}">${ic ? icon(ic) : ""}${esc(label)}</a>`;
const head = (title, sub, actions = "", crumb = "") =>
  `<div class="pagehead"><div>${crumb}<h1>${esc(title)}</h1>${sub ? `<p>${esc(sub)}</p>` : ""}</div><div class="actions">${actions}</div></div>`;
const stat = (label, value, note, ic = "box", tone = "") =>
  `<div class="stat"><div class="top"><span class="label">${esc(label)}</span><span class="ic ${tone}">${icon(ic)}</span></div><div class="value">${esc(value)}</div><div class="note ${tone}">${esc(note)}</div></div>`;
const LOGO = (cls = "") => `<img class="brandlogo ${cls}" src="/static/img/agrigrow-logo.svg" alt="AgriGrow Supply Chain">`;
const stats = (...cards) => `<section class="stats">${cards.join("")}</section>`;
const card = (title, body, actions = "", sub = "") =>
  `<section class="card"><div class="cardhead"><div><h2>${esc(title)}</h2>${sub ? `<p>${esc(sub)}</p>` : ""}</div>${actions ? `<div class="actions">${actions}</div>` : ""}</div>${body}</section>`;
const empty = (msg, ic = "box") => `<div class="empty">${icon(ic)}${esc(msg)}</div>`;
/* Columns whose name ends with a space are right-aligned numbers. */
function table(cols, rows, opts = {}) {
  if (!rows.length) return empty(opts.empty || "Nothing here yet.", opts.emptyIcon);
  const isNum = (i) => cols[i] && cols[i].endsWith(" ");
  const th = cols.map((c, i) => `<th${isNum(i) ? ' class="num"' : ""} scope="col">${esc(c.trim())}</th>`).join("");
  const tr = rows.map((r) => {
    const cells = r.cells || r;
    const attrs = r.go ? ` class="clickable${r.sel ? " selected" : ""}" data-go="${esc(r.go)}" tabindex="0"` : r.act ? ` class="clickable${r.sel ? " selected" : ""}" data-act="${esc(r.act)}" data-id="${esc(r.id)}" tabindex="0"` : "";
    return `<tr${attrs}>${cells.map((v, i) => `<td${isNum(i) ? ' class="num"' : ""}>${v}</td>`).join("")}</tr>`;
  }).join("");
  return `<div class="tablewrap"><table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`;
}
const fld = (label, name, value = "", type = "text", extra = "") =>
  `<label class="field">${esc(label)}<input name="${esc(name)}" type="${type}" value="${esc(value)}" ${extra}></label>`;
const area = (label, name, value = "", extra = "") => `<label class="field">${esc(label)}<textarea name="${esc(name)}" ${extra}>${esc(value)}</textarea></label>`;
const sel = (label, name, options, value = "", extra = "") =>
  `<label class="field">${esc(label)}<select name="${esc(name)}" ${extra}>${options.map((o) => { const [v, t] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(v)}"${String(v) === String(value) ? " selected" : ""}>${esc(t)}</option>`; }).join("")}</select></label>`;

/* status → badge (Badge/Success, Warning, Danger, Info) */
function orderBadge(o) {
  const s = o.status, d = o.fulfillment === "Delivery";
  const map = { Submitted: ["Pending", "warn"], Confirmed: ["Processing", "info"], Ready: [d ? "For dispatch" : "Ready for pickup", "info"], Dispatched: ["Out for delivery", "info"], Completed: [d ? "Delivered" : "Picked up", "ok"], Cancelled: ["Cancelled", "bad"] };
  if (s === "Dispatched" && o.delivery_eta && o.delivery_eta < todayISO()) return badge("Delayed", "bad");
  const [t, tone] = map[s] || [s, "neutral"];
  return badge(t, tone);
}
function poBadge(p) {
  if ((p.status === "Approved" || p.status === "Partial") && p.eta && p.eta < todayISO()) return badge("Delayed", "bad");
  const map = { Draft: ["Draft", "warn"], Approved: ["Ordered", "info"], Partial: ["Partially received", "warn"], Received: ["Received", "ok"] };
  const [t, tone] = map[p.status] || [p.status, "neutral"];
  return badge(t, tone);
}
function stockBadge(l) {
  if (l.active === 0) return badge("Inactive", "neutral");
  const a = l.available ?? l.on_hand - (l.reserved || 0);
  if (a <= 0) return badge("Out of stock", "bad");
  if (a <= Math.floor(l.threshold / 2)) return badge("Critical", "bad");
  if (a <= l.threshold) return badge("Low stock", "warn");
  return badge("In stock", "ok");
}
const demandBadge = (d) => badge(d, { High: "bad", Medium: "warn", Low: "ok", "Overstock risk": "info" }[d] || "neutral");

/* ---------- dialog ---------- */
function openDialog(title, body, foot, opts = {}) {
  dlg.className = opts.wide ? "wide" : "";
  dlgBody.innerHTML = `<form data-form="${esc(opts.form || "")}" ${opts.id !== undefined ? `data-id="${esc(opts.id)}"` : ""} novalidate>
    <div class="dlg-head"><div><h2 id="dlg-title">${esc(title)}</h2>${opts.sub ? `<p>${esc(opts.sub)}</p>` : ""}</div><button type="button" class="iconbtn" data-act="close" aria-label="Close">${icon("x")}</button></div>
    <div class="dlg-body"><div class="form">${body}<p class="error" data-error></p></div></div>
    <div class="dlg-foot">${foot ?? `<button type="button" class="btn secondary" data-act="close">Cancel</button><button class="btn primary" type="submit">${esc(opts.submit || "Save")}</button>`}</div></form>`;
  if (!dlg.open) dlg.showModal();
  const first = dlgBody.querySelector(".dlg-body input:not([type=hidden]):not([disabled]),.dlg-body select:not([disabled]),.dlg-body textarea");
  if (first) first.focus();
}
const closeDialog = () => dlg.open && dlg.close();
const formData = (f) => Object.fromEntries(new FormData(f).entries());

/* ---------- navigation (Figma Nav/Default, Nav/Active) ---------- */
const NAV = {
  manager: [
    ["Dashboard", "/dashboard", "dash"], ["Products", "/products", "box"], ["Inventory", "/inventory", "layers"], ["Suppliers", "/suppliers", "users"],
    ["Purchase Orders", "/purchase-orders", "clip"], ["Customer Orders", "/orders", "cart"], ["Delivery", "/delivery", "truck"],
    ["Demand Forecast", "/forecast", "trend"], ["Reports & Analytics", "/reports", "chart"], ["User Management", "/users", "ucog"],
    ["Store Settings", "/store", "store"], ["Activity Log", "/activity", "list"],
  ],
  staff: [
    ["Dashboard", "/dashboard", "dash"], ["Products", "/products", "box"], ["Inventory", "/inventory", "layers"], ["Purchase Orders", "/purchase-orders", "clip"],
    ["Customer Orders", "/orders", "cart"], ["Delivery", "/delivery", "truck"], ["Demand Forecast", "/forecast", "trend"],
  ],
  farmer: [
    ["Home", "/dashboard", "dash"], ["Shop Supplies", "/shop", "box"], ["My Cart", "/cart", "cart"], ["My Orders", "/orders", "clip"], ["Stores", "/stores", "store"],
  ],
  admin: [
    ["Dashboard", "/dashboard", "dash"], ["Stores", "/stores", "store"], ["User Management", "/users", "ucog"], ["Reports & Analytics", "/reports", "chart"], ["Activity Log", "/activity", "list"],
  ],
};
const bellDot = () => (user && user.unread ? `<span class="dot">${user.unread > 9 ? "9+" : user.unread}</span>` : "");

function shell(path, inner) {
  const items = NAV[user.role] || [];
  const top = "/" + (path.split("/")[1] || "");
  const units = cart.reduce((s, x) => s + x.qty, 0);
  const nav = items.map(([label, href, ic]) => {
    const count = href === "/cart" && units ? `<span class="count">${units}</span>` : "";
    return `<a href="#${href}" class="${top === href ? "active" : ""}"${top === href ? ' aria-current="page"' : ""}>${icon(ic)}<span>${esc(label)}</span>${count}</a>`;
  }).join("");
  const storeLine = user.store_name ? `<div class="storecard">${esc(ROLE[user.role])}<strong>${esc(user.store_name)}</strong></div>` : `<div class="storecard">Signed in as<strong>${esc(ROLE[user.role])}</strong></div>`;
  return `<div class="shell">
  <aside class="sidebar" id="sidebar">
    <a class="logo side" href="#/dashboard">${LOGO()}</a>
    <div class="navlabel">Modules</div>
    <nav class="nav" aria-label="Main">${nav}</nav>
    <div class="sidefoot">${storeLine}
      <div class="nav"><a href="#/profile" class="${top === "/profile" ? "active" : ""}">${icon("user")}<span>My Profile</span></a><a href="#/" data-act="signout">${icon("logout")}<span>Sign out</span></a></div>
    </div>
  </aside>
  <div class="scrim" data-act="menu"></div>
  <div class="content">
    <header class="topbar">
      <button class="iconbtn menubtn" type="button" data-act="menu" aria-label="Open menu">${icon("menu")}</button>
      <label class="search">${icon("search")}<input id="search" type="search" placeholder="${user.role === "farmer" ? "Search this page…" : "Search products, orders, suppliers…"}" aria-label="Search this page"></label>
      <div class="topright">
        <a class="iconbtn" id="bell" href="#/notifications" aria-label="Notifications">${icon("bell")}${bellDot()}</a>
        ${user.role === "farmer" ? `<a class="iconbtn" href="#/cart" aria-label="Cart">${icon("cart")}${units ? `<span class="dot">${units}</span>` : ""}</a>` : `<a class="iconbtn" href="#/profile" aria-label="Settings">${icon("gear")}</a>`}
        <span class="sep"></span>
        <a class="userchip" href="#/profile"><span class="avatar">${esc(initials(user.name))}</span><span class="who"><strong>${esc(user.name)}</strong><small>${esc(ROLE[user.role])}</small></span></a>
      </div>
    </header>
    <main class="main" id="main" tabindex="-1">${inner}</main>
  </div></div>`;
}

/* ---------- router ---------- */
const ROUTES = {};
async function render() {
  const seq = ++renderSeq;
  const hash = location.hash.replace(/^#/, "") || "/";
  const path = hash.split("?")[0];
  const query = new URLSearchParams(hash.split("?")[1] || "");
  const parts = path.split("/").filter(Boolean);
  closeDialog();
  if (path === "/" || path === "/home") return renderLanding();
  if (path === "/login") return renderLogin();
  if (!token) return go("/login");
  try {
    if (!user || ["dashboard", "notifications"].includes(parts[0])) user = await api("/me");
    else api("/me").then((u) => { user = u; const b = document.querySelector("#bell"); if (b) b.innerHTML = icon("bell") + bellDot(); }).catch(() => {});
  } catch { return; }
  const route = ROUTES[parts[0]];
  if (!route) return go("/dashboard");
  if (!$app.querySelector(".shell")) $app.innerHTML = shell(path, `<div class="empty">Loading…</div>`);
  let html;
  try {
    html = await route(parts.slice(1), query);
  } catch (err) {
    html = head("Something went wrong", "") + `<section class="card pad"><p class="error">${esc(err.message)}</p><p style="margin-top:12px">${link("Back to dashboard", "/dashboard")}</p></section>`;
  }
  if (seq !== renderSeq || html === undefined) return;
  const scroll = window.scrollY, samePage = view.lastPath === path;
  $app.innerHTML = shell(path, html);
  view.lastPath = path;
  if (samePage) window.scrollTo(0, scroll); else window.scrollTo(0, 0);
  document.title = (document.querySelector(".pagehead h1")?.textContent || "AgriGrow") + " · AgriGrow SCM";
}
window.addEventListener("hashchange", render);

/* ---------- landing (Figma "Landing Page") ---------- */
const MODULES = [
  ["User and Access", "Manage staff accounts, roles and access permissions", "ucog"], ["Product", "Record names, categories, prices and descriptions", "box"],
  ["Inventory", "Monitor stock quantities and stock movements", "layers"], ["Supplier", "Store supplier contacts, offerings and delivery records", "users"],
  ["Procurement", "Create purchase orders and monitor purchasing status", "clip"], ["Order", "Record customer orders and update order status", "cart"],
  ["Demand Forecasting", "Analyze sales history and seasonal product demand", "trend"], ["Delivery", "Record dispatch details and delivery progress", "truck"],
  ["Supply Chain Monitoring", "Display stock alerts, pending orders and delayed purchases", "monitor"], ["Reports and Analytics", "Generate inventory, sales, procurement and supplier reports", "chart"],
];
const STEPS = [
  ["Input", "Staff register products, update stock and enter customer and purchase orders"],
  ["Processing", "The system updates inventory, checks reorder levels and analyzes sales history"],
  ["Decision", "Staff are alerted when a product reaches its reorder level"],
  ["Output", "Stock reports, procurement recommendations and order updates"],
  ["Action", "Authorized staff purchase products, update records and coordinate deliveries"],
];
const BENEFITS = [
  ["Improved inventory accuracy", "Stock records are updated and monitored in one centralized system.", "layers"],
  ["Fewer stock shortages", "Automatic alerts help staff identify products that need replenishment.", "alert"],
  ["Better procurement planning", "Supplier and purchase order records help staff coordinate purchases.", "clip"],
  ["Reduced overstocking", "Sales and demand information supports more appropriate purchasing decisions.", "trend"],
  ["Improved customer service", "Order and delivery tracking gives clearer information about purchases.", "users"],
  ["Better management decisions", "Reports and dashboards help managers evaluate supply chain performance.", "chart"],
];
function renderLanding() {
  const signedIn = !!token;
  const main = signedIn ? link("Open dashboard", "/dashboard", "light") : link("Sign in to System", "/login", "light");
  $app.innerHTML = `<div class="landing">
  <header class="lnav"><a class="logo" href="#/">${LOGO("nav")}</a>
    <nav><button type="button" data-act="scroll" data-arg="modules">Modules</button><button type="button" data-act="scroll" data-arg="how">How it works</button><button type="button" data-act="scroll" data-arg="benefits">Benefits</button></nav>
    <div class="actions">${signedIn ? link("Open dashboard", "/dashboard", "primary") : link("Sign In", "/login") + link("Get Started", "/login", "primary")}</div></header>
  <section class="hero"><span class="chip">Inventory · Procurement · Orders · Delivery</span>
    <h1>Supply Chain Management System</h1>
    <p>One centralized platform for inventory monitoring, supplier management, procurement, demand analysis and order tracking, built for farmers and agricultural stores.</p>
    <div class="actions">${main}<button type="button" class="btn outline-light" data-act="scroll" data-arg="modules">Explore Modules</button></div></section>
  <section class="lsection alt" id="modules"><div class="eyebrow">MODULES</div><h2>Ten modules, one connected supply chain</h2><p class="lead">Everything AgriGrow Solutions needs to keep products available and deliveries on time.</p>
    <div class="modgrid">${MODULES.map(([t, d, i]) => `<div class="modcard"><span class="ic">${icon(i)}</span><h3>${esc(t)}</h3><p>${esc(d)}</p></div>`).join("")}</div></section>
  <section class="lsection" id="how"><div class="eyebrow">HOW IT WORKS</div><h2>From stock update to delivery, in five steps</h2><p class="lead">&nbsp;</p>
    <div class="steps">${STEPS.map(([t, d], i) => `<div><span class="n">${i + 1}</span><h3>${esc(t)}</h3><p>${esc(d)}</p></div>`).join("")}</div></section>
  <section class="lsection alt" id="benefits"><div class="eyebrow">BENEFITS</div><h2>Built to keep farmers supplied and managers informed</h2><p class="lead">&nbsp;</p>
    <div class="benefits">${BENEFITS.map(([t, d, i]) => `<div class="benefit"><span class="ic">${icon(i)}</span><div><h3>${esc(t)}</h3><p>${esc(d)}</p></div></div>`).join("")}</div></section>
  <section class="cta"><h2>Ready to see your whole supply chain?</h2><p>Sign in with your staff credentials to open your role-based dashboard.</p>${main}</section>
  <footer class="lfoot"><div><strong>AgriGrow SCM</strong>Supply Chain Management System for AgriGrow Solutions</div><div class="r">Carlos Hilado Memorial State University · College of Computer Studies<br>Bedonia · Javier · Jimena · Sapugay</div></footer>
  </div>`;
  document.title = "AgriGrow SCM · Supply Chain Management System";
  window.scrollTo(0, 0);
}

/* ---------- login (Figma "Login": Brand Panel + Form Panel) ---------- */
async function renderLogin() {
  if (token) return go("/dashboard");
  try { config = await api("/config"); } catch { /* show the form anyway */ }
  $app.innerHTML = `<div class="login">
  <section class="brandpanel"><a class="back" href="#/">← Back to home</a><span class="logotile">${LOGO()}</span><div class="eyebrow">AgriGrow Solutions</div><h1>Supply Chain Management System</h1><p>Inventory monitoring, procurement, order tracking and delivery in one centralized platform for farmers and agricultural stores.</p></section>
  <section class="formpanel"><form class="loginbox" data-form="login" novalidate>
    ${LOGO("form")}<h2>Sign in</h2><p class="sub">Enter your credentials to continue.</p>
    ${fld("Email", "email", "", "email", 'placeholder="Enter your email" autocomplete="username" required')}
    ${fld("Password", "password", "", "password", 'placeholder="Enter your password" autocomplete="current-password" required')}
    <p class="error" data-error></p>
    <button class="btn primary block" type="submit">Sign in</button>
    ${config.setup === "password" ? `<div class="setupnote"><strong>Accounts are waiting for their starting password.</strong> In Supabase, open Table Editor, choose the <code>agrigrow</code> schema and the <code>settings</code> table, and type the password in the <code>value</code> of the <code>starting_password</code> row. Then reload this page.</div>` : config.setup === "connect" ? `<div class="setupnote"><strong>Sign-in opens once this site is connected to the AgriGrow database.</strong></div>` : ""}
    <p class="fineprint">Authorized AgriGrow Solutions staff and registered farmers only.</p>
  </form></section></div>`;
  document.title = "Sign in · AgriGrow SCM";
  document.querySelector("input[name=email]").focus();
}
async function startSession(t) {
  token = t; sessionStorage.setItem("agri_token", t);
  user = await api("/me");
  go("/dashboard");
}

/* ---------- Charts (Figma "Monthly Sales vs Procurement"), in the logo colours ---------- */
// Round axis steps (1, 2, 2.5, 5 x 10^n) so the gridlines read as clean values.
const niceStep = (raw) => {
  if (raw <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
};
const axisLabel = (v, money) => {
  if (!money) return num(v);
  const x = v / 100;
  if (x >= 1e6) return "₱" + +(x / 1e6).toFixed(1) + "M";
  if (x >= 1e3) return "₱" + +(x / 1e3).toFixed(x >= 1e4 ? 0 : 1) + "K";
  return "₱" + num(Math.round(x));
};
const swatch = (cls, label) => `<span><i class="${cls}"></i>${esc(label)}</span>`;

// Vertical bars with a labelled value axis. series: [{ key, name, cls }]; a point with
// highlight: true is drawn in amber (used for today's partial day).
function barChart(points, opts = {}) {
  const series = opts.series || [{ key: "a", name: "", cls: "s-leaf" }];
  const vals = points.flatMap((p) => series.map((sr) => Number(p[sr.key] || 0)));
  if (!vals.some((v) => v > 0)) return `<div class="chart-empty">${icon("chart")}<span>${esc(opts.empty || "Nothing recorded in this period yet.")}</span></div>`;
  const W = 760, H = opts.height || 260, padL = 60, padR = 12, padT = 24, padB = 32;
  // Counts (orders, units) keep whole-number steps; peso amounts can use 2.5 steps.
  const raw = niceStep(Math.max(...vals) / 4), step = opts.money ? raw : Math.max(1, Math.ceil(raw));
  const top = Math.ceil(Math.max(...vals) / step) * step;
  const plotH = H - padT - padB, plotW = W - padL - padR;
  const y = (v) => padT + plotH - (v / top) * plotH;
  const money = (v) => (opts.money ? peso(v) : num(v));
  let out = "";
  for (let v = 0; v <= top + step / 2; v += step) {
    out += `<line class="${v ? "grid" : "axis"}" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/>` +
      `<text class="ytick" x="${padL - 10}" y="${y(v) + 4}" text-anchor="end">${esc(axisLabel(v, opts.money))}</text>`;
  }
  const slot = plotW / points.length, n = series.length, gap = 4;
  const bw = Math.min(n > 1 ? 26 : 34, (slot * 0.72 - gap * (n - 1)) / n);
  const showValues = n === 1 && points.length <= 8;
  points.forEach((p, i) => {
    const cx = padL + slot * i + slot / 2;
    series.forEach((sr, j) => {
      const v = Number(p[sr.key] || 0), x = cx - (bw * n + gap * (n - 1)) / 2 + j * (bw + gap);
      const h = v ? Math.max(y(0) - y(v), 2) : 0;
      const cls = p.highlight && n === 1 ? "s-amber" : sr.cls;
      out += `<rect class="${cls}" x="${x.toFixed(1)}" y="${(y(0) - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="4"><title>${esc(p.sub || p.label)}${sr.name ? " · " + esc(sr.name) : ""}: ${esc(money(v))}</title></rect>`;
      if (showValues && v) out += `<text class="vlabel" x="${(x + bw / 2).toFixed(1)}" y="${(y(0) - h - 6).toFixed(1)}" text-anchor="middle">${esc(opts.money ? pesoShort(v) : num(v))}</text>`;
    });
    out += `<text class="xtick${p.highlight ? " now" : ""}" x="${cx.toFixed(1)}" y="${H - 10}" text-anchor="middle">${esc(p.label)}</text>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.label || "Bar chart")}">${out}</svg>`;
}

// Horizontal bars: one row per item with its value at the end. Each item can carry a
// second, thinner bar (value2) to compare against, such as stock against forecast.
function hbars(items, opts = {}) {
  if (!items.some((i) => (i.value || 0) > 0 || (i.value2 || 0) > 0)) return empty(opts.empty || "Nothing to show for this period.", "chart");
  const max = Math.max(1, ...items.map((i) => Math.max(i.value || 0, i.value2 || 0)));
  const fmt = opts.format || ((v) => (opts.money ? peso(v) : num(v)));
  const pct = (v) => (((v || 0) / max) * 100).toFixed(1) + "%";
  return `<div class="hbars">${items.map((i) => `<div class="hbar">
    <div class="hl"><span class="t">${esc(i.label)}</span>${i.sub ? `<small>${esc(i.sub)}</small>` : ""}</div>
    <div class="htrack"><span class="hfill ${i.cls || opts.cls || "s-leaf"}" style="width:${pct(i.value)}"></span>${i.value2 !== undefined ? `<span class="hfill thin ${opts.cls2 || "s-navy"}" style="width:${pct(i.value2)}"></span>` : ""}</div>
    <div class="hv">${esc(fmt(i.value || 0))}${i.value2 !== undefined ? `<small>${esc(opts.label2 || "")} ${esc(fmt(i.value2 || 0))}</small>` : ""}</div></div>`).join("")}</div>`;
}

/* =====================================================================
   DASHBOARD (Figma "Dashboard")
   ===================================================================== */
ROUTES.dashboard = async () => {
  const d = await api("/dashboard");
  if (d.role === "farmer") return farmerHome(d);
  if (d.role === "admin") return adminHome(d);
  const mgr = user.role === "manager";
  const pending = (d.new_orders || 0) + (d.to_prepare || 0) + (d.ready || 0) + (d.in_transit || 0);
  const delayedPo = d.open_pos.filter((p) => p.status !== "Draft" && p.eta < todayISO()).length;
  const pendingOrders = d.recent.filter((o) => !["Completed", "Cancelled"].includes(o.status));
  const chartLabel = (t) => asDate(t.date).toLocaleDateString("en-PH", { day: "numeric", ...TZ });
  const daily = (key) => d.trend.map((t, i) => ({ label: chartLabel(t), sub: i === d.trend.length - 1 ? `Today (so far), ${day(t.date)}` : day(t.date), a: t[key], highlight: i === d.trend.length - 1 }));
  return head("Supply Chain Dashboard", "Overview of inventory, orders and procurement",
      mgr ? link("Reports", "/reports", "secondary", "chart") + btn("New purchase order", "po-new", { cls: "primary", icon: "plus" }) : link("Receive deliveries", "/purchase-orders", "primary", "clip")) +
    stats(
      stat("Total Products", num(d.listings), "Active in catalog", "box"),
      stat("Low-Stock Items", num(d.low_stock.length), d.low_stock.length ? "Needs replenishment" : "All products stocked", "alert", d.low_stock.length ? "warn" : ""),
      stat("Pending Orders", num(pending), `${d.new_orders || 0} new · ${d.in_transit || 0} out for delivery`, "cart", "info"),
      stat("Open Purchase Orders", num(d.open_pos.length), delayedPo ? `${delayedPo} delayed` : "Awaiting delivery", "clip", delayedPo ? "bad" : "")
    ) +
    `<div class="grid2">` +
    card("Low-Stock Alerts", table(["Product", "Stock", "Reorder level", "Status"], d.low_stock.map((l) => ({ go: "/inventory", cells: [esc(l.name), `${num(l.available)} ${esc(l.unit)}`, `${num(l.threshold)} ${esc(l.unit)}`, stockBadge(l)] })), { empty: "No products below their reorder level." }), link("View inventory", "/inventory", "ghost")) +
    card("Pending Customer Orders", table(["Order #", "Customer", "Total", "Status"], pendingOrders.map((o) => ({ go: "/orders/" + o.id, cells: [ordNo(o.id), esc(o.farmer_name), peso(o.total), orderBadge(o)] })), { empty: "No pending orders." }), link("All orders", "/orders", "ghost")) +
    `</div><div class="grid-wide">` +
    (mgr
      ? card("Sales, last 14 days", `<div class="chart">${barChart(daily("sales"), { money: true, label: "Daily sales in pesos, last 14 days", empty: "No completed sales in the last 14 days." })}</div>`, `<span class="legend">${swatch("s-leaf", "Completed sales")}${swatch("s-amber", "Today so far")}<strong>${peso(d.sales_14d)} total</strong></span>`)
      : card("Completed orders, last 14 days", `<div class="chart">${barChart(daily("orders"), { label: "Completed orders per day, last 14 days", empty: "No completed orders in the last 14 days." })}</div>`, `<span class="legend">${swatch("s-leaf", "Orders")}${swatch("s-amber", "Today so far")}</span>`)) +
    card("Open Purchase Orders", d.open_pos.length ? `<div class="list">${d.open_pos.map((p) => `<a class="item" href="#/purchase-orders/${p.id}"><div><div class="t">${poNo(p.id)} · ${esc(p.supplier)}</div><small>Expected ${dayYear(p.eta)} · ${num(p.received)}/${num(p.qty)} received</small></div>${poBadge(p)}</a>`).join("")}</div>` : empty("No open purchase orders.", "clip"), link("View all", "/purchase-orders", "ghost")) +
    `</div>` +
    (d.top.length ? card("Top-selling products", table(["Product", "Units sold ", ...(mgr ? ["Sales "] : [])], d.top.map((t) => [esc(t.name), num(t.units), ...(mgr ? [peso(t.sales)] : [])]))) : "");
};

function farmerHome(d) {
  return head(`Welcome back, ${user.name.split(" ")[0]}`, "Track your orders and shop supplies from partner stores", link("Shop supplies", "/shop", "primary", "box")) +
    stats(
      stat("Active Orders", num(d.active), "Being processed by stores", "cart", "info"),
      stat("Out for Delivery", num(d.in_transit), "On the way to you", "truck"),
      stat("Completed Orders", num(d.completed), "Received", "check"),
      stat("Total Spent", pesoShort(d.spent), `${d.stores} partner stores`, "store")
    ) +
    `<div class="grid-wide">` +
    card("Recent Orders", table(["Order #", "Store", "Date", "Total", "Status"], d.recent.map((o) => ({ go: "/orders/" + o.id, cells: [ordNo(o.id), esc(o.store_name), day(o.created), peso(o.total), orderBadge(o)] })), { empty: "You have no orders yet. Browse supplies to place your first order.", emptyIcon: "cart" }), link("All orders", "/orders", "ghost")) +
    card("New in stores", d.featured.length ? `<div class="list">${d.featured.map((l) => `<a class="item" href="#/product/${l.id}"><div><div class="t">${esc(l.name)}</div><small>${esc(l.store_name)} · ${esc(l.category)}</small></div><strong>${peso(l.price)}</strong></a>`).join("")}</div>` : empty("No products available right now."), link("Shop", "/shop", "ghost")) +
    `</div>`;
}

function adminHome(d) {
  const users = d.users.reduce((s, r) => s + r.n, 0);
  const orders = d.orders.reduce((s, r) => s + r.n, 0);
  const sales = d.stores.reduce((s, r) => s + Number(r.sales || 0), 0);
  return head("Platform Dashboard", "All stores, users and activity across AgriGrow", link("Stores", "/stores", "secondary", "store") + link("User Management", "/users", "primary", "ucog")) +
    stats(
      stat("Stores", num(d.stores.length), `${d.stores.filter((s) => s.active).length} active`, "store"),
      stat("Active Users", num(users), d.users.map((r) => `${r.n} ${r.role}`).join(" · "), "users"),
      stat("Orders", num(orders), `${(d.orders.find((r) => r.status === "Submitted") || {}).n || 0} awaiting confirmation`, "cart", "info"),
      stat("Completed Sales", pesoShort(sales), "All stores", "chart")
    ) +
    `<div class="grid-wide">` +
    card("Stores", table(["Store", "Location", "Products ", "Orders ", "Sales ", "Status"], d.stores.map((s) => ({ go: "/stores", cells: [`<span class="strong">${esc(s.name)}</span>`, esc(s.location), num(s.products), num(s.orders), peso(s.sales), s.active ? badge("Active", "ok") : badge("Disabled", "bad")] })))) +
    card("Recent activity", d.recent_audit.length ? `<div class="list">${d.recent_audit.map((a) => `<div class="item"><div><div class="t">${esc(a.entity)} ${esc(a.action)}</div><small>${esc(a.actor)} · ${stamp(a.created)}</small></div></div>`).join("")}</div>` : empty("No activity yet.", "list"), link("Activity log", "/activity", "ghost")) +
    `</div>` + card("Sales across stores, last 14 days", `<div class="chart">${barChart(d.trend.map((t, i) => ({ label: asDate(t.date).toLocaleDateString("en-PH", { day: "numeric", ...TZ }), sub: i === d.trend.length - 1 ? `Today (so far), ${day(t.date)}` : day(t.date), a: t.sales, highlight: i === d.trend.length - 1 })), { money: true, label: "Daily sales across all stores in pesos, last 14 days", empty: "No completed sales in the last 14 days." })}</div>`, `<span class="legend">${swatch("s-leaf", "Completed sales")}${swatch("s-amber", "Today so far")}<strong>${peso(d.trend.reduce((a, t) => a + t.sales, 0))} total</strong></span>`) +
    `<div class="grid2">` + card("Sales by store", hbars(d.stores.map((st) => ({ label: st.name, sub: `${num(st.orders)} orders`, value: Number(st.sales || 0), cls: st.active ? "s-leaf" : "s-muted" })), { money: true, empty: "No completed sales yet." }), "", "All completed sales") +
    card("Users by role", hbars(d.users.map((r) => ({ label: { manager: "Store managers", staff: "Store staff", farmer: "Farmers", admin: "Platform admins" }[r.role] || r.role, value: r.n, cls: "s-navy" }))), "", "Active users, including counter customers") + `</div>`;
}

/* =====================================================================
   PRODUCTS (Figma "Products")
   ===================================================================== */
ROUTES.products = async () => {
  const mgr = user.role === "manager";
  const [items, suppliers] = await Promise.all([api("/inventory"), mgr ? api("/suppliers") : Promise.resolve([])]);
  view.products = items; view.suppliers = suppliers;
  const f = view.prodFilter || "";
  const cats = [...new Set(items.map((x) => x.category))].sort();
  const shown = items.filter((x) => !f || x.category === f);
  const supName = Object.fromEntries(suppliers.map((s) => [s.id, s.name]));
  return head("Product Management", "Record product names, categories, prices and descriptions",
      btn("Export CSV", "export-products", { icon: "down" }) + (mgr ? btn("Add product", "product-new", { cls: "primary", icon: "plus" }) : "")) +
    stats(
      stat("Total Products", num(items.length), `${cats.length} categories`, "box"),
      stat("Active in Catalog", num(items.filter((x) => x.active).length), `${items.filter((x) => !x.active).length} hidden from farmers`, "check"),
      stat("Categories", num(cats.length), cats.slice(0, 4).join(", ") || "None yet", "layers", "info"),
      stat("Suppliers Linked", num(items.filter((x) => x.supplier_id).length), "Preferred supplier per product", "users")
    ) +
    card("Product Catalog", `<div class="toolbar"><div class="tabs">${["", ...cats].map((c) => `<button type="button" class="tab ${c === f ? "active" : ""}" data-act="prod-filter" data-arg="${esc(c)}">${esc(c || "All")}<span class="n">${c ? items.filter((x) => x.category === c).length : items.length}</span></button>`).join("")}</div></div>` +
      table(["SKU", "Product", "Category", "Unit price ", ...(mgr ? ["Supplier"] : []), "Reorder level ", "Status"],
        shown.map((l) => ({ act: mgr ? "product-edit" : "", id: l.id, cells: [esc(l.sku), `<span class="strong">${esc(l.name)}</span><small>${esc(l.unit)}</small>`, esc(l.category), peso(l.price), ...(mgr ? [esc(supName[l.supplier_id] || "—")] : []), `${num(l.threshold)} ${esc(l.unit)}`, l.active ? (l.available <= l.threshold ? stockBadge(l) : badge("Active", "ok")) : badge("Inactive", "neutral")] })),
        { empty: "No products yet. Add your first product." }),
      "", mgr ? "Click a product to edit it" : "");
};
function productDialog(l) {
  const sups = view.suppliers || [];
  const cats = [...new Set((view.products || []).map((x) => x.category))];
  const isNew = !l;
  l = l || { name: "", sku: "", category: "", unit: "", price: 0, threshold: 10, description: "", supplier_id: "", active: 1 };
  openDialog(isNew ? "Add product" : "Edit product",
    `<div class="row2">${fld("Product name", "name", l.name, "text", "required")}${fld("SKU", "sku", l.sku, "text", "required")}</div>
     <div class="row3"><label class="field">Category<input name="category" list="catlist" value="${esc(l.category)}" required><datalist id="catlist">${cats.map((c) => `<option value="${esc(c)}">`).join("")}</datalist></label>${fld("Unit", "unit", l.unit, "text", 'placeholder="e.g. 50 kg bag" required')}${fld("Unit price (₱)", "price", (l.price / 100).toFixed(2), "number", 'min="0" step="0.01" required')}</div>
     <div class="row2">${fld("Reorder level", "threshold", l.threshold, "number", 'min="0" step="1" required')}${sel("Preferred supplier", "supplier_id", [["", "— None —"], ...sups.map((s) => [s.id, s.name])], l.supplier_id || "")}</div>
     ${isNew ? fld("Opening stock", "opening_stock", 0, "number", 'min="0" step="1"') : ""}
     ${area("Description", "description", l.description)}
     ${isNew ? "" : `<label class="check"><input type="checkbox" name="active" ${l.active ? "checked" : ""}> Active (visible to farmers)</label>`}`,
    null, { form: "product", id: isNew ? "" : l.id, wide: true });
}

/* =====================================================================
   INVENTORY (Figma "Inventory Management")
   ===================================================================== */
ROUTES.inventory = async () => {
  const [items, mv] = await Promise.all([api("/inventory"), api("/movements?limit=12")]);
  view.products = items;
  const active = items.filter((x) => x.active);
  const isLow = (x) => x.available > 0 && x.available <= x.threshold;
  const low = active.filter(isLow), out = active.filter((x) => x.available <= 0);
  const f = view.invFilter || "all";
  const shown = active.filter((x) => f === "all" || (f === "low" && isLow(x)) || (f === "out" && x.available <= 0));
  const mgr = user.role === "manager";
  return head("Inventory Management", "Monitor stock quantities and stock movements",
      mgr ? btn("Stock adjustment", "adjust", { icon: "move" }) + btn("Record stock movement", "adjust", { cls: "primary", icon: "plus" }) : link("Receive purchase orders", "/purchase-orders", "primary", "clip")) +
    stats(
      stat("Total Items", num(active.reduce((s, x) => s + x.on_hand, 0)), `Across ${active.length} products`, "layers"),
      stat("Low-Stock Items", num(low.length), "Needs replenishment", "alert", low.length ? "warn" : ""),
      stat("Out of Stock", num(out.length), out.length ? "Restock immediately" : "None", "x", out.length ? "bad" : ""),
      stat("Movements Today", num(mv.today), "Stock in / stock out", "move", "info")
    ) +
    `<div class="grid-main">` +
    card("Stock Levels", `<div class="toolbar"><div class="tabs">${[["all", "All", active.length], ["low", "Low stock", low.length], ["out", "Out of stock", out.length]].map(([k, t, n]) => `<button type="button" class="tab ${f === k ? "active" : ""}" data-act="inv-filter" data-arg="${k}">${t}<span class="n">${n}</span></button>`).join("")}</div></div>` +
      table(["Product", "On hand ", "Reserved ", "Available ", "Reorder level ", "Status", ""], shown.map((l) => [
        `<span class="strong">${esc(l.name)}</span><small>${esc(l.sku)} · ${esc(l.unit)}</small>`, num(l.on_hand), num(l.reserved), `<span class="strong">${num(l.available)}</span>`, num(l.threshold), stockBadge(l),
        `<div class="rowactions">${btn("History", "ledger", { cls: "ghost sm", id: l.id })}${mgr ? btn("Adjust", "adjust", { cls: "secondary sm", id: l.id }) : ""}</div>`]), { empty: "No products match this filter." })) +
    card("Recent Movements", mv.items.length ? `<div class="list">${mv.items.map((m) => `<div class="item"><div><div class="t">${esc(m.product)}</div><small>${esc(m.kind)} · ${esc(m.source)} · ${stamp(m.created)}</small></div>${m.delta > 0 ? badge("+" + num(m.delta), "ok") : badge(num(m.delta), "warn")}</div>`).join("")}</div>` : empty("No stock movements yet.", "move")) +
    `</div>`;
};

/* =====================================================================
   SUPPLIERS (Figma "Suppliers")
   ===================================================================== */
ROUTES.suppliers = async (parts) => {
  if (user.role !== "manager") return go("/dashboard");
  if (parts[0]) return supplierDetail(parts[0]);
  const list = await api("/suppliers");
  view.suppliers = list;
  const active = list.filter((s) => s.active);
  const avgLead = active.length ? Math.round(active.reduce((s, x) => s + x.lead_days, 0) / active.length) : 0;
  return head("Supplier Management", "Store supplier contacts, product offerings and delivery records", btn("Add supplier", "supplier-new", { cls: "primary", icon: "plus" })) +
    stats(
      stat("Active Suppliers", num(active.length), "Registered suppliers", "users"),
      stat("Open Purchase Orders", num(list.reduce((s, x) => s + x.open_pos, 0)), "Awaiting delivery", "clip", "info"),
      stat("Products Supplied", num(list.reduce((s, x) => s + x.products, 0)), "Linked as preferred supplier", "box"),
      stat("Average Lead Time", avgLead + " days", "From order to delivery", "clock")
    ) +
    card("Supplier Directory", table(["Supplier", "Contact person", "Phone", "Email", "Lead time ", "Products ", "Open POs ", "Status"],
      list.map((s) => ({ go: "/suppliers/" + s.id, cells: [`<span class="strong">${esc(s.name)}</span><small>${esc(s.address || "")}</small>`, esc(s.contact || "—"), esc(s.phone || "—"), esc(s.email || "—"), `${num(s.lead_days)} days`, num(s.products), num(s.open_pos), s.active ? badge("Active", "ok") : badge("Inactive", "neutral")] })),
      { empty: "No suppliers yet.", emptyIcon: "users" }), "", "Click a supplier to see products, purchase orders and performance");
};
async function supplierDetail(id) {
  const s = await api("/suppliers/" + id);
  view.supplier = s;
  return head(s.name, `${s.contact || "No contact person"} · lead time ${s.lead_days} days`,
      btn("Edit supplier", "supplier-edit", { icon: "gear" }) + btn("New purchase order", "po-new", { cls: "primary", icon: "plus", arg: s.id }),
      `<a class="crumb" href="#/suppliers">← Suppliers</a>`) +
    stats(
      stat("Purchase Orders", num(s.stats.orders), `${s.stats.received} fully received`, "clip"),
      stat("Total Spend", pesoShort(s.stats.spend), "Approved and received POs", "chart"),
      stat("Products Supplied", num(s.products.length), "Preferred supplier", "box", "info"),
      stat("Rejected Units", num(s.stats.rejected), s.stats.rejected ? "Quality issues recorded" : "No rejections", "alert", s.stats.rejected ? "warn" : "")
    ) +
    `<div class="grid-main"><div class="stack">` +
    card("Purchase Order History", table(["PO #", "Items", "Expected", "Total ", "Status"], s.purchase_orders.map((p) => ({ go: "/purchase-orders/" + p.id, cells: [poNo(p.id), esc(p.product), dayYear(p.eta), peso(p.total_cost), poBadge(p)] })), { empty: "No purchase orders with this supplier yet.", emptyIcon: "clip" })) +
    card("Products Supplied", table(["Product", "SKU", "Available ", "Status"], s.products.map((l) => [esc(l.name), esc(l.sku), `${num(l.available)} ${esc(l.unit)}`, stockBadge(l)]), { empty: "No products link to this supplier yet. Set it as the preferred supplier on a product." })) +
    `</div>` +
    card("Contact details", `<div class="cardbody"><dl class="kv"><dt>Contact person</dt><dd>${esc(s.contact || "—")}</dd><dt>Phone</dt><dd>${esc(s.phone || "—")}</dd><dt>Email</dt><dd>${esc(s.email || "—")}</dd><dt>Address</dt><dd>${esc(s.address || "—")}</dd><dt>Lead time</dt><dd>${num(s.lead_days)} days</dd><dt>Status</dt><dd>${s.active ? badge("Active", "ok") : badge("Inactive", "neutral")}</dd></dl></div>`) +
    `</div>`;
}
function supplierDialog(s) {
  const isNew = !s;
  s = s || { name: "", contact: "", phone: "", email: "", address: "", lead_days: 5, active: 1 };
  openDialog(isNew ? "Add supplier" : "Edit supplier",
    `${fld("Supplier name", "name", s.name, "text", "required")}
     <div class="row2">${fld("Contact person", "contact", s.contact || "")}${fld("Phone", "phone", s.phone)}</div>
     <div class="row2">${fld("Email", "email", s.email, "email")}${fld("Lead time (days)", "lead_days", s.lead_days, "number", 'min="0" step="1" required')}</div>
     ${fld("Address", "address", s.address)}
     ${isNew ? "" : `<label class="check"><input type="checkbox" name="active" ${s.active ? "checked" : ""}> Active supplier</label>`}`,
    null, { form: "supplier", id: isNew ? "" : s.id });
}

/* =====================================================================
   PURCHASE ORDERS (Figma "Purchase Orders")
   ===================================================================== */
ROUTES["purchase-orders"] = async (parts) => {
  if (parts[0]) return poDetail(parts[0]);
  const list = await api("/purchase-orders");
  const mgr = user.role === "manager";
  const isOpen = (p) => ["Approved", "Partial"].includes(p.status);
  const open = list.filter(isOpen);
  const delayed = open.filter((p) => p.eta < todayISO());
  const month = todayISO().slice(0, 7);
  const f = view.poFilter || "all";
  const shown = list.filter((p) => f === "all" || (f === "open" && isOpen(p)) || p.status === f);
  return head("Purchase Orders", "Create purchase orders and monitor purchasing status", mgr ? btn("Create purchase order", "po-new", { cls: "primary", icon: "plus" }) : "") +
    stats(
      stat("Open Purchase Orders", num(open.length), delayed.length ? `${delayed.length} delayed` : "Awaiting delivery", "clip", delayed.length ? "bad" : ""),
      stat("Pending Approval", num(list.filter((p) => p.status === "Draft").length), "Drafts to review", "list", "warn"),
      stat("Received This Month", num(list.filter((p) => p.status === "Received" && (p.eta || "").slice(0, 7) === month).length), "All items verified", "check"),
      mgr ? stat("Open Order Value", pesoShort(open.reduce((s, p) => s + p.total_cost, 0)), "Still to be delivered", "chart", "info") : stat("Lines to Receive", num(open.reduce((s, p) => s + p.lines.filter((l) => l.outstanding > 0).length, 0)), "Across open orders", "box", "info")
    ) +
    card("Purchase Orders", `<div class="toolbar"><div class="tabs">${[["all", "All"], ["Draft", "Drafts"], ["open", "Open"], ["Received", "Received"]].map(([k, t]) => `<button type="button" class="tab ${f === k ? "active" : ""}" data-act="po-filter" data-arg="${k}">${t}</button>`).join("")}</div></div>` +
      table(["PO #", "Supplier", "Items", "Ordered", "Expected", ...(mgr ? ["Total "] : []), "Received ", "Status"],
        shown.map((p) => ({ go: "/purchase-orders/" + p.id, cells: [`<span class="strong">${poNo(p.id)}</span>`, esc(p.supplier), esc(p.product), day(p.created), dayYear(p.eta), ...(mgr ? [peso(p.total_cost)] : []), `${num(p.received)}/${num(p.qty)}`, poBadge(p)] })),
        { empty: "No purchase orders here.", emptyIcon: "clip" }));
};
async function poDetail(id) {
  const p = await api("/purchase-orders/" + id);
  view.po = p;
  const mgr = user.role === "manager";
  const canReceive = ["Approved", "Partial"].includes(p.status);
  const late = canReceive && p.eta < todayISO();
  const actions = (mgr && p.status === "Draft" ? btn("Delete draft", "po-delete", { cls: "danger", id: p.id }) + btn("Approve & send", "po-approve", { cls: "primary", id: p.id, icon: "check" }) : "") +
    (canReceive ? btn("Receive delivery", "po-receive", { cls: "primary", id: p.id, icon: "truck" }) : "");
  return head(`${poNo(p.id)} · ${p.supplier}`, `Created ${dayYear(p.created)} · expected ${dayYear(p.eta)}`, actions, `<a class="crumb" href="#/purchase-orders">← Purchase orders</a>`) +
    stats(
      stat("Status", { Approved: "Ordered", Partial: "Partially received" }[p.status] || p.status, late ? "Past expected date" : p.status === "Draft" ? "Needs approval" : p.status === "Received" ? "Complete" : "Supplier notified", "clip", late ? "bad" : ""),
      stat("Units Received", `${num(p.received)}/${num(p.qty)}`, `${num(p.outstanding)} outstanding`, "box"),
      stat("Rejected Units", num(p.rejected_total), p.rejected_total ? "Recorded on receipt" : "None", "alert", p.rejected_total ? "warn" : ""),
      mgr ? stat("Order Total", peso(p.total_cost), `${p.lines.length} line${p.lines.length > 1 ? "s" : ""}`, "chart", "info") : stat("Lines", num(p.lines.length), "On this order", "list", "info")
    ) +
    `<div class="grid-main"><div class="stack">` +
    card("Order lines", table(["Product", "Ordered ", ...(mgr ? ["Unit cost ", "Line total "] : []), "Received ", "Outstanding ", ""], p.lines.map((l) => [
      `<span class="strong">${esc(l.product)}</span><small>${esc(l.sku)} · ${esc(l.unit)}</small>`, num(l.qty), ...(mgr ? [peso(l.cost), peso(l.cost * l.qty)] : []), num(l.received), num(l.outstanding),
      l.outstanding === 0 ? badge("Complete", "ok") : l.received ? badge("Partial", "warn") : badge("Waiting", "info")]))) +
    card("Receiving history", table(["Date", "Product", "Accepted ", "Rejected ", "Lot", "Notes"], p.receipt_history.map((r) => [stamp(r.created), esc(r.product || "—"), num(r.accepted), num(r.rejected), esc(r.lot || "—"), esc(r.reason || "")]), { empty: "Nothing received yet.", emptyIcon: "truck" })) +
    `</div>` + card("Details", `<div class="cardbody"><dl class="kv"><dt>Supplier</dt><dd>${mgr ? `<a href="#/suppliers/${p.supplier_id}">${esc(p.supplier)}</a>` : esc(p.supplier)}</dd><dt>Created</dt><dd>${stamp(p.created)}</dd><dt>Expected</dt><dd>${dayYear(p.eta)}</dd><dt>Notes</dt><dd>${esc(p.notes || "—")}</dd></dl></div>`) + `</div>`;
}
async function poDialog(opts = {}) {
  const [suppliers, items] = await Promise.all([api("/suppliers"), api("/inventory")]);
  view.suppliers = suppliers; view.products = items;
  const act = suppliers.filter((s) => s.active);
  if (!act.length) return toast("Add a supplier first.", true);
  const supplierId = Number(opts.supplier) || act[0].id;
  const lines = opts.lines && opts.lines.length ? opts.lines : [{ listing_id: (items.find((i) => i.supplier_id === supplierId && i.active) || items.find((i) => i.active) || {}).id, qty: 10 }];
  const lead = (act.find((s) => s.id === supplierId) || act[0]).lead_days || 5;
  openDialog("Create purchase order",
    `<div class="row2">${sel("Supplier", "supplier_id", act.map((s) => [s.id, s.name]), supplierId, "required")}${fld("Expected delivery", "eta", addDays(lead), "date", "required")}</div>
     <div class="field">Items · quantity · unit cost (₱)<div class="lines" id="polines">${lines.map((l) => poLine(items, l)).join("")}</div></div>
     <div>${btn("Add item", "po-addline", { cls: "ghost sm", icon: "plus" })}</div>
     ${area("Notes for the supplier", "notes", opts.notes || "", 'placeholder="Optional"')}
     <div class="note-box" id="pototal"></div>`,
    null, { form: "po", wide: true, submit: "Save as draft", sub: "Saved as a draft. Approve it to send it to the supplier." });
  updatePoTotal();
}
function poLine(items, l = {}) {
  const act = items.filter((x) => x.active);
  const it = act.find((x) => x.id === l.listing_id) || act[0] || { price: 0 };
  const cost = l.cost !== undefined ? l.cost : Math.round(it.price * 0.8);
  return `<div class="lineform"><select name="listing_id" aria-label="Product">${act.map((x) => `<option value="${x.id}" data-price="${x.price}"${x.id === it.id ? " selected" : ""}>${esc(x.name)} (${num(x.available)} ${esc(x.unit)} left)</option>`).join("")}</select>
    <input name="qty" type="number" min="1" step="1" value="${esc(l.qty || 10)}" aria-label="Quantity">
    <input name="cost" type="number" min="0" step="0.01" value="${(cost / 100).toFixed(2)}" aria-label="Unit cost in pesos">
    <button type="button" class="iconbtn" data-act="po-rmline" aria-label="Remove item">${icon("x")}</button></div>`;
}
function updatePoTotal() {
  const box = document.querySelector("#pototal"); if (!box) return;
  let total = 0;
  document.querySelectorAll("#polines .lineform").forEach((r) => { total += (parseInt(r.querySelector("[name=qty]").value) || 0) * (toCents(r.querySelector("[name=cost]").value) || 0); });
  box.textContent = `Order total: ${peso(total)}`;
}
function receiveDialog(p) {
  const open = p.lines.filter((l) => l.outstanding > 0);
  openDialog(`Receive ${poNo(p.id)}`,
    `<p class="note-box">Enter what arrived. Accepted units go into stock. Rejected units need a reason.</p>
     <div class="lineform receive" style="font-size:10px;font-weight:700;color:var(--muted);letter-spacing:.05em"><span>PRODUCT</span><span>ACCEPTED</span><span>REJECTED</span><span>REASON / NOTES</span></div>
     <div class="lines">${open.map((l) => `<div class="lineform receive" data-line="${l.id}"><div><strong>${esc(l.product)}</strong><br><small class="fineprint">${num(l.outstanding)} ${esc(l.unit)} outstanding</small></div>
       <input name="accepted_${l.id}" type="number" min="0" max="${l.outstanding}" step="1" value="${l.outstanding}" aria-label="Accepted">
       <input name="rejected_${l.id}" type="number" min="0" step="1" value="0" aria-label="Rejected">
       <input name="reason_${l.id}" type="text" placeholder="e.g. torn bags" aria-label="Reason"></div>`).join("")}</div>
     <div class="row2">${fld("Lot / batch reference", "lot", "")}${fld("Expiry date", "expiry", "", "date")}</div>`,
    null, { form: "receive", id: p.id, wide: true, submit: "Post receipt" });
}

/* =====================================================================
   CUSTOMER ORDERS (Figma "Customer Orders & Tracking")
   ===================================================================== */
ROUTES.orders = async (parts) => {
  const list = await api("/orders");
  view.orders = list;
  const farmer = user.role === "farmer";
  if (parts[0]) view.orderSel = Number(parts[0]);
  if (!list.some((o) => o.id === view.orderSel)) view.orderSel = (list.find((o) => !["Completed", "Cancelled"].includes(o.status)) || list[0] || {}).id;
  const selected = list.find((o) => o.id === view.orderSel);
  const f = view.orderFilter || "all";
  const groups = { all: () => true, pending: (o) => o.status === "Submitted", processing: (o) => ["Confirmed", "Ready"].includes(o.status), transit: (o) => o.status === "Dispatched", done: (o) => o.status === "Completed", cancelled: (o) => o.status === "Cancelled" };
  const shown = list.filter(groups[f]);
  const month = todayISO().slice(0, 7);
  const cnt = (k) => list.filter(groups[k]).length;
  return head(farmer ? "My Orders" : "Customer Orders", farmer ? "Track your orders from processing to delivery" : "Process orders and track status from processing to delivery",
      farmer ? link("New order", "/shop", "primary", "plus") : btn("Export CSV", "export-orders", { icon: "down" }) + link("Delivery board", "/delivery", "primary", "truck")) +
    stats(
      stat(farmer ? "Pending" : "New Orders", num(cnt("pending")), farmer ? "Waiting for the store" : "Waiting for confirmation", "cart", "warn"),
      stat("Processing", num(cnt("processing")), "Being prepared", "box", "info"),
      stat("Out for Delivery", num(cnt("transit")), "With delivery staff", "truck"),
      stat(farmer ? "Completed" : "Completed This Month", num(farmer ? cnt("done") : list.filter((o) => o.status === "Completed" && (o.completed_at || "").slice(0, 7) === month).length), farmer ? "Received" : "Picked up or delivered", "check")
    ) +
    `<div class="grid-main">` +
    card(farmer ? "Order History" : "Customer Orders", `<div class="toolbar"><div class="tabs">${[["all", "All"], ["pending", "Pending"], ["processing", "Processing"], ["transit", "Out for delivery"], ["done", "Completed"], ["cancelled", "Cancelled"]].map(([k, t]) => `<button type="button" class="tab ${f === k ? "active" : ""}" data-act="order-filter" data-arg="${k}">${t}<span class="n">${cnt(k)}</span></button>`).join("")}</div></div>` +
      table(["Order #", farmer ? "Store" : "Customer", "Date", "Total ", "Type", "Status"], shown.map((o) => ({ act: "order-select", id: o.id, sel: o.id === view.orderSel, cells: [`<span class="strong">${ordNo(o.id)}</span>`, esc(farmer ? o.store_name : o.farmer_name), day(o.created), peso(o.total), esc(o.fulfillment), orderBadge(o)] })), { empty: "No orders here.", emptyIcon: "cart" })) +
    (selected ? trackingCard(selected) : card("Order Tracking", empty("Select an order to see its progress.", "truck"))) + `</div>`;
};
function flowFor(o) {
  const d = o.fulfillment === "Delivery";
  return [["Submitted", "Order placed"], ["Confirmed", "Processing"], ["Ready", d ? "Picked & packed" : "Ready for pickup"], ...(d ? [["Dispatched", "Out for delivery"]] : []), ["Completed", d ? "Delivered" : "Picked up"]];
}
function trackingCard(o) {
  const ev = {}; (o.events || []).forEach((e) => { if (!ev[e.status]) ev[e.status] = e; });
  const flow = flowFor(o);
  const idx = flow.findIndex(([s]) => s === o.status);
  let steps = flow.map(([s, label], i) => {
    const done = o.status !== "Cancelled" ? i <= idx : !!ev[s];
    const e = ev[s];
    const cls = done ? (i === idx && o.status !== "Completed" ? "done current" : "done") : "pending";
    const extra = s === "Dispatched" && o.courier ? ` · ${esc(o.courier)}` : "";
    return `<div class="step ${cls}"><span class="b">${done ? icon("check") : ""}</span><div><strong>${esc(label)}</strong><span>${e ? stamp(e.created) + extra : "Pending"}</span></div></div>`;
  }).join("");
  if (o.status === "Cancelled") { const c = ev.Cancelled || {}; steps += `<div class="step cancel done"><span class="b">${icon("x")}</span><div><strong>Cancelled</strong><span>${stamp(c.created)} · ${esc(c.note || "")}</span></div></div>`; }
  const farmer = user.role === "farmer", mgr = user.role === "manager";
  const a = [];
  if (!farmer) {
    if (o.status === "Submitted") a.push(btn("Confirm order", "order-do", { cls: "primary", id: o.id, arg: "confirm" }));
    if (o.status === "Confirmed") a.push(btn(o.fulfillment === "Delivery" ? "Mark packed" : "Mark ready for pickup", "order-do", { cls: "primary", id: o.id, arg: "prepare" }));
    if (o.status === "Ready" && o.fulfillment === "Delivery") a.push(btn("Record dispatch", "order-dispatch", { cls: "primary", id: o.id, icon: "truck" }));
    if (o.status === "Ready" && o.fulfillment === "Pickup") a.push(btn("Hand over to customer", "order-handover", { cls: "primary", id: o.id }));
    if (o.status === "Dispatched") a.push(btn("Confirm delivered", "order-handover", { cls: "primary", id: o.id, icon: "check" }));
    if (o.status !== "Cancelled") a.push(btn(o.payment_status === "Paid" ? "Mark unpaid" : "Mark paid", "order-pay", { id: o.id, arg: o.payment_status === "Paid" ? "Unpaid" : "Paid" }));
    if (mgr && o.status === "Completed" && o.lines.some((l) => l.qty > l.returned)) a.push(btn("Record return", "order-return", { id: o.id }));
  }
  if (["Submitted", "Confirmed", "Ready", "Dispatched"].includes(o.status) && (!farmer || o.status === "Submitted")) a.push(btn("Cancel order", "order-cancel", { cls: "danger", id: o.id }));
  const lines = o.lines.map((l) => `<div><span>${num(l.qty)} × ${esc(l.name)}${l.returned ? ` (${num(l.returned)} returned)` : ""}</span><span>${peso(l.qty * l.price)}</span></div>`).join("");
  return `<section class="card"><div class="cardhead"><div><h2>Order Tracking</h2><p>${ordNo(o.id)} · ${esc(farmer ? o.store_name : o.farmer_name)}</p></div>${orderBadge(o)}</div>
    <div class="track">${steps}</div>
    <div class="mini-lines">${lines}<div class="total"><span>Total · ${esc(o.payment_method)} · ${esc(o.payment_status)}</span><span>${peso(o.total)}</span></div></div>
    <div class="cardbody"><dl class="kv"><dt>Fulfillment</dt><dd>${esc(o.fulfillment)}${o.delivery_eta ? " · due " + dayYear(o.delivery_eta) : ""}</dd><dt>Contact</dt><dd>${esc(o.contact)}</dd>${o.address ? `<dt>Address</dt><dd>${esc(o.address)}</dd>` : ""}${o.vehicle ? `<dt>Vehicle</dt><dd>${esc(o.vehicle)}</dd>` : ""}${o.notes ? `<dt>Notes</dt><dd>${esc(o.notes)}</dd>` : ""}</dl></div>
    ${a.length ? `<div class="track-actions">${a.join("")}</div>` : ""}</section>`;
}

/* =====================================================================
   DELIVERY (Figma "Delivery")
   ===================================================================== */
ROUTES.delivery = async () => {
  if (user.role === "farmer" || user.role === "admin") return go("/dashboard");
  const list = await api("/deliveries");
  view.orders = list;
  const today = todayISO(), month = today.slice(0, 7);
  const ready = list.filter((o) => o.status === "Ready");
  const out = list.filter((o) => o.status === "Dispatched");
  const delayed = out.filter((o) => o.delivery_eta && o.delivery_eta < today);
  const delivered = list.filter((o) => o.status === "Completed" && (o.completed_at || "").slice(0, 7) === month);
  const statusOf = (o) => o.status === "Completed" ? badge("Delivered", "ok") : o.status === "Dispatched" ? (o.delivery_eta && o.delivery_eta < today ? badge("Delayed", "bad") : badge("In transit", "info")) : o.status === "Ready" ? badge("For dispatch", "warn") : badge(o.status === "Confirmed" ? "Processing" : "Pending", "neutral");
  return head("Delivery Management", "Record dispatch details and delivery progress", link("Customer orders", "/orders", "secondary", "cart") + btn("Record dispatch", "dispatch-pick", { cls: "primary", icon: "truck", disabled: !ready.length })) +
    stats(
      stat("For Dispatch", num(ready.length), "Packed and ready", "box", "warn"),
      stat("Out for Delivery", num(out.length), "With delivery staff", "truck", "info"),
      stat("Delivered", num(delivered.length), "This month", "check"),
      stat("Delayed Deliveries", num(delayed.length), delayed.length ? "Past expected date" : "None", "alert", delayed.length ? "bad" : "")
    ) +
    card("Deliveries", table(["Delivery #", "Order #", "Customer", "Address", "Delivery staff", "Dispatched", "Status", ""], list.map((o) => [
      `<span class="strong">${dlvNo(o.id)}</span>`, `<a href="#/orders/${o.id}">${ordNo(o.id)}</a>`, esc(o.farmer_name), esc(o.address || "—"), o.courier ? esc(o.courier) + (o.vehicle ? `<small>${esc(o.vehicle)}</small>` : "") : `<span style="color:var(--faint)">Unassigned</span>`,
      o.dispatched_at ? stamp(o.dispatched_at) : "—", statusOf(o),
      `<div class="rowactions">${o.status === "Ready" ? btn("Dispatch", "order-dispatch", { cls: "primary sm", id: o.id }) : o.status === "Dispatched" ? btn("Delivered", "order-handover", { cls: "secondary sm", id: o.id }) : ""}</div>`]),
      { empty: "No delivery orders yet.", emptyIcon: "truck" }));
};
function dispatchDialog(o, readyList) {
  openDialog("Record dispatch", `${readyList ? sel("Order", "order_id", readyList.map((r) => [r.id, `${ordNo(r.id)} · ${r.farmer_name} · ${r.address}`])) : `<p class="note-box">${ordNo(o.id)} · ${esc(o.farmer_name)} · ${esc(o.address)}</p>`}
    <div class="row2">${fld("Delivery staff / courier", "courier", "", "text", 'required placeholder="e.g. M. Flores"')}${fld("Vehicle / plate", "vehicle", "", "text", 'placeholder="Optional"')}</div>
    ${fld("Expected delivery date", "delivery_eta", todayISO(), "date")}`, null, { form: "dispatch", id: o ? o.id : "", submit: "Dispatch order" });
}

/* =====================================================================
   DEMAND FORECAST (Figma "Demand Forecast")
   ===================================================================== */
ROUTES.forecast = async () => {
  if (user.role === "farmer" || user.role === "admin") return go("/dashboard");
  const f = await api("/forecast");
  view.forecast = f;
  const mgr = user.role === "manager";
  return head("Demand Forecasting", "Analyze sales history and seasonal product demand",
      btn("Export forecast", "export-forecast", { icon: "down" }) + (mgr ? btn("Generate purchase order", "forecast-po", { cls: "primary", icon: "clip", disabled: !f.stats.suggested }) : "")) +
    stats(
      stat("Products Analyzed", num(f.stats.analyzed), "Using the last 90 days of sales", "box"),
      stat("High-Demand Items", num(f.stats.high), "Stock will not cover next month", "trend", f.stats.high ? "bad" : ""),
      stat("Suggested Orders", num(f.stats.suggested), "Ready for procurement", "clip", "info"),
      stat("Overstock Risk", num(f.stats.overstock), "Slow-moving products", "layers", f.stats.overstock ? "warn" : "")
    ) +
    card("Next month: forecast demand against stock", hbars(f.items.slice().sort((a, b) => b.forecast - a.forecast).slice(0, 8).map((x) => ({ label: x.name, sub: x.unit, value: x.forecast, value2: x.available + x.incoming, cls: x.available + x.incoming < x.forecast ? "s-amber" : "s-leaf" })), { label2: "Stock + on order", format: num, empty: "No sales history to forecast from yet." }),
      `<span class="legend">${swatch("s-leaf", "Forecast, covered")}${swatch("s-amber", "Forecast, short")}${swatch("s-navy", "Stock + on order")}</span>`, "Top 8 products by forecast demand") +
    `<div class="grid-wide">` +
    card("Demand Forecast & Procurement Recommendations", table(["Product", "Category", "Avg monthly sales ", "Forecast (next month) ", "Current stock ", "On order ", "Suggested order ", "Demand"], f.items.map((x) => [
      `<span class="strong">${esc(x.name)}</span><small>${esc(x.supplier || "No supplier")}</small>`, esc(x.category), `${num(x.avg_monthly)} ${esc(x.unit)}`, `${num(x.forecast)} ${esc(x.unit)}`, num(x.available), num(x.incoming),
      x.suggested ? `<span class="strong">${num(x.suggested)} ${esc(x.unit)}</span>` : "None", demandBadge(x.demand)]))) +
    card("Seasonal Demand Outlook", `<div class="list outlook">${f.categories.map((c) => `<div class="item"><div><div class="t">${esc(c.category)}</div><small>${num(c.last30)} sold in the last 30 days · forecast ${num(c.forecast)}</small></div>${badge(c.trend, c.trend === "Rising" ? "warn" : c.trend === "Falling" ? "info" : "ok")}</div>`).join("")}</div><div class="cardbody"><p class="fineprint">${esc(f.method)}</p></div>`, "", "Based on sales history by category") +
    `</div>`;
};

/* =====================================================================
   REPORTS (Figma "Reports & Analytics")
   ===================================================================== */
ROUTES.reports = async () => {
  if (!["manager", "admin"].includes(user.role)) return go("/dashboard");
  const r0 = view.report || { start: addDays(-89), end: todayISO(), category: "" };
  view.report = r0;
  const q = `?start=${r0.start}&end=${r0.end}&category=${encodeURIComponent(r0.category)}`;
  const [r, fc] = await Promise.all([api("/reports" + q), user.role === "manager" ? api("/forecast").catch(() => null) : Promise.resolve(null)]);
  const procured = r.procurement.reduce((s, x) => s + x.value, 0);
  const received = r.procurement.find((x) => x.status === "Received");
  const orders = r.orders.reduce((s, x) => s + x.count, 0);
  const completed = (r.orders.find((x) => x.status === "Completed") || {}).count || 0;
  const statusLabel = { Submitted: "Pending", Confirmed: "Processing", Ready: "Ready", Dispatched: "Out for delivery", Completed: "Completed", Cancelled: "Cancelled" };
  return head("Reports & Analytics", "Inventory, sales, procurement and supplier reports", btn("Export report", "export-report", { cls: "primary", icon: "down" })) +
    `<section class="card"><form class="toolbar" data-form="report" style="padding-top:16px;align-items:end">${fld("From", "start", r0.start, "date")}${fld("To", "end", r0.end, "date")}${sel("Category", "category", [["", "All categories"], ...r.categories.map((c) => [c, c])], r0.category)}<button class="btn secondary" type="submit">${icon("filter")}Apply</button></form></section>` +
    stats(
      stat("Sales Report", pesoShort(r.sales), `${dayYear(r.start)} – ${dayYear(r.end)}`, "chart"),
      stat("Procurement Report", pesoShort(procured), `${received ? received.count : 0} POs received`, "clip", "info"),
      stat("Inventory Report", `${num(r.inventory.length)} items`, `${pesoShort(r.stock_value)} stock value`, "layers"),
      stat("Order Fulfilment", orders ? Math.round((completed / orders) * 100) + "%" : "—", `${num(completed)} of ${num(orders)} orders completed`, "truck")
    ) +
    `<div class="grid-wide">` +
    card("Monthly Sales vs Procurement", `<div class="chart">${barChart(r.monthly.map((m) => ({ label: m.label, sub: m.sub, sales: m.sales, procurement: m.procurement })), { money: true, height: 300, label: "Sales and procurement per month in pesos, last 6 months", series: [{ key: "sales", name: "Sales", cls: "s-leaf" }, { key: "procurement", name: "Procurement", cls: "s-navy" }], empty: "No sales or deliveries in the last 6 months." })}</div>`, `<span class="legend">${swatch("s-leaf", "Sales")}${swatch("s-navy", "Procurement")}</span>`, "Last 6 months, all categories. The filters above don't change this chart.") +
    card("Sales by category", hbars(r.by_category.map((c) => ({ label: c.category, sub: `${num(c.units)} units · ${r.sales ? Math.round((c.sales / r.sales) * 100) : 0}% of sales`, value: c.sales })), { money: true, empty: "No completed sales in this range." }), "", `${dayYear(r.start)} – ${dayYear(r.end)}`) +
    `</div><div class="grid2">` +
    card("Top products", table(["Product", "Category", "Units ", "Sales "], r.top_products.map((t) => [esc(t.name), esc(t.category), num(t.units), peso(t.sales)]), { empty: "No completed sales in this range." })) +
    card("Procurement by status", table(["Status", "POs ", "Ordered ", "Received ", "Value "], r.procurement.map((p) => [poBadge({ status: p.status }), num(p.count), num(p.ordered), num(p.received), peso(p.value)]), { empty: "No purchase orders in this range." })) +
    `</div><div class="grid2">` +
    card("Orders by status", hbars(["Submitted", "Confirmed", "Ready", "Dispatched", "Completed", "Cancelled"].map((st) => ({ label: statusLabel[st], value: (r.orders.find((o) => o.status === st) || {}).count || 0, cls: st === "Completed" ? "s-leaf" : st === "Cancelled" ? "s-muted" : st === "Dispatched" ? "s-navy" : "s-amber" })), { empty: "No orders in this range." }), "", `${num(orders)} orders in this range`) +
    (fc ? card("Seasonal Demand Outlook", `<div class="list outlook">${fc.items.slice(0, 7).map((x) => `<div class="item"><div class="t">${esc(x.name)}</div>${demandBadge(x.demand)}</div>`).join("")}</div>`, link("Forecast", "/forecast", "ghost"), "Based on sales history and planting season")
      : card("Stock value by category", hbars(Object.entries(r.inventory.reduce((m, l) => ((m[l.category] = (m[l.category] || 0) + l.on_hand * l.price), m), {})).sort((a, b) => b[1] - a[1]).map(([cat, v]) => ({ label: cat, value: v, cls: "s-navy" })), { money: true, empty: "No stock on hand." }), "", "On hand, at selling price")) +
    `</div>` +
    card("Inventory report", table(["Product", "SKU", "Category", "On hand ", "Available ", "Reorder level ", "Stock value ", "Status"], r.inventory.map((l) => [esc(l.name), esc(l.sku), esc(l.category), num(l.on_hand), num(l.available), num(l.threshold), peso(l.on_hand * l.price), stockBadge(l)])));
};

/* =====================================================================
   USER MANAGEMENT (Figma "User Management")
   ===================================================================== */
ROUTES.users = async () => {
  const admin = user.role === "admin";
  if (!admin && user.role !== "manager") return go("/dashboard");
  const [list, stores] = await Promise.all([api(admin ? "/admin/users" : "/staff"), admin ? api("/admin/stores") : Promise.resolve([])]);
  view.stores = stores;
  const storeName = Object.fromEntries(stores.map((s) => [s.id, s.name]));
  const roles = [...new Set(list.map((u) => u.role))];
  return head("User Management", admin ? "Manage accounts, roles and access permissions across all stores" : "Manage staff accounts, roles and access permissions", btn("Add user", "user-new", { cls: "primary", icon: "plus" })) +
    stats(
      stat("Total Users", num(list.length), admin ? "Registered accounts" : "Accounts at your store", "users"),
      stat("Active Users", num(list.filter((u) => u.active).length), "Currently enabled", "check"),
      stat("Disabled Accounts", num(list.filter((u) => !u.active).length), "Access removed", "x", list.some((u) => !u.active) ? "bad" : ""),
      stat("Roles", num(roles.length), "Role-based access", "ucog", "info")
    ) +
    `<div class="grid-main">` +
    card("Accounts", table(["Name", "Email", "Role", ...(admin ? ["Store"] : []), "Status", ""], list.map((u) => [
      `<span class="strong">${esc(u.name)}</span>`, esc(u.email), esc(ROLE[u.role] || u.role), ...(admin ? [esc(storeName[u.store_id] || "—")] : []), u.active ? badge("Active", "ok") : badge("Disabled", "bad"),
      `<div class="rowactions">${u.id !== user.id && (admin || u.role === "staff") ? btn(u.active ? "Disable" : "Enable", "user-toggle", { cls: u.active ? "danger sm" : "secondary sm", id: u.id, arg: u.active ? 0 : 1 }) : ""}</div>`]))) +
    card("Role permissions", `<div class="list">${[
      ["Platform admin", "Stores, all user accounts, platform reports and activity log"],
      ["Store manager", "Products, stock adjustments, suppliers, purchase orders, orders, delivery, forecast, reports and staff"],
      ["Store staff", "Process orders and deliveries, receive purchase orders, view stock and forecast"],
      ["Farmer", "Browse store catalogs, place and cancel orders, track deliveries"]].map(([r, d]) => `<div class="item"><div><div class="t">${r}</div><small>${d}</small></div></div>`).join("")}</div>`) +
    `</div>`;
};
function userDialog() {
  const admin = user.role === "admin";
  const stores = (view.stores || []).filter((s) => s.active);
  openDialog("Add user", `${fld("Full name", "name", "", "text", "required")}${fld("Email", "email", "", "email", "required")}
    ${fld("Temporary password", "password", "", "password", 'minlength="12" required placeholder="At least 12 characters"')}
    ${admin ? `<div class="row2">${sel("Role", "role", [["staff", "Store staff"], ["manager", "Store manager"], ["farmer", "Farmer"], ["admin", "Platform admin"]], "staff")}${sel("Store (staff and managers)", "store_id", [["", "— No store —"], ...stores.map((s) => [s.id, s.name])], (stores[0] || {}).id || "")}</div>` : `<p class="note-box">The account is created as store staff at ${esc(user.store_name || "your store")}.</p>`}`,
    null, { form: "user", submit: "Create account" });
}

/* =====================================================================
   STORES (farmer directory / admin management / manager settings)
   ===================================================================== */
ROUTES.stores = async () => {
  if (user.role === "admin") {
    const list = await api("/admin/stores");
    view.stores = list;
    return head("Stores", "Agricultural stores on the platform", btn("Add store", "store-new", { cls: "primary", icon: "plus" })) +
      card("All stores", table(["Store", "Location", "Contact", "Hours", "Status", ""], list.map((s) => [`<span class="strong">${esc(s.name)}</span>`, esc(s.location), esc(s.contact || "—"), esc(s.hours || "—"), s.active ? badge("Active", "ok") : badge("Disabled", "bad"),
        `<div class="rowactions">${btn("Edit", "store-edit", { cls: "ghost sm", id: s.id })}${btn(s.active ? "Disable" : "Enable", "store-toggle", { cls: s.active ? "danger sm" : "secondary sm", id: s.id, arg: s.active ? 0 : 1 })}</div>`])));
  }
  const list = await api("/stores");
  return head("Partner Stores", "Agricultural stores you can order from") +
    `<div class="storecards">${list.map((s) => `<section class="card pad"><div style="display:flex;gap:12px;align-items:center"><span class="logo-mark">${icon("store")}</span><div><h2>${esc(s.name)}</h2><small class="fineprint">${num(s.products)} products</small></div></div>
      <dl class="kv" style="margin:14px 0"><dt>Location</dt><dd>${esc(s.location)}</dd><dt>Contact</dt><dd>${esc(s.contact || "—")}</dd><dt>Hours</dt><dd>${esc(s.hours || "—")}</dd></dl>${user.role === "farmer" ? link("Shop this store", "/shop?store=" + s.id, "primary block") : ""}</section>`).join("")}</div>`;
};
function storeDialog(s) {
  const isNew = !s; s = s || { name: "", location: "", contact: "", hours: "" };
  openDialog(isNew ? "Add store" : "Edit store", `${fld("Store name", "name", s.name, "text", "required")}${fld("Location", "location", s.location, "text", "required")}<div class="row2">${fld("Contact number", "contact", s.contact)}${fld("Opening hours", "hours", s.hours)}</div>`, null, { form: "store-admin", id: isNew ? "" : s.id });
}
ROUTES.store = async () => {
  if (user.role !== "manager") return go("/dashboard");
  const s = await api("/store");
  return head("Store Settings", "Your store's details as farmers see them") +
    `<section class="card pad" style="max-width:720px"><form class="form" data-form="store-self" novalidate>${fld("Store name", "name", s.name, "text", "required")}${fld("Location", "location", s.location, "text", "required")}<div class="row2">${fld("Contact number", "contact", s.contact)}${fld("Opening hours", "hours", s.hours)}</div><p class="error" data-error></p><div><button class="btn primary" type="submit">Save changes</button></div></form></section>`;
};

/* =====================================================================
   SHOP, PRODUCT, CART (farmer)
   ===================================================================== */
ROUTES.shop = async (parts, q) => {
  const storeId = q.get("store") || "", cat = q.get("cat") || "", term = q.get("q") || "";
  const base = `/listings?store_id=${encodeURIComponent(storeId || 0)}`;
  const [items, all, stores] = await Promise.all([api(`${base}&category=${encodeURIComponent(cat)}&q=${encodeURIComponent(term)}`), api(base), api("/stores")]);
  const cats = [...new Set(all.map((x) => x.category))].sort();
  const qs = (o) => "/shop?" + new URLSearchParams(Object.entries({ store: storeId, cat, q: term, ...o }).filter(([, v]) => v)).toString();
  return head("Shop Supplies", "Seeds, fertilizers, tools and crop protection from partner stores", user.role === "farmer" ? link(`Cart (${cart.reduce((s, x) => s + x.qty, 0)})`, "/cart", "primary", "cart") : "") +
    `<section class="card"><div class="toolbar" style="padding-top:16px">${sel("Store", "store", [["", "All stores"], ...stores.map((s) => [s.id, s.name])], storeId, 'data-shop="store"')}
      <label class="field">Search<input type="search" name="q" value="${esc(term)}" placeholder="Product name or SKU" data-shop="q"></label></div>
      <div class="toolbar"><div class="tabs">${["", ...cats].map((c) => `<a class="tab ${c === cat ? "active" : ""}" href="#${esc(qs({ cat: c }))}">${esc(c || "All")}</a>`).join("")}</div></div></section>` +
    (items.length ? `<div class="shopgrid">${items.map(productCard).join("")}</div>` : `<section class="card">${empty("No products match your search.")}</section>`);
};
function productCard(l) {
  const out = l.available <= 0;
  return `<article class="pcard"><div class="art" data-go="/product/${l.id}">${icon(catIcon(l.category))}</div><div class="body">
    <div class="meta">${esc(l.category)} · ${esc(l.store_name)}</div><h3 data-go="/product/${l.id}">${esc(l.name)}</h3>
    <div class="price">${peso(l.price)} <small>/ ${esc(l.unit)}</small></div>
    <div class="foot">${out ? badge("Out of stock", "bad") : l.available <= 5 ? badge(`Only ${num(l.available)} left`, "warn") : badge(`${num(l.available)} available`, "ok")}
    ${user.role === "farmer" ? btn("Add", "cart-add", { cls: "primary sm", id: l.id, icon: "plus", disabled: out }) : ""}</div></div></article>`;
}
ROUTES.product = async (parts) => {
  const l = await api("/listings/" + parts[0]);
  view.listing = l;
  const farmer = user.role === "farmer";
  return head(l.name, `${l.category} · ${l.store_name}`, link("Back to shop", "/shop?store=" + l.store_id, "secondary"), `<a class="crumb" href="#/shop">← Shop</a>`) +
    `<div class="grid-main"><section class="card pad"><div class="grid2"><div class="detail-art">${icon(catIcon(l.category))}</div><div class="form">
      <div style="font-size:28px;font-weight:700;color:var(--g800)">${peso(l.price)} <small class="fineprint">per ${esc(l.unit)}</small></div>
      <div>${l.available > 0 ? badge(`${num(l.available)} available`, "ok") : badge("Out of stock", "bad")} <span class="fineprint">SKU ${esc(l.sku)}</span></div>
      <p style="color:var(--text2)">${esc(l.description || "No description yet.")}</p>
      ${farmer ? `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><span class="qty"><button type="button" data-act="qty" data-arg="-1" aria-label="Less">−</button><input id="pqty" type="number" min="1" max="${l.available}" value="1" aria-label="Quantity"><button type="button" data-act="qty" data-arg="1" aria-label="More">+</button></span>
      ${btn("Add to cart", "cart-add", { cls: "primary", id: l.id, icon: "cart", disabled: l.available <= 0 })}</div>` : ""}</div></div></section>
      ${card("Sold by", `<div class="cardbody"><dl class="kv"><dt>Store</dt><dd>${esc(l.store_name)}</dd><dt>Location</dt><dd>${esc(l.store_location)}</dd><dt>Contact</dt><dd>${esc(l.store_contact || "—")}</dd><dt>Hours</dt><dd>${esc(l.store_hours || "—")}</dd></dl></div>`)}</div>` +
    (l.related.length ? card("More in " + l.category, table(["Product", "Price ", "Available "], l.related.map((r) => ({ go: "/product/" + r.id, cells: [esc(r.name), peso(r.price) + " / " + esc(r.unit), num(r.available)] })))) : "");
};
async function addToCart(id, qty) {
  const l = view.listing && view.listing.id === id ? view.listing : await api("/listings/" + id);
  if (cart.length && cart[0].store_id !== l.store_id) {
    if (!confirm(`Your cart has items from ${cart[0].store_name}. Each order comes from one store. Clear the cart and add this item?`)) return;
    cart = [];
  }
  const line = cart.find((x) => x.id === id);
  const want = (line ? line.qty : 0) + qty;
  if (want > l.available) return toast(`Only ${l.available} ${l.unit} available.`, true);
  if (line) line.qty = want; else cart.push({ id: l.id, name: l.name, price: l.price, unit: l.unit, qty, store_id: l.store_id, store_name: l.store_name });
  saveCart(); toast(`Added ${qty} × ${l.name} to your cart.`);
  render();
}
ROUTES.cart = async () => {
  if (user.role !== "farmer") return go("/dashboard");
  const total = cart.reduce((s, x) => s + x.price * x.qty, 0);
  if (!cart.length) return head("My Cart", "Items you are about to order") + `<section class="card">${empty("Your cart is empty.", "cart")}<div style="text-align:center;padding-bottom:28px">${link("Shop supplies", "/shop", "primary")}</div></section>`;
  return head("My Cart", `Ordering from ${cart[0].store_name}`, link("Continue shopping", "/shop?store=" + cart[0].store_id, "secondary")) +
    `<div class="grid-main">` +
    card("Items", table(["Product", "Price ", "Quantity", "Subtotal ", ""], cart.map((x) => [`<span class="strong">${esc(x.name)}</span><small>${esc(x.unit)}</small>`, peso(x.price),
      `<span class="qty"><button type="button" data-act="cart-qty" data-id="${x.id}" data-arg="-1" aria-label="Less">−</button><input type="number" value="${x.qty}" readonly aria-label="Quantity"><button type="button" data-act="cart-qty" data-id="${x.id}" data-arg="1" aria-label="More">+</button></span>`,
      peso(x.price * x.qty), btn("Remove", "cart-rm", { cls: "ghost sm", id: x.id })]))) +
    `<section class="card"><div class="cardhead"><h2>Checkout</h2><strong>${peso(total)}</strong></div><form class="cardbody form" data-form="checkout" novalidate>
      ${sel("Fulfillment", "fulfillment", [["Pickup", "Pick up at the store"], ["Delivery", "Deliver to my farm"]], "Pickup")}
      ${sel("Payment", "payment_method", [["Cash", "Cash on pickup / delivery"], ["Bank transfer", "Bank transfer"]], "Cash")}
      ${fld("Contact number", "contact", user.phone || "", "tel", "required")}
      ${area("Delivery address", "address", user.address || "", 'placeholder="Needed for delivery"')}
      ${area("Notes for the store", "notes", "", 'placeholder="Optional"')}
      <p class="error" data-error></p><button class="btn primary block" type="submit">Place order · ${peso(total)}</button>
      <p class="fineprint">Payment is settled with the store. Stock is reserved when you place the order.</p></form></section></div>`;
};

/* =====================================================================
   NOTIFICATIONS, PROFILE, ACTIVITY
   ===================================================================== */
ROUTES.notifications = async () => {
  const list = await api("/notifications");
  return head("Notifications", `${list.filter((n) => !n.read).length} unread`, list.some((n) => !n.read) ? btn("Mark all as read", "notes-read", { icon: "check" }) : "") +
    `<section class="card">${list.length ? `<div class="list">${list.map((n) => `<div class="item ${n.read ? "" : "unread"}"><div><div class="t">${esc(n.message)}</div><small>${stamp(n.created)}</small></div>${n.read ? "" : badge("New", "ok")}</div>`).join("")}</div>` : empty("No notifications yet.", "bell")}</section>`;
};
ROUTES.profile = async () =>
  head("My Profile", `${ROLE[user.role]}${user.store_name ? " · " + user.store_name : ""}`) +
  `<div class="grid2"><section class="card pad"><h2 style="margin-bottom:14px">Personal details</h2><form class="form" data-form="profile" novalidate>${fld("Full name", "name", user.name, "text", "required")}${fld("Email", "email_display", user.email, "email", "disabled")}${fld("Phone", "phone", user.phone || "")}${area("Address", "address", user.address || "")}<p class="error" data-error></p><div><button class="btn primary" type="submit">Save profile</button></div></form></section>
   <section class="card pad"><h2 style="margin-bottom:14px">Change password</h2><form class="form" data-form="password" novalidate>${fld("Current password", "current_password", "", "password", 'autocomplete="current-password" required')}${fld("New password", "new_password", "", "password", 'autocomplete="new-password" minlength="12" required placeholder="At least 12 characters"')}<p class="error" data-error></p><div><button class="btn secondary" type="submit">Update password</button></div><p class="fineprint">You will be signed out and asked to sign in with the new password.</p></form></section></div>`;
ROUTES.activity = async () => {
  if (!["manager", "admin"].includes(user.role)) return go("/dashboard");
  const list = await api("/audit");
  return head("Activity Log", "Every change recorded in the system, newest first") +
    card("Recent activity", table(["When", "Who", "Record", "Action", "Details"], list.map((a) => [stamp(a.created), esc(a.actor), `${esc(a.entity)} #${esc(a.ref)}`, esc(a.action), esc(a.reason || "")]), { empty: "No activity yet.", emptyIcon: "list" }));
};

/* ---------- search: filters rows and cards on the current page ---------- */
function applySearch(v) {
  const t = v.trim().toLowerCase();
  document.querySelectorAll(".main tbody tr, .main .pcard, .main .storecards > .card, .main .list > .item").forEach((el) => { el.hidden = !!t && !el.textContent.toLowerCase().includes(t); });
}

/* =====================================================================
   ACTIONS (buttons) and FORMS (submits)
   ===================================================================== */
const toCsvBlob = (rows) => new Blob([csv(rows)], { type: "text/csv" });
const ACTIONS = {
  close: () => closeDialog(),
  menu: () => { document.querySelector("#sidebar")?.classList.toggle("open"); document.querySelector(".scrim")?.classList.toggle("open"); },
  signout: async () => { try { await api("/auth/sign-out", "POST"); } catch { /* already signed out */ } signOutLocal(); cart = []; saveCart(); go("/"); },
  scroll: (el) => document.getElementById(el.dataset.arg)?.scrollIntoView({ behavior: "smooth" }),
  "prod-filter": (el) => { view.prodFilter = el.dataset.arg; render(); },
  "inv-filter": (el) => { view.invFilter = el.dataset.arg; render(); },
  "po-filter": (el) => { view.poFilter = el.dataset.arg; render(); },
  "order-filter": (el) => { view.orderFilter = el.dataset.arg; render(); },
  "order-select": (el) => { view.orderSel = Number(el.dataset.id); if (location.hash !== "#/orders") go("/orders"); else render(); },
  "product-new": () => productDialog(null),
  "product-edit": (el) => productDialog(view.products.find((x) => x.id === Number(el.dataset.id))),
  "export-products": () => saveBlob(toCsvBlob([["SKU", "Product", "Category", "Unit", "Unit price PHP", "On hand", "Available", "Reorder level", "Active"], ...view.products.map((l) => [l.sku, l.name, l.category, l.unit, (l.price / 100).toFixed(2), l.on_hand, l.available, l.threshold, l.active ? "Yes" : "No"])]), "agrigrow-products.csv"),
  "export-orders": () => saveBlob(toCsvBlob([["Order", "Customer", "Store", "Created", "Status", "Fulfillment", "Payment", "Total PHP"], ...view.orders.map((o) => [ordNo(o.id), o.farmer_name, o.store_name, o.created, o.status, o.fulfillment, o.payment_status, (o.total / 100).toFixed(2)])]), "agrigrow-orders.csv"),
  "export-forecast": () => saveBlob(toCsvBlob([["Product", "SKU", "Category", "Avg monthly sales", "Forecast next month", "Available", "On order", "Suggested order", "Demand", "Supplier"], ...view.forecast.items.map((x) => [x.name, x.sku, x.category, x.avg_monthly, x.forecast, x.available, x.incoming, x.suggested, x.demand, x.supplier || ""])]), "agrigrow-forecast.csv"),
  "export-report": async () => { const r = view.report; await download(`/reports/export?start=${r.start}&end=${r.end}&category=${encodeURIComponent(r.category)}`, "agrigrow-sales.csv"); },
  adjust: async (el) => {
    if (!view.products || !view.products.length) view.products = await api("/inventory");
    const id = el.dataset.id;
    openDialog("Record stock movement", `${sel("Product", id ? "listing_display" : "listing", view.products.map((l) => [l.id, `${l.name} — ${l.available} ${l.unit} available`]), id || "", id ? "disabled" : "")}${id ? `<input type="hidden" name="listing" value="${esc(id)}">` : ""}
      <div class="row2">${sel("Movement", "direction", [["in", "Stock in (+)"], ["out", "Stock out (−)"]], "in")}${fld("Quantity", "qty", 1, "number", 'min="1" step="1" required')}</div>
      ${sel("Reason", "reason_kind", ["Stock count correction", "Damaged or spoiled", "Returned to supplier", "Found stock", "Transfer between stores", "Other"], "Stock count correction")}
      ${fld("Details", "reason", "", "text", 'placeholder="Optional details"')}`, null, { form: "adjust", submit: "Record movement" });
  },
  ledger: async (el) => {
    const l = view.products.find((x) => x.id === Number(el.dataset.id));
    const rows = await api(`/inventory/${el.dataset.id}/movements`);
    openDialog(`Stock history · ${l.name}`, table(["When", "Change ", "Type", "Source", "By", "Reason"], rows.map((m) => [stamp(m.created), m.delta > 0 ? "+" + num(m.delta) : num(m.delta), esc(m.kind), esc(m.source), esc(m.actor), esc(m.reason || "")]), { empty: "No movements yet." }),
      `<button type="button" class="btn secondary" data-act="close">Close</button>`, { wide: true });
  },
  "supplier-new": () => supplierDialog(null),
  "supplier-edit": () => supplierDialog(view.supplier),
  "po-new": (el) => poDialog({ supplier: el.dataset.arg }),
  "po-addline": () => {
    const used = new Set([...document.querySelectorAll("#polines [name=listing_id]")].map((s) => Number(s.value)));
    const sup = Number(document.querySelector("#modalbody [name=supplier_id]")?.value);
    const free = view.products.filter((x) => x.active && !used.has(x.id));
    if (!free.length) return toast("Every product is already on this order.", true);
    const next = free.find((x) => x.supplier_id === sup) || free[0];
    document.querySelector("#polines").insertAdjacentHTML("beforeend", poLine(view.products, { listing_id: next.id }));
    updatePoTotal();
  },
  "po-rmline": (el) => { if (document.querySelectorAll("#polines .lineform").length > 1) el.closest(".lineform").remove(); updatePoTotal(); },
  "po-approve": async (el) => { await api(`/purchase-orders/${el.dataset.id}/approve`, "POST"); toast("Purchase order approved and sent."); render(); },
  "po-delete": async (el) => { if (!confirm("Delete this draft purchase order?")) return; await api(`/purchase-orders/${el.dataset.id}/cancel`, "POST"); toast("Draft deleted."); go("/purchase-orders"); },
  "po-receive": () => receiveDialog(view.po),
  "forecast-po": () => {
    const sugg = view.forecast.items.filter((x) => x.suggested > 0 && x.supplier_id);
    if (!sugg.length) return toast("No suggested order has a preferred supplier. Set one on the product first.", true);
    const sup = sugg[0].supplier_id;
    return poDialog({ supplier: sup, lines: sugg.filter((x) => x.supplier_id === sup).map((x) => ({ listing_id: x.id, qty: x.suggested, cost: Math.round(x.price * 0.8) })), notes: "Created from the demand forecast." });
  },
  "order-do": async (el) => { await api(`/orders/${el.dataset.id}/${el.dataset.arg}`, "POST", {}, idemKey()); toast("Order updated."); render(); },
  "order-pay": async (el) => { await api(`/orders/${el.dataset.id}/payment`, "POST", { payment_status: el.dataset.arg }, idemKey()); toast(`Marked ${el.dataset.arg.toLowerCase()}.`); render(); },
  "order-dispatch": (el) => dispatchDialog(view.orders.find((o) => o.id === Number(el.dataset.id))),
  "dispatch-pick": () => dispatchDialog(null, view.orders.filter((o) => o.status === "Ready")),
  "order-handover": (el) => { const o = view.orders.find((x) => x.id === Number(el.dataset.id)); openDialog(o.fulfillment === "Delivery" ? "Confirm delivery" : "Hand over order", `<p class="note-box">${ordNo(o.id)} · ${esc(o.farmer_name)} · ${peso(o.total)}. Stock is issued when you confirm.</p>${fld("Notes", "notes", "", "text", 'placeholder="e.g. received by Juan"')}`, null, { form: "handover", id: o.id, submit: "Confirm" }); },
  "order-cancel": (el) => openDialog("Cancel order", `<p class="note-box">Reserved stock is released back to inventory.</p>${fld("Reason", "reason", "", "text", "required")}`, null, { form: "cancel", id: el.dataset.id, submit: "Cancel order" }),
  "order-return": (el) => { const o = view.orders.find((x) => x.id === Number(el.dataset.id)); openDialog("Record return", `${sel("Item", "line_id", o.lines.filter((l) => l.qty > l.returned).map((l) => [l.id, `${l.name} (${l.qty - l.returned} returnable)`]))}${fld("Quantity accepted back", "qty", 1, "number", 'min="1" step="1" required')}${fld("Reason", "reason", "", "text", "required")}`, null, { form: "return", id: o.id, submit: "Record return" }); },
  "user-new": () => userDialog(),
  "user-toggle": async (el) => { const admin = user.role === "admin"; await api(admin ? `/admin/users/${el.dataset.id}` : `/staff/${el.dataset.id}`, "PATCH", { active: Number(el.dataset.arg) }); toast(el.dataset.arg === "1" ? "Account enabled." : "Account disabled."); render(); },
  "store-new": () => storeDialog(null),
  "store-edit": (el) => storeDialog(view.stores.find((s) => s.id === Number(el.dataset.id))),
  "store-toggle": async (el) => { if (el.dataset.arg === "0" && !confirm("Disable this store? Its staff are signed out and farmers can no longer order from it.")) return; await api(`/admin/stores/${el.dataset.id}`, "PATCH", { active: Number(el.dataset.arg) }); toast("Store updated."); render(); },
  "cart-add": (el) => addToCart(Number(el.dataset.id), Math.max(1, parseInt(document.querySelector("#pqty")?.value) || 1)),
  "cart-qty": (el) => { const x = cart.find((c) => c.id === Number(el.dataset.id)); x.qty = Math.max(1, x.qty + Number(el.dataset.arg)); saveCart(); render(); },
  "cart-rm": (el) => { cart = cart.filter((c) => c.id !== Number(el.dataset.id)); saveCart(); render(); },
  qty: (el) => { const i = document.querySelector("#pqty"); i.value = Math.max(1, Math.min(Number(i.max) || 999, (parseInt(i.value) || 1) + Number(el.dataset.arg))); },
  "notes-read": async () => { await api("/notifications/read", "POST"); render(); },
};

const FORMS = {
  login: async (d) => { const r = await api("/auth/sign-in", "POST", { email: d.email, password: d.password }); await startSession(r.token); return "nav"; },
  product: async (d, f) => {
    const body = { name: d.name, sku: d.sku, category: d.category, unit: d.unit, price: toCents(d.price), threshold: parseInt(d.threshold), description: d.description || "", supplier_id: d.supplier_id ? Number(d.supplier_id) : null };
    if (isNaN(body.price) || isNaN(body.threshold)) throw new Error("Enter a valid price and reorder level.");
    if (f.dataset.id) { body.active = f.querySelector("[name=active]").checked ? 1 : 0; await api("/listings/" + f.dataset.id, "PATCH", body); toast("Product updated."); }
    else { body.opening_stock = parseInt(d.opening_stock) || 0; await api("/listings", "POST", body); toast("Product added."); }
  },
  supplier: async (d, f) => {
    const body = { name: d.name, contact: d.contact || "", phone: d.phone || "", email: d.email || "", address: d.address || "", lead_days: parseInt(d.lead_days) };
    if (isNaN(body.lead_days)) throw new Error("Enter the lead time in days.");
    if (f.dataset.id) { body.active = f.querySelector("[name=active]").checked ? 1 : 0; await api("/suppliers/" + f.dataset.id, "PATCH", body); toast("Supplier updated."); return; }
    const r = await api("/suppliers", "POST", body); toast("Supplier added."); closeDialog(); go("/suppliers/" + r.id); return "nav";
  },
  po: async (d, f) => {
    const lines = [...f.querySelectorAll("#polines .lineform")].map((r) => ({ listing_id: Number(r.querySelector("[name=listing_id]").value), qty: parseInt(r.querySelector("[name=qty]").value), cost: toCents(r.querySelector("[name=cost]").value) }));
    if (lines.some((l) => !(l.qty > 0) || isNaN(l.cost))) throw new Error("Each item needs a quantity and unit cost.");
    const p = await api("/purchase-orders", "POST", { supplier_id: Number(d.supplier_id), eta: d.eta, notes: d.notes || "", lines });
    toast(`${poNo(p.id)} saved as a draft.`); closeDialog(); go("/purchase-orders/" + p.id); return "nav";
  },
  receive: async (d, f) => {
    const lines = [...f.querySelectorAll("[data-line]")].map((r) => { const id = r.dataset.line; return { line_id: Number(id), accepted: parseInt(d["accepted_" + id]) || 0, rejected: parseInt(d["rejected_" + id]) || 0, reason: d["reason_" + id] || "" }; }).filter((l) => l.accepted + l.rejected > 0);
    if (!lines.length) throw new Error("Enter at least one received quantity.");
    if (lines.some((l) => l.rejected && !l.reason.trim())) throw new Error("Give a reason for rejected units.");
    await api(`/purchase-orders/${f.dataset.id}/receipts`, "POST", { lines, lot: d.lot || "", expiry: d.expiry || "" }, idemKey());
    toast("Receipt posted and stock updated.");
  },
  adjust: async (d) => {
    const qty = parseInt(d.qty);
    if (!(qty > 0)) throw new Error("Enter a quantity of at least 1.");
    await api(`/inventory/${d.listing}/adjust`, "POST", { delta: d.direction === "out" ? -qty : qty, reason: d.reason_kind + (d.reason ? ": " + d.reason : "") }, idemKey());
    toast("Stock movement recorded.");
  },
  dispatch: async (d, f) => {
    const id = f.dataset.id || d.order_id;
    await api(`/orders/${id}/dispatch`, "POST", { courier: d.courier, vehicle: d.vehicle || "", delivery_eta: d.delivery_eta || "" }, idemKey());
    toast(`${ordNo(id)} is out for delivery.`);
  },
  handover: async (d, f) => { await api(`/orders/${f.dataset.id}/handover`, "POST", { notes: d.notes || "" }, idemKey()); toast("Order completed and stock issued."); },
  cancel: async (d, f) => { await api(`/orders/${f.dataset.id}/cancel`, "POST", { reason: d.reason }, idemKey()); toast("Order cancelled."); },
  return: async (d, f) => { await api(`/orders/${f.dataset.id}/return`, "POST", { line_id: Number(d.line_id), qty: parseInt(d.qty), reason: d.reason }, idemKey()); toast("Return recorded and stock updated."); },
  user: async (d) => {
    const admin = user.role === "admin";
    const body = { name: d.name, email: d.email, password: d.password };
    if (admin) { body.role = d.role; body.store_id = ["manager", "staff"].includes(d.role) ? Number(d.store_id) || null : null; }
    await api(admin ? "/admin/users" : "/staff", "POST", body); toast("Account created.");
  },
  "store-admin": async (d, f) => { const body = { name: d.name, location: d.location, contact: d.contact || "", hours: d.hours || "" }; if (f.dataset.id) await api("/admin/stores/" + f.dataset.id, "PATCH", body); else await api("/admin/stores", "POST", body); toast("Store saved."); },
  "store-self": async (d) => { await api("/store", "PATCH", { name: d.name, location: d.location, contact: d.contact || "", hours: d.hours || "" }); toast("Store details saved."); },
  profile: async (d) => { await api("/me", "PATCH", { name: d.name, phone: d.phone || "", address: d.address || "" }); user = await api("/me"); toast("Profile saved."); },
  password: async (d) => { await api("/auth/change-password", "POST", { current_password: d.current_password, new_password: d.new_password }); signOutLocal(); toast("Password changed. Please sign in again."); go("/login"); return "nav"; },
  report: async (d) => { view.report = { start: d.start, end: d.end, category: d.category || "" }; },
  checkout: async (d) => {
    if (!cart.length) throw new Error("Your cart is empty.");
    if (d.fulfillment === "Delivery" && !d.address.trim()) throw new Error("Enter a delivery address.");
    const o = await api("/orders", "POST", { store_id: cart[0].store_id, fulfillment: d.fulfillment, payment_method: d.payment_method, contact: d.contact, address: d.address || "", notes: d.notes || "", lines: cart.map((x) => ({ listing_id: x.id, quantity: x.qty, expected_unit_price: x.price })) }, idemKey());
    cart = []; saveCart(); toast(`${ordNo(o.id)} placed. The store will confirm it soon.`); go("/orders/" + o.id); return "nav";
  },
};

/* ---------- event wiring ---------- */
document.addEventListener("click", async (ev) => {
  const actEl = ev.target.closest("[data-act]");
  const goEl = ev.target.closest("[data-go]");
  if (actEl && ACTIONS[actEl.dataset.act]) {
    ev.preventDefault();
    if (actEl.disabled) return;
    const lock = actEl.tagName === "BUTTON" && !["close", "menu", "qty", "scroll"].includes(actEl.dataset.act);
    if (lock) actEl.disabled = true;
    try { await ACTIONS[actEl.dataset.act](actEl); }
    catch (err) { toast(err.message, true); }
    finally { if (lock && actEl.isConnected) actEl.disabled = false; }
    return;
  }
  if (goEl && !ev.target.closest("a")) { ev.preventDefault(); go(goEl.dataset.go); return; }
  if (ev.target.closest(".nav a") && window.innerWidth <= 900) { document.querySelector("#sidebar")?.classList.remove("open"); document.querySelector(".scrim")?.classList.remove("open"); }
});
document.addEventListener("submit", async (ev) => {
  const f = ev.target.closest("form[data-form]");
  if (!f || !FORMS[f.dataset.form]) return;
  ev.preventDefault();
  const err = f.querySelector("[data-error]"); if (err) err.textContent = "";
  const invalid = [...f.querySelectorAll("input,select,textarea")].find((i) => !i.disabled && !i.checkValidity());
  if (invalid) {
    const label = invalid.closest("label")?.firstChild?.textContent?.trim() || invalid.getAttribute("aria-label") || invalid.name;
    if (err) err.textContent = `Check “${label}”: ${invalid.validationMessage}`;
    invalid.focus(); return;
  }
  const submit = f.querySelector("[type=submit]"); if (submit) submit.disabled = true;
  try {
    const r = await FORMS[f.dataset.form](formData(f), f);
    if (r !== "nav") { if (dlg.open && dlg.contains(f)) closeDialog(); render(); }
  } catch (e2) { if (err) err.textContent = e2.message; else toast(e2.message, true); }
  finally { if (submit && submit.isConnected) submit.disabled = false; }
});
document.addEventListener("input", (ev) => {
  if (ev.target.id === "search") { applySearch(ev.target.value); return; }
  if (ev.target.closest("#polines")) updatePoTotal();
});
document.addEventListener("change", (ev) => {
  const s = ev.target.dataset && ev.target.dataset.shop;
  if (s) {
    const q = new URLSearchParams(location.hash.split("?")[1] || "");
    if (ev.target.value) q.set(s, ev.target.value); else q.delete(s);
    if (s === "store") q.delete("cat");
    go("/shop?" + q.toString());
    return;
  }
  if (ev.target.closest("#polines") && ev.target.name === "listing_id") {
    const o = ev.target.selectedOptions[0];
    ev.target.closest(".lineform").querySelector("[name=cost]").value = ((Number(o.dataset.price) * 0.8) / 100).toFixed(2);
    updatePoTotal();
  }
});
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && ev.target.dataset && ev.target.dataset.shop === "q") { ev.preventDefault(); ev.target.dispatchEvent(new Event("change", { bubbles: true })); }
  if ((ev.key === "Enter" || ev.key === " ") && ev.target.tagName === "TR" && ev.target.classList.contains("clickable")) { ev.preventDefault(); ev.target.click(); }
});

render();
