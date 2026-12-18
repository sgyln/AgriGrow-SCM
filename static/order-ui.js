"use strict";

/* Farmer history (F06–F07) and store order workspace (S16–S20).
   This module uses the existing scoped order API; it does not synthesize
   missing events or change the server's authorization and workflow rules. */
const orderUIStatuses = ["Submitted", "Confirmed", "Ready", "Completed", "Cancelled"];
const orderUIOpen = ["Submitted", "Confirmed", "Ready"];
const orderUIActions = {
  confirm: "Confirm order", prepare: "Prepare order", handover: "Complete handover",
  payment: "Record payment", cancel: "Cancel order", return: "Record accepted return"
};

function orderUIState() {
  if (!state.orderWorkspace) {
    state.orderWorkspace = {filters: {}, orderId: null, action: null, lineId: null, pending: {}};
  }
  return state.orderWorkspace;
}
function orderUIStoreRole() {
  return user && ["manager", "staff"].includes(user.role);
}
function orderUIPermitted(o, operation, lineId = null) {
  if (!o || !user) return false;
  if (operation === "cancel") return ["farmer", "manager", "staff"].includes(user.role);
  if (operation === "return") return user.role === "manager" &&
    o.lines.some(l => Number(l.id) === lineId);
  return orderUIStoreRole() && ["confirm","prepare","handover","payment"].includes(operation);
}
function orderUIAllowed(o, operation, lineId = null) {
  if (!orderUIPermitted(o,operation,lineId)) return false;
  if (operation === "cancel") return orderUIOpen.includes(o.status);
  if (operation === "confirm") return o.status === "Submitted";
  if (operation === "prepare") return o.status === "Confirmed";
  if (operation === "handover") return o.status === "Ready";
  if (operation === "payment") return o.payment_status === "Unpaid" && o.status !== "Cancelled";
  if (operation === "return") {
    return user.role === "manager" && o.status === "Completed" &&
      o.lines.some(l => Number(l.id) === lineId && l.qty > l.returned);
  }
  return false;
}
const orderUIPendingKey=(id,operation,lineId)=>id+":"+operation+":"+(lineId||"");
function orderUIPendings(o) {
  return Object.values(orderUIState().pending).filter(p=>p.orderId===Number(o.id) &&
    orderUIPermitted(o,p.operation,p.lineId));
}
function orderUIRecovery(o) {
  const pending=orderUIPendings(o);
  if(!pending.length)return "";
  return '<section class="card ou-recovery"><h2>Unconfirmed order request</h2><p role="status">A previous request has no confirmed response. Review the current record, then retry the original request before taking another action. It cannot create a second operation with the same key.</p>'+
    pending.map(p=>'<div class="lineitem"><strong>'+e(orderUIActions[p.operation])+'</strong>'+
      (p.inFlight?'<span class="muted" role="status">Waiting for response…</span>':
       btn("Recover "+orderUIActions[p.operation].toLowerCase(),p.operation==="return"?"return:"+o.id+":"+p.lineId:"transition:"+o.id+":"+p.operation,"secondary"))+'</div>').join("")+'</section>';
}
function orderUITime(value) {
  if (!value) return "Not recorded";
  const t = new Date(value);
  if (!Number.isFinite(t.getTime())) return "Not recorded";
  return t.toLocaleString("en-PH", {
    timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit"
  });
}
function orderUIDay(value) {
  if (!value) return "";
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return "";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-PH", {
    timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(d).map(p => [p.type, p.value]));
  return parts.year + "-" + parts.month + "-" + parts.day;
}
function orderUIFiltered(orders, filters) {
  const q = String(filters.q || "").trim().toLowerCase();
  return orders.filter(o => {
    const subject = [
      orderRef(o.id), o.id, o.store_id, orderUIStoreRole() ? o.farmer_id : "",
      orderUIStoreRole() ? o.contact : "",
      ...(o.lines || []).flatMap(l => [l.name, l.sku])
    ].filter(x => x != null).join(" ").toLowerCase();
    const day = orderUIDay(o.created);
    return (!q || subject.includes(q)) &&
      (!filters.status || filters.status === o.status) &&
      (!filters.fulfillment || filters.fulfillment === o.fulfillment) &&
      (!filters.payment || filters.payment === o.payment_status) &&
      (!filters.from || (day && day >= filters.from)) &&
      (!filters.to || (day && day <= filters.to));
  });
}
function orderUIList(orders) {
  if (!orders.length) return '<div class="empty">No orders match your filters.</div>';
  const internal = orderUIStoreRole();
  return '<div class="ou-list">' + orders.map(o => {
    const lines = o.lines || [];
    const summary = lines.slice(0, 2).map(l => l.name).join(", ") +
      (lines.length > 2 ? " +" + (lines.length - 2) + " more" : "");
    return `<article class="ou-order-row">
      <div class="ou-order-info"><div class="ou-order-title"><strong>${e(orderRef(o.id))}</strong>${pill(o.status)}</div>
        <p>${e(summary || "No line details")}</p><small>${e(internal ? "Farmer #" + o.farmer_id : "Store #" + o.store_id)} · ${e(date(o.created))}</small></div>
      <div class="ou-order-meta"><small>Fulfillment</small><strong>${e(o.fulfillment)}</strong></div>
      <div class="ou-order-meta"><small>Payment</small>${pill(o.payment_status)}</div>
      <div class="ou-order-meta"><small>Order total</small><strong>${money(o.total)}</strong></div>
      <div class="ou-row-action">${btn("View order", "order:" + o.id, "secondary", "View " + orderRef(o.id))}</div>
    </article>`;
  }).join("") + "</div>";
}
function orderUIQueue(orders, filters) {
  const statuses = [
    ["All orders", orders.length],
    ["Awaiting confirmation", orders.filter(o => o.status === "Submitted").length],
    ["Ready for handover", orders.filter(o => o.status === "Ready").length],
    ["Completed", orders.filter(o => o.status === "Completed").length]
  ];
  const filtered = orderUIFiltered(orders, filters);
  return title(orderUIStoreRole() ? "Orders queue" : "Order history",
    orderUIStoreRole() ? "Review orders, prepare stock and record handover." : "Track your purchases, payment status and fulfillment.") +
    `<div class="ou-workspace">
      <section class="ou-counts" aria-label="Order status summary">${statuses.map(([label,count]) => `<div class="card ou-count"><span>${e(label)}</span><strong>${fmt(count)}</strong></div>`).join("")}</section>
      <section class="card ou-filters">
        <h2>Find orders</h2>
        <form id="ou-filters">
          <div class="ou-filter-grid">
            ${field("Search orders","q","search",filters.q || "","placeholder='Order reference or product'")}
            ${select("Status","status",[["","All statuses"],...orderUIStatuses],filters.status || "")}
            ${select("Fulfillment","fulfillment",[["","All methods"],"Pickup","Delivery"],filters.fulfillment || "")}
            ${select("Payment","payment",[["","All payments"],"Paid","Unpaid"],filters.payment || "")}
            ${field("Created from","from","date",filters.from || "")}
            ${field("Created to","to","date",filters.to || "")}
          </div>
          <div class="ou-filter-footer"><p class="error" id="ou-filter-error" role="alert"></p><button type="reset" class="secondary">Clear filters</button></div>
        </form>
      </section>
      <section class="card ou-results">
        <div class="sectionhead"><h2>Orders</h2><span class="muted" id="ou-results-count" role="status">${fmt(filtered.length)} of ${fmt(orders.length)} orders</span></div>
        <div id="ou-results">${orders.length ? orderUIList(filtered) : '<div class="empty">No orders yet.</div>'}</div>
      </section>
    </div>`;
}
function orderUITimeline(o) {
  if (o.status === "Cancelled") {
    return `<ol class="ou-timeline">
      <li class="ou-done"><span aria-hidden="true" class="ou-step-dot"></span><div><strong>Order submitted</strong><small>${e(orderUITime(o.created))}</small></div></li>
      <li aria-current="step" class="ou-cancelled"><span aria-hidden="true" class="ou-step-dot"></span><div><strong>Cancelled</strong><small>Cancellation time is not recorded separately.</small></div></li>
    </ol>`;
  }
  const steps = orderUIStatuses.slice(0, 4);
  const current = steps.indexOf(o.status);
  return '<ol class="ou-timeline">' + steps.map((step, i) => {
    const labels = ["Order submitted", "Confirmed by store", "Ready for handover", "Completed"];
    const ts = step === "Submitted" ? orderUITime(o.created) :
      step === "Completed" && i <= current ? orderUITime(o.completed_at) :
      i <= current ? "Time not recorded separately" : "Not reached";
    return `<li ${i === current ? 'aria-current="step"' : ""} class="${i === current ? "ou-current" : i < current ? "ou-done" : "ou-waiting"}"><span class="ou-step-dot" aria-hidden="true"></span><div><strong>${labels[i]}</strong><small>${e(ts)}</small></div></li>`;
  }).join("") + '</ol>';
}
function orderUILines(o) {
  const returned = o.status === "Completed";
  return table(["Product","Unit price","Ordered",...(returned ? ["Accepted returns"] : []),"Line total"],
    (o.lines || []).map(l => [
      `<strong>${e(l.name)}</strong><div class="muted">${e(l.sku)} · ${e(l.unit)}</div>`,
      money(l.price), fmt(l.qty), ...(returned ? [fmt(l.returned || 0)] : []), money(l.price * l.qty)
    ]));
}
function orderUIActionButtons(o) {
  if(orderUIPendings(o).length)return '<p class="muted">Resolve the unconfirmed request before starting a new action.</p>';
  const buttons = [];
  for (const operation of ["confirm","prepare","handover","payment","cancel"]) {
    if (!orderUIAllowed(o, operation)) continue;
    buttons.push(btn(operation === "prepare" ? "Mark ready" : orderUIActions[operation],
      "transition:" + o.id + ":" + operation, operation === "cancel" ? "danger" : operation === "payment" ? "secondary" : ""));
  }
  return buttons.length ? buttons.join("") : '<p class="muted">No additional actions are available for this order.</p>';
}
function orderUIDetail(o) {
  const open = orderUIOpen.includes(o.status);
  const returned = (o.lines || []).filter(l => l.returned > 0);
  const eligible = user.role === "manager" && o.status === "Completed" && !orderUIPendings(o).length ?
    (o.lines || []).filter(l => l.qty > l.returned) : [];
  const roleScope = orderUIStoreRole() ? "Farmer #" + o.farmer_id : "Store #" + o.store_id;
  const statusMessage = {
    Submitted: "Stock is reserved for this order. The store must confirm it.",
    Confirmed: "Confirmed. The store can prepare the reserved items.",
    Ready: "Reserved items are ready for handover.",
    Completed: "Stock issue has been recorded.",
    Cancelled: "This order was cancelled before stock issue."
  };
  return title(orderRef(o.id), roleScope + " · Created " + orderUITime(o.created),
    btn("Back to orders", "orderqueue", "secondary")) +
    `<div class="ou-workspace">
      <section class="card ou-detail-top"><div><div class="ou-order-title"><h2>Current status</h2>${pill(o.status)}</div>
      <p>${e(statusMessage[o.status] || "See the latest status above.")}</p></div>
      <div class="ou-latest"><small>Last updated (PHT)</small><strong>${e(orderUITime(o.updated))}</strong></div></section>
      ${orderUIRecovery(o)}
      <div class="ou-detail-grid">
        <div class="ou-detail-left">
          <section class="card"><div class="sectionhead"><h2>Order items</h2><span class="muted">${fmt(o.lines.length)} product lines</span></div>
            ${orderUILines(o)}
            <div class="ou-total"><div><strong>Original order total</strong><small>Price snapshot from order submission</small></div><strong>${money(o.total)}</strong></div>
            ${returned.length ? '<p class="muted ou-note">Accepted returns are tracked separately; the original order total does not change. Refund information is not captured here.</p>' : ""}
          </section>
          <section class="card"><h2>Fulfillment</h2><dl class="ou-dl">
            <div><dt>Method</dt><dd>${e(o.fulfillment)}</dd></div>
            <div><dt>Contact</dt><dd>${e(o.contact || "Not recorded")}</dd></div>
            ${o.fulfillment === "Delivery" ? '<div><dt>Delivery address</dt><dd>' + e(o.address || "Not recorded") + '</dd></div>' : ""}
            ${o.status === "Completed" ? '<div><dt>Handover completed (PHT)</dt><dd>' + e(orderUITime(o.completed_at)) + '</dd></div><div><dt>Handover notes</dt><dd>' + e(o.notes || "None recorded") + '</dd></div>' : ""}
          </dl></section>
          ${eligible.length ? `<section class="card ou-returns"><h2>Accepted returns</h2><p class="muted">Record inspected, accepted stock on completed order lines.</p>
            ${eligible.map(l => `<div class="lineitem"><div><strong>${e(l.name)}</strong><p>${fmt(l.qty - l.returned)} ${e(l.unit)} eligible to return</p></div>${btn("Record return","return:"+o.id+":"+l.id,"secondary","Record return for "+l.name)}</div>`).join("")}</section>` : ""}
        </div>
        <aside class="ou-detail-right">
          <section class="card"><h2>Order progress</h2>${orderUITimeline(o)}</section>
          <section class="card"><div class="sectionhead"><h2>Offline payment</h2>${pill(o.payment_status)}</div><dl class="ou-dl"><div><dt>Method</dt><dd>${e(o.payment_method)}</dd></div></dl>
            <p class="muted">Payment and fulfillment are recorded independently. Online payment is not supported.</p></section>
          <section class="card"><h2>Available actions</h2><div class="ou-action-stack">${orderUIActionButtons(o)}</div></section>
          ${open ? '<p class="muted ou-note">The selected order quantities remain reserved until handover or cancellation.</p>' : ""}
        </aside>
      </div>
    </div>`;
}
function orderUIPreviewLines(o, heading) {
  return `<section class="card ou-action-preview"><h2>${e(heading)}</h2>
    ${o.lines.map(l => `<div class="lineitem"><div><strong>${e(l.name)}</strong><p>${e(l.sku)}</p></div><strong>${fmt(l.qty)} ${e(l.unit)}</strong></div>`).join("")}
  </section>`;
}
function orderUITextarea(label, name, required = false) {
  return `<label class="field">${e(label)}<textarea name="${e(name)}" maxlength="500" ${required ? "required" : ""} rows="4"></textarea><small>Maximum 500 characters.</small></label>`;
}
function orderUIActionScreen(o, op, lineId) {
  const p=orderUIState().pending[orderUIPendingKey(o.id,op,lineId)];
  if(p && orderUIPermitted(o,op,lineId)){
    const line=o.lines.find(l=>l.id===lineId), fields=Object.entries(p.payload).filter(([name])=>name!=="line_id")
      .map(([name,value])=>'<div><dt>'+e(({qty:"Accepted quantity",reason:"Reason",notes:"Notes",payment_status:"Payment status"})[name]||name)+'</dt><dd>'+e(value||"—")+'</dd></div>').join("");
    return title("Recover "+orderUIActions[op].toLowerCase(),orderRef(o.id),btn("Back to order","order:"+o.id,"secondary"))+
      '<section class="card ou-recovery"><h2>Original request</h2><p role="status">The earlier response was not confirmed. The status shown is the current server record, not proof of that request. Retry the exact original request with the same key.</p><dl class="ou-dl"><div><dt>Current status</dt><dd>'+pill(o.status)+'</dd></div>'+
      (line?'<div><dt>Product</dt><dd>'+e(line.name)+'</dd></div>':"")+fields+'</dl><form id="ou-operation-form" class="fields"><p id="ou-operation-error" class="error" role="alert"></p><div class="actions">'+btn("Go back","order:"+o.id,"secondary")+
      '<button type="submit" '+(p.inFlight?'disabled':'')+'>'+(p.inFlight?"Waiting for response…":"Retry same request")+'</button></div></form></section>';
  }
  if (orderUIPendings(o).length) return title("Resolve prior request","Review the order’s unconfirmed request.",btn("Back to order","order:"+o.id,"secondary"))+orderUIRecovery(o);
  if (!orderUIAllowed(o, op, lineId)) return title("Action no longer available", "The order or your role may have changed.",
    btn("Back to " + orderRef(o.id), "order:"+o.id,"secondary")) +
    '<div class="card empty">Review the current order before attempting an action again.</div>';
  let fields = "", intro = "", summary = "", submitLabel = orderUIActions[op];
  if (op === "cancel") {
    intro = "Cancellation releases all reserved stock. This order cannot be reopened.";
    fields = orderUITextarea("Reason for cancellation", "reason", true);
    summary = orderUIPreviewLines(o,"Reserved quantities to be released");
    submitLabel = "Cancel order";
  } else if (op === "confirm") {
    intro = "Confirm the submitted order. The current stock reservation is retained.";
    summary = orderUIPreviewLines(o, "Reserved items");
  } else if (op === "prepare") {
    intro = "Mark this order ready once all items are prepared for pickup or delivery.";
    summary = orderUIPreviewLines(o,"Items to prepare");
    submitLabel = "Mark ready";
  } else if (op === "handover") {
    intro = "Complete the handover when the items have been issued. This reduces on-hand stock and releases the reservation.";
    fields = orderUITextarea("Handover notes (optional)","notes");
    summary = orderUIPreviewLines(o, "Items to issue") + `<section class="card"><h2>Handover details</h2><dl class="ou-dl"><div><dt>Method</dt><dd>${e(o.fulfillment)}</dd></div><div><dt>Contact</dt><dd>${e(o.contact || "Not recorded")}</dd></div>${o.fulfillment === "Delivery" ? '<div><dt>Address</dt><dd>' + e(o.address || "Not recorded") + '</dd></div>' : ""}<div><dt>Payment</dt><dd>${pill(o.payment_status)}</dd></div></dl></section>`;
  } else if (op === "payment") {
    intro = "Record an offline payment after verifying that the payment has been received. No stock is issued by this action.";
    summary = `<section class="card"><h2>Payment summary</h2><dl class="ou-dl"><div><dt>Method</dt><dd>${e(o.payment_method)}</dd></div><div><dt>Original order total</dt><dd>${money(o.total)}</dd></div><div><dt>Current payment status</dt><dd>${pill(o.payment_status)}</dd></div></dl></section>`;
    submitLabel = "Mark as paid";
  } else if (op === "return") {
    const line = o.lines.find(l => Number(l.id) === lineId);
    const max = line.qty - line.returned;
    intro = "Inspect returned items and record only the quantity accepted back into stock. Refunds and rejected-return processing are not captured.";
    fields = field("Accepted quantity", "qty", "number", "1", "required step=1 min=1 max=" + e(max)) +
      orderUITextarea("Inspection result / reason", "reason", true) +
      '<div class="banner" id="ou-return-preview" role="status" data-max="' + e(max) + '" data-unit="' + e(line.unit) + '"></div>';
    summary = `<section class="card"><h2>Return eligibility</h2><dl class="ou-dl"><div><dt>Product</dt><dd>${e(line.name)} · ${e(line.unit)}</dd></div><div><dt>Originally issued</dt><dd>${fmt(line.qty)}</dd></div><div><dt>Previously returned</dt><dd>${fmt(line.returned)}</dd></div><div><dt>Eligible quantity</dt><dd>${fmt(max)}</dd></div></dl></section>`;
  }
  return title(orderUIActions[op], orderRef(o.id), btn("Back to order","order:"+o.id,"secondary")) +
    `<div class="ou-workspace ou-operation-grid"><div class="ou-detail-left">${summary}</div>
     <section class="card ou-operation"><h2>Review and confirm</h2><p>${e(intro)}</p><form id="ou-operation-form" class="fields">
       ${fields}
       <p class="error" id="ou-operation-error" role="alert"></p>
       <div class="actions">${btn("Go back","order:"+o.id,"secondary")}<button type="submit" ${op === "cancel" ? 'class="danger"' : ""}>${e(submitLabel)}</button></div>
     </form></section></div>`;
}

