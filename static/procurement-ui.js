"use strict";
// Purchasing screens use the existing single-line PO and receipt contracts.
// No simulated receipts, supplier records, line items, or ordering decisions.
const procurementPages=["Purchase orders","Purchase order draft","Purchase order detail","Purchase order approval","Purchase order document","Goods receipt","Receipt confirmation"];
const procurementAllowed=()=>user&&["manager","staff"].includes(user.role);
const procurementId=()=>Number(state.procurementId);
const procurementNav=(next,id)=>{if(id!==undefined)state.procurementId=Number(id);page=next;return render(true)};
const poBack=(id)=>btn("Back to purchase order","po:"+id,"secondary");
const procurementRef=id=>"REC-"+String(id);
const procurementDefinitive=err=>Number.isInteger(err.status)&&err.status>=400&&err.status<500&&![408,429].includes(err.status);
// Keep a pending keyed request bound to the original manager's current
// in-memory session and store. Never disclose its key or details across scope.
function procurementDraftPending(){
 const r=state.procurementDraftNotice;
 if(r&&(!manager()||r.actor!==user||r.storeId!==user?.store_id)){delete state.procurementDraftNotice;return null}
 return r||null;
}
function procurementDraftWarning(rows){
 const r=procurementDraftPending();
 if(!r)return "";
 const p=r.payload;
 const matches=rows.filter(o=>o.supplier_id===p.supplier_id&&o.listing_id===p.listing_id&&o.qty===p.qty&&o.cost===p.cost&&o.eta===p.eta);
 return `<section class="card fields procurement-warning"><h2>${r.inFlight?"Draft submission in progress":"Draft creation not confirmed"}</h2>
 <p role="status">${r.inFlight?"Wait for the server response before starting another draft.":"The server did not confirm creation. Review the current list, then retry the original request with the same details to avoid duplicate orders. Matching purchase orders are not proof of which request created them. Recovery is available in this session only."}</p>
 <dl class="procurement-facts"><div><dt>Supplier</dt><dd>${e(r.supplier)}</dd></div><div><dt>Product</dt><dd>${e(r.product)}</dd></div><div><dt>Quantity</dt><dd>${fmt(p.qty)}</dd></div><div><dt>Unit cost</dt><dd>${procurementMoney(BigInt(p.cost))}</dd></div><div><dt>Expected date</dt><dd>${e(p.eta)}</dd></div><div><dt>Current matching references</dt><dd>${matches.length?matches.map(o=>e(poRef(o.id))).join(", "):"None found"}</dd></div></dl>
 ${r.inFlight?"":btn("Retry original draft","po-draft-retry","secondary")}</section>`;
}
function procurementSameSession(captured,userAtStart){return state===captured&&user===userAtStart&&procurementAllowed()}
// Approval recovery uses an immutable Draft identity and the original key.
// Keys remain in this in-memory session; neither a refreshed status nor a
// rejection of a replay identifies which request approved the purchase order.
function procurementApprovalPending(id){
 const r=state.procurementApprovalNotices?.[id];
 if(!r||!manager()||r.actor!==user||r.actorId!==user.id||r.storeId!==user.store_id||r.session!==token){
  if(state.procurementApprovalNotices)delete state.procurementApprovalNotices[id];
  if(state.procurementApprovals)delete state.procurementApprovals[id];
  return null;
 }
 return r;
}
function procurementApprovalRetryable(p,r){
 return !!r&&r.id===p?.id&&typeof r.idem==="string"&&!!r.idem&&procurementValidDetail(r.before,r.id)&&
  r.before.history_reconciled&&r.before.status==="Draft"&&procurementValidDetail(p,r.id)&&p.history_reconciled&&procurementPOIdentity(p,r.before);
}
function procurementApprovalNotice(p){
 const r=procurementApprovalPending(p.id);if(!r)return "";
 const verified=procurementApprovalRetryable(p,r);
 return `<div class="banner procurement-approval-notice" role="alert"><strong>${r.inFlight?"Approval request in progress.":"Approval response not confirmed."}</strong><p>Current recorded status: ${e(p.status)}. The status alone does not prove which request changed the order. ${r.inFlight?"Wait for the server response.":!verified?"The original request is retained. Refresh to verify the purchase order identity and reconciled history before retrying.":r.retryRejected?"The retry was rejected. The original request is retained; retry only that request.":"Retry the original approval to confirm the same request. Recovery is available in this session only."}</p>${verified&&!r.inFlight?btn("Retry original approval","po-approval-retry:"+p.id,"secondary"):""}</div>`;
}
function procurementApprovalSame(captured,r){
 return procurementSameSession(captured,r.actor)&&manager()&&r.actorId===user.id&&r.storeId===user.store_id&&r.session===token&&captured.procurementApprovalNotices?.[r.id]===r;
}
async function procurementApprovalAttempt(captured,r){
 const same=()=>procurementApprovalSame(captured,r);
 if(!same())return {type:"obsolete"};
 let ack;
 try{ack=await api("/purchase-orders/"+r.id+"/approve","POST",undefined,r.idem);}
 catch(error){return same()?{type:"rejected",error}:{type:"obsolete"};}
 if(!same())return {type:"obsolete"};
 if(!procurementApprovalAcknowledged(ack,r.before))return {type:"uncertain"};
 let detail;
 try{detail=await api("/purchase-orders/"+r.id);}
 catch{return {type:same()?"uncertain":"obsolete"};}
 if(!same())return {type:"obsolete"};
 if(!procurementApprovalRetryable(detail,r)||detail.status==="Draft")return {type:"uncertain"};
 return {type:"confirmed"};
}
function procurementApprovalUnlock(captured,r){
 r.inFlight=false;
 delete captured.procurementApprovals[r.id];
}
async function procurementApprovalRefresh(id,requestedRender,message){
 // Do not redirect from a newer selection, replace an unrelated form, or
 // deliver a possibly misleading success toast after the user has moved on.
 const onDetail=["Purchase order detail","Purchase order approval"].includes(page)&&procurementId()===id;
 if(onDetail&&renderId===requestedRender){toast(message);await procurementNav("Purchase order detail",id);}
 else if(onDetail||page==="Purchase orders")await render(true);
}
function procurementReceiptNotice(p){
 const pending=state.procurementPendings?.[p.id];
 if(!pending)return "";
 return `<div class="banner" role="status">${pending.inFlight?"The receipt request is in progress. Wait for its response.":p.history_reconciled===false?"The previous receipt has no confirmed response. Its original request is retained; refresh after reconciliation to recover it.":pending.retryRejected?"The previous receipt has no confirmed response. The retry was rejected; the original request is retained. Review the current history and contact your manager before recovering it.":"The previous receipt has no confirmed response. Review the current history, then recover the original request to avoid duplicate stock."}</div>`;
}

