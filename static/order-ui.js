"use strict";

/* Farmer history (F06–F07) and store order workspace (S16–S20).
   This module uses the existing scoped order API; it does not synthesize
   missing events or change the server's authorization and workflow rules. */
const orderUIStatuses = ["Submitted", "Confirmed", "Ready", "Completed", "Cancelled"];
const orderUIOpen = ["Submitted", "Confirmed", "Ready"];
const orderUIHistoryPageSize = 10;
const orderUIActions = {
  confirm: "Confirm order", prepare: "Prepare order", handover: "Complete handover",
  payment: "Record payment", cancel: "Cancel order", return: "Record accepted return"
};

function orderUIState() {
  if (!state.orderWorkspace) {
    state.orderWorkspace = {filters: {}, historyPage: 1, orderId: null, trackingId: null, action: null, lineId: null, pending: {}};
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
  return Object.values(orderUIState().pending).filter(p=>p.orderId===Number(o.id));
}
function orderUIRecovery(o) {
  const pending=orderUIPendings(o);
  if(!pending.length)return "";
  return '<section class="card ou-recovery"><h2>Unconfirmed order request</h2><p role="status">A previous request has no confirmed response. Review the current record, then retry the original request before taking another action. The same key prevents duplicate operations under the current API. Keep this tab open; recovery is in memory and is lost on reload or sign-out.</p>'+
    pending.map(p=>'<div class="lineitem"><strong>'+e(orderUIActions[p.operation])+'</strong>'+
      (!orderUIPermitted(o,p.operation,p.lineId)||!orderUIIdentity(o,p.before)?'<span class="muted" role="status">Recovery unavailable: original order details do not match. Refresh and review the order.</span>':p.inFlight?'<span class="muted" role="status">Waiting for response…</span>':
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
// Validate scoped order records before creating counts, previews or actionable
// links. Queue/history and selected detail have separate response contracts.
function orderUIValid(rows) {
  const id=x=>Number.isSafeInteger(x)&&x>0, amount=x=>Number.isSafeInteger(x)&&x>=0;
  const required=x=>typeof x==="string"&&x.trim().length>0;
  const time=x=>required(x)&&/T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(x)&&Number.isFinite(new Date(x).getTime());
  if (!user || !["farmer","staff","manager"].includes(user.role) ||
      (orderUIStoreRole()?!id(user.store_id):!id(user.id)) || !Array.isArray(rows)) return false;
  const orders=new Set(), lines=new Set();
  return rows.every(o=>{
    if(!o||!id(o.id)||orders.has(o.id)||!id(o.store_id)||!id(o.farmer_id)||
      (orderUIStoreRole()?o.store_id!==user.store_id:o.farmer_id!==user.id)||
      !orderUIStatuses.includes(o.status)||!["Pickup","Delivery"].includes(o.fulfillment)||
      !["Paid","Unpaid"].includes(o.payment_status)||!["Cash","Bank transfer"].includes(o.payment_method)||
      // Local demo seed pickups omit contact/address; transitions retain null.
      // Production still requires the written order contact and address contract.
      (!required(o.contact)&&!(config.demo===true&&o.fulfillment==="Pickup"&&o.contact===null))||
      (typeof o.address!=="string"&&!(config.demo===true&&o.fulfillment==="Pickup"&&o.address===null))||
      (o.fulfillment==="Delivery"&&!required(o.address))||
      typeof o.notes!=="string"||!time(o.created)||!time(o.updated)||
      (o.status==="Completed"?!time(o.completed_at):o.completed_at!=null)||
      !amount(o.total)||!Array.isArray(o.lines)||!o.lines.length) return false;
    orders.add(o.id);let total=0n;const listings=new Set();
    for(const l of o.lines){
      if(!l||!id(l.id)||lines.has(l.id)||l.order_id!==o.id||!id(l.listing_id)||listings.has(l.listing_id)||
        !required(l.name)||!required(l.sku)||!required(l.unit)||!id(l.qty)||!amount(l.price)||
        !amount(l.returned)||l.returned>l.qty) return false;
      lines.add(l.id);listings.add(l.listing_id);total+=BigInt(l.qty)*BigInt(l.price);
    }
    return total===BigInt(o.total);
  });
}
// These are the immutable fields of the current order and order-line contract.
// Payment, status, notes, timestamps and accepted-return counters may advance.
function orderUIIdentity(a,b){
 if(!orderUIValid([a])||!orderUIValid([b])||!["id","store_id","farmer_id","fulfillment","payment_method","contact","address","total","created"].every(k=>a[k]===b[k])||a.lines.length!==b.lines.length)return false;
 const lines=new Map(a.lines.map(l=>[l.id,l]));
 return b.lines.every(old=>{const l=lines.get(old.id);return !!l&&["id","order_id","listing_id","name","sku","unit","qty","price"].every(k=>l[k]===old[k]);});
}
const orderUINext={
 Submitted:["Submitted","Confirmed","Ready","Completed","Cancelled"],Confirmed:["Confirmed","Ready","Completed","Cancelled"],
 Ready:["Ready","Completed","Cancelled"],Completed:["Completed"],Cancelled:["Cancelled"]
};
function orderUIConsistent(o){
 return Date.parse(o.created)<=Date.parse(o.updated)&&(o.status==="Completed"?Date.parse(o.created)<=Date.parse(o.completed_at)&&Date.parse(o.completed_at)<=Date.parse(o.updated):o.lines.every(l=>l.returned===0));
}
// A selected detail is one complete order, not a queue or a truncated
// projection. Correlate the requested ID and strict record/line shape before
// exposing contact, product details or operation controls for this selection.
const orderUISelectedId=id=>Number.isInteger(id)&&id>0&&id<=2147483647;
function orderUISelectedValid(o,id){
 const exact=(record,keys)=>!!record&&typeof record==="object"&&!Array.isArray(record)&&
   Object.keys(record).length===keys.length&&keys.every(k=>Object.hasOwn(record,k));
 return orderUISelectedId(id)&&exact(o,["id","store_id","farmer_id","status","fulfillment","payment_method","payment_status",
   "contact","address","total","created","updated","completed_at","notes","lines"])&&o.id===id&&
   Array.isArray(o.lines)&&o.lines.every(l=>exact(l,["id","order_id","listing_id","name","sku","unit","qty","price","returned"]))&&
   orderUIValid([o])&&orderUIConsistent(o);
}
function orderUIProgress(a,b){
 if(!orderUIIdentity(a,b)||!orderUIConsistent(a)||!orderUIConsistent(b)||!orderUINext[b.status].includes(a.status)||Date.parse(a.updated)<Date.parse(b.updated))return false;
 if(b.status==="Completed"&&(a.completed_at!==b.completed_at||a.notes!==b.notes))return false;
 if(b.status!=="Completed"&&a.status==="Completed"&&Date.parse(a.completed_at)<Date.parse(b.updated))return false;
 if(a.status!=="Completed"&&a.notes!==b.notes)return false;
 return b.lines.every(l=>a.lines.find(x=>x.id===l.id).returned>=l.returned);
}
// Python str.strip() is the server's nonempty-reason check. Keep the exact
// original input (not a trimmed body) for server idempotency fingerprints.
const orderUITrim=v=>v.replace(/^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g,"");
const orderUIReasonValid=v=>typeof v==="string"&&v.length<=500&&!!orderUITrim(v);
function orderUIRequestValid(r){
 if(!r||!orderUISelectedValid(r.before,r.orderId)||!orderUIAllowed(r.before,r.operation,r.lineId)||!r.payload||typeof r.key!=="string"||!r.key)return false;
 if(r.operation!=="return"&&r.lineId!=null)return false;
 const p=r.payload,keys=(...expected)=>Object.keys(p).length===expected.length&&expected.every(k=>Object.hasOwn(p,k));
 if(r.operation==="cancel")return keys("reason")&&orderUIReasonValid(p.reason);
 if(r.operation==="handover")return keys("notes")&&typeof p.notes==="string"&&p.notes.length<=500;
 if(r.operation==="payment")return keys("payment_status")&&p.payment_status==="Paid";
 if(r.operation==="return"){
  const l=r.before.lines.find(x=>x.id===r.lineId);
  return keys("line_id","qty","reason")&&p.line_id===r.lineId&&Number.isSafeInteger(p.qty)&&p.qty>=1&&p.qty<=2147483647&&p.qty<=l.qty-l.returned&&orderUIReasonValid(p.reason);
 }
 return ["confirm","prepare"].includes(r.operation)&&keys();
}
function orderUIAcknowledged(ack,r){
 if(!orderUIRequestValid(r)||!orderUISelectedValid(ack,r.orderId)||!orderUIProgress(ack,r.before))return false;
 const target={confirm:"Confirmed",prepare:"Ready",handover:"Completed",cancel:"Cancelled",return:"Completed"}[r.operation];
 if(target&&ack.status!==target)return false;
 if(r.operation==="handover"&&(ack.notes!==r.payload.notes||Date.parse(ack.completed_at)<Date.parse(r.before.updated)||ack.lines.some(l=>l.returned!==0)))return false;
 if(r.operation==="payment"&&ack.payment_status!=="Paid")return false;
 if(r.operation==="return"){
  const before=r.before.lines.find(l=>l.id===r.lineId),line=ack.lines.find(l=>l.id===r.lineId);
  // Concurrent returns can legitimately increase the cumulative total. This
  // API exposes no unique movement/request identifier, so the counter is
  // corroboration of a matching acknowledgement, not standalone proof.
  if(line.returned<before.returned+r.payload.qty)return false;
 }
 return true;
}
function orderUIVerified(ack,fresh,r){
 if(!orderUIAcknowledged(ack,r)||!orderUISelectedValid(fresh,r.orderId))return false;
 return orderUIProgress(fresh,ack)&&(r.operation!=="payment"||fresh.payment_status==="Paid");
}
const orderUIMoney=price=>{
  const cents=BigInt(price);
  return "₱"+new Intl.NumberFormat("en-PH").format(cents/100n)+"."+String(cents%100n).padStart(2,"0");
};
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
      <div class="ou-order-meta"><small>Order total</small><strong>${orderUIMoney(o.total)}</strong></div>
      <div class="ou-row-action">${btn("View order", "order:" + o.id, "secondary", "View " + orderRef(o.id))}</div>
    </article>`;
  }).join("") + "</div>";
}
function orderUIStoreTable(orders) {
  return table(["Order / products","Customer","Created (PHT)","Order total","Status / fulfillment","Action"],orders.map(o=>{
    const summary=o.lines.slice(0,2).map(l=>l.name).join(", ")+(o.lines.length>2?" +"+(o.lines.length-2)+" more":"");
    return [
      `<strong>${e(orderRef(o.id))}</strong><div class="muted ou-product-summary">${e(summary)}</div>`,
      e("Farmer #"+o.farmer_id),e(date(o.created)),e(orderUIMoney(o.total)),
      `${pill(o.status)}<div class="ou-queue-secondary">${e(o.fulfillment)} · ${e(o.payment_status)}</div>${o.fulfillment==="Delivery"&&o.status==="Completed"?`<small class="ou-delivery-time">Handover recorded (PHT): ${e(orderUITime(o.completed_at))}</small>`:""}`,
      `<div class="ou-table-actions"><button type="button" class="secondary" data-ou-track="${o.id}" aria-label="Track ${e(orderRef(o.id))}" aria-pressed="${orderUIState().trackingId===o.id}">Track</button>${btn("View order","order:"+o.id,"secondary","View "+orderRef(o.id))}</div>`
    ];
  }));
}
// F06/S16 use bounded, role-scoped server pages. Selected details and
// post-write proof remain independent /orders/{id} reads.
function orderUIHistoryFilters(filters){
  return {status:filters.status||"All",search:orderUITrim(String(filters.q||"")),start:filters.from||"",end:filters.to||"",fulfillment:filters.fulfillment||"",payment:filters.payment||""};
}
function orderUIHistoryInvalid(filters){return !!(filters.from&&filters.to&&filters.from>filters.to);}
function orderUIHistoryEndpoint(filters,requested){
  const args={...orderUIHistoryFilters(filters),page:requested};
  return (orderUIStoreRole()?"/orders/queue?":"/orders/history?")+Object.entries(args).map(([k,v])=>encodeURIComponent(k)+"="+encodeURIComponent(v)).join("&");
}
function orderUIHistoryValid(result,filters,requested){return orderUIPageValid(result,filters,requested,false);}
function orderUIQueueValid(result,filters,requested){return orderUIPageValid(result,filters,requested,true);}
function orderUIPageValid(result,filters,requested,store){
  const exact=(o,keys)=>!!o&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
  const count=n=>Number.isSafeInteger(n)&&n>=0;
  const expected=orderUIHistoryFilters(filters), statuses=["All",...orderUIStatuses];
  const scope=store?"store_id":"farmer_id", keys=[scope,"total","counts","count","page","page_size","filters","items",...(store?["delivery"]:[])];
  if((store?!orderUIStoreRole():user?.role!=="farmer")||!Number.isSafeInteger(requested)||requested<1||
    !exact(result,keys)||result[scope]!==user[store?"store_id":"id"]||
    !count(result.total)||!count(result.count)||result.count>result.total||result.page_size!==orderUIHistoryPageSize||
    !exact(result.counts,statuses)||!statuses.every(k=>count(result.counts[k]))||result.counts.All!==result.total||
    orderUIStatuses.reduce((n,k)=>n+BigInt(result.counts[k]),0n)!==BigInt(result.total)||
    !exact(result.filters,Object.keys(expected))||!Object.keys(expected).every(k=>expected[k]===result.filters[k])||
    result.count>result.counts[expected.status]||
    (!expected.search&&!expected.start&&!expected.end&&!expected.fulfillment&&!expected.payment&&result.count!==result.counts[expected.status]))return false;
  const pages=Math.max(1,Math.ceil(result.count/orderUIHistoryPageSize));
  if(result.page!==Math.min(requested,pages)||!orderUIValid(result.items)||
    result.items.length!==Math.min(orderUIHistoryPageSize,Math.max(0,result.count-(result.page-1)*orderUIHistoryPageSize)))return false;
  if(store){
    const d=result.delivery;
    if(!exact(d,["ready","completed_today","day"])||!count(d.ready)||!count(d.completed_today)||
      d.ready>result.counts.Ready||d.completed_today>result.counts.Completed||
      typeof d.day!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(d.day)||
      !Number.isFinite(Date.parse(d.day))||new Date(d.day).toISOString().slice(0,10)!==d.day||
      !result.items.every(o=>orderUISelectedValid(o,o.id)))return false;
    if(!expected.search&&!expected.start&&!expected.end&&!expected.fulfillment&&!expected.payment){
      // For a pure status filter, the global status distribution determines
      // the exact rank mix at this page offset.
      const start=(result.page-1)*orderUIHistoryPageSize,end=start+result.items.length;
      let cursor=0;
      for(const status of orderUIStatuses){
        const size=expected.status==="All"||expected.status===status?result.counts[status]:0;
        const overlap=Math.max(0,Math.min(end,cursor+size)-Math.max(start,cursor));
        if(result.items.filter(o=>o.status===status).length!==overlap)return false;
        cursor+=size;
      }
    }
    const observedReady=result.items.filter(o=>o.fulfillment==="Delivery"&&o.status==="Ready").length;
    const observedCompleted=result.items.filter(o=>o.fulfillment==="Delivery"&&o.status==="Completed"&&orderUIDay(o.completed_at)===d.day).length;
    // Counts must agree exactly when this page covers the entire store; on
    // a partial/filtered page the observed subset is only a lower bound.
    if(observedReady>d.ready||observedCompleted>d.completed_today||
      (result.items.length===result.total&&(observedReady!==d.ready||observedCompleted!==d.completed_today)))return false;
  }
  const q=expected.search.toLowerCase();
  return orderUIStatuses.every(k=>result.items.filter(o=>o.status===k).length<=result.counts[k])&&
    result.items.every((o,i)=>{
      const fields=[orderRef(o.id),String(o.id),String(o.store_id),...(store?[String(o.farmer_id),o.contact??""]:[]),...o.lines.flatMap(l=>[l.name,l.sku])];
      const day=orderUIDay(o.created);
      const prev=result.items[i-1],rank=store&&prev?orderUIStatuses.indexOf(o.status)-orderUIStatuses.indexOf(prev.status):0;
      return (i===0||rank>0||(rank===0&&prev.id>o.id))&&(!q||fields.some(v=>v.toLowerCase().includes(q)))&&
        (expected.status==="All"||o.status===expected.status)&&(!expected.fulfillment||o.fulfillment===expected.fulfillment)&&
        (!expected.payment||o.payment_status===expected.payment)&&(!expected.start||day>=expected.start)&&(!expected.end||day<=expected.end);
    });
}
function orderUIHistoryResults(history,filters){
  if(orderUIHistoryInvalid(filters))return {invalid:true,paging:null,countLabel:"Invalid date range",html:'<div class="empty">Enter a valid date range to display orders.</div>'};
  if(!history)return {invalid:false,paging:null,countLabel:"Order history unavailable",html:'<div class="empty">Order history unavailable. <button type="button" class="secondary" data-ou-history-retry>Retry</button></div>'};
  const {page:number,count,total,items}=history,offset=(number-1)*orderUIHistoryPageSize;
  const paging={number,pages:Math.max(1,Math.ceil(count/orderUIHistoryPageSize)),start:count?offset+1:0,end:offset+items.length,rows:items};
  return {invalid:false,paging,countLabel:count?"Showing "+fmt(paging.start)+"–"+fmt(paging.end)+" of "+fmt(count)+" matching orders · "+fmt(total)+" total":fmt(count)+" of "+fmt(total)+" orders",
    html:!total?'<div class="empty">No orders yet.</div>':!count?'<div class="empty">No orders match your filters.</div>':orderUIList(items)+orderUIHistoryPager(paging)};
}
function orderUIHistoryPager(paging){
  if(paging.pages<=1)return "";
  return `<nav class="ou-history-pager" aria-label="${orderUIStoreRole()?"Order queue pages":"Order history pages"}"><button type="button" class="secondary" data-ou-page="previous" ${paging.number===1?"disabled":""}>Previous</button><span>Page ${paging.number} of ${paging.pages}</span><button type="button" class="secondary" data-ou-page="next" ${paging.number===paging.pages?"disabled":""}>Next</button></nav>`;
}
function orderUIQueueResults(queue,filters){
  const view=orderUIState(), invalid=orderUIHistoryInvalid(filters);
  if(invalid||!queue){
    view.trackingId=null;
    return {visible:[],selected:null,invalid,paging:null,countLabel:invalid?"Invalid date range":"Order queue unavailable",
      html:invalid?'<div class="empty">Enter a valid date range to display orders.</div>':
        '<div class="empty">Order queue unavailable. <button type="button" class="secondary" data-ou-history-retry>Retry</button></div>'};
  }
  const {page:number,count,total,items:visible}=queue,offset=(number-1)*orderUIHistoryPageSize;
  const paging={number,pages:Math.max(1,Math.ceil(count/orderUIHistoryPageSize)),start:count?offset+1:0,end:offset+visible.length,rows:visible};
  const selected=visible.find(o=>o.id===view.trackingId)||visible[0]||null;
  view.trackingId=selected?.id??null;
  return {visible,selected,invalid:false,paging,countLabel:count?"Showing "+fmt(paging.start)+"–"+fmt(paging.end)+" of "+fmt(count)+" matching orders · "+fmt(total)+" total":fmt(count)+" of "+fmt(total)+" orders",
    html:!total?'<div class="empty">No orders yet.</div>':!count?'<div class="empty">No orders match your filters.</div>':orderUIStoreTable(visible)+orderUIHistoryPager(paging)};
}
function orderUITracking(o){
  if(!o)return '<h2>Order tracking</h2><div class="empty">No order selected.</div>';
  return `<div class="sectionhead"><h2>Order tracking</h2>${pill(o.status)}</div>
    <p class="ou-track-ref"><strong>${e(orderRef(o.id))}</strong> · ${e("Farmer #"+o.farmer_id)}</p>
    <p class="muted">${e(o.fulfillment)} · ${e(o.payment_status)}</p>
    ${orderUITimeline(o)}
    ${o.fulfillment==="Delivery"?'<p class="muted ou-note">Dispatch and in-transit tracking are not available. Progress reflects recorded store events only.</p>':""}
    <p class="muted ou-note">Last updated (PHT): ${e(orderUITime(o.updated))}</p>
    ${btn("Open order workspace","order:"+o.id,"secondary","Open workspace "+orderRef(o.id))}`;
}
// Delivery management in the current release is the manual order handover
// workflow, not a separate dispatch, carrier, or proof-of-delivery service.
function orderUIDeliverySummary(queue,filters){
  if(!orderUIStoreRole()||filters.fulfillment!=="Delivery")return "";
  const delivery=queue?.delivery;
  const metrics=[
    ["ready","Ready for handover",delivery?fmt(delivery.ready):"Unavailable","Prepared; dispatch is not recorded"],
    ["transit","Out for delivery","Unavailable","No dispatch or in-transit events"],
    ["completed-today","Completed today",delivery?fmt(delivery.completed_today):"Unavailable",delivery?"Recorded manual handovers · "+delivery.day+" (PHT)":"Recorded manual handovers (PHT)"],
    ["delayed","Delayed","Unavailable","No promised delivery time"]
  ];
  return `<div class="ou-delivery-heading"><h2>Manual delivery overview</h2><p class="muted">Store-wide delivery orders. Counts use recorded order status and handover time, not driver or customer confirmation.</p></div>
    <div class="ou-counts" aria-label="Manual delivery summary">
      ${metrics.map(([key,label,value,note])=>`<div class="card ou-count ou-delivery-metric" data-ou-delivery-metric="${key}"><span>${e(label)}</span><strong>${e(value)}</strong><small>${e(note)}</small></div>`).join("")}
    </div>
    <p class="muted ou-delivery-note">Dispatch records, delivery staff assignment, promised times, GPS tracking and proof of delivery are not available. Open an order to review its contact, address and permitted handover actions.</p>`;
}
function orderUIQueue(filters, history=null) {
  const store=orderUIStoreRole();
  const statuses=store?[
    ["Awaiting confirmation","Submitted","Submitted orders"],
    ["Processing","Confirmed","Confirmed; prepare items"],
    ["Ready for handover","Ready","Pickup or delivery handover"],
    ["Completed","Completed","Recorded handovers · all time"]
  ]:[
    ["All orders","",null],["Submitted","Submitted",null],["Confirmed","Confirmed",null],
    ["Ready for handover","Ready",null],["Completed","Completed",null],["Cancelled","Cancelled",null]
  ];
  const result=store?orderUIQueueResults(history,filters):orderUIHistoryResults(history,filters);
  const summary=statuses.map(([label,status,note])=>{
    const count=history?.counts[status||"All"];
    const body=`<span>${e(label)}</span><strong>${count==null?"—":fmt(count)}</strong>${note?`<small>${e(note)}</small>`:""}`;
    return `<button type="button" class="card ou-count ou-shortcut" data-ou-status="${e(status)}" aria-pressed="${(filters.status||"")===status}">${body}</button>`;
  }).join("");
  return title(store ? "Orders queue" : "Order history",
    store ? "Review orders, prepare stock and record handover." : "Track your purchases, payment status and fulfillment.",
    store?`<div class="actions ou-queue-actions"><button type="button" class="secondary" data-ou-delivery aria-pressed="${filters.fulfillment==="Delivery"}">Delivery orders</button>${btn("Refresh","reload","secondary")}</div>`:btn("Refresh","order-refresh","secondary")) +
    `<div class="ou-workspace">
      <section class="ou-counts ${store?"":"ou-history-counts"}" aria-label="Order status summary">${summary}</section>
      ${store?`<section id="ou-delivery-summary" class="ou-delivery-summary" aria-label="Manual delivery overview" ${filters.fulfillment==="Delivery"?"":"hidden"}>${orderUIDeliverySummary(history,filters)}</section>`:""}
      <section class="card ou-filters">
        <h2>Find orders</h2>
        <p class="muted ou-history-filter-note">Status counts include all ${store?"store orders":"your orders"}. Date filters use Philippine time. Pages refresh from current records.</p>
        <form id="ou-filters">
          <div class="ou-filter-grid">
            ${field("Search orders","q","search",filters.q || "", "maxlength=200 placeholder='Order reference or product'")}
            ${select("Status","status",[["","All statuses"],...orderUIStatuses],filters.status || "")}
            ${select("Fulfillment","fulfillment",[["","All methods"],"Pickup","Delivery"],filters.fulfillment || "")}
            ${select("Payment","payment",[["","All payments"],"Paid","Unpaid"],filters.payment || "")}
            ${field("Created from","from","date",filters.from || "")}
            ${field("Created to","to","date",filters.to || "")}
          </div>
          <div class="ou-filter-footer"><p class="error" id="ou-filter-error" role="alert">${result.invalid?"Start date must not be after end date.":""}</p><button type="reset" class="secondary">Clear filters</button></div>
        </form>
      </section>
      <div class="${store?"ou-queue-grid":""}">
        <section class="card ou-results">
          <div class="sectionhead"><h2>Orders</h2><span class="muted" id="ou-results-count" role="status" tabindex="-1">${e(result.countLabel)}</span></div>
          <div id="ou-results">${result.html}</div>
        </section>
        ${store?`<aside class="card ou-tracking" id="ou-tracking" tabindex="-1" aria-label="Order tracking preview">${orderUITracking(result.selected)}</aside>`:""}
      </div>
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
  if(user.role==="farmer")return `<ul class="ou-farmer-items">${o.lines.map(l=>`<li><div class="ou-item-name"><strong>${e(l.name)}</strong><small>${e(l.sku)} · ${e(l.unit)}</small></div><dl class="ou-item-facts"><div><dt>Unit price</dt><dd>${orderUIMoney(l.price)}</dd></div><div><dt>Ordered</dt><dd>${fmt(l.qty)} ${e(l.unit)}</dd></div>${returned?`<div><dt>Accepted returns</dt><dd>${fmt(l.returned)} ${e(l.unit)}</dd></div>`:""}<div><dt>Line total</dt><dd>${orderUIMoney(BigInt(l.price)*BigInt(l.qty))}</dd></div></dl></li>`).join("")}</ul>`;
  return table(["Product","Unit price","Ordered",...(returned ? ["Accepted returns"] : []),"Line total"],
    (o.lines || []).map(l => [
      `<strong>${e(l.name)}</strong><div class="muted">${e(l.sku)} · ${e(l.unit)}</div>`,
      orderUIMoney(l.price), fmt(l.qty), ...(returned ? [fmt(l.returned || 0)] : []), orderUIMoney(BigInt(l.price) * BigInt(l.qty))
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
  const farmer=user.role==="farmer";
  const farmerStatus={
    Submitted:"Your requested stock is reserved; the store still needs to confirm your order.",
    Confirmed:"The store has confirmed your order and can prepare your reserved items.",
    Ready:o.fulfillment==="Pickup"?"Your items are ready for pickup.":"Your items are ready for manual delivery handover.",
    Completed:"The store has recorded your completed handover.",
    Cancelled:"Your order was cancelled before stock issue."
  };
  const returnGuidance=farmer&&o.status==="Completed"?
    (o.lines.some(l=>l.returned<l.qty)?"Contact the store to ask about a return. Farmer return requests and refund status are not available here.":"All ordered quantities are recorded as accepted returns. Refund status is not available here."):"";
  return title(orderRef(o.id), roleScope + " · Created " + orderUITime(o.created)+" (PHT)",
    farmer?`<div class="actions">${btn("Refresh status","order-refresh","secondary")}${btn("Back to orders","orderqueue","secondary")}</div>`:btn("Back to orders", "orderqueue", "secondary")) +
    `<div class="ou-workspace">
      <section class="card ou-detail-top"><div><div class="ou-order-title"><h2>Current status</h2>${pill(o.status)}</div>
      <p>${e((farmer?farmerStatus:statusMessage)[o.status] || "See the latest status above.")}</p></div>
      <div class="ou-latest"><small>Last updated (PHT)</small><strong>${e(orderUITime(o.updated))}</strong></div></section>
      ${orderUIRecovery(o)}
      <div class="ou-detail-grid">
        <div class="ou-detail-left">
          <section class="card"><div class="sectionhead"><h2>Order items</h2><span class="muted">${fmt(o.lines.length)} product lines</span></div>
            ${orderUILines(o)}
            <div class="ou-total"><div><strong>Original order total</strong><small>Price snapshot from order submission</small></div><strong>${orderUIMoney(o.total)}</strong></div>
            ${returned.length ? '<p class="muted ou-note">Accepted returns are tracked separately; the original order total does not change. Refund information is not captured here.</p>' : ""}
          </section>
          <section class="card"><h2>Fulfillment</h2><dl class="ou-dl">
            <div><dt>Method</dt><dd>${e(o.fulfillment)}</dd></div>
            <div><dt>Contact</dt><dd>${e(o.contact || "Not recorded")}</dd></div>
            ${o.fulfillment === "Delivery" ? '<div><dt>Delivery address</dt><dd>' + e(o.address || "Not recorded") + '</dd></div>' : ""}
            ${o.status === "Completed" ? '<div><dt>Handover completed (PHT)</dt><dd>' + e(orderUITime(o.completed_at)) + '</dd></div><div><dt>Handover notes</dt><dd>' + e(o.notes || "None recorded") + '</dd></div>' : ""}
          </dl>${o.fulfillment==="Delivery"?'<p class="muted ou-note">Manual delivery: only recorded order progress and completed handover are available. Dispatch, staff assignment, GPS tracking and proof of delivery are not recorded.</p>':""}</section>
          ${eligible.length ? `<section class="card ou-returns"><h2>Accepted returns</h2><p class="muted">Record inspected, accepted stock on completed order lines.</p>
            ${eligible.map(l => `<div class="lineitem"><div><strong>${e(l.name)}</strong><p>${fmt(l.qty - l.returned)} ${e(l.unit)} eligible to return</p></div>${btn("Record return","return:"+o.id+":"+l.id,"secondary","Record return for "+l.name)}</div>`).join("")}</section>` : ""}
        </div>
        <aside class="ou-detail-right">
          <section class="card"><h2>Order progress</h2>${orderUITimeline(o)}</section>
          <section class="card"><div class="sectionhead"><h2>Offline payment</h2>${pill(o.payment_status)}</div><dl class="ou-dl"><div><dt>Method</dt><dd>${e(o.payment_method)}</dd></div></dl>
            <p class="muted">Payment and fulfillment are recorded independently. Online payment is not supported.</p></section>
          <section class="card"><h2>Available actions</h2><div class="ou-action-stack">${orderUIActionButtons(o)}</div>${returnGuidance?`<p class="muted ou-note">${e(returnGuidance)}</p>`:""}</section>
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
  if(p && orderUIPermitted(o,op,lineId)&&orderUIIdentity(o,p.before)){
    const line=o.lines.find(l=>l.id===lineId), fields=Object.entries(p.payload).filter(([name])=>name!=="line_id")
      .map(([name,value])=>'<div><dt>'+e(({qty:"Accepted quantity",reason:"Reason",notes:"Notes",payment_status:"Payment status"})[name]||name)+'</dt><dd>'+e(value||"—")+'</dd></div>').join("");
    return title("Recover "+orderUIActions[op].toLowerCase(),orderRef(o.id),btn("Back to order","order:"+o.id,"secondary"))+
      '<section class="card ou-recovery"><h2>Original request</h2><p role="status">The earlier response was not confirmed. The status shown is the current server record, not proof of that request. Retry the exact original request with the same key. A rejected retry does not establish that the original request failed.</p><dl class="ou-dl"><div><dt>Current status</dt><dd>'+pill(o.status)+'</dd></div>'+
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
    if(o.fulfillment==="Delivery"){
      intro = "Record a manual delivery handover only after the customer has actually received the items. This posts stock issue and releases the reservation; it does not record dispatch, delivery staff or proof of delivery. Payment remains independent.";
      fields += '<label class="ou-handover-confirm"><input type="checkbox" name="confirm_handover" value="yes" required> <span>I confirm the items have been handed over to the customer and understand that stock will be issued.</span></label>';
    }
    summary = orderUIPreviewLines(o, "Items to issue") + `<section class="card"><h2>Handover details</h2><dl class="ou-dl"><div><dt>Method</dt><dd>${e(o.fulfillment)}</dd></div><div><dt>Contact</dt><dd>${e(o.contact || "Not recorded")}</dd></div>${o.fulfillment === "Delivery" ? '<div><dt>Address</dt><dd>' + e(o.address || "Not recorded") + '</dd></div>' : ""}<div><dt>Payment</dt><dd>${pill(o.payment_status)}</dd></div></dl></section>`;
  } else if (op === "payment") {
    intro = "Record an offline payment after verifying that the payment has been received. No stock is issued by this action.";
    summary = `<section class="card"><h2>Payment summary</h2><dl class="ou-dl"><div><dt>Method</dt><dd>${e(o.payment_method)}</dd></div><div><dt>Original order total</dt><dd>${orderUIMoney(o.total)}</dd></div><div><dt>Current payment status</dt><dd>${pill(o.payment_status)}</dd></div></dl></section>`;
    submitLabel = "Mark as paid";
  } else if (op === "return") {
    const line = o.lines.find(l => Number(l.id) === lineId);
    const max = line.qty - line.returned;
    intro = "Inspect returned items and record only the quantity accepted back into stock. Refunds and rejected-return processing are not captured. The response contains cumulative returned quantities, not a unique return or movement reference.";
    fields = field("Accepted quantity", "qty", "number", "1", "required step=1 min=1 max=" + e(Math.min(max,2147483647))) +
      orderUITextarea("Inspection result / reason", "reason", true) +
      '<div class="banner" id="ou-return-preview" role="status" data-max="' + e(Math.min(max,2147483647)) + '" data-unit="' + e(line.unit) + '"></div>';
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
  state.orders = null;
  if(requestedPage==="Orders"){
    view.history=null;
    const filters={...view.filters}, requested=Number.isSafeInteger(view.historyPage)&&view.historyPage>0?view.historyPage:1;
    const requestedState=state, requestedToken=token, store=orderUIStoreRole();
    if(orderUIHistoryInvalid(filters)){state.orders=[];return orderUIQueue(filters);}
    let history;
    try{history=await api(orderUIHistoryEndpoint(filters,requested));}
    catch(err){if(user===requestedUser&&token===requestedToken&&state===requestedState&&page===requestedPage&&state.orderWorkspace===view&&(requestedRender===null||requestedRender===renderId))view.trackingId=null;throw err;}
    if(user!==requestedUser||token!==requestedToken||state!==requestedState||page!==requestedPage||state.orderWorkspace!==view||(requestedRender!==null&&requestedRender!==renderId))return null;
    if(!(store?orderUIQueueValid:orderUIHistoryValid)(history,filters,requested)){view.trackingId=null;throw Error("Order data unavailable. Refresh to load a valid scoped "+(store?"queue":"history")+" page.");}
    view.history=history;view.historyPage=history.page;state.orders=history.items;
    return orderUIQueue(filters,history);
  }
  const id=view.orderId,operation=view.action,lineId=view.lineId,requestedState=state;
  const current=()=>user===requestedUser&&state===requestedState&&page===requestedPage&&state.orderWorkspace===view&&
    view.orderId===id&&view.action===operation&&view.lineId===lineId&&(requestedRender===null||requestedRender===renderId);
  const missing=()=>title("Order unavailable","This order could not be found in your workspace.",
    btn("Back to orders","orderqueue","secondary"))+'<div class="card empty">Refresh the orders list to check for changes.</div>';
  if(!orderUISelectedId(id))return missing();
  let o;
  try{o=await api("/orders/"+id);}
  catch(err){
    if(!current())return null;
    if(err.status===404)return missing();
    throw err;
  }
  if(!current())return null;
  if(!orderUISelectedValid(o,id))throw Error("Order data unavailable. Refresh to load valid scoped order details.");
  // The selected record is a fresh operation baseline. The independent
  // post-write proof below reads the same scoped resource again.
  state.orders=[o];
  return requestedPage==="Order detail"?orderUIDetail(o):orderUIActionScreen(o,operation,lineId);
}
async function orderAction(op,val,other) {
  if (!["order","orderqueue","order-refresh","transition","return"].includes(op)) return false;
  if (!user || !["farmer","manager","staff"].includes(user.role)) throw Error("Orders are unavailable for your role.");
  const view = orderUIState();
  if (dialog.open) dialog.close();
  if (op === "orderqueue") { page = "Orders"; await render(true); return true; }
  if(op==="order-refresh"){
    if(user.role!=="farmer"||!["Orders","Order detail"].includes(page))throw Error("Order refresh is unavailable here.");
    const currentPage=page,expected=renderId+1;
    await render(true);
    if(page===currentPage&&renderId===expected&&user?.role==="farmer")document.querySelector('[data-act="order-refresh"]')?.focus?.();
    return true;
  }
  if (!orderUISelectedId(Number(val))) throw Error("Invalid order reference.");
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
    const results=document.querySelector("#ou-results"), tracking=document.querySelector("#ou-tracking");
    const shortcuts=[...document.querySelectorAll("[data-ou-status]")];
    const deliveryButton=document.querySelector("[data-ou-delivery]");
    const deliverySummary=document.querySelector("#ou-delivery-summary");
    const boundRender=renderId;
    const boundUser=user,boundState=state,boundToken=token,store=orderUIStoreRole();
    const active=()=>user===boundUser&&token===boundToken&&state===boundState&&page==="Orders"&&state.orderWorkspace===view&&renderId===boundRender&&Array.isArray(state.orders);
    let historyFlight=0;
    const historySummary=history=>{
      for(const shortcut of shortcuts){
        const strong=shortcut.querySelector?.("strong");if(strong)strong.textContent=history?fmt(history.counts[shortcut.dataset.ouStatus||"All"]):"—";
      }
    };
    const pageResult=(history,filters)=>store?orderUIQueueResults(history,filters):orderUIHistoryResults(history,filters);
    const deliveryPaint=(history,filters)=>{
      if(!store||!deliveryButton||!deliverySummary)return;
      const enabled=filters.fulfillment==="Delivery";
      deliveryButton.setAttribute("aria-pressed",String(enabled));deliverySummary.hidden=!enabled;
      deliverySummary.innerHTML=enabled?orderUIDeliverySummary(history,filters):"";
    };
    const historyPaint=result=>{
      filterForm.querySelector("#ou-filter-error").textContent=result.invalid?"Start date must not be after end date.":"";
      results.innerHTML=result.html;document.querySelector("#ou-results-count").textContent=result.countLabel;
      if(store&&tracking)tracking.innerHTML=orderUITracking(result.selected);
    };
    async function loadHistory(requested,focus=false){
      if(!active())return;
      const flight=++historyFlight, filters={...view.filters};
      view.historyPage=requested;view.history=null;state.orders=[];
      const current=()=>active()&&historyFlight===flight;
      if(store){historySummary(null);deliveryPaint(null,filters);if(tracking)tracking.innerHTML=orderUITracking(null);}
      if(orderUIHistoryInvalid(filters)){historyPaint(pageResult(null,filters));results.removeAttribute?.("aria-busy");return;}
      results.setAttribute?.("aria-busy","true");results.innerHTML='<p class="muted" role="status">Loading orders…</p>';
      filterForm.querySelector("#ou-filter-error").textContent="";
      document.querySelector("#ou-results-count").textContent="Loading orders…";
      try{
        const history=await api(orderUIHistoryEndpoint(filters,requested));
        if(!current())return;
        if(!(store?orderUIQueueValid:orderUIHistoryValid)(history,filters,requested))throw Error("Order data unavailable");
        view.history=history;view.historyPage=history.page;state.orders=history.items;
        historySummary(history);deliveryPaint(history,filters);historyPaint(pageResult(history,filters));
      }catch{
        if(!current())return;
        view.history=null;state.orders=[];historySummary(null);deliveryPaint(null,filters);historyPaint(pageResult(null,filters));
      }finally{
        if(current()){
          results.removeAttribute?.("aria-busy");
          if(focus){const count=document.querySelector("#ou-results-count");count.focus?.();count.scrollIntoView?.({block:"nearest"});}
        }
      }
    }
    function applyFilters() {
      if(!active())return;
      const filters=Object.fromEntries(new FormData(filterForm));
      view.filters=filters;view.historyPage=1;
      for(const shortcut of shortcuts)shortcut.setAttribute("aria-pressed",String(shortcut.dataset.ouStatus===(filters.status||"")));
      return loadHistory(1);
    }
    for(const shortcut of shortcuts)shortcut.addEventListener("click",()=>{
      const status=filterForm.elements.status;
      status.value=status.value===shortcut.dataset.ouStatus?"":shortcut.dataset.ouStatus;
      return applyFilters();
    });
    if(deliveryButton&&orderUIStoreRole())deliveryButton.addEventListener("click",()=>{
      const method=filterForm.elements.fulfillment;
      method.value=method.value==="Delivery"?"":"Delivery";
      return applyFilters();
    });
    results.addEventListener("click",event=>{
      if(!active())return;
      if(event.target.closest("[data-ou-history-retry]"))return loadHistory(view.historyPage,true);
      const pager=event.target.closest("[data-ou-page]");
      if(pager){
        if(pager.disabled||!["previous","next"].includes(pager.dataset.ouPage)||!view.history)return;
        const current=pageResult(view.history,view.filters);
        if(!current.paging||current.invalid)return;
        const next=current.paging.number+(pager.dataset.ouPage==="next"?1:-1);
        if(next<1||next>current.paging.pages)return;
        return loadHistory(next,true);
      }
      if(!store||!view.history)return;
      const trigger=event.target.closest("[data-ou-track]");
      if(!trigger||!tracking||!orderUIStoreRole())return;
      const result=orderUIQueueResults(view.history,view.filters);
      const selected=result.visible.find(o=>o.id===Number(trigger.dataset.ouTrack));
      if(!selected)return;
      view.trackingId=selected.id;
      tracking.innerHTML=orderUITracking(selected);
      for(const button of results.querySelectorAll("[data-ou-track]"))button.setAttribute("aria-pressed",String(Number(button.dataset.ouTrack)===selected.id));
      tracking.focus({preventScroll:true});tracking.scrollIntoView({block:"nearest"});
    });
    filterForm.addEventListener("submit", event=>{event.preventDefault();return applyFilters();});
    filterForm.addEventListener("input",applyFilters);
    filterForm.addEventListener("reset",event=>{
      // The rendered form's defaults can contain retained filters. Cancel the
      // native reset so it cannot restore those values after the clear.
      event.preventDefault();
      for(const input of filterForm.elements)if(input.name)input.value="";
      return applyFilters();
    });
  }
  const form = document.querySelector("#ou-operation-form");
  if (!form) return;
  const view=orderUIState(),operation=view.action,orderId=view.orderId,lineId=view.lineId;
  const before=Array.isArray(state.orders)?state.orders.find(x=>x.id===orderId):null;
  const boundRender=renderId,boundUser=user,boundToken=token,boundState=state;
  const sameSession=()=>user===boundUser&&token===boundToken&&state===boundState&&state.orderWorkspace===view;
  const formCurrent=()=>sameSession()&&form.isConnected&&page==="Order action"&&renderId===boundRender&&view.orderId===orderId&&view.action===operation&&view.lineId===lineId&&Array.isArray(state.orders)&&state.orders.find(x=>x.id===orderId)===before;
  // Pending payloads are immutable and recovery uses a separate read-only form.
  const preview = form.querySelector("#ou-return-preview");
  if (preview) {
    const updateReturn = () => {
      if(!formCurrent())return;
      const qty = form.elements.qty.valueAsNumber;
      const max = Number(preview.dataset.max);
      preview.textContent = Number.isSafeInteger(qty) && qty >= 1 && qty <= max ?
        "Stock increase: " + fmt(qty) + " " + preview.dataset.unit + " · Remaining eligible: " + fmt(max-qty) :
        "Enter a whole quantity from 1 to " + fmt(max) + ".";
    };
    form.addEventListener("input",updateReturn); updateReturn();
  }
  form.addEventListener("submit",async event => {
    event.preventDefault();
    const error=form.querySelector("#ou-operation-error"),submit=form.querySelector('[type="submit"]');
    if(!formCurrent()||submit.disabled)return;
    error.textContent="";
    const pendingKey=orderUIPendingKey(orderId,operation,lineId),saved=view.pending[pendingKey];
    if(saved?.inFlight)return;
    if(state.orders.length!==1||!orderUISelectedValid(before,orderId)||!orderUIPermitted(before,operation,lineId)||
       (!saved&&(!orderUIAllowed(before,operation,lineId)||orderUIPendings(before).length))){
      error.textContent="This action is no longer available. Review the order.";return;
    }
    const values=Object.fromEntries(new FormData(form));
    if(!saved&&operation==="handover"&&before.fulfillment==="Delivery"&&values.confirm_handover!=="yes"){
      error.textContent="Confirm the manual delivery handover before posting stock issue.";return;
    }
    let payload={};
    if(operation==="cancel")payload={reason:values.reason};
    if(operation==="handover")payload={notes:values.notes||""};
    if(operation==="payment")payload={payment_status:"Paid"};
    if(operation==="return")payload={line_id:lineId,qty:Number(values.qty),reason:values.reason};
    const request=saved||{orderId,operation,lineId,key:key(),payload,before:{...before,lines:before.lines.map(l=>({...l}))}};
    if(request.orderId!==orderId||request.operation!==operation||request.lineId!==lineId||!orderUIRequestValid(request)||!orderUIIdentity(before,request.before)){
      error.textContent=saved?"The original request could not be verified. Review the current order before retrying.":"Check the action, required reason and supported quantities before submitting.";return;
    }
    view.pending[pendingKey]=request;request.inFlight=true;
    const controls=[...form.elements],label=submit.textContent;
    controls.forEach(c=>c.disabled=true);submit.textContent="Saving…";
    const refresh=async()=>{
      if(!sameSession())return;
      if(["Order detail","Order action"].includes(page)&&view.orderId===orderId){
        page="Order detail";view.orderId=orderId;view.action=null;view.lineId=null;await render(true);
      }else if(page==="Orders")await render(true);
    };
    const uncertain=async(rejected=false)=>{
      if(!sameSession())return;
      request.inFlight=false;request.retryRejected=rejected;
      toast(rejected?"Order retry rejected. Original request remains unconfirmed.":"Order request not confirmed. Recover the same request.");
      await refresh();
    };
    let ack;
    try{ack=await api("/orders/"+orderId+"/"+operation,"POST",request.payload,request.key);}
    catch(err){
      if(!sameSession())return;
      const definitive=Number.isInteger(err.status)&&err.status>=400&&err.status<500&&![408,429].includes(err.status);
      if(!saved&&definitive){
        delete view.pending[pendingKey];
        if(formCurrent()&&err.status===422){
          error.textContent="Request rejected. Check the inputs and try again.";controls.forEach(c=>c.disabled=false);submit.textContent=label;return;
        }
        toast("Request rejected. Review the refreshed order.");await refresh();return;
      }
      await uncertain(!!saved&&definitive);return;
    }
    if(!sameSession())return;
    if(!orderUIAcknowledged(ack,request)){await uncertain();return;}
    // Independently corroborate the acknowledgement against only the selected
    // order. A missing, malformed or contradictory response never clears the
    // original attempt or falls back to the complete order collection.
    let fresh;
    try{fresh=await api("/orders/"+orderId);}catch{await uncertain();return;}
    if(!sameSession())return;
    if(!orderUIVerified(ack,fresh,request)){await uncertain();return;}
    delete view.pending[pendingKey];
    toast(orderUIActions[operation]+" · acknowledged");await refresh();
  });
}