async function orderScreen() {
  if (!["Orders", "Order detail", "Order action"].includes(page)) return null;
  if (!user || !["farmer","manager","staff"].includes(user.role)) throw Error("Orders are unavailable for your role.");
  const view = orderUIState(), requestedPage = page, requestedUser = user;
  const requestedRender = typeof renderId === "number" ? renderId : null;
  const orders = await api("/orders");
  if (user !== requestedUser || page !== requestedPage || state.orderWorkspace !== view ||
      (requestedRender !== null && requestedRender !== renderId)) return null;
  state.orders = orders;
  if (requestedPage === "Orders") return orderUIQueue(orders, view.filters);
  const o = orders.find(x => Number(x.id) === view.orderId);
  if (!o) return title("Order unavailable","This order could not be found in your workspace.",
    btn("Back to orders","orderqueue","secondary")) + '<div class="card empty">Refresh the orders list to check for changes.</div>';
  return page === "Order detail" ? orderUIDetail(o) : orderUIActionScreen(o, view.action, view.lineId);
}
async function orderAction(op,val,other) {
  if (!["order","orderqueue","transition","return"].includes(op)) return false;
  if (!user || !["farmer","manager","staff"].includes(user.role)) throw Error("Orders are unavailable for your role.");
  const view = orderUIState();
  if (dialog.open) dialog.close();
  if (op === "orderqueue") { page = "Orders"; await render(true); return true; }
  if (!Number.isSafeInteger(Number(val)) || Number(val) < 1) throw Error("Invalid order reference.");
  view.orderId = Number(val);
  if (op === "order") {
    view.action = null; view.lineId = null; page = "Order detail";
  } else {
    view.action = op === "return" ? "return" : other;
    if (!Object.prototype.hasOwnProperty.call(orderUIActions,view.action)) throw Error("Invalid order action.");
    view.lineId = op === "return" ? Number(other) : null;
    page = "Order action";
  }
  await render(true);
  return true;
}