function procurementSummary(p,items=true){
 const percent=p.qty?Math.min(100,Math.round(p.received/p.qty*100)):0;
 return `<section class="card procurement-summary"><div class="sectionhead"><div><h2>${e(poRef(p.id))}</h2><p>${e(p.supplier)} · ${e(p.product)}</p></div>${pill(p.status)}</div>${items?`<dl class="procurement-facts"><div><dt>Product / SKU</dt><dd>${e(p.product)} · ${e(p.sku||"—")}</dd></div><div><dt>Expected date</dt><dd>${e(p.eta)}</dd></div><div><dt>Ordered</dt><dd>${fmt(p.qty)}</dd></div><div><dt>Accepted</dt><dd>${fmt(p.received)}</dd></div><div><dt>Outstanding</dt><dd>${fmt(p.outstanding)}</dd></div><div><dt>Rejected attempts</dt><dd>${fmt(p.rejected_total)}</dd></div>${manager()&&p.cost!==undefined?`<div><dt>Unit cost</dt><dd>${procurementMoney(BigInt(p.cost))}</dd></div><div><dt>Ordered cost</dt><dd>${procurementOrderedCost(p)}</dd></div>`:""}</dl>`:""}<div class="procurement-progress"><div aria-hidden="true" style="width:${percent}%"></div></div><small>${percent}% of ordered quantity accepted</small><p class="muted">Quantities are in listing stock units. The purchase order API does not include the unit label.</p></section>`;
}
// The scoped list endpoint has no supplier confirmation, dispatch, creator
// name or received-date contract. Use only actual lifecycle states and ETA.
const procurementDateValid=value=>typeof value==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&value.slice(0,4)!=="0000"&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
function procurementToday(at=new Date()){
 const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Manila",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(at);
 return ["year","month","day"].map(k=>parts.find(p=>p.type===k).value).join("-");
}
const procurementOpen=p=>["Approved","Partial"].includes(p.status);
const procurementOverdue=(p,today)=>procurementOpen(p)&&p.received<p.qty&&p.eta<today;
function procurementValidList(rows){
 const ids=new Set(),positive=v=>Number.isSafeInteger(v)&&v>0,nonnegative=v=>Number.isSafeInteger(v)&&v>=0;
 return procurementAllowed()&&positive(user.store_id)&&Array.isArray(rows)&&rows.every(p=>{
  if(!p||!positive(p.id)||ids.has(p.id)||p.store_id!==user.store_id||!positive(p.supplier_id)||!positive(p.listing_id)||
   !["supplier","product","sku"].every(k=>typeof p[k]==="string"&&p[k].trim().length>0)||
   !positive(p.qty)||!nonnegative(p.received)||p.received>p.qty||
   !["Draft","Approved","Partial","Received"].includes(p.status)||
   (p.status==="Received")!==(p.received===p.qty)||
   (["Draft","Approved"].includes(p.status)&&p.received!==0)||
   !procurementDateValid(p.eta)||typeof p.created!=="string"||!procurementDateValid(p.created.slice(0,10))||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(p.created)||!Number.isFinite(Date.parse(p.created))||
   (manager()&&!nonnegative(p.cost)))return false;
  // A rejected-only receipt may legitimately leave a Partial PO at zero accepted.
  ids.add(p.id);return true;
 });
}
function procurementListRows(rows,filters,today){
 const q=(filters.query||"").trim().toLowerCase();
 return rows.filter(p=>(!q||[poRef(p.id),p.product,p.sku,p.supplier].some(v=>String(v||"").toLowerCase().includes(q)))&&
  (!filters.status||(filters.status==="open"?procurementOpen(p):p.status===filters.status))&&
  (!filters.supplier||String(p.supplier_id)===String(filters.supplier))&&(!filters.eta||p.eta<=filters.eta)&&
  (!filters.timing||(filters.timing==="overdue"&&procurementOverdue(p,today))));
}
const procurementMoney=cents=>"₱"+new Intl.NumberFormat("en-PH").format(cents/100n)+"."+String(cents%100n).padStart(2,"0");
const procurementOrderedCost=p=>procurementMoney(BigInt(p.qty)*BigInt(p.cost));
// Draft fields are submitted in whole listing stock units and integer centavos.
const procurementDraftLimit=2147483647;
function procurementDraftLine(v,inventory){
 const product=Array.isArray(inventory)&&inventory.find(x=>x.active===1&&String(x.id)===v.listing_id);
 if(!product||typeof v.qty!=="string"||!/^\d{1,10}$/.test(v.qty)||typeof v.cost!=="string"||!/^\d{1,8}(?:\.\d{1,2})?$/.test(v.cost))return null;
 const qty=Number(v.qty),[whole,fraction=""]=v.cost.split("."),cost=Number(whole)*100+Number(fraction.padEnd(2,"0"));
 if(!Number.isSafeInteger(qty)||qty<1||qty>procurementDraftLimit||!Number.isSafeInteger(cost)||cost<0||cost>procurementDraftLimit)return null;
 return {qty,cost,product};
}
function procurementDraftValues(v,suppliers,inventory){
 if(!v)return null;
 const supplier=Array.isArray(suppliers)&&suppliers.find(x=>x.active===1&&String(x.id)===v.supplier_id),line=procurementDraftLine(v,inventory);
 if(!supplier||!line||!procurementDateValid(v.eta))return null;
 return {payload:{supplier_id:supplier.id,listing_id:line.product.id,qty:line.qty,cost:line.cost,eta:v.eta},supplier,product:line.product};
}
// A rejected stale supplier/listing pair is safe to revisit only after an
// explicit source refresh. Keep the rejected form locally in this session;
// never reuse a selection absent from the newly verified active choices.
function procurementDraftRecovery(){
 const r=state.procurementDraftRecovery;
 if(r&&(r.actor!==user||r.storeId!==user?.store_id)){delete state.procurementDraftRecovery;return null}
 return r||null;
}
function procurementDraftRetainedValues(values,suppliers,inventory){
 return {...values,supplier_id:suppliers===null||suppliers.some(x=>x.active===1&&String(x.id)===values.supplier_id)?values.supplier_id:"",
  listing_id:inventory===null||inventory.some(x=>x.active===1&&String(x.id)===values.listing_id)?values.listing_id:""};
}
function procurementDraftMatches(p,payload,id){
 return !!p&&(id===undefined||p.id===id)&&procurementValidList([p])&&procurementTimestampValid(p.created)&&p.status==="Draft"&&p.received===0&&
 ["supplier_id","listing_id","qty","cost","eta"].every(k=>p[k]===payload[k]);
}
// A keyed replay returns the original Draft acknowledgement, even if it
// has since progressed. Independently verify the latest reconciled detail.
function procurementDraftSame(captured,r){
 return procurementSameSession(captured,r.actor)&&manager()&&user.store_id===r.storeId&&captured.procurementDraftNotice===r;
}
async function procurementDraftAttempt(captured,r){
 const same=()=>procurementDraftSame(captured,r);
 let ack;
 try{ack=await api("/purchase-orders","POST",r.payload,r.idem);}
 catch(error){return same()?{type:"rejected",error}:{type:"obsolete"};}
 if(!same())return {type:"obsolete"};
 if(!procurementDraftMatches(ack,r.payload)||(r.ack&&!procurementPOIdentity(ack,r.ack)))return {type:"uncertain"};
 // Preserve a verified acknowledgement through failed detail reads, so a
 // later replay must refer to exactly that identity (not another matching PO).
 r.ack=Object.freeze({...ack});
 let detail;
 try{detail=await api("/purchase-orders/"+ack.id);}
 catch{return {type:same()?"uncertain":"obsolete"};}
 if(!same())return {type:"obsolete"};
 if(!procurementValidDetail(detail,ack.id)||!detail.history_reconciled||!procurementPOIdentity(detail,ack))return {type:"uncertain"};
 return {type:"confirmed",id:ack.id};
}
function procurementDraftPreview(v,inventory){
 const line=procurementDraftLine(v,inventory);
 if(!line)return '<p class="muted">Select a product and enter a valid quantity and unit cost to calculate the total.</p>';
 return `<div class="lineitem"><strong>Product</strong><span>${e(line.product.name)} · ${e(line.product.sku)}</span></div><div class="lineitem"><strong>Quantity</strong><span>${fmt(line.qty)} ${e(line.product.unit)}</span></div><div class="lineitem"><strong>Unit cost</strong><span>${procurementMoney(BigInt(line.cost))}</span></div><div class="lineitem"><strong>Total</strong><h2>${procurementMoney(BigInt(line.qty)*BigInt(line.cost))}</h2></div>`;
}
const procurementTimestampValid=v=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(v)&&procurementDateValid(v.slice(0,10))&&Number.isFinite(Date.parse(v));
// History is scoped by the enclosing PO; the detail endpoint does not expose
// per-receipt PO/store IDs. Do not trust a reported reconciliation flag alone.
function procurementValidDetail(p,id){
 const count=v=>Number.isSafeInteger(v)&&v>=0;
 if(!p||p.id!==id||!procurementValidList([p])||!procurementTimestampValid(p.created)||
  (!manager()&&Object.hasOwn(p,"cost"))||p.outstanding!==p.qty-p.received||
  !count(p.rejected_total)||typeof p.history_reconciled!=="boolean"||!Array.isArray(p.receipt_history))return false;
 let last=Infinity,accepted=0,rejected=0;
 for(const r of p.receipt_history){
  if(!r||!Number.isSafeInteger(r.id)||r.id<=0||r.id>=last||
   !count(r.accepted)||!count(r.rejected)||r.accepted+r.rejected<=0||r.accepted+r.rejected>p.qty||
   !["lot","expiry","reason"].every(k=>typeof r[k]==="string")||
   (r.rejected>0&&!r.reason.trim())||(r.expiry!==""&&!procurementDateValid(r.expiry))||!procurementTimestampValid(r.created))return false;
  last=r.id;accepted+=r.accepted;rejected+=r.rejected;
  if(!count(accepted)||!count(rejected))return false;
 }
 if(rejected!==p.rejected_total||p.history_reconciled!==(accepted===p.received))return false;
 if(p.history_reconciled){
  if(["Draft","Approved"].includes(p.status)&&p.receipt_history.length||p.status==="Partial"&&!p.receipt_history.length)return false;
  let remaining=p.qty;
  for(let i=p.receipt_history.length-1;i>=0;i--){
   const r=p.receipt_history[i];if(r.accepted+r.rejected>remaining)return false;remaining-=r.accepted;
  }
 }
 return true;
}
// The POST contracts return a PO snapshot, not full receipt history. Require
// the immutable order identity and independently re-read reconciled detail.
function procurementPOIdentity(p,before){
 return !!p&&!!before&&procurementValidList([p])&&procurementTimestampValid(p.created)&&
 ["id","store_id","supplier_id","listing_id","qty","eta","created"].every(k=>p[k]===before[k])&&
 (manager()?p.cost===before.cost:!Object.hasOwn(p,"cost"));
}
function procurementApprovalAcknowledged(ack,before){
 return manager()&&procurementValidDetail(before,before?.id)&&before.history_reconciled&&before.status==="Draft"&&procurementPOIdentity(ack,before)&&ack.status==="Approved"&&ack.received===0;
}
// Python str.strip() recognizes these whitespace characters; preserve the exact
// submitted body for idempotency, compare metadata against server normalization.
const procurementServerTrim=v=>v.replace(/^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g,"");
function procurementReceiptPayloadValid(payload,outstanding){
 if(!payload||!Number.isSafeInteger(outstanding)||outstanding<1||![payload.accepted,payload.rejected].every(v=>Number.isSafeInteger(v)&&v>=0&&v<=procurementDraftLimit)||
  payload.accepted+payload.rejected<1||payload.accepted+payload.rejected>outstanding||
  !["lot","expiry","reason"].every(k=>typeof payload[k]==="string"&&payload[k].length<=500))return false;
 const expiry=procurementServerTrim(payload.expiry);
 return (!expiry||procurementDateValid(expiry))&&(!payload.rejected||!!procurementServerTrim(payload.reason));
}
function procurementReceiptAcknowledged(ack,request){
 const before=request?.before;
 return !!before&&request.id===before.id&&procurementValidDetail(before,request.id)&&before.history_reconciled&&procurementOpen(before)&&
 procurementReceiptPayloadValid(request.payload,before.outstanding)&&procurementPOIdentity(ack,before)&&["Partial","Received"].includes(ack.status)&&
 Number.isSafeInteger(ack.receipt_id)&&ack.receipt_id>0&&ack.receipt_id>(before.receipt_history[0]?.id||0)&&
 ack.received>=before.received+request.payload.accepted&&ack.outstanding===ack.qty-ack.received;
}
function procurementReceiptVerified(detail,ack,request){
 if(!procurementReceiptAcknowledged(ack,request)||!procurementValidDetail(detail,request.id)||!detail.history_reconciled||
  !procurementPOIdentity(detail,request.before)||!["Partial","Received"].includes(detail.status))return false;
 const history=detail.receipt_history,byId=new Map(history.map(r=>[r.id,r])),row=byId.get(ack.receipt_id),payload=request.payload;
 if(!row||row.accepted!==payload.accepted||row.rejected!==payload.rejected||
  !["lot","expiry","reason"].every(k=>row[k]===procurementServerTrim(payload[k])))return false;
 // The idempotent replay can contain an older POST snapshot. Reconcile accepted
 // units at that receipt ID, not against today's potentially newer PO balance.
 if(history.filter(r=>r.id<=row.id).reduce((n,r)=>n+r.accepted,0)!==ack.received)return false;
 return request.before.receipt_history.every(old=>{const current=byId.get(old.id);return !!current&&["accepted","rejected","lot","expiry","reason","created"].every(k=>current[k]===old[k]);});
}
// External supplier handoff is a manager-only read, not a PO send or mutation.
function procurementDocumentEligible(p,id){
 return !!user&&manager()&&Number.isSafeInteger(id)&&id>0&&procurementValidDetail(p,id)&&
  p.history_reconciled&&["Approved","Partial","Received"].includes(p.status)&&!procurementApprovalPending(id);
}
function procurementDocumentScope(r){
 return !!r&&!!user&&manager()&&r.actor===user&&r.actorId===user.id&&r.storeId===user.store_id&&
  r.session===token&&r.id===procurementId();
}
function procurementDocumentCurrent(r){
 return procurementDocumentScope(r)&&page==="Purchase order document"&&r.render===renderId&&
  state.procurementDocument===r&&state.procurementRecord===r.record&&
  state.procurementRecordVersion===renderId&&procurementDocumentEligible(r.record,r.id);
}
function procurementDocumentUnavailable(message="The current approved purchase order could not be verified. Refresh before preparing a document."){
 return title("Purchase order document","Preview for external supplier handoff.",poBack(procurementId()))+
  '<section class="card fields"><div class="error" role="alert">'+e(message)+'</div>'+
  btn("Refresh document","po-document-refresh","secondary")+'</section>';
}
function procurementDocumentContent(p,storeLabel){
 const id=p.id;
 return title("Purchase order document","Review the document before printing or saving a PDF.",
  '<div class="actions">'+poBack(id)+btn("Refresh document","po-document-refresh","secondary")+btn("Print / save PDF","po-document-print:"+id)+'</div>')+
  '<p class="muted">Share the document with your supplier outside AgriGrow. Printing does not send the purchase order or change its status.</p>'+
  `<article id="procurementDocument" class="card procurement-document" aria-labelledby="procurementDocumentTitle">
  <header class="procurement-document-header"><div><p class="procurement-document-label">AgriGrow SCM</p><h2 id="procurementDocumentTitle">Purchase order</h2><strong>${e(poRef(id))}</strong></div><div class="procurement-document-status"><span>Recorded status</span><strong>${e(p.status)}</strong></div></header>
  <dl class="procurement-document-facts"><div><dt>Ordering store</dt><dd>${e(storeLabel)}</dd></div><div><dt>Supplier</dt><dd>${e(p.supplier)}</dd></div><div><dt>Order date (PHT)</dt><dd>${e(date(p.created))}</dd></div><div><dt>Expected delivery</dt><dd>${e(p.eta)}</dd></div></dl>
  <section class="procurement-document-line"><h3>Ordered item</h3><p><strong>${e(p.product)}</strong></p><p>SKU: ${e(p.sku)}</p>
  <dl class="procurement-document-facts"><div><dt>Ordered quantity</dt><dd>${fmt(p.qty)}</dd></div><div><dt>Unit cost (PHP)</dt><dd>${e(procurementMoney(BigInt(p.cost)))}</dd></div></dl>
  <div class="procurement-document-total"><strong>Total ordered cost (PHP)</strong><strong>${e(procurementOrderedCost(p))}</strong></div></section>
  <p class="procurement-document-note">Original ordered quantity and cost, not a new order or an outstanding balance. Quantities use the listing's stock unit; the current purchase order API does not include a unit or pack label.</p>
  </article>`;
}
function procurementDocumentStoreLabel(){
 const name=typeof user.store_name==="string"?user.store_name.trim():"";
 return (name?name+" · ":"")+"Store #"+user.store_id;
}
async function procurementPrintDocument(id){
 const r=state.procurementDocument;
 if(!r||r.id!==id||!procurementDocumentCurrent(r)||r.inFlight)throw Error("Review the current approved purchase order document first.");
 const captured=state;
 r.inFlight=true;
 const button=document.querySelector('[data-act="po-document-print:'+id+'"]');
 if(button)button.disabled=true;
 let fresh;
 try{fresh=await api("/purchase-orders/"+id);}catch{/* invalidate below, without exposing an upstream error */}
 if(state!==captured||!procurementDocumentCurrent(r))return;
 r.inFlight=false;
 // Compare every printed value and the immutable identity. A newly updated
 // valid record still needs explicit review, rather than a silent print.
 const unchanged=procurementDocumentEligible(fresh,id)&&procurementPOIdentity(fresh,r.record)&&
  ["supplier","product","sku","status"].every(k=>fresh[k]===r.record[k])&&procurementDocumentStoreLabel()===r.storeLabel;
 if(!unchanged){
  state.procurementDocument=null;
  state.procurementDocumentFailure={...r,record:null,message:"The document could not be reverified or has changed. Refresh and review it before printing."};
  await render(true);return;
 }
 if(button)button.disabled=false;
 try{window.print();}catch{toast("Printing is unavailable in this browser.");}
}
function procurementDetailUnavailable(){
 return title("Purchase order unavailable","The selected purchase order could not be verified.",btn("Back to purchase orders","nav:Purchase orders","secondary"))+
  '<section class="card fields"><div class="procurement-detail-error error" role="alert"><strong>Purchase order unavailable</strong><p>The current purchase order or receipt history could not be loaded or verified. Retry before taking any action.</p></div><div class="actions">'+btn("Retry detail","po-detail-refresh","secondary")+'</div></section>';
}
// A receipt's accepted units must correspond to its exact immutable movement
// reference. Verify both existing scoped read APIs; never infer stock posting
// from the PO status or a visually similar movement on the same listing.
const procurementReceiptFields=["id","accepted","rejected","lot","expiry","reason","created"];
function procurementReceiptEvidenceCurrent(r){
 return !!r&&state===r.captured&&state.procurementReceiptEvidence===r&&user===r.actor&&user?.id===r.actorId&&
  user.role===r.role&&user.store_id===r.storeId&&token===r.session&&procurementAllowed()&&page==="Purchase order detail"&&
  renderId===r.version&&procurementId()===r.poId&&state.procurementRecordVersion===r.version&&state.procurementRecord===r.record&&
  procurementValidDetail(r.record,r.poId)&&r.record.history_reconciled&&procurementPOIdentity(r.record,r.before)&&
  r.record.receipt_history.some(x=>procurementReceiptFields.every(k=>x[k]===r.receipt[k]))&&r.panel===document.querySelector("#procurementReceiptEvidence");
}
function procurementReceiptEvidenceMarkup(r,status,movement=null){
 const ref=procurementRef(r.receipt.id),close=btn("Close stock evidence","po-receipt-evidence-close","secondary");
 const head='<div class="sectionhead"><h3>Stock posting · '+e(ref)+'</h3>'+close+'</div>';
 if(status==="loading")return head+'<p role="status">Checking current receipt history and stock movements…</p>';
 if(status==="unavailable")return head+'<p role="alert">Stock posting could not be verified. The receipt and movement evidence may be unavailable or inconsistent. Refresh the purchase order or check again.</p>'+btn("Check again","po-receipt-evidence:"+r.receipt.id,"secondary");
 const posted=movement!==null;
 return head+'<p role="status">'+(posted?"Verified matching stock movement":"Verified no movement with this receipt reference in the current listing ledger")+'</p>'+
  '<dl class="procurement-facts"><div><dt>Accepted units</dt><dd>'+fmt(r.receipt.accepted)+'</dd></div><div><dt>Rejected units</dt><dd>'+fmt(r.receipt.rejected)+'</dd></div><div><dt>Stock movement</dt><dd>'+(posted?"+"+fmt(movement.delta):"None (rejection-only receipt)")+'</dd></div><div><dt>Movement reference</dt><dd>'+(posted?"#"+e(movement.id):"Not applicable")+'</dd></div>'+
  (posted?'<div><dt>Source</dt><dd>'+e(movement.source)+'</dd></div><div><dt>Movement posted (PHT)</dt><dd>'+e(mgTime(movement.created))+'</dd></div>':"")+'</dl><p class="muted">This read-only check verifies the recorded receipt reference and accepted stock movement in the selected listing ledger; it does not establish a current lot balance or physical stock count.</p>';
}
async function procurementCheckReceiptEvidence(receiptId){
 const p=state.procurementRecord,panel=document.querySelector("#procurementReceiptEvidence"),receipt=Array.isArray(p?.receipt_history)?p.receipt_history.find(x=>x?.id===receiptId):null;
 if(page!=="Purchase order detail"||state.procurementRecordVersion!==renderId||!procurementAllowed()||
  !procurementValidDetail(p,procurementId())||!p.history_reconciled||!receipt||!panel)throw Error("Open a verified recorded receipt first.");
 const existing=state.procurementReceiptEvidence;
 if(existing?.inFlight&&existing.receipt.id===receiptId&&procurementReceiptEvidenceCurrent(existing))return;
 const r={captured:state,actor:user,actorId:user.id,role:user.role,storeId:user.store_id,session:token,version:renderId,
  poId:p.id,record:p,before:Object.freeze({...p}),receipt:Object.freeze({...receipt}),panel,inFlight:true};
 state.procurementReceiptEvidence=r;
 panel.hidden=false;panel.innerHTML=procurementReceiptEvidenceMarkup(r,"loading");panel.focus();
 let movement=null,status="unavailable";
 const current=()=>procurementReceiptEvidenceCurrent(r);
 try{
  const fresh=await api("/purchase-orders/"+r.poId);
  if(!current())return;
  const row=fresh?.receipt_history?.find?.(x=>x?.id===receiptId);
  if(procurementValidDetail(fresh,r.poId)&&fresh.history_reconciled&&procurementPOIdentity(fresh,r.before)&&
   row&&procurementReceiptFields.every(k=>row[k]===r.receipt[k])){
   const ledger=await api("/inventory/"+fresh.listing_id+"/movements");
   if(!current())return;
   if(mgMovementLedgerValid(ledger,fresh.listing_id)){
    const matches=ledger.filter(x=>x.source===procurementRef(receiptId));
    if(r.receipt.accepted===0&&matches.length===0)status="verified";
    else if(r.receipt.accepted>0&&matches.length===1&&matches[0].kind==="Receipt"&&matches[0].delta===r.receipt.accepted&&matches[0].reason===r.receipt.reason){
     movement=matches[0];status="verified";
    }
   }
  }
 }catch{/* show only the bounded recovery state, not upstream details */}
 if(!current())return;
 r.inFlight=false;panel.innerHTML=procurementReceiptEvidenceMarkup(r,status,movement);
}
function procurementDetailContent(p){
 const id=p.id,reconciled=p.history_reconciled,checkStock=page==="Purchase order detail"&&reconciled;
 return title(poRef(id),"Purchase order details and receipt history.",`<div class="actions">${btn("Refresh detail","po-detail-refresh","secondary")}${btn("Back to purchase orders","nav:Purchase orders","secondary")}</div>`)+
  `<div class="procurement-layout">${procurementSummary(p)}<aside class="card fields"><h2>Next steps</h2><p class="muted">${!reconciled?"Review the recorded history before taking any action.":p.status==="Draft"?"Approve this purchase order before goods can be received.":p.status==="Received"?"All ordered units have been accepted.":"Accepted goods increase on-hand stock. Rejected goods remain outstanding."}</p>${procurementApprovalNotice(p)}${procurementReceiptNotice(p)}${!reconciled?'<div class="banner" role="alert">Receipt history does not reconcile with accepted units. Contact your manager before approving or entering receipts. Any pending receipt is retained until the history can be verified.</div>':""}<div class="actions">${reconciled?poActions(p):""}${page==="Purchase order detail"&&procurementDocumentEligible(p,id)?btn("View purchase order document","po-document:"+id,"secondary"):""}${btn("View stock ledger","ledger:"+p.listing_id,"secondary")}</div></aside></div>
  <section class="card fields procurement-history"><div class="sectionhead"><div><h2>Goods receipts</h2><p>Posted records from the purchase order.</p></div><div class="actions">${pill(reconciled?"Reconciled":"Unreconciled")}<span class="pill">${fmt(p.receipt_history.length)} receipts</span></div></div>${checkStock&&p.receipt_history.length?'<div id="procurementReceiptEvidence" class="fields procurement-receipt-evidence" tabindex="-1" role="region" aria-label="Selected receipt stock evidence" hidden></div>':""}${p.receipt_history.length?table(["Receipt","Posted (PHT)","Accepted","Rejected","Lot","Expiry","Notes",...(checkStock?["Stock posting"]:[])],p.receipt_history.map(r=>[e(procurementRef(r.id)),e(mgTime(r.created)),fmt(r.accepted),fmt(r.rejected),e(r.lot||"—"),e(r.expiry||"—"),e(r.reason||"—"),...(checkStock?[btn("Verify stock posting","po-receipt-evidence:"+r.id,"secondary","Verify stock posting for "+procurementRef(r.id))]:[])])):'<div class="empty">No recorded receipts.</div>'}<p class="muted">Lot and expiry are recorded metadata; lot-level stock balances and allocation are not available.</p></section>`;
}
const procurementMetric=(label,count,note,filter,tone="")=>`<button type="button" class="card mg-stat procurement-shortcut ${tone}" data-act="po-list-filter:${e(filter)}" data-po-filter="${e(filter)}" aria-pressed="false"><span>${e(label)}</span><strong>${fmt(count)}</strong><small>${e(note)}</small></button>`;
function procurementOverview(rows,today){
 const open=rows.filter(procurementOpen),overdue=rows.filter(p=>procurementOverdue(p,today));
 return `<div class="procurement-list-overview"><div class="mg-stats" role="group" aria-label="Filter purchase orders">${procurementMetric("Open orders",open.length,"Approved or partially received","open")}${procurementMetric("Drafts",rows.filter(p=>p.status==="Draft").length,"Awaiting approval","Draft","procurement-draft-tone")}${procurementMetric("Overdue",overdue.length,"Open, past expected delivery","overdue","procurement-late-tone")}${procurementMetric("Received",rows.filter(p=>p.status==="Received").length,"Fully accepted · all time","Received")}</div><p class="muted procurement-list-note">Store-wide counts · overdue as of ${e(today)} (Philippine date). Select a card to filter.</p></div>`;
}
function procurementTable(rows,today){
 return table(["Reference","Supplier / item","Order date","Expected delivery","Ordered","Accepted","Outstanding",...(manager()?["Ordered cost"]:[]),"Status","Action"],rows.map(p=>[`<strong>${e(poRef(p.id))}</strong>`,`<strong>${e(p.supplier)}</strong><div class="muted">${e(p.product)} · ${e(p.sku)}</div>`,e(date(p.created)),e(p.eta),fmt(p.qty),fmt(p.received),fmt(p.qty-p.received),...(manager()?[e(procurementOrderedCost(p))]:[]),`<div class="procurement-status">${pill(p.status)}${procurementOverdue(p,today)?'<span class="pill bad">Overdue</span>':""}${procurementApprovalPending(p.id)&&!state.procurementApprovals?.[p.id]?'<span class="pill warn">Approval unconfirmed</span>':""}</div>`,`<div class="actions">${btn("Details","po:"+p.id,"secondary","View "+poRef(p.id))}${poActions(p)}</div>`]));
}
function procurementListContent(rows,all,today){
 if(rows.length)return procurementTable(rows,today);
 return `<div class="empty procurement-list-empty"><strong>${all.length?"No matching purchase orders.":"No purchase orders yet."}</strong><p>${all.length?"Change or clear the filters to see other orders.":manager()?"Create a draft when stock replenishment is needed.":"Purchase orders will appear here when your store creates them."}</p></div>`;
}
const procurementListCount=n=>fmt(n)+" purchase order"+(n===1?"":"s");
function procurementFiltered(){
 const f=document.querySelector("#procurementFilters");if(!f||page!=="Purchase orders"||!Array.isArray(state.pos))return;
 const values=Object.fromEntries(new FormData(f)),today=state.procurementListToday;
 const rows=procurementListRows(state.pos,values,today);
 document.querySelector("#procurementTable").innerHTML=procurementListContent(rows,state.pos,today);
 document.querySelector("#procurementCount").textContent=procurementListCount(rows.length);
 document.querySelectorAll("[data-po-filter]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.poFilter==="overdue"?(values.timing==="overdue"&&!values.status):(!values.timing&&values.status===b.dataset.poFilter))));
}
async function procurementScreen(){
 if(!procurementPages.includes(page))return null;
 if(!procurementAllowed())throw Error("Purchasing is unavailable for this role.");
 // Clear out-of-scope locks before building row actions, including staff views.
 for(const id of new Set([...Object.keys(state.procurementApprovalNotices||{}),...Object.keys(state.procurementApprovals||{})]))procurementApprovalPending(id);
 state.procurementRecord=null;state.procurementDocument=null;state.procurementReceiptEvidence=null;
 const captured=state, requestedUser=user, requestedPage=page, requestedRender=renderId;
 const requestedSession=token,requestedActor=user.id,requestedStore=user.store_id;
 const current=()=>procurementSameSession(captured,requestedUser)&&page===requestedPage&&renderId===requestedRender;
 if(page==="Purchase orders"){
  state.pos=null;state.procurementListVersion=null;const rows=await api("/purchase-orders");if(!current())return null;
  if(!procurementValidList(rows))throw Error("Purchase order data unavailable. Refresh to load a valid store purchase order snapshot.");
  state.pos=rows;state.procurementListVersion=requestedRender;const today=state.procurementListToday=procurementToday();
  const suppliers=[...new Map(rows.map(p=>[p.supplier_id,p.supplier])).entries()].sort((a,b)=>a[1].localeCompare(b[1]));
  return title("Purchase orders","Plan replenishment, approve purchases and record goods received.",`<div class="actions procurement-list-actions">${btn("Refresh","reload","secondary")}${manager()&&!procurementDraftPending()?btn("Create purchase order","newpo"):""}</div>`)+procurementDraftWarning(rows)+procurementOverview(rows,today)+
    `<section class="card procurement-list-panel"><div class="sectionhead"><h2>Purchase order list</h2></div><form class="tools procurement-filter" id="procurementFilters">${field("Search","query","search","","placeholder='PO, supplier, product or SKU'")}${select("Status","status",[["","All statuses"],["open","Open (approved or partial)"],"Draft","Approved","Partial","Received"])}${select("Supplier","supplier",[["","All suppliers"],...suppliers])}${field("Expected by","eta","date")}${select("Delivery timing","timing",[["","All expected dates"],["overdue","Overdue only"]])}${btn("Clear filters","po-clear-filters","secondary")}</form><p class="muted procurement-count" id="procurementCount" aria-live="polite">${procurementListCount(rows.length)}</p><div id="procurementTable">${procurementListContent(rows,rows,today)}</div></section>`;
 }
 if(page==="Purchase order draft"){
  if(!manager())throw Error("Only managers can draft purchase orders.");
  state.procurementDraftSources=null;
  if(procurementDraftPending())return title("Review earlier draft","A previous draft submission is still unconfirmed.",btn("View purchase orders","nav:Purchase orders","secondary"))+'<section class="card"><p>Review the refreshed purchase order list and recover the original request before creating another draft.</p></section>';
  const heading=title("Create purchase order","Prepare a supplier purchase for manager approval.",btn("Back to purchase orders","nav:Purchase orders","secondary"));
  const recovery=procurementDraftRecovery();
  if(recovery){
   // Tie permission to read the sources to one explicitly requested render;
   // unrelated reloads or late renders cannot consume a prior retry action.
   if(recovery.refreshRender!==requestedRender)return heading+`<section class="card fields procurement-draft-error" role="alert"><h2>Draft selections need refresh</h2><p>The selected active supplier or product is no longer available. Refresh draft data and review the updated choices before submitting again. Your draft values are retained for review.</p><div class="actions">${btn("Retry draft data","po-draft-refresh","secondary")}</div></section>`;
   recovery.refreshRender=null;
  }
  // Read each dependency independently; a valid empty collection is not an error.
  const read=async(path,validate)=>{try{const rows=await api(path);return current()&&validate(rows)?rows:null;}catch{return null;}};
  const [suppliers,inventory]=await Promise.all([read("/suppliers",mgSupplierValid),read("/inventory",mgInventoryValid)]);
  if(!current()||(recovery&&procurementDraftRecovery()!==recovery))return null;
  // Once a separately verified collection omits a selected active ID, clear
  // it even if the other read failed. An unverified collection is never shown.
  if(recovery)recovery.values=procurementDraftRetainedValues(recovery.values,suppliers,inventory);
  if(suppliers===null||inventory===null)return heading+`<section class="card fields procurement-draft-error" role="alert"><h2>Draft data unavailable</h2><p>${suppliers===null?"Supplier data could not be loaded or verified. ":""}${inventory===null?"Product listing data could not be loaded or verified.":""}</p><p>Retry before selecting a supplier or product.</p><div class="actions">${btn("Retry draft data","po-draft-refresh","secondary")}</div></section>`;
  const s=suppliers.filter(x=>x.active===1),l=inventory.filter(x=>x.active===1);
  if(!s.length||!l.length)return heading+`<section class="card empty procurement-draft-empty"><h2>Add an active supplier and product first</h2><p>${!s.length?"No active suppliers are available. ":""}${!l.length?"No active product listings are available.":""}</p><div class="actions procurement-center">${!s.length?btn("Suppliers","nav:Suppliers"):""}${!l.length?btn("Catalog","nav:Catalog","secondary"):""}${btn("Retry draft data","po-draft-refresh","secondary")}</div></section>`;
  const v=recovery?.values||{supplier_id:"",listing_id:"",eta:"",qty:"1",cost:""};
  if(recovery)delete state.procurementDraftRecovery;
  state.procurementDraftSources={suppliers:s,inventory:l};
  return heading+(recovery?`<div class="banner" role="status">Draft data refreshed. Review the active choices and retained values before saving.${!v.supplier_id||!v.listing_id?" An unavailable selection was cleared; choose a current active record.":""}</div>`:"")+`<div class="procurement-layout"><form class="card fields" id="procurementDraft"><h2>Supplier and delivery</h2>${select("Supplier","supplier_id",[["","Select supplier"],...s.map(x=>[x.id,x.name])],v.supplier_id)}${field("Expected delivery date","eta","date",v.eta,"required")}<h2>Order line</h2>${select("Product / SKU","listing_id",[["","Select product"],...l.map(x=>[x.id,x.name+" · "+x.sku+" ("+x.unit+")"])],v.listing_id)}<div class="pair">${field("Ordered quantity","qty","number",v.qty,"min=1 max=2147483647 step=1 required")}${field("Unit cost (PHP)","cost","number",v.cost,"min=0 max=21474836.47 step=.01 required")}</div><p class="muted">Quantity uses the selected listing’s stock unit; unit cost supports up to two decimal places.</p><div class="error" role="alert" id="procurementDraftError"></div><div class="actions"><button type="submit" disabled>Save draft</button>${btn("Cancel","nav:Purchase orders","secondary")}</div></form><aside class="card procurement-preview"><h2>Purchase summary</h2><div id="procurementDraftPreview" aria-live="polite" class="fields"></div><p class="muted">The current API supports one product per purchase order. Multi-line purchases and editing existing drafts are unavailable.</p></aside></div>`;

 }
 const id=procurementId();
 if(!Number.isSafeInteger(id)||id<=0)throw Error("Select a purchase order first.");
 const documentPage=page==="Purchase order document";
 if(documentPage&&!manager())throw Error("Only managers can prepare purchase order documents.");
 const selectedCurrent=()=>current()&&procurementId()===id&&(!documentPage||
  (manager()&&requestedSession===token&&requestedActor===user.id&&requestedStore===user.store_id));
 if(documentPage&&procurementDocumentScope(state.procurementDocumentFailure))
  return procurementDocumentUnavailable(state.procurementDocumentFailure.message);
 const unavailable=()=>documentPage?procurementDocumentUnavailable():procurementDetailUnavailable();
 let p;
 try{p=await api("/purchase-orders/"+id);}catch(err){return selectedCurrent()?unavailable():null;}
 if(!selectedCurrent())return null;
 if(!procurementValidDetail(p,id))return unavailable();
 state.procurementRecord=p;state.procurementRecordVersion=requestedRender;
 if(documentPage){
  if(!procurementDocumentEligible(p,id))return procurementDocumentUnavailable("Only verified approved purchase orders without an unconfirmed approval can be prepared for external handoff.");
  const storeLabel=procurementDocumentStoreLabel();
  state.procurementDocument={id,record:p,actor:user,actorId:user.id,storeId:user.store_id,session:token,render:requestedRender,storeLabel,inFlight:false};
  return procurementDocumentContent(p,storeLabel);
 }
 if(page==="Purchase order detail"||!p.history_reconciled)return procurementDetailContent(p);
 if(page==="Purchase order approval"){
  if(procurementApprovalPending(id))return procurementDetailContent(p);
  if(!manager()||p.status!=="Draft")return title(poRef(id),"This purchase order is not awaiting manager approval.",poBack(id))+procurementSummary(p);
  if(state.procurementApprovals?.[id])return title(poRef(id),"Approval request is in progress.",poBack(id))+procurementSummary(p);
  return title("Approve "+poRef(id),"Review this order before opening it for receiving.",poBack(id))+`<div class="procurement-layout">${procurementSummary(p)}<form id="procurementApprove" class="card fields"><h2>Approval</h2><p>Approving the purchase order enables authorized staff to receive goods. Approval does not change stock.</p><div class="error" role="alert" id="procurementApproveError"></div><button type="submit">Approve purchase order</button>${poBack(id)}</form></div>`;
 }
 if(page==="Goods receipt"){
  const pending=state.procurementPendings?.[id]||null;
  if(!pending&&(!["Approved","Partial"].includes(p.status)||!p.history_reconciled))throw Error("This purchase order is not ready for receipt.");
  const v=pending?.payload||{accepted:0,rejected:0,lot:"",expiry:"",reason:""};
  const max=pending?Math.max(p.outstanding,v.accepted+v.rejected):p.outstanding;
  return title("Receive goods · "+poRef(id),"Record actual accepted and rejected units.",poBack(id))+`<div class="procurement-layout"><form class="card fields" id="procurementReceipt"><h2>Goods receipt</h2>${pending?'<div class="banner" role="status">The receipt request is saved in this tab. Review the original values; retrying the same receipt will not duplicate accepted stock.</div>':""}<fieldset ${pending?"disabled":""} class="procurement-fieldset"><div class="pair">${field("Accepted quantity","accepted","number",v.accepted,"min=0 step=1 required max="+max)}${field("Rejected quantity","rejected","number",v.rejected,"min=0 step=1 required max="+max)}</div><div class="pair">${field("Lot reference (optional)","lot","text",v.lot,"maxlength=500")}${field("Expiry date (optional)","expiry","date",v.expiry)}</div>${field("Rejection reason / notes","reason","text",v.reason,"maxlength=500")}</fieldset><div class="error" role="alert" id="procurementReceiptError"></div><div class="actions"><button type="submit" ${pending?.inFlight?"disabled":""}>${pending?.inFlight?"Waiting for response…":pending?"Retry same receipt":"Post receipt"}</button>${poBack(id)}</div></form><aside class="card procurement-preview"><h2>Receipt review</h2><p class="muted">Only accepted units increase stock.</p><dl class="procurement-facts"><div><dt>Outstanding now</dt><dd>${fmt(p.outstanding)}</dd></div></dl><div id="procurementReceiptPreview" aria-live="polite"></div><p class="muted">Lot and expiry are receipt metadata. Lot-level allocation and expiry enforcement are not active yet.</p></aside></div>`;
 }
 if(page==="Receipt confirmation"){
  const result=state.procurementReceiptResult;
  if(!result||result.id!==id||result.receipt_id!==result.ack?.receipt_id||!procurementReceiptVerified(p,result.ack,result)) return '<div class="banner" role="alert">Receipt confirmation unavailable. Review the current posted history before taking further action.</div>'+procurementDetailContent(p);
  return title("Goods receipt recorded","The receipt was confirmed by the server.",poBack(id))+`<section class="card fields procurement-success"><div class="procurement-success-mark" aria-hidden="true">✓</div><h2>${result.receipt_id?e(procurementRef(result.receipt_id)):"Receipt posted"}</h2><p>${e(poRef(id))} · ${e(p.product)}</p><div class="actions procurement-center">${btn("View purchase order","po:"+id)}${btn("Stock ledger","ledger:"+p.listing_id,"secondary")}</div></section>`+procurementSummary(p);
 }
 return null;
}
async function procurementAction(op,val){
 if(!procurementAllowed())return false;
 const id=Number(val);
 if(op==="po-receipt-evidence"){await procurementCheckReceiptEvidence(id);return true;}
 if(op==="po-receipt-evidence-close"){
  const r=state.procurementReceiptEvidence;
  if(!procurementReceiptEvidenceCurrent(r))throw Error("Open a verified recorded receipt first.");
  state.procurementReceiptEvidence=null;r.panel.innerHTML="";r.panel.hidden=true;
  document.querySelector('[data-act="po-receipt-evidence:'+r.receipt.id+'"]')?.focus();return true;
 }
 if(op==="po-detail-refresh"){if(!["Purchase order detail","Purchase order approval","Goods receipt","Receipt confirmation"].includes(page)||!Number.isSafeInteger(procurementId())||procurementId()<=0)throw Error("Open a purchase order to refresh.");await render(true);return true;}
 if(op==="po-document"){
  if(page!=="Purchase order detail"||procurementId()!==id||state.procurementRecordVersion!==renderId||
   !procurementDocumentEligible(state.procurementRecord,id))throw Error("Review the current approved purchase order first.");
  delete state.procurementDocumentFailure;
  await procurementNav("Purchase order document",id);return true;
 }
 if(op==="po-document-refresh"){
  if(!manager()||page!=="Purchase order document"||!Number.isSafeInteger(procurementId())||procurementId()<=0)throw Error("Open a purchase order document to refresh.");
  delete state.procurementDocumentFailure;await render(true);return true;
 }
 if(op==="po-document-print"){await procurementPrintDocument(id);return true;}
 if(op==="po-draft-refresh"){
  if(!manager()||page!=="Purchase order draft")return false;
  const recovery=procurementDraftRecovery();if(recovery)recovery.refreshRender=renderId+1;
  await render(true);return true;
 }
 if(op==="po-approval-retry"){
  const p=state.procurementRecord,r=procurementApprovalPending(id);
  if(!manager()||!["Purchase order detail","Purchase order approval"].includes(page)||procurementId()!==id||
   state.procurementRecordVersion!==renderId||!procurementApprovalRetryable(p,r)||r.inFlight||state.procurementApprovals?.[id])throw Error("Review the current purchase order first.");
  const captured=state,requestedRender=renderId;
  r.inFlight=true;(captured.procurementApprovals||={})[id]=true;
  const retry=document.querySelector('[data-act="po-approval-retry:'+id+'"]');if(retry)retry.disabled=true;
  const result=await procurementApprovalAttempt(captured,r);
  if(!procurementApprovalSame(captured,r))return true;
  procurementApprovalUnlock(captured,r);
  if(result.type==="confirmed"){
   delete captured.procurementApprovalNotices[id];
   await procurementApprovalRefresh(id,requestedRender,"Purchase order approved");
  }else{
   r.retryRejected=result.type==="rejected"&&procurementDefinitive(result.error);
   await procurementApprovalRefresh(id,requestedRender,r.retryRejected?"Approval retry rejected. Original request remains unconfirmed.":"Approval response not confirmed. Retry the original request from the verified detail.");
  }
  return true;
 }
 if(op==="po-draft-retry"){
  const r=procurementDraftPending();
  if(!manager()||page!=="Purchase orders"||state.procurementListVersion!==renderId||!procurementValidList(state.pos)||!r||r.inFlight||typeof r.idem!=="string"||!r.idem)throw Error("Review the purchase order list first.");
  const captured=state,requestedRender=renderId;
  r.inFlight=true;
  const retry=document.querySelector('[data-act="po-draft-retry"]');if(retry)retry.disabled=true;
  const result=await procurementDraftAttempt(captured,r);
  if(!procurementDraftSame(captured,r))return true;
  r.inFlight=false;
  // Any failed replay remains uncertain. Never substitute a new key or
  // payload, even when the current sources or request return a rejection.
  const onList=page==="Purchase orders";
  if(result.type==="confirmed"){
   delete captured.procurementDraftNotice;
   if(onList&&renderId===requestedRender){toast("Purchase order creation confirmed");await procurementNav("Purchase order detail",result.id);}
   else if(onList||page==="Purchase order draft")await render(true);
  }else if(onList||page==="Purchase order draft"){toast("Draft creation not confirmed. Retry the original request from the verified list.");await render(true);}
  return true;
 }
 if(op==="newpo"){if(!manager())throw Error("Only managers can create purchase orders.");await procurementNav("Purchase order draft");return true}
 if(op==="po"){await procurementNav("Purchase order detail",id);return true}
 if(op==="approve"){await procurementNav("Purchase order approval",id);return true}
 if(op==="receive"){await procurementNav("Goods receipt",id);return true}
 if(op==="po-list-filter"){
  if(page!=="Purchase orders"||!Array.isArray(state.pos)||!["open","Draft","overdue","Received"].includes(val))return false;
  const f=document.querySelector("#procurementFilters");if(!f)return false;
  f.querySelector('select[name="status"]').value=val==="overdue"?"":val;
  f.querySelector('select[name="timing"]').value=val==="overdue"?"overdue":"";
  procurementFiltered();return true;
 }
 if(op==="po-clear-filters"){document.querySelector("#procurementFilters")?.reset();procurementFiltered();return true}
 return false;
}
function procurementBind(){
 const filters=document.querySelector("#procurementFilters");
 if(filters){filters.addEventListener("input",procurementFiltered);filters.addEventListener("submit",ev=>{ev.preventDefault();procurementFiltered()})}
 const draft=document.querySelector("#procurementDraft");
 if(draft){
  const captured=state,requestedUser=user,requestedStoreId=user.store_id,requestedRender=renderId,sources=state.procurementDraftSources;
  const same=()=>procurementSameSession(captured,requestedUser)&&user.store_id===requestedStoreId;
  const current=()=>draft.isConnected&&same()&&manager()&&page==="Purchase order draft"&&renderId===requestedRender&&state.procurementDraftSources===sources&&!!sources;
  const b=draft.querySelector("button[type=submit]"),err=draft.querySelector("#procurementDraftError");
  const values=()=>Object.fromEntries(new FormData(draft));
  const preview=()=>{if(!current())return;const v=values();document.querySelector("#procurementDraftPreview").innerHTML=procurementDraftPreview(v,sources.inventory);
   b.disabled=!!procurementDraftPending()||!procurementDraftValues(v,sources.suppliers,sources.inventory);};
  draft.addEventListener("input",preview);draft.addEventListener("change",preview);preview();
  draft.addEventListener("submit",async ev=>{
   ev.preventDefault();if(!current()||b.disabled||procurementDraftPending())return;
   const submittedValues=values(),v=procurementDraftValues(submittedValues,sources.suppliers,sources.inventory);
   if(!v){err.textContent="Choose verified active records and enter a valid date, quantity and unit cost.";preview();return;}
   const {payload,supplier,product}=v;
   const r={payload:Object.freeze({...payload}),idem:key(),actor:requestedUser,storeId:requestedStoreId,supplier:supplier.name,product:product.name,inFlight:true};
   captured.procurementDraftNotice=r;const controls=[...draft.elements];controls.forEach(c=>c.disabled=true);err.textContent="";
   const uncertain=async()=>{if(!same())return;r.inFlight=false;
    if(current()){toast("Draft creation not confirmed. Review the purchase order list and retry the original request.");await procurementNav("Purchase orders");}
    else if(page==="Purchase order draft"||page==="Purchase orders")await render(true);};
   const result=await procurementDraftAttempt(captured,r);
   if(!procurementDraftSame(captured,r))return;
   if(result.type==="rejected"){
    const ex=result.error;
    // A fresh definitive rejection is editable/stale-source recoverable.
    // A conflicting key is not proof this attempt is safe to repeat as new.
    if(procurementDefinitive(ex)&&ex.status!==409){
     delete captured.procurementDraftNotice;
     if(ex.status===404){
      if(current()){
       captured.procurementDraftRecovery={actor:requestedUser,storeId:requestedStoreId,refreshRender:null,values:{
        supplier_id:submittedValues.supplier_id,listing_id:submittedValues.listing_id,qty:submittedValues.qty,cost:submittedValues.cost,eta:submittedValues.eta}};
       captured.procurementDraftSources=null;
       await render(true);
      }else if(page==="Purchase orders")await render(true);
      return;
     }
     if(current()){err.textContent=ex.message;controls.forEach(c=>c.disabled=false);preview();}
     else if(page==="Purchase orders"||page==="Purchase order draft")await render(true);
     return;
    }
   }
   if(result.type!=="confirmed"){await uncertain();return;}
   delete captured.procurementDraftNotice;
   if(current()){toast("Purchase order draft created");await procurementNav("Purchase order detail",result.id);}
   else if(page==="Purchase orders"||page==="Purchase order draft")await render(true);
  });
 }

 const approve=document.querySelector("#procurementApprove");
 const boundRecord=state.procurementRecord,boundId=procurementId(),boundState=state,boundActor=user,boundRender=renderId;
 const boundApprovalActorId=user?.id,boundApprovalStore=user?.store_id,boundApprovalSession=token;
 const formCurrent=(form,expected)=>form.isConnected&&page===expected&&renderId===boundRender&&procurementSameSession(boundState,boundActor)&&procurementId()===boundId&&state.procurementRecord===boundRecord&&boundRecord?.history_reconciled===true;
 if(approve)approve.addEventListener("submit",async ev=>{
  ev.preventDefault();
  const b=approve.querySelector("button[type=submit]"),err=approve.querySelector("#procurementApproveError"),id=boundId;
  if(!formCurrent(approve,"Purchase order approval")||b.disabled||!manager()||state.procurementRecordVersion!==renderId||
   boundApprovalActorId!==user.id||boundApprovalStore!==user.store_id||boundApprovalSession!==token||
   !procurementValidDetail(boundRecord,id)||boundRecord.status!=="Draft"||procurementApprovalPending(id)||state.procurementApprovals?.[id])return;
  const captured=state,requestedRender=renderId;
  const before=Object.freeze({...boundRecord,receipt_history:Object.freeze(boundRecord.receipt_history.map(row=>Object.freeze({...row})))});
  const r={id,actor:user,actorId:user.id,storeId:user.store_id,session:token,before,idem:key(),inFlight:true};
  (captured.procurementApprovalNotices||={})[id]=r;
  (captured.procurementApprovals||={})[id]=true;
  b.disabled=true;err.textContent="";
  const result=await procurementApprovalAttempt(captured,r);
  if(!procurementApprovalSame(captured,r))return;
  procurementApprovalUnlock(captured,r);
  if(result.type==="confirmed"){
   delete captured.procurementApprovalNotices[id];
   await procurementApprovalRefresh(id,requestedRender,"Purchase order approved");
   return;
  }
  // Initial conflict is ambiguous; retain the original request. A fresh
  // definitive non-conflict rejection has not confirmed an approval.
  if(result.type==="rejected"&&procurementDefinitive(result.error)&&result.error.status!==409){
   delete captured.procurementApprovalNotices[id];
   const message="Approval rejected. Review the current purchase order.";
   if(result.error.status===422&&formCurrent(approve,"Purchase order approval")){
    err.textContent=message;b.disabled=false;toast(message);return;
   }
   await procurementApprovalRefresh(id,requestedRender,message);return;
  }
  await procurementApprovalRefresh(id,requestedRender,"Approval response not confirmed. Retry the original request from the verified detail.");
 });

 const receipt=document.querySelector("#procurementReceipt");
 if(receipt){
  const id=procurementId(),p=state.procurementRecord;
  const accepted=receipt.elements.accepted,rejected=receipt.elements.rejected,reason=receipt.elements.reason;
  const values=()=>({accepted:accepted.valueAsNumber,rejected:rejected.valueAsNumber,lot:receipt.elements.lot.value,expiry:receipt.elements.expiry.value,reason:reason.value});
  const update=()=>{const payload=values(),a=payload.accepted,r=payload.rejected;reason.required=r>0;
   const valid=procurementReceiptPayloadValid(payload,p.outstanding);
   accepted.setCustomValidity(state.procurementPendings?.[id]||valid||!accepted.value||!rejected.value?"":"Enter a valid nonempty receipt within the outstanding quantity, with a rejection reason when needed.");
   document.querySelector("#procurementReceiptPreview").textContent=state.procurementPendings?.[id]?"Retrying the saved request. The original response may already be recorded.":valid?"Stock increase: "+fmt(a)+" · Outstanding after receipt: "+fmt(p.outstanding-a):Number.isSafeInteger(a)&&Number.isSafeInteger(r)&&a>=0&&r>=0&&a+r>0&&a+r<=p.outstanding?"Stock increase: "+fmt(a)+" · Outstanding after receipt: "+fmt(p.outstanding-a)+" · Complete required receipt metadata.":"Enter quantities within the outstanding balance.";};
  receipt.addEventListener("input",update);update();
  receipt.addEventListener("submit",async ev=>{
   ev.preventDefault();const b=receipt.querySelector("button[type=submit]"),err=receipt.querySelector("#procurementReceiptError");
   const captured=state, requestedUser=user, same=()=>procurementSameSession(captured,requestedUser);
   const currentPending=captured.procurementPendings?.[id];
   if(!formCurrent(receipt,"Goods receipt")||b.disabled||currentPending?.inFlight||!procurementAllowed()||(!currentPending&&!procurementOpen(p)))return;
   const payload=currentPending?.payload||values(),before=currentPending?.before||(!currentPending?p:null);
   if(!before||!procurementValidDetail(before,id)||!before.history_reconciled||!procurementOpen(before)||!procurementPOIdentity(p,before)||!procurementReceiptPayloadValid(payload,before.outstanding)){err.textContent="The receipt request could not be verified. Review the current purchase order.";return;}
   const request=currentPending||{id,payload,idem:key(),before};request.inFlight=true;delete request.retryRejected;
   delete captured.procurementReceiptResult;
   (captured.procurementPendings||={})[id]=request;b.disabled=true;receipt.querySelector("fieldset").disabled=true;err.textContent="";
   const refresh=async()=>{if(receipt.isConnected||procurementPages.includes(page)&&procurementId()===id&&page!=="Purchase orders"&&page!=="Purchase order draft")await procurementNav("Purchase order detail",id);else if(page==="Purchase orders")await render(true)};
   const uncertain=async(rejectedRetry=false)=>{if(!same())return;request.inFlight=false;request.retryRejected=rejectedRetry;toast(rejectedRetry?"Receipt retry rejected. Original request remains unconfirmed.":"Receipt request not confirmed. Recover the same receipt.");await refresh();};
   let ack;
   try{ack=await api("/purchase-orders/"+id+"/receipts","POST",request.payload,request.idem);}
   catch(ex){
    if(!same())return;
    if(!currentPending&&procurementDefinitive(ex)){
     delete captured.procurementPendings[id];
     if(ex.status===422&&formCurrent(receipt,"Goods receipt")){receipt.querySelector("fieldset").disabled=false;err.textContent="Receipt rejected. Correct the inputs and try again.";b.textContent="Post receipt";b.disabled=false;update();return;}
     toast("Receipt rejected. Review the current purchase order.");await refresh();return;
    }
    await uncertain(!!currentPending&&procurementDefinitive(ex));return;
   }
   if(!same())return;
   if(!procurementReceiptAcknowledged(ack,request)){await uncertain();return;}
   let detail;
   try{detail=await api("/purchase-orders/"+id);}
   catch{await uncertain();return;}
   if(!same())return;
   if(!procurementReceiptVerified(detail,ack,request)){await uncertain();return;}
   delete captured.procurementPendings[id];captured.procurementReceiptResult={id,receipt_id:ack.receipt_id,payload:request.payload,before:request.before,ack};toast("Receipt recorded");
   if(formCurrent(receipt,"Goods receipt"))await procurementNav("Receipt confirmation",id);else await refresh();
  });
 }
}