function orderBind() {
  const filterForm = document.querySelector("#ou-filters");
  if (filterForm) {
    const view = orderUIState();
    function applyFilters() {
      const filters = Object.fromEntries(new FormData(filterForm));
      if (filters.from && filters.to && filters.from > filters.to) {
        filterForm.querySelector("#ou-filter-error").textContent = "Start date must not be after end date.";
        return;
      }
      filterForm.querySelector("#ou-filter-error").textContent = "";
      view.filters = filters;
      const orders = state.orders || [];
      const visible = orderUIFiltered(orders,filters);
      document.querySelector("#ou-results").innerHTML = orders.length ? orderUIList(visible) : '<div class="empty">No orders yet.</div>';
      document.querySelector("#ou-results-count").textContent = fmt(visible.length) + " of " + fmt(orders.length) + " orders";
    }
    filterForm.addEventListener("submit", event => {event.preventDefault();applyFilters();});
    filterForm.addEventListener("input",applyFilters);
    filterForm.addEventListener("reset",() => {
      // Defaults in a re-rendered form reflect prior filters; reset explicitly.
      queueMicrotask(() => {for (const input of filterForm.elements) if (input.name) input.value = "";applyFilters();});
    });
  }
  const form = document.querySelector("#ou-operation-form");
  if (!form) return;
  const view = orderUIState();
  // Pending payloads are immutable and recovery uses a separate read-only form.
  const preview = form.querySelector("#ou-return-preview");
  if (preview) {
    const updateReturn = () => {
      const qty = form.elements.qty.valueAsNumber;
      const max = Number(preview.dataset.max);
      preview.textContent = Number.isInteger(qty) && qty >= 1 && qty <= max ?
        "Stock increase: " + fmt(qty) + " " + preview.dataset.unit + " · Remaining eligible: " + fmt(max-qty) :
        "Enter a whole quantity from 1 to " + fmt(max) + ".";
    };
    form.addEventListener("input",updateReturn); updateReturn();
  }
  form.addEventListener("submit",async event => {
    event.preventDefault();
    const operation = view.action, orderId = view.orderId, lineId = view.lineId;
    const current = (state.orders || []).find(x => Number(x.id) === orderId);
    const error = form.querySelector("#ou-operation-error");
    error.textContent = "";
    const pendingKey=orderUIPendingKey(orderId,operation,lineId);
    const saved=view.pending[pendingKey];
    if(saved?.inFlight)return;
    if(!orderUIPermitted(current,operation,lineId) ||
       (!saved && (!orderUIAllowed(current,operation,lineId) || orderUIPendings(current).length))){
      error.textContent="This action is no longer available. Review the order.";return;
    }
    const values=Object.fromEntries(new FormData(form));
    let payload={};
    if(operation==="cancel")payload={reason:values.reason};
    if(operation==="handover")payload={notes:values.notes||""};
    if(operation==="payment")payload={payment_status:"Paid"};
    if(operation==="return")payload={line_id:lineId,qty:Number(values.qty),reason:values.reason};
    const request=saved||{orderId,operation,lineId,key:key(),payload};
    view.pending[pendingKey]=request;request.inFlight=true;
    const requestUser=user,requestState=state;
    const sameSession=()=>user===requestUser&&state===requestState;
    const sameDetail=()=>sameSession()&&page==="Order detail"&&view.orderId===orderId;
    const submit=form.querySelector('[type="submit"]'),controls=[...form.elements],label=submit.textContent;
    controls.forEach(c=>c.disabled=true);submit.textContent="Saving…";
    try {
      await api("/orders/"+orderId+"/"+operation,"POST",request.payload,request.key);
      delete view.pending[pendingKey];
      if(!sameSession())return;
      if(form.isConnected||sameDetail()){
        page="Order detail";view.orderId=orderId;view.action=null;view.lineId=null;
        toast(orderUIActions[operation]+" · saved");await render(true);
      }else toast(orderUIActions[operation]+" · saved");
    } catch(err) {
      request.inFlight=false;
      if(!sameSession())return;
      const definitive=Number.isInteger(err.status)&&err.status>=400&&err.status<500&&![408,429].includes(err.status);
      if(definitive){
        delete view.pending[pendingKey];
        if(form.isConnected && !saved && err.status===422){
          error.textContent=err.message;controls.forEach(c=>c.disabled=false);submit.textContent=label;return;
        }
        if(form.isConnected||sameDetail()){
          page="Order detail";view.orderId=orderId;view.action=null;view.lineId=null;
          toast("Request rejected. Review the refreshed order: "+err.message);await render(true);
        }
        return;
      }
      // A network/proxy failure or 5xx does not establish whether the write
      // happened. Keep exactly the original request; do not enable a fresh action.
      if(form.isConnected||sameDetail()){
        toast("Order request not confirmed. Recover the same request.");
        page="Order detail";view.orderId=orderId;view.action=null;view.lineId=null;
        await render(true);
      }
    }
  });
}
