/* Store and platform administration workspaces. Existing APIs remain authoritative;
   unavailable batch, approval and profile features are explicitly marked unavailable. */
"use strict";
const managementPages = new Set(["Inventory","Catalog","Stock alerts","Inventory detail","Listing detail","Listing form","Stock adjustment","Adjustment review","Store settings","Suppliers","Supplier detail","Supplier form","Stores","Store detail","Store form","Store status","Users","Staff","Account detail","Account form","Account status","Audit","Audit detail"]);
const managementState=()=>state.management||(state.management={filters:{},selected:null,origin:"Inventory"});
const mgAdjustmentPending=id=>user?.role==="manager"?managementState().adjustments?.[id]:null;
const mgAdjustmentLimit=2147483647;
// Match Python str.strip() while preserving the original request body for replays.
const mgAdjustmentTrim=v=>v.replace(/^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g,"");
const mgAdjustmentListingValid=x=>mgInventoryValid([x])&&x.id<=mgAdjustmentLimit;
function mgAdjustmentIdentity(x,before){
 return !!before&&mgAdjustmentListingValid(x)&&mgAdjustmentListingValid(before)&&["id","store_id","sku","name","category","unit"].every(k=>x[k]===before[k]);
}
function mgAdjustmentRequestValid(payload,before){
 return !!payload&&mgAdjustmentListingValid(before)&&Number.isSafeInteger(payload.delta)&&payload.delta!==0&&Math.abs(payload.delta)<=mgAdjustmentLimit&&
 before.available+payload.delta>=0&&before.on_hand+payload.delta<=mgAdjustmentLimit&&typeof payload.reason==="string"&&payload.reason.length<=500&&!!mgAdjustmentTrim(payload.reason);
}
function mgAdjustmentVerified(ack,rows,history,request){
 if(!request||request.id!==request.before?.id||!mgAdjustmentRequestValid(request.payload,request.before)||!mgAdjustmentIdentity(ack,request.before)||
  !mgInventoryValid(rows)||!mgAdjustmentIdentity(mgId(rows,request.id),request.before)||!mgMovementLedgerValid(request.history,request.id)||!mgMovementLedgerValid(history,request.id))return false;
 const existing=new Map(history.map(x=>[x.id,x]));
 if(!request.history.every(old=>{const row=existing.get(old.id);return row&&["listing_id","delta","kind","source","actor","reason","created"].every(k=>row[k]===old[k]);}))return false;
 // The POST acknowledges this request but provides no movement ID. Verify new
 // matching history; a balance delta or matching row alone is not causal proof.
 const highest=request.history[0]?.id||0;
 return history.some(x=>x.id>highest&&x.kind==="Adjustment"&&x.source==="Manual"&&x.delta===request.payload.delta&&x.reason===mgAdjustmentTrim(request.payload.reason)&&x.actor===request.actor);
}
function mgAdjustmentNotice(id){
 const p=mgAdjustmentPending(id);
 return p?'<div class="banner" role="status">'+(p.inFlight?"An adjustment is in progress. Wait for the server response.":p.retryRejected?"An earlier adjustment has no confirmed response. The retry was rejected; the original request is retained. Review the stock ledger before recovering it.":"An earlier adjustment has no confirmed response. Review the stock ledger and retry the original request.")+'</div>':"";
}
const mgListingRecoveryKey="agri_pending_listing_create";
function mgResetListingRecoveryStorage(){
 try{sessionStorage.removeItem(mgListingRecoveryKey);}catch{/* No credentials or new authority are stored here. */}
}
function mgListingRecoveryRecord(v){
 const id=x=>Number.isSafeInteger(x)&&x>0,amount=x=>Number.isSafeInteger(x)&&x>=0&&x<=mgAdjustmentLimit;
 const p=v?.payload,fields=["name","sku","category","unit"];
 if(!v||v.version!==1||!id(v.actorId)||!id(v.storeId)||typeof v.idem!=="string"||!v.idem.trim()||v.idem.length>150||
  !p||Object.keys(p).length!==6||!fields.every(k=>mgListingText(p[k])&&p[k]===mgAdjustmentTrim(p[k]))||
  !amount(p.price)||!amount(p.threshold)||!Array.isArray(v.existingIds)||v.existingIds.length>10000||
  !v.existingIds.every(id)||new Set(v.existingIds).size!==v.existingIds.length||
  (v.ackId!==undefined&&(!id(v.ackId)||v.ackId>mgAdjustmentLimit||v.existingIds.includes(v.ackId))))return null;
 return {version:1,actorId:v.actorId,storeId:v.storeId,idem:v.idem,payload:Object.fromEntries([...fields,"price","threshold"].map(k=>[k,p[k]])),
  existingIds:[...v.existingIds],...(v.ackId===undefined?{}:{ackId:v.ackId})};
}
function mgListingPending(){
 if(user?.role!=="manager")return null;
 const m=managementState();
 if(!m.listingRecoveryLoaded){
  m.listingRecoveryLoaded=true;
  if(!m.listingWrite){
   try{
    const saved=sessionStorage.getItem(mgListingRecoveryKey);
    if(saved){
     const raw=saved.length<=256000?JSON.parse(saved):null,v=mgListingRecoveryRecord(raw);
     if(v&&v.actorId===user.id&&v.storeId===user.store_id){
      // The original form excluded the submitted SKU; the exact durable
      // receipt plus its original ID exclusion set remain mandatory.
      m.listingWrite={...v,id:null,sku:v.payload.sku,payload:Object.freeze(v.payload),existingSKUs:[],before:null,actor:user,session:token,inFlight:false};
     }else{mgResetListingRecoveryStorage();if(!v)m.listingRecoveryInvalid=true;}
    }
   }catch{m.listingRecoveryInvalid=true;mgResetListingRecoveryStorage();}
  }
 }
 return m.listingWrite;
}
function mgListingPersist(r){
 if(r.id!==null||!mgListingWriteCurrent(r))return;
 try{
  const v=mgListingRecoveryRecord({version:1,actorId:r.actorId,storeId:r.storeId,idem:r.idem,payload:r.payload,existingIds:r.existingIds,ackId:r.ackId});
  if(!v)throw Error("Recovery metadata exceeds the supported bounds");
  sessionStorage.setItem(mgListingRecoveryKey,JSON.stringify(v));r.persistenceFailed=false;
 }catch{r.persistenceFailed=true;}
}
function mgListingClear(m,r){
 if(r.id===null)mgResetListingRecoveryStorage();
 delete m.listingWrite;m.listingReviewView=null;
}
const mgSupplierRecoveryKey="agri_pending_supplier_create";
function mgResetSupplierRecoveryStorage(){
 try{sessionStorage.removeItem(mgSupplierRecoveryKey);}catch{/* Recovery is best-effort when storage is unavailable. */}
}
function mgSupplierRecoveryRecord(v){
 const id=x=>Number.isSafeInteger(x)&&x>0;
 if(!v||v.version!==1||!id(v.actorId)||!id(v.storeId)||typeof v.idem!=="string"||!v.idem.trim()||v.idem.length>150||
  !Array.isArray(v.existingIds)||v.existingIds.length>10000||!v.existingIds.every(id)||new Set(v.existingIds).size!==v.existingIds.length||
  (v.ackId!==undefined&&(!id(v.ackId)||v.ackId>mgAdjustmentLimit||v.existingIds.includes(v.ackId))))return null;
 // Names and contact details may contain personal information. Persist
 // neither the supplier payload nor any digest of that payload.
 return {version:1,actorId:v.actorId,storeId:v.storeId,idem:v.idem,existingIds:[...v.existingIds],...(v.ackId===undefined?{}:{ackId:v.ackId})};
}
function mgSupplierPending(){
 if(user?.role!=="manager")return null;
 const m=managementState();
 if(!m.supplierRecoveryLoaded){
  m.supplierRecoveryLoaded=true;
  if(!m.supplierWrite){
   try{
    const saved=sessionStorage.getItem(mgSupplierRecoveryKey);
    if(saved){
     const v=mgSupplierRecoveryRecord(saved.length<=256000?JSON.parse(saved):null);
     if(v&&v.actorId===user.id&&v.storeId===user.store_id)m.supplierWrite={...v,id:null,payload:null,actor:user,session:token,inFlight:false,restored:true};
     else{mgResetSupplierRecoveryStorage();if(!v)m.supplierRecoveryInvalid=true;}
    }
   }catch{m.supplierRecoveryInvalid=true;mgResetSupplierRecoveryStorage();}
  }
 }
 return m.supplierWrite;
}
function mgSupplierPersist(r){
 if(r.id!==null||!mgSupplierWriteCurrent(r))return;
 try{
  const v=mgSupplierRecoveryRecord({version:1,actorId:r.actorId,storeId:r.storeId,idem:r.idem,existingIds:r.existingIds,ackId:r.ackId});
  if(!v)throw Error("Recovery metadata exceeds supported bounds");
  sessionStorage.setItem(mgSupplierRecoveryKey,JSON.stringify(v));r.persistenceFailed=false;
 }catch{r.persistenceFailed=true;}
}
function mgSupplierClear(m,r){
 if(r.id===null)mgResetSupplierRecoveryStorage();
 delete m.supplierWrite;m.supplierReviewView=null;m.supplierRecoveryForm=null;
}
const mgWriteDefinitive=err=>Number.isInteger(err.status)&&err.status>=400&&err.status<500&&![408,429].includes(err.status);
function mgReadCurrent(){
 const captured=state,actor=user,view=page,version=renderId;
 return ()=>state===captured&&user===actor&&page===view&&renderId===version;
}
function mgAdjustmentAction(x,detail=false){
 if(!manager())return "";
 const p=mgAdjustmentPending(x.id);
 return p?.inFlight?'<span class="muted" role="status">Waiting for adjustment response…</span>':btn(p?"Recover adjustment":detail?"Adjust stock":"Adjust","adjust:"+x.id,p?"secondary":"");
}
// The listing editor uses a complete scoped snapshot. The database makes SKU
// unique within a store. Reject ambiguous snapshots before binding or reviewing.
function mgListingSnapshotValid(rows){
 return mgInventoryValid(rows)&&new Set(rows.map(x=>x.sku)).size===rows.length;
}
function mgListingIdentity(x,before){
 return !!x&&!!before&&mgInventoryValid([x])&&mgInventoryValid([before])&&["id","store_id","sku","name","category","unit"].every(k=>x[k]===before[k]);
}
const mgListingText=v=>typeof v==="string"&&v.length<=500&&!!mgAdjustmentTrim(v);
function mgListingPayload(values,before,rows){
 const p=mgCatalogPrice(values.price),t=values.threshold;
 if(p===null||!Number.isSafeInteger(p)||p<0||p>mgAdjustmentLimit||typeof t!=="string"||!/^\d{1,10}$/.test(t)||Number(t)>mgAdjustmentLimit)return null;
 const threshold=Number(t);
 if(before){
  if(!["0","1"].includes(values.active)||!["sku","name","category","unit"].every(k=>values[k]===before[k]))return null;
  return {price:p,threshold,active:Number(values.active),expected:{price:before.price,threshold:before.threshold,active:before.active}};
 }
 const fields=["name","sku","category","unit"];
 if(!fields.every(k=>mgListingText(values[k])))return null;
 const metadata=Object.fromEntries(fields.map(k=>[k,mgAdjustmentTrim(values[k])]));
 if(rows.some(x=>x.sku===metadata.sku))return null;
 return {...metadata,price:p,threshold};
}
function mgListingAcknowledged(ack,r){
 if(!r||!mgInventoryValid([ack])||ack.id>mgAdjustmentLimit||ack.store_id!==r.storeId||
   !["price","threshold"].every(k=>ack[k]===r.payload[k]))return false;
 if(r.id!==null)return mgListingIdentity(ack,r.before)&&ack.id===r.id&&ack.active===r.payload.active;
 // New listings start active with zero inventory. A prior ID or SKU cannot
 // acknowledge a creation, even when its editable values happen to agree.
 return typeof r.idem==="string"&&!!r.idem&&ack.request_key===r.idem&&
   (r.ackId===undefined||r.ackId===ack.id)&&!r.existingIds.includes(ack.id)&&!r.existingSKUs.includes(ack.sku)&&ack.active===1&&
   ack.on_hand===0&&ack.reserved===0&&ack.available===0&&
   ["name","sku","category","unit"].every(k=>ack[k]===r.payload[k]);
}
function mgListingVerified(ack,rows,r){
 if(!mgListingAcknowledged(ack,r)||!mgListingSnapshotValid(rows))return false;
 const fresh=rows.find(x=>x.id===ack.id);
 // Stock can legitimately change between the write and independent read.
 // Editable fields must still agree; a later competing edit is uncertain.
 return mgListingIdentity(fresh,ack)&&["price","threshold","active"].every(k=>fresh[k]===ack[k]);
}
function mgListingWriteCurrent(r){
 return manager()&&!!r&&r.storeId===user.store_id&&r.actor===user&&r.actorId===user.id&&r.session===token;
}
function mgListingSameRows(a,b){
 if(!mgListingSnapshotValid(a)||!mgListingSnapshotValid(b)||a.length!==b.length)return false;
 const prior=new Map(b.map(x=>[x.id,x]));
 return a.every(x=>mgListingIdentity(x,prior.get(x.id))&&["price","threshold","active","on_hand","reserved","available"].every(k=>x[k]===prior.get(x.id)[k]));
}
function mgListingReviewCurrent(r){
 const m=managementState(),v=m.listingReviewView;
 return mgListingWriteCurrent(r)&&!r.inFlight&&v?.request===r&&v.ready&&v.version===renderId&&v.page===page&&
  v.rows===state.inventory&&(page!=="Listing detail"||v.selected===m.selected)&&mgListingSameRows(v.rows,v.baseline);
}
function mgListingReviewed(r,rows){
 const match=rows.find(x=>r.id===null?x.sku===r.sku:x.id===r.id);
 // Explicit manual review is not success. A unique current SKU can be
 // reviewed without attributing it to this write; do not release if absent.
 return !!match&&(r.id===null?(r.ackId===undefined||r.ackId===match.id):mgListingIdentity(match,r.before));
}
function mgListingAction(x,detail=false){
 if(!manager())return "";
 return mgListingPending()?btn("Review listing changes","nav:Catalog","secondary"):btn(detail?"Edit listing":"Edit","edit:"+x.id);
}
function mgListingWarning(rows){
 const m=managementState(),r=mgListingPending();m.listingReviewView=null;if(!r)return m.listingRecoveryInvalid?mgNotice("Saved listing creation recovery could not be restored. Review the current catalog before creating another listing."):"";
 if(!mgListingWriteCurrent(r))return mgNotice("Listing recovery belongs to a different account or store session. Sign in again before editing.");
 const match=rows.find(x=>r.id===null?x.sku===r.sku:x.id===r.id);
 const identityMismatch=!!(r.before&&match&&!mgListingIdentity(match,r.before));
 const ready=!r.inFlight&&!identityMismatch&&mgListingSnapshotValid(rows);
 const reviewed=ready&&mgListingReviewed(r,rows);
 if(ready)m.listingReviewView={request:r,ready,version:renderId,page,selected:m.selected,rows,baseline:rows.map(x=>({...x}))};
 return `<section class="card fields mg-write-warning"><h2>${r.inFlight?"Listing submission in progress":r.conflict?"Listing changed since editing":"Listing change not confirmed"}</h2>
 <p role="status">${r.inFlight?"Wait for the server response before making another listing change.":(r.conflict?"The attempted edit was not applied. Review the current listing and reopen the form.":r.id===null?"Review the current catalog and retry the original creation using the same request. A matching SKU or values does not prove which request changed it.":"Review the current catalog before another listing change. A matching SKU or values does not prove which request changed it.")+" Do not resubmit automatically. "+(r.id!==null?"Edit review is lost on reload or sign-out.":r.persistenceFailed?"Recovery could not be saved; keep this page open until reviewed.":"Creation recovery is available after reload in this signed-in tab, but not after sign-out.")}</p>
 ${mgDetails([["SKU",e(r.sku)],["Submitted product",e(r.before?.name||r.payload.name||"—")],["Submitted category / unit",e((r.before?.category||r.payload.category||"—")+" / "+(r.before?.unit||r.payload.unit||"—"))],["Submitted selling price",mgCatalogMoney(r.payload.price)],["Submitted threshold",fmt(r.payload.threshold)],["Submitted status",e(r.id===null||r.payload.active===1?"Active":"Inactive")],["Current listing",match?e(match.name)+" · "+mgCatalogMoney(match.price)+" · "+e(match.active?"Active":"Inactive"):"No matching listing found"],["Current category / unit",match?e(match.category+" / "+match.unit):"—"],["Current threshold",match?fmt(match.threshold):"—"]])}
 <div class="actions">${match?btn("View current listing","mg-listing:"+match.id,"secondary"):""}${identityMismatch?'<p class="error" role="alert">The current listing identity differs from the original. Refresh the catalog before resolving this review.</p>':""}${ready&&r.id===null&&r.idem?btn("Retry original listing creation","mg-listing-retry","secondary"):""}${reviewed?btn("I reviewed the catalog","mg-listing-reviewed","secondary"):""}</div></section>`;
}

const mgRole=r=>({manager:"Store manager",staff:"Store staff",farmer:"Farmer",admin:"Platform admin"}[r]||r);
const mgIsStore=()=>["manager","staff"].includes(user?.role);
const mgStatus=x=>!x.active?"Inactive":x.available===0?"Out of stock":x.available<=x.threshold?"Low stock":"In stock";
const mgId=(rows,id)=>rows.find(x=>String(x.id)===String(id));
const mgOptions=(rows,extract,label)=>[["",label],...[...new Set(rows.map(extract).filter(v=>v!==null&&v!==undefined&&v!==""))].sort((a,b)=>String(a).localeCompare(String(b)))];
const mgTime=v=>v?new Date(v).toLocaleString("en-PH",{timeZone:"Asia/Manila",month:"short",day:"numeric",year:"numeric",hour:"numeric",minute:"2-digit"}):"—";
const mgDay=v=>{if(!v)return "";const d=new Date(v);if(Number.isNaN(d.getTime()))return "";const p=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Manila",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(d);return ["year","month","day"].map(n=>p.find(x=>x.type===n).value).join("-");};
const mgLabel=(s)=>e(s??"—");
const mgStat=(label,value,sub="")=>`<div class="card mg-stat"><span>${e(label)}</span><strong>${e(value)}</strong>${sub?`<small>${e(sub)}</small>`:""}</div>`;
const mgBack=(label,pageName)=>btn("← "+label,"mg-back:"+pageName,"secondary mg-back");
const mgDetails=items=>`<dl class="mg-details">${items.map(([label,value])=>`<div><dt>${e(label)}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
const mgPending=(heading,explanation)=>`<section class="card mg-unavailable"><h2>${e(heading)}</h2><p>${e(explanation)}</p><span class="pill">Not available yet</span></section>`;
const mgMovementFilterKey=()=>String(managementState().selected);
function mgFilter(name){
 const m=managementState();
 if(name==="movements"){const filters=m.movementFilters||(m.movementFilters=Object.create(null));return filters[mgMovementFilterKey()]||(filters[mgMovementFilterKey()]={});}
 return m.filters[name]||(m.filters[name]={});
}
function mgClearMovementFilters(){const m=managementState();if(m.movementFilters)delete m.movementFilters[mgMovementFilterKey()];}
const mgFind=(rows,query,fields)=>!query||fields.some(k=>String(rows[k]??"").toLocaleLowerCase().includes(query.toLocaleLowerCase().trim()));
const mgSearch=(label,name,value="")=>field(label,name,"search",value,"placeholder='Search…' autocomplete=off");
const mgFilterBox=(kind,filters)=>`<div class="mg-filter tools" data-mg-filter="${kind}">${filters}${btn("Clear filters","mg-clear:"+kind,"secondary")}</div>`;
const mgTableBox=(kind,html,count,countLabel=null)=>`<p class="muted mg-results" role="status" data-mg-count="${kind}">${countLabel?e(countLabel):fmt(count)+" "+(count===1?"record":"records")}</p><div data-mg-table="${kind}">${html}</div>`;
const mgNotice=message=>`<p class="mg-notice muted">${e(message)}</p>`;
// The inventory endpoint returns a complete listing snapshot scoped to the
// signed-in store. Do not turn inconsistent or foreign rows into stock counts.
function mgInventoryValid(rows){
 const ids=new Set(),count=v=>Number.isSafeInteger(v)&&v>=0;
 return mgIsStore()&&Number.isSafeInteger(user.store_id)&&user.store_id>0&&Array.isArray(rows)&&rows.every(x=>{
  if(!x||!Number.isSafeInteger(x.id)||x.id<=0||ids.has(x.id)||x.store_id!==user.store_id||
   !["name","sku","category","unit"].every(k=>typeof x[k]==="string"&&x[k].trim().length>0)||
   !["price","on_hand","reserved","available","threshold"].every(k=>count(x[k]))||
   x.available!==x.on_hand-x.reserved||![0,1].includes(x.active))return false;
  ids.add(x.id);return true;
 });
}
const mgStockStatuses=kind=>kind==="alerts"?["Low stock","Out of stock"]:["In stock","Low stock","Out of stock","Inactive"];
const mgStockShortcut=(label,value,note,status,f,tone="")=>`<button type="button" class="card mg-stat mg-stock-shortcut ${tone}" data-act="mg-stock-filter:${e(status||"all")}" data-stock-status="${e(status)}" aria-pressed="${(f.status||"")===status}"><span>${e(label)}</span><strong>${fmt(value)}</strong><small>${e(note)}</small></button>`;
function mgStockOverview(rows,kind,f){
 const active=rows.filter(x=>x.active===1),low=active.filter(x=>mgStatus(x)==="Low stock"),zero=active.filter(x=>mgStatus(x)==="Out of stock"),alerts=kind==="alerts";
 return `<div class="mg-stock-overview"><div class="mg-stats ${alerts?"mg-stock-alert-stats":""}" role="group" aria-label="Filter by stock status">${alerts?mgStockShortcut("Total alerts",low.length+zero.length,"Active listings at or below threshold","",f):mgStockShortcut("Total listings",rows.length,fmt(active.length)+" active listings","",f)}${mgStockShortcut("Low stock",low.length,"Above zero, at or below threshold","Low stock",f,"mg-stock-low")}${mgStockShortcut("Out of stock",zero.length,"Zero available units","Out of stock",f,"mg-stock-zero")}${alerts?"":mgStockShortcut("Inactive listings",rows.length-active.length,"Not available for new orders","Inactive",f,"mg-stock-inactive")}</div><p class="muted mg-stock-scope">Store-wide counts · select a card to filter stock status.</p></div>`;
}
function mgStockResults(rows,f,kind){
 if(kind==="catalog")return mgCatalogResults(rows,f);
 const alerts=kind==="alerts",visible=mgStockFilter(rows,f,alerts);
 if(visible.length)return {visible,html:mgStockTable(visible)};
 const available=alerts?mgStockFilter(rows,{},true).length:rows.length;
 const heading=available?(alerts?"No matching alerts.":"No matching listings."):(alerts?"No stock alerts.":"No inventory listings yet.");
 const description=available?"Change or clear the filters to see other records.":alerts?(rows.some(x=>x.active)?"All active listings have available stock above their threshold.":"There are no active listings to monitor."):"Listings will appear here when they are added to the store catalog.";
 return {visible,html:`<div class="empty mg-stock-empty"><strong>${e(heading)}</strong><p>${e(description)}</p></div>`};
}
function mgStockFilter(rows,f,alerts=false){
 return rows.filter(x=>(!alerts||x.active&&x.available<=x.threshold)&&mgFind(x,f.q,["name","sku","unit","category"])&&(!f.category||x.category===f.category)&&(!f.status||mgStatus(x)===f.status)&&(!f.unit||x.unit===f.unit)).sort((a,b)=>f.sort==="price-up"?a.price-b.price:f.sort==="price-down"?b.price-a.price:f.sort==="available"?a.available-b.available:String(a.name).localeCompare(String(b.name)));
}
function mgStockTable(rows,catalog=false){
 return table(["Product","Category",...(catalog?["Selling price"]:[]),"Unit","On hand","Reserved","Available","Threshold","Status","Action"],rows.map(x=>[`<strong>${e(x.name)}</strong><div class="muted">${e(x.sku)}</div>`,e(x.category),...(catalog?[money(x.price)]:[]),e(x.unit),fmt(x.on_hand),fmt(x.reserved),fmt(x.available),fmt(x.threshold),pill(mgStatus(x)),`<div class="actions">${btn("Details",(catalog?"mg-listing:":"mg-stock:")+x.id,"secondary","Details for "+x.name)}${catalog?mgListingAction(x):mgAdjustmentAction(x)}</div>`]));
}
// Optional PHP bounds are converted to integer centavos without floating-point
// rounding. Blank means unbounded; malformed bounds must not appear as zero results.
function mgCatalogPrice(value){
 if(value===undefined||value==="")return null;
 if(typeof value!=="string")return NaN;
 const v=value.trim();if(!v)return null;
 if(v.length>24||!/^(?:[0-9]+(?:\.[0-9]{0,2})?|\.[0-9]{1,2})$/.test(v))return NaN;
 const [whole,fraction=""]=v.split("."),cents=BigInt(whole||"0")*100n+BigInt(fraction.padEnd(2,"0"));
 return cents<=BigInt(Number.MAX_SAFE_INTEGER)?Number(cents):NaN;
}
function mgCatalogResults(rows,f){
 const min=mgCatalogPrice(f.min_price),max=mgCatalogPrice(f.max_price);
 if(Number.isNaN(min)||Number.isNaN(max)||(min!==null&&max!==null&&min>max)){
  return {visible:[],countLabel:"Invalid price range",html:'<div class="mg-catalog-invalid" role="alert">Enter valid PHP prices with at most two decimal places, and a minimum no greater than the maximum.</div>'};
 }
 const visible=mgStockFilter(rows,f).filter(x=>(!f.active||String(x.active)===f.active)&&(min===null||x.price>=min)&&(max===null||x.price<=max));
 return {visible,html:visible.length?mgCatalogTable(visible):`<div class="empty mg-stock-empty"><strong>${rows.length?"No matching listings.":"No product listings yet."}</strong><p>${rows.length?"Change or clear the filters to see other records.":"Add a listing to start your store catalog."}</p></div>`};
}
function mgCatalogOverview(rows){
 const active=rows.filter(x=>x.active===1).length;
 return `<div class="mg-catalog-overview"><div class="mg-stats" role="group" aria-label="Store product catalog summary">${mgStat("Total products",fmt(rows.length),fmt(active)+" active · "+fmt(rows.length-active)+" inactive")}${mgStat("Categories",fmt(new Set(rows.map(x=>x.category)).size),"Distinct catalog categories")}${mgStat("Suppliers linked","Unavailable","Preferred supplier assignments are not recorded")}${mgStat("Added this month","Unavailable","Listing creation dates are not recorded")}</div><p class="muted mg-stock-scope">Store-wide catalog counts, including inactive listings.</p></div>`;
}
const mgCatalogMoney=price=>{const cents=BigInt(price);return "₱"+new Intl.NumberFormat("en-PH").format(cents/100n)+"."+String(cents%100n).padStart(2,"0");};
function mgCatalogTable(rows){
 return table(["SKU","Product","Category","Unit / pack","Selling price","On hand","Reserved","Available","Reorder level","Listing status","Stock status","Action"],rows.map(x=>[
  e(x.sku),`<strong>${e(x.name)}</strong>`,e(x.category),e(x.unit),e(mgCatalogMoney(x.price)),fmt(x.on_hand),fmt(x.reserved),fmt(x.available),fmt(x.threshold),pill(x.active?"Active":"Inactive"),x.active?pill(mgStatus(x)):"Not monitored",
  `<div class="actions">${btn("Details","mg-listing:"+x.id,"secondary","Details for "+x.name)}${mgListingAction(x)}</div>`
 ]));
}
function mgCatalogFilters(rows,f){
 return mgSearch("Search product or SKU","q",f.q)+select("Category","category",mgOptions(rows,x=>x.category,"All categories"),f.category)+select("Unit / pack","unit",mgOptions(rows,x=>x.unit,"All units"),f.unit)+select("Listing status","active",[["","All listings"],["1","Active"],["0","Inactive"]],f.active)+select("Stock status","status",[["","All statuses"],"In stock","Low stock","Out of stock",["Inactive","Not monitored (inactive)"]],f.status)+field("Minimum price (PHP)","min_price","text",f.min_price,"inputmode=decimal maxlength=24 placeholder='Any'")+field("Maximum price (PHP)","max_price","text",f.max_price,"inputmode=decimal maxlength=24 placeholder='Any'")+select("Sort by","sort",[["","Product name"],["available","Available: lowest first"],["price-up","Price: low to high"],["price-down","Price: high to low"]],f.sort);
}
async function mgInventory(){
 const current=mgReadCurrent();state.inventory=null;const rows=await api("/inventory");if(!current())return null;
 if(!(page==="Catalog"?mgListingSnapshotValid(rows):mgInventoryValid(rows)))throw Error("Inventory data unavailable. Refresh to load a valid store inventory snapshot.");
 state.inventory=rows;
 const catalog=page==="Catalog",alerts=page==="Stock alerts",kind=catalog?"catalog":alerts?"alerts":"inventory",f=mgFilter(kind),{visible,html,countLabel}=mgStockResults(rows,f,kind);
 if(catalog){
  return title("Product catalog","Manage your store’s products, categories, selling prices and listing status.",`<div class="actions mg-catalog-actions">${btn("Refresh","reload","secondary")}${btn("View inventory","nav:Inventory","secondary")}${mgListingPending()?"":btn("Add listing","newlisting")}</div>`)+mgListingWarning(rows)+mgCatalogOverview(rows)+
   `<section class="card mg-page mg-catalog-panel"><div class="sectionhead"><h2>Product listings</h2></div>${mgFilterBox(kind,mgCatalogFilters(rows,f))}${mgTableBox(kind,html,visible.length,countLabel)}</section>`+
   mgNotice("Prices are in PHP; stock and reorder levels use the listing’s base unit. Bulk import, product descriptions and separate pack conversion are not supported by the current API.");
 }
 const heading=alerts?"Stock alerts":"Inventory";
 const description=alerts?"Review active listings at or below their low-stock threshold.":"Track stock by SKU, base unit and availability.";
 return title(heading,description,`<div class="actions mg-stock-actions">${btn("Refresh","reload","secondary")}${alerts?mgBack("Inventory","Inventory"):btn("Stock alerts","mg-back:Stock alerts","secondary")}</div>`)+mgStockOverview(rows,kind,f)+
 `<section class="card mg-page mg-stock-panel"><div class="sectionhead"><h2>${alerts?"Listings requiring replenishment":"Current stock"}</h2></div>${mgFilterBox(kind,mgSearch("Search product or SKU","q",f.q)+select("Category","category",mgOptions(rows,x=>x.category,"All categories"),f.category)+select("Unit / pack","unit",mgOptions(rows,x=>x.unit,"All units"),f.unit)+select("Status","status",alerts?[["","All alerts"],"Low stock","Out of stock"]:[["","All statuses"],"In stock","Low stock","Out of stock","Inactive"],f.status)+select("Sort by","sort",[["","Product name"],["available","Available: lowest first"]],f.sort))}
 ${mgTableBox(kind,html,visible.length)}</section>`+
 (alerts?mgPending("Expiry alerts and acknowledgement","Batch expiry dates and individual acknowledgement are not exposed by the current API. Alerts shown here are calculated from current stock and thresholds."):mgNotice("Available stock is on hand minus reserved. Quantities use each listing’s current base unit."));
}
// Movement IDs and quantities are server records; only a complete validated
// listing ledger may drive filters. Date filtering uses the displayed PHT day.
const mgMovementKinds=["Opening","Adjustment","Receipt","Issue","Return"];
function mgMovementLedgerValid(rows,id){
 const seen=new Set();
 return Array.isArray(rows)&&rows.every((x,i)=>{
  if(!x||x.listing_id!==id||!Number.isSafeInteger(x.id)||x.id<=0||seen.has(x.id)||i>0&&x.id>=rows[i-1].id||
   !Number.isSafeInteger(x.delta)||x.delta===0||!mgMovementKinds.includes(x.kind)||
   x.kind!=="Adjustment"&&(x.kind==="Issue"?x.delta>0:x.delta<0)||
   !["source","actor","reason","created"].every(k=>typeof x[k]==="string")||!mgAdjustmentTimestampOK(x.created))return false;
  seen.add(x.id);return true;
 });
}
const mgMovementRows=(list,f)=>list.filter(x=>(!f.kind||x.kind===f.kind)&&mgFind(x,f.q,["source","actor","reason","kind"])&&(!f.start||mgDay(x.created)>=f.start)&&(!f.end||mgDay(x.created)<=f.end));
const mgMovementTable=(list,unit)=>table(["Timestamp (PHT)","Movement","Quantity change","Source","Actor","Reason"],list.map(x=>[e(mgTime(x.created)),e(x.kind),`<strong class="${x.delta>0?"mg-positive":"mg-negative"}">${x.delta>0?"+":""}${fmt(x.delta)}</strong><div class="muted">${e(unit)}</div>`,e(x.source),e(x.actor),e(x.reason||"—")]));
function mgMovementResults(rows,f,unit){
 if(!mgAdjustmentDateOK(f.start||"")||!mgAdjustmentDateOK(f.end||"")||f.start&&f.end&&f.start>f.end||f.kind&&!mgMovementKinds.includes(f.kind))
  return {visible:[],countLabel:"Invalid movement filters",html:'<div class="error" role="alert">Check the movement filters and date range.</div>'};
 const visible=mgMovementRows(rows,f);
 return {visible,html:visible.length?mgMovementTable(visible,unit):`<div class="empty mg-stock-empty"><strong>${rows.length?"No matching movements.":"No recorded movements."}</strong><p>${rows.length?"Change or clear the filters to see other movements.":"No movement entries were returned for this listing."}</p></div>`};
}
function mgStockDetailCurrent(){
 const m=managementState(),view=m.stockDetailView;
 return mgIsStore()&&page==="Inventory detail"&&view?.version===renderId&&view.id===m.selected;
}
function mgLedgerCurrent(){
 return mgStockDetailCurrent()&&managementState().ledgerView===renderId&&Array.isArray(managementState().movements);
}
function mgMovementControls(f){
 return mgFilterBox("movements",mgSearch("Search source, actor or reason","q",f.q)+select("Movement type","kind",[["","All movements"],...mgMovementKinds],f.kind)+field("From (PHT)","start","date",f.start)+field("Through (PHT)","end","date",f.end));
}
// Receipt lot/date metadata is history, not a statement of the lot's
// current available or expired quantity. Keep each page bound to the verified
// selected listing, current role/session, and exact applied search/cursor.
const mgLotPageSize=25;
function mgLotViewCurrent(v){
 const m=managementState();
 return !!v&&mgStockDetailCurrent()&&v===m.lotHistoryView&&v.state===state&&v.actor===user&&v.actorId===user?.id&&v.role===user.role&&
  v.storeId===user.store_id&&v.session===token&&v.version===renderId&&v.id===m.selected&&state.inventory===v.rows&&
  mgInventoryValid(v.rows)&&mgId(v.rows,v.id)?.unit===v.unit;
}
function mgLotPageValid(p,v,q){
 const id=x=>Number.isSafeInteger(x)&&x>0,qty=x=>Number.isSafeInteger(x)&&x>=0&&x<=2147483647;
 const exact=(x,fields)=>!!x&&typeof x==="object"&&!Array.isArray(x)&&Object.keys(x).length===fields.length&&fields.every(k=>Object.hasOwn(x,k));
 if(!exact(p,["store_id","listing_id","expiry_through","before_id","limit","items","next_before_id"])||
  p.store_id!==v.storeId||p.listing_id!==v.id||p.expiry_through!==q.expiry||p.before_id!==q.before||p.limit!==mgLotPageSize||
  !Array.isArray(p.items)||p.items.length>mgLotPageSize)return false;
 let last=q.before===null?Infinity:q.before;
 for(const x of p.items){
  if(!exact(x,["id","po_id","store_id","listing_id","accepted","rejected","lot","expiry","created"])||!id(x.id)||x.id>=last||!id(x.po_id)||
   x.store_id!==v.storeId||x.listing_id!==v.id||!qty(x.accepted)||!qty(x.rejected)||x.accepted+x.rejected<1||x.accepted+x.rejected>2147483647||
   typeof x.lot!=="string"||x.lot.length>500||typeof x.expiry!=="string"||!mgAdjustmentDateOK(x.expiry)||
   q.expiry&&(!x.expiry||x.expiry>q.expiry)||!mgAdjustmentTimestampOK(x.created))return false;
  last=x.id;
 }
 return p.next_before_id===null||p.items.length===mgLotPageSize&&id(p.next_before_id)&&p.next_before_id===last;
}
function mgLotSection(){
 return '<section class="card mg-page mg-audit" aria-labelledby="mg-lot-title"><div class="sectionhead"><h2 id="mg-lot-title">Receipt lot and expiry history</h2><span class="pill">Read-only</span></div>'+
 mgNotice("Recorded receipt metadata only. Unsupplied dates are not known. Lot balances, remaining expired stock, allocation and expiry enforcement are not available.")+
 '<div class="tools"><label class="field">Recorded expiry through (optional)<input id="mg-lot-expiry" type="date"></label>'+
 btn("Load receipt history","mg-lot-apply","secondary")+btn("Show all receipt dates","mg-lot-reset","secondary")+'</div>'+
 '<div id="mg-lot-history" class="fields" aria-live="polite"><p class="muted">Load posted receipt history for this listing; select an expiry date to see records with a supplied date on or before it.</p></div></section>';
}
async function mgLotRead(v,q){
 const panel=document.querySelector("#mg-lot-history");
 if(!mgLotViewCurrent(v)||!panel)throw Error("Open a verified inventory listing first.");
 if(v.request?.inFlight&&v.request.expiry===q.expiry&&v.request.before===q.before)return;
 const r={...q,inFlight:true};v.request=r;v.next=null;
 const current=()=>mgLotViewCurrent(v)&&v.request===r&&document.querySelector("#mg-lot-history")===panel;
 panel.innerHTML='<p role="status">Loading receipt history…</p>';
 const query=new URLSearchParams({limit:String(mgLotPageSize)});
 if(q.expiry)query.set("expiry_through",q.expiry);
 if(q.before!==null)query.set("before_id",String(q.before));
 let result;
 try{result=await api("/inventory/"+v.id+"/receipt-lots?"+query.toString());}catch{/* no upstream or private error details */}
 if(!current())return;
 r.inFlight=false;
 if(!mgLotPageValid(result,v,q)){
  panel.innerHTML='<p role="alert">Receipt lot history unavailable. The selected listing and ledger remain separate; retry this page.</p>'+btn("Retry receipt history","mg-lot-retry","secondary");return;
 }
 v.next=result.next_before_id;
 const scope=q.expiry?"Recorded expiry on or before "+q.expiry:"All recorded receipt dates";
 const rows=result.items;
 panel.innerHTML='<p role="status">'+e(scope)+' · '+fmt(rows.length)+' receipt records on this page</p>'+
 (rows.length?table(["Receipt","Purchase order","Posted (PHT)","Lot","Recorded expiry","Accepted","Rejected","Action"],rows.map(x=>[
  e("REC-"+x.id),e(poRef(x.po_id)),e(mgTime(x.created)),e(x.lot||"Not recorded"),e(x.expiry||"Not recorded"),fmt(x.accepted)+" "+e(v.unit),fmt(x.rejected)+" "+e(v.unit),
  btn("View purchase order","po:"+x.po_id,"secondary","View purchase order "+poRef(x.po_id)+" for REC-"+x.id)])):'<p class="muted">No matching recorded receipts on this page.</p>')+
 '<div class="actions">'+(q.before!==null?btn("Newest matching records","mg-lot-newest","secondary"):"")+
 (v.next!==null?btn("Older matching records","mg-lot-older","secondary"):"")+'</div>';
}
async function mgLotAction(op){
 if(!["mg-lot-apply","mg-lot-reset","mg-lot-older","mg-lot-newest","mg-lot-retry"].includes(op))return false;
 const v=managementState().lotHistoryView,input=document.querySelector("#mg-lot-expiry");
 if(!mgLotViewCurrent(v)||!input)throw Error("Open a verified inventory listing first.");
 if(op==="mg-lot-apply"||op==="mg-lot-reset"){
  if(op==="mg-lot-reset")input.value="";
  const expiry=input.value;
  if(typeof expiry!=="string"||!mgAdjustmentDateOK(expiry)||input.validity?.badInput){
   throw Error("Enter a valid recorded expiry date.");
  }
  await mgLotRead(v,{expiry,before:null});return true;
 }
 const r=v.request;
 if(!r||r.inFlight)throw Error("Load receipt history first.");
 if(op==="mg-lot-older"&&v.next===null)throw Error("No older verified receipt page.");
 await mgLotRead(v,{expiry:r.expiry,before:op==="mg-lot-older"?v.next:op==="mg-lot-newest"?null:r.before});
 return true;
}
async function mgStockDetail(catalog=false){
 const current=mgReadCurrent(),m=managementState(),selected=m.selected;state.inventory=null;m.movements=null;m.stockDetailView=null;m.ledgerView=null;m.lotHistoryView=null;const rows=await api("/inventory");if(!current())return null;
 if(!(catalog?mgListingSnapshotValid(rows):mgInventoryValid(rows)))throw Error("Inventory data unavailable. Refresh to load a valid store inventory snapshot.");
 state.inventory=rows;const x=mgId(rows,selected);
 if(!x)throw Error("This listing is not available in your store.");
 const actions=`<div class="actions">${catalog?mgListingAction(x,true):mgAdjustmentAction(x,true)}${btn(catalog?"View inventory":"View listing",(catalog?"mg-stock:":"mg-listing:")+x.id,"secondary")}${catalog?"":btn("Refresh inventory","reload","secondary")}</div>`;
 let ledger="";
 if(!catalog){
  m.stockDetailView={version:renderId,id:x.id,unit:x.unit};
  let movements=null;
  try{const result=await api("/inventory/"+x.id+"/movements");if(!current())return null;if(mgMovementLedgerValid(result,x.id))movements=result;}
  catch(err){if(!current())return null;}
  if(!current())return null;
  m.lotHistoryView={state,actor:user,actorId:user.id,role:user.role,storeId:user.store_id,session:token,version:renderId,id:x.id,unit:x.unit,rows,request:null,next:null};
  const heading='<div class="sectionhead"><h2>Stock movement ledger</h2><span class="pill">Read-only</span></div>';
  if(movements===null){
   ledger=`<section class="card mg-page mg-audit">${heading}<div class="mg-ledger-error error" role="alert"><strong>Movement history unavailable</strong><p>The listing movement ledger could not be verified. Current listing balances are shown above.</p></div><div class="actions">${btn("Retry ledger","mg-ledger-retry","secondary")}</div></section>`;
  }else{
   m.movements=movements;m.ledgerView=renderId;
   const f=mgFilter("movements"),{visible,html,countLabel}=mgMovementResults(movements,f,x.unit);
   ledger=`<section class="card mg-page mg-audit">${heading}${mgNotice("Recorded movements use the listing’s base unit. Dates are Philippine calendar dates (PHT). Filters apply to the returned listing history.")}
   ${mgMovementControls(f)}${mgTableBox("movements",html,visible.length,countLabel)}</section>`;
  }
 }
 return mgBack(catalog?"Catalog":["Stock alerts","Adjustment review"].includes(m.origin)?m.origin:"Inventory",catalog?"Catalog":["Stock alerts","Adjustment review"].includes(m.origin)?m.origin:"Inventory")+
 title(x.name,catalog?"Product listing":"Inventory detail · "+x.sku,actions)+(catalog?mgListingWarning(rows):mgAdjustmentNotice(x.id))+
 `<section class="card mg-page"><div class="sectionhead"><h2>Listing information</h2>${pill(mgStatus(x))}</div>${mgDetails([["SKU",e(x.sku)],["Category",e(x.category)],["Unit / pack",e(x.unit)],["Selling price",money(x.price)],["Listing status",e(x.active?"Active":"Inactive")],["Low-stock threshold",fmt(x.threshold)]])}</section>
 <div class="mg-stats">${mgStat("On hand",fmt(x.on_hand),x.unit)}${mgStat("Reserved",fmt(x.reserved),x.unit)}${mgStat("Available",fmt(x.available),x.unit)}${mgStat("Low-stock threshold",fmt(x.threshold),x.unit)}</div>${catalog?"":mgNotice("Current balances are from the inventory read. The ledger is a separate read; the two are not an atomic report.")}${ledger}`+
 (!catalog?mgLotSection():mgNotice("Stock is maintained through receiving, fulfillment and authorized stock adjustments. The current listing model uses one base unit."));
}
async function mgListingForm(){
 if(!manager())throw Error("Only a store manager can maintain listings.");
 managementState().listingFormView=null;
 if(mgListingPending())return title("Review listing changes","Review the catalog before another listing submission.",btn("View catalog","nav:Catalog","secondary"))+'<section class="card"><p>The previous listing change is pending review.</p></section>';
 const current=mgReadCurrent(),m=managementState(),selected=m.selected;state.inventory=null;const rows=await api("/inventory");if(!current())return null;
 if(!mgListingSnapshotValid(rows))throw Error("Inventory data unavailable. Refresh to load a valid store inventory snapshot.");
 state.inventory=rows;const edit=selected!==null,x=edit?mgId(rows,selected):null;if(edit&&(!x||x.id>mgAdjustmentLimit))throw Error("Listing not found.");
 m.listingFormView={version:renderId,id:selected,rows,before:x?{...x}:null,baseline:rows.map(x=>({...x}))};
 const attr="required maxlength=500",number="required min=0 max=2147483647 step=1",locked="readonly";
 const categories=[...new Set(["Seeds","Fertilizers","Tools","Equipment",...rows.map(x=>x.category)])];
 return mgBack("Catalog","Catalog")+title(edit?"Edit listing":"New product listing",edit?"Update the selling price, low-stock threshold and status.":"Create an active listing for your store.")+
 `<form class="card mg-page mg-editor" id="mg-listing-form"><h2>Product information</h2><div class="mg-form-grid">${field("Product name","name","text",x?.name||"",edit?locked:attr)}${field("SKU","sku","text",x?.sku||"",edit?locked:attr)}${edit?field("Category","category","text",x.category,locked):select("Category","category",categories)}${field("Unit / pack","unit","text",x?.unit||"",edit?locked:attr)}</div>${edit?mgNotice("Product name, SKU, category and unit are read-only in the current API."):mgNotice("Use the store’s existing base unit (for example, 50 kg bag). New listings start with zero stock.")}
 <h2>Selling and stock settings</h2><div class="mg-form-grid">${field("Selling price (PHP)","price","number",x?x.price/100:"","required min=0 max=21474836.47 step=.01")}${field("Low-stock threshold","threshold","number",x?.threshold??10,number)}${edit?select("Listing status","active",[[1,"Active"],[0,"Inactive"]],x.active):""}</div>
 ${edit?mgNotice("Inactive listings are hidden from the farmer catalog and unavailable for new orders. Existing orders, reservations and stock history are retained."):''}
 ${edit&&x.active===1?'<div class="mg-listing-confirm" id="mg-inactive-confirmation" hidden><label><input type="checkbox" name="confirm_inactive" value="yes" disabled> I understand that deactivating this listing prevents new orders and keeps existing order and stock history.</label></div>':""}
 <div class="error" role="alert" data-mg-error></div><div class="actions"><button type="submit">${edit?"Save changes":"Create listing"}</button>${mgBack("Cancel","Catalog")}</div></form>`;
}
function mgAdjustmentUnavailable(id,message){
 return mgBack("Inventory detail","Inventory detail")+title("Adjust stock","Current adjustment data unavailable.")+mgAdjustmentNotice(id)+
 '<section class="card fields"><div class="error" role="alert">'+e(message)+'</div><div class="actions">'+btn("Retry adjustment","reload","secondary")+'</div></section>';
}
async function mgAdjustment(){
 if(!manager())throw Error("Only a store manager can post stock adjustments.");
 const current=mgReadCurrent(),m=managementState(),selected=m.selected;
 state.inventory=null;m.adjustmentView=null;
 let rows;
 try{rows=await api("/inventory");}catch{if(!current())return null;return mgAdjustmentUnavailable(selected,"Inventory could not be loaded. Retry before adjusting stock.");}
 if(!current())return null;
 if(!mgInventoryValid(rows))return mgAdjustmentUnavailable(selected,"Inventory could not be verified. Retry before adjusting stock.");
 const x=mgId(rows,selected);
 if(!mgAdjustmentListingValid(x))return mgAdjustmentUnavailable(selected,"This listing is not available or its balances could not be verified.");
 state.inventory=rows;
 let history;
 try{history=await api("/inventory/"+x.id+"/movements");}catch{if(!current())return null;return mgAdjustmentUnavailable(selected,"Movement history unavailable. Retry before posting or recovering an adjustment.");}
 if(!current())return null;
 if(!mgMovementLedgerValid(history,x.id))return mgAdjustmentUnavailable(selected,"Movement history could not be verified. Retry before posting or recovering an adjustment.");
 const pending=mgAdjustmentPending(x.id),draft=pending?.payload;
 if(pending?.before&&!mgAdjustmentIdentity(x,pending.before))return mgAdjustmentUnavailable(selected,"The listing identity no longer matches the original adjustment. Review the listing before recovery.");
 m.adjustmentView={version:renderId,listing:x,history};
 return mgBack("Inventory detail","Inventory detail")+title("Adjust stock",x.name+" · "+x.sku)+
 `<div class="mg-stats">${mgStat("Current on hand",fmt(x.on_hand),x.unit)}${mgStat("Reserved",fmt(x.reserved),x.unit)}${mgStat("Available",fmt(x.available),x.unit)}</div>
 <form class="card mg-page mg-editor" id="mg-adjust-form">
 <h2>Adjustment details</h2>${pending?'<div class="banner" role="status">The original adjustment is saved in this tab. Review its values and retry the identical request.</div>':""}<fieldset ${pending?"disabled":""} class="procurement-fieldset"><div class="mg-form-grid">${select("Adjustment type","direction",[["1","Increase stock"],["-1","Decrease stock"]],draft?.delta<0?"-1":"1")}${field("Quantity","qty","number",draft?Math.abs(draft.delta):1,"required min=1 max=2147483647 step=1")}</div>
 ${field("Adjustment reason","reason","text",draft?.reason||"","required maxlength=500")}</fieldset>
 <div class="banner" id="mg-adjust-preview" role="status"></div><p class="muted">This authorized manager adjustment posts immediately to the stock ledger. Reserved units cannot be adjusted away. Current balances and movement history are separate reads; other transactions may change them. The adjustment response does not identify a unique ledger entry.</p>
 <div class="error" role="alert" data-mg-error></div><div class="actions"><button type="submit" ${pending?.inFlight?"disabled":""}>${pending?.inFlight?"Waiting for response…":pending?"Retry same adjustment":"Post adjustment"}</button>${mgBack("Cancel","Inventory detail")}</div></form>`;
}
// Posted adjustments are an audit-history lens, not an approval queue.
const mgAdjustmentReviewFilters=()=>({...mgAuditDefault(),entity:"Inventory",action:"Adjusted"});
const mgAdjustmentReviewState=()=>managementState().adjustmentHistory||(managementState().adjustmentHistory={filters:mgAdjustmentReviewFilters(),cursors:[null],loaded:null});
const mgAdjustmentReviewIDs=(rows,inventory)=>new Set(rows.filter(x=>mgId(inventory,x.ref)).map(x=>x.ref));
function mgAdjustmentReviewForm(f){
 return `<form class="mg-filter tools" id="mg-adjustment-review-form" data-mg-filter="adjustment-review">
 ${field("Actor, listing ID or reason","q","search",f.q,"maxlength=200 autocomplete=off")}
 ${field("From (UTC)","start","date",f.start)}${field("Through (UTC)","end","date",f.end)}
 <button type="submit">Apply filters</button>${btn("Clear filters","mg-clear:adjustment-review","secondary")}
 </form><p class="error" role="alert" id="mg-adjustment-review-error"></p>
 ${mgNotice("Search matches recorded actor, listing ID, reason or event labels across all posted adjustments in your store. Calendar dates are UTC; displayed timestamps are Philippine time (PHT). Applying filters resets to the newest matching events.")}`;
}
function mgAdjustmentReviewTable(rows,inventory){
 return table(["Timestamp (PHT)","Listing","Actor","Reason","Ledger"],rows.map(x=>{
  const listing=inventory&&mgId(inventory,x.ref);
  return [e(mgTime(x.created)),(listing?`<strong>${e(listing.name)}</strong><div class="muted">${e(listing.sku)}</div>`:"")+"<div>Listing #"+e(x.ref)+"</div>",e(x.actor),e(x.reason||"—"),
   listing?btn("View ledger","mg-adjustment-ledger:"+x.ref,"secondary","View ledger for listing #"+x.ref):'<span class="muted">Unavailable</span>'];
 }));
}
async function mgAdjustmentReview(){
 if(!manager())throw Error("Only a store manager can review adjustments.");
 const current=mgReadCurrent(),a=mgAdjustmentReviewState(),f={...a.filters,entity:"Inventory",action:"Adjusted",store_id:""},before=a.cursors.at(-1);
 a.loaded=null;
 let result=null,inventory=null,error="";
 try{
  result=await api(mgAuditURL(f,before));if(!current())return null;
  if(!mgAuditResponseOK(result,f,before)||result.items.some(x=>!mgAdjustmentTimestampOK(x.created)||!mgAdjustmentSearchOK(x,f.q)))throw Error("The server returned an invalid or mismatched adjustment page.");
 }catch(err){if(!current())return null;result=null;error=err.message||"Adjustment history could not be loaded.";}
 // The independently authorized inventory snapshot verifies links; a failed
 // directory cannot turn verified posted events into an empty history.
 if(result?.items.length){
  try{const rows=await api("/inventory");if(!current())return null;if(mgInventoryValid(rows))inventory=rows;}
  catch(err){if(!current())return null;}
 }
 if(!current())return null;
 if(result)a.loaded={version:renderId,next:result.next_before_id,refs:inventory?mgAdjustmentReviewIDs(result.items,inventory):new Set()};
 const count=result?.items.length??0;
 return title("Adjustment review","Review posted stock adjustments for your store.",btn("Refresh history","mg-adjustment-refresh","secondary"))+
 mgPending("Pending approvals","The current API only supports direct manager-authorized adjustments. A pending approval queue, approve and reject decisions are not yet available.")+
 `<section class="card mg-page mg-audit"><div class="sectionhead"><h2>Posted adjustment history</h2>${btn("Audit trail","nav:Audit","secondary")}</div>
 ${mgAdjustmentReviewForm(f)}
 ${result?`${mgNotice(mgAuditApplied(f))}<p class="muted mg-results" role="status" data-mg-count="adjustment-review">Page ${a.cursors.length} · ${fmt(count)} ${count===1?"record":"records"} on this page</p>
 ${count&&!inventory?`<div class="banner" role="status">Ledger links unavailable. Posted events are still shown. ${btn("Retry listing links","mg-adjustment-links-retry","secondary")}</div>`:""}
 <div data-mg-table="adjustment-review">${count?mgAdjustmentReviewTable(result.items,inventory):'<div class="empty">No matching posted adjustments.</div>'}</div>`:
 `<div class="error" role="alert">Could not load adjustment history: ${e(error)}</div>${btn("Retry history","mg-adjustment-retry","secondary")}`}
 <div class="actions">${a.cursors.length>1?btn("Newer adjustments","mg-adjustment-newer","secondary"):""}${result&&result.next_before_id!==null?btn("Older adjustments","mg-adjustment-older","secondary"):""}${result&&result.next_before_id===null&&count?'<span class="muted">No older matching adjustments.</span>':""}</div>
 ${mgNotice("Read-only posted events. The audit API does not store adjustment quantity or before/after balances. A verified ledger link opens the listing’s full movement history, not a matched individual movement.")}</section>`;
}
// Match literal ASCII searches defensively. Non-ASCII case folding differs
// across SQLite/PostgreSQL locales; those results use the server's filter echo.
function mgAdjustmentSearchOK(x,q){
 const fields=[x.actor,x.entity,x.action,x.reason,String(x.ref)];
 return !q||!/^[\x00-\x7f]+$/.test(q)||fields.some(v=>/[^\x00-\x7f]/.test(v))||fields.some(v=>v.toLowerCase().includes(q.toLowerCase()));
}
function mgAdjustmentDateOK(v){
 if(!v)return true;if(!/^\d{4}-\d{2}-\d{2}$/.test(v)||v.startsWith("0000"))return false;
 const date=new Date(v+"T00:00:00Z");return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===v;
}
function mgAdjustmentTimestampOK(v){
 return typeof v==="string"&&/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(v)&&mgAdjustmentDateOK(v.slice(0,10))&&Number.isFinite(Date.parse(v));
}
async function mgAdjustmentReviewApply(values){
 if(page!=="Adjustment review"||!manager())throw Error("Only a store manager can review adjustments.");
 const f=mgAdjustmentReviewFilters();
 for(const k of ["q","start","end"])f[k]=String(values[k]??"");
 f.q=f.q.trim();
 if(f.q.length>200||/[\x00-\x1f\x7f]/.test(f.q)||!mgAdjustmentDateOK(f.start)||!mgAdjustmentDateOK(f.end)||f.start&&f.end&&f.start>f.end)throw Error("Check the adjustment filters and date range.");
 const a=mgAdjustmentReviewState();a.filters=f;a.cursors=[null];a.loaded=null;await render(true);
}
async function mgAdjustmentReviewAction(op,val){
 if(!["mg-adjustment-older","mg-adjustment-newer","mg-adjustment-refresh","mg-adjustment-retry","mg-adjustment-links-retry","mg-adjustment-ledger"].includes(op)&&!(op==="mg-clear"&&val==="adjustment-review"))return false;
 if(page!=="Adjustment review"||!manager())throw Error("Only a store manager can review adjustments.");
 const a=mgAdjustmentReviewState();
 if(op==="mg-adjustment-ledger"){
  const id=Number(val);if(!mgAuditID(id)||a.loaded?.version!==renderId||!a.loaded.refs.has(id))throw Error("Refresh to verify this listing’s ledger link.");
  const m=managementState();m.origin="Adjustment review";m.selected=id;mgClearMovementFilters();page="Inventory detail";await render(true);return true;
 }
 if(op==="mg-adjustment-older"){if(a.loaded?.version!==renderId||!mgAuditID(a.loaded.next))return true;a.cursors.push(a.loaded.next);}
 else if(op==="mg-adjustment-newer"){if(a.cursors.length<=1)return true;a.cursors.pop();}
 else if(op==="mg-adjustment-refresh"||op==="mg-clear"){a.cursors=[null];if(op==="mg-clear")a.filters=mgAdjustmentReviewFilters();}
 a.loaded=null;await render(true);return true;
}
// /me is the only manager-authorized identity read; it is not a store
// configuration endpoint. Never display a mismatched account/store response.
function mgSettingsIdentityValid(account,actor){
 const positive=v=>Number.isSafeInteger(v)&&v>0;
 return !!account&&!Array.isArray(account)&&typeof account==="object"&&
  actor?.role==="manager"&&actor.active===1&&account.role==="manager"&&account.active===1&&
  positive(actor.id)&&positive(actor.store_id)&&account.id===actor.id&&account.store_id===actor.store_id&&
  typeof account.store_name==="string"&&account.store_name.trim().length>0&&account.store_name===actor.store_name;
}
function mgSettingsUnavailable(){
 return mgPending("Profile and fulfillment configuration","Store contact details, opening hours, pickup and delivery instructions, and store-wide policy settings are not available through the current API. No defaults or editable settings are assumed.");
}
async function mgSettings(){
 if(user?.role!=="manager")throw Error("Store settings are available to the store manager.");
 const current=mgReadCurrent(),actor=user;let account=null;
 try{account=await api("/me");}catch(err){if(!current())return null;}
 if(!current())return null;
 const heading=title("Store settings","Manage the settings available to your store.");
 if(!mgSettingsIdentityValid(account,actor))return heading+
  `<section class="card mg-page"><div class="mg-settings-error error" role="alert"><strong>Store identity unavailable</strong><p>The current account and store could not be verified. Retry or sign in again if your role or store assignment has changed.</p></div><div class="actions">${btn("Retry verification","mg-settings-refresh","secondary")}</div></section>`+
  mgSettingsUnavailable();
 return title("Store settings","Manage the settings available to your store.",btn("Refresh identity","mg-settings-refresh","secondary"))+
  `<section class="card mg-page mg-settings-identity"><div class="sectionhead"><h2>Store profile</h2><span class="pill">Verified</span></div>${mgDetails([["Store name",e(account.store_name)],["Store ID",e(account.store_id)],["Your role",e(mgRole(account.role))]])}${mgNotice("Read-only identity from your current account. Store profile editing is not supported.")}</section>
  <section class="card mg-page"><h2>Inventory thresholds</h2><p>Low-stock thresholds are configured per listing in its base stock unit. Review or edit a listing in Catalog; stock alerts reflect active listings and available stock.</p><div class="actions">${btn("Manage listing thresholds","nav:Catalog","secondary")}${btn("View stock alerts","nav:Stock alerts","secondary")}</div></section>
  <section class="card mg-page"><h2>Staff access</h2><p>Manage authorized staff accounts and account status in the Staff workspace.</p><div class="actions">${btn("Manage staff","nav:Staff","secondary")}</div></section>`+
  mgSettingsUnavailable();
}
const mgSupplierRows=(rows,f)=>rows.filter(x=>mgFind(x,f.q,["name","contact"])&&(!f.status||String(x.active)===f.status));
// The directory API returns complete manager/store-scoped supplier records.
function mgSupplierValid(rows){
 const seen=new Set();
 return user?.role==="manager"&&Number.isSafeInteger(user.store_id)&&user.store_id>0&&Array.isArray(rows)&&rows.every(x=>{
  if(!x||!Number.isSafeInteger(x.id)||x.id<=0||seen.has(x.id)||x.store_id!==user.store_id||
   typeof x.name!=="string"||!mgAdjustmentTrim(x.name)||x.name.length>500||
   !(x.contact===null||(typeof x.contact==="string"&&x.contact.length<=500))||
   !Number.isSafeInteger(x.lead_days)||x.lead_days<0||x.lead_days>2147483647||![0,1].includes(x.active))return false;
  seen.add(x.id);return true;
 });
}
async function mgReadSuppliers(current){
 state.suppliers=null;managementState().supplierQueue=null;managementState().supplierReviewView=null;
 const rows=await api("/suppliers");if(!current())return null;
 if(!mgSupplierValid(rows))throw Error("Supplier data unavailable. Refresh to load a valid store supplier snapshot.");
 state.suppliers=rows;return rows;
}
async function mgSupplierPurchases(rows,current){
 // Purchase follow-up is independently recoverable; do not make supplier
 // maintenance unavailable when the second read fails.
 let purchaseRows;
 try{purchaseRows=await api("/purchase-orders");}catch{return null;}
 if(!current()||!procurementValidList(purchaseRows))return null;
 const bySupplier=new Map(rows.map(x=>[x.id,{open:0,overdue:0}]));
 const today=procurementToday();let open=0,overdue=0;
 for(const p of purchaseRows){
  const tally=bySupplier.get(p.supplier_id);if(!tally)return null;
  if(procurementOpen(p)){tally.open++;open++;}
  if(procurementOverdue(p,today)){tally.overdue++;overdue++;}
 }
 return {rows:purchaseRows,bySupplier,today,open,overdue};
}
const mgSupplierPurchaseWarning=()=>`<div class="mg-supplier-warning" role="status"><p><strong>Purchase order data unavailable.</strong> Supplier records can still be maintained; purchase counts and related order history are not verified.</p>${btn("Retry purchase data","reload","secondary")}</div>`;
function mgSupplierOverview(rows,queue){
 const active=rows.filter(x=>x.active===1).length;
 return `<div class="mg-supplier-overview"><div class="mg-stats" role="group" aria-label="Store supplier summary">${mgStat("Active suppliers",fmt(active),fmt(rows.length)+" registered")}${mgStat("Open purchase orders",queue?fmt(queue.open):"Unavailable","Approved or partially received")}${mgStat("On-time delivery","Unavailable","Actual receipt timing is not in the list API")}${mgStat("Delayed orders",queue?fmt(queue.overdue):"Unavailable","Open and past expected delivery")}</div><p class="muted mg-supplier-scope">Store-wide counts; supplier status is registration status, not a performance rating.${queue?" Delays as of "+e(queue.today)+" (Philippine date).":""}</p></div>`+(queue?"":mgSupplierPurchaseWarning());
}
function mgSupplierTable(rows,queue){
 return table(["Supplier","Contact","Lead time","Open POs","Overdue POs","Status","Action"],rows.map(x=>{
  const tally=queue?.bySupplier.get(x.id);
  return [`<strong>${e(x.name)}</strong>`,e(x.contact||"—"),fmt(x.lead_days)+" days",tally?fmt(tally.open):"Unavailable",tally?fmt(tally.overdue):"Unavailable",pill(x.active?"Active":"Inactive"),btn("Details","mg-supplier:"+x.id,"secondary","Details for "+x.name)];
 }));
}
function mgSupplierResults(rows,f,queue){
 const visible=mgSupplierRows(rows,f);
 const html=visible.length?mgSupplierTable(visible,queue):`<div class="empty mg-supplier-empty"><strong>${rows.length?"No matching suppliers.":"No suppliers yet."}</strong><p>${rows.length?"Change or clear the filters to see other records.":"Add a supplier to start planning purchase orders."}</p></div>`;
 return {visible,html};
}
// Preserve the raw optimistic-concurrency snapshot, including a legacy null
// contact. Replacement contact is still a validated, normalized string.
const mgSupplierSnapshot=x=>({name:x.name,contact:x.contact,lead_days:x.lead_days,active:x.active});
const mgSupplierFields=["name","contact","lead_days","active"];
const mgSupplierIdentity=(a,b)=>!!a&&!!b&&a.id===b.id&&a.store_id===b.store_id;
const mgSupplierSame=(a,b)=>mgSupplierIdentity(a,b)&&mgSupplierFields.every(k=>a[k]===b[k]);
function mgSupplierSameRows(a,b){
 if(!mgSupplierValid(a)||!mgSupplierValid(b)||a.length!==b.length)return false;
 const previous=new Map(b.map(x=>[x.id,x]));
 return a.every(x=>mgSupplierSame(x,previous.get(x.id)));
}
function mgSupplierPayload(v,before){
 if(typeof v.name!=="string"||v.name.length>500||!mgAdjustmentTrim(v.name)||
 typeof v.contact!=="string"||v.contact.length>500||typeof v.lead_days!=="string"||
 !/^\d{1,10}$/.test(v.lead_days)||Number(v.lead_days)>mgAdjustmentLimit||
 (before&&(!["0","1"].includes(v.active)||!(before.contact===null||typeof before.contact==="string"))))return null;
 const payload={name:mgAdjustmentTrim(v.name),contact:mgAdjustmentTrim(v.contact),lead_days:Number(v.lead_days)};
 return before?{...payload,active:Number(v.active),expected:mgSupplierSnapshot(before)}:payload;
}
function mgSupplierAcknowledged(ack,r){
 if(!ack||typeof ack!=="object"||Array.isArray(ack)||!Number.isSafeInteger(ack.id)||ack.id<=0||ack.id>mgAdjustmentLimit)return false;
 // A keyed receipt correlates the creation, but a fresh scoped read must
 // still establish the record and its current values.
 if(r.id===null)return Object.keys(ack).length===2&&typeof r.idem==="string"&&!!r.idem&&
  ack.request_key===r.idem&&!r.existingIds.includes(ack.id)&&(r.ackId===undefined||r.ackId===ack.id);
 return mgSupplierValid([ack])&&ack.id===r.id&&ack.store_id===r.storeId&&
 mgSupplierFields.every(k=>ack[k]===r.payload[k]);
}
function mgSupplierVerified(ack,rows,r){
 if(!r.payload||!mgSupplierAcknowledged(ack,r)||!mgSupplierValid(rows))return false;
 const fresh=rows.find(x=>x.id===ack.id);
 return !!fresh&&fresh.store_id===r.storeId&&mgSupplierFields.every(k=>fresh[k]===(k==="active"&&r.id===null?1:r.payload[k]))&&
 (r.id===null||mgSupplierSame(fresh,ack));
}
function mgSupplierWriteCurrent(r){
 return user?.role==="manager"&&!!r&&r.storeId===user.store_id&&r.actor===user&&r.actorId===user.id&&r.session===token;
}
function mgSupplierReviewCurrent(r){
 const m=managementState(),v=m.supplierReviewView;
 return mgSupplierWriteCurrent(r)&&!r.inFlight&&v?.request===r&&v.actor===user&&v.session===token&&v.version===renderId&&v.page===page&&v.rows===state.suppliers&&
 (page!=="Supplier detail"||v.selected===m.selected)&&mgSupplierSameRows(v.rows,v.baseline);
}
function mgSupplierCreateReviewable(r,rows){
 return r.id!==null||(!r.restored||r.receiptVerified===true)&&Number.isSafeInteger(r.ackId)&&rows.some(x=>x.id===r.ackId&&x.store_id===r.storeId);
}
function mgSupplierWarning(rows){
 const m=managementState(),r=mgSupplierPending();m.supplierReviewView=null;if(!r)return m.supplierRecoveryInvalid?mgNotice("Saved supplier creation recovery could not be restored. Review the supplier directory before creating another record."):"";
 if(!mgSupplierWriteCurrent(r))return mgNotice("Supplier recovery belongs to a different account or store session. Sign in again before editing.");
 const matches=rows.filter(x=>r.id===null?(x.id===r.ackId||!!r.payload&&mgAdjustmentTrim(x.name).toLowerCase()===r.payload.name.toLowerCase()):x.id===r.id);
 const ready=!r.inFlight&&mgSupplierValid(rows)&&(r.id===null||matches.length>0);
 const reviewed=ready&&mgSupplierCreateReviewable(r,rows);
 if(ready)m.supplierReviewView={request:r,actor:user,session:token,version:renderId,page,selected:m.selected,rows,baseline:rows.map(x=>({...x}))};
 return `<section class="card fields mg-write-warning"><h2>${r.inFlight?(r.lookupInFlight?"Checking creation receipt":"Supplier submission in progress"):r.conflict?"Supplier changed since editing":"Supplier change not confirmed"}</h2>
 <p role="status">${r.inFlight?"Wait for the server response before making another supplier change.":r.conflict?"Review the current supplier record and reopen the edit form before saving again. Your attempted change was not applied.":r.id===null&&!r.payload?"A prior creation is unconfirmed. For privacy, supplier details were not saved. Check the original creation receipt, or re-enter the original details to retry using the same request key.":r.id===null?"Review current supplier records and retry the original creation using the same request. Matching values alone do not prove that this request succeeded. Do not automatically resubmit.":"Review current supplier records before another change. Matching values alone do not prove that this request succeeded. Do not automatically resubmit."} ${r.inFlight?"":r.id!==null?"Edit review is lost on reload or sign-out.":r.persistenceFailed?"Recovery could not be saved; keep this page open until reviewed.":"Creation recovery is available after reload in this signed-in tab; supplier details are not stored."}</p>
 ${mgDetails([...(r.payload?[["Submitted name",e(r.payload.name)],["Submitted contact",e(r.payload.contact||"—")],["Submitted lead time",fmt(r.payload.lead_days)+" days"],["Submitted status",e(r.payload.active===0?"Inactive":"Active")]]:[]),["Supplier reference",r.id!==null?e(r.id):r.ackId?(r.restored&&!r.receiptVerified?"Unverified saved reference #"+e(r.ackId):e(r.ackId)):"Not confirmed"]])}
 <h3>Current matching records</h3>${matches.length?table(["Reference","Supplier","Contact","Lead time","Status"],matches.map(x=>[e(x.id),e(x.name),e(x.contact||"—"),fmt(x.lead_days)+" days",pill(x.active?"Active":"Inactive")])):'<p class="muted">No matching record found.</p>'}
 ${r.id===null&&!r.inFlight?'<p class="muted">Supplier names need not be unique. Existing or matching records are not proof of a new creation.</p>':r.id!==null&&!matches.length&&!r.inFlight?'<p class="error" role="alert">The original supplier reference is missing from the verified scope. Refresh before resolving this review.</p>':""}
 ${r.id===null&&r.lookupStatus==="found"?'<p role="status">Original creation receipt verified against a fresh store directory. Review the current supplier record; original submitted values have not been verified by this lookup.</p>':r.id===null&&r.lookupStatus==="missing"?'<p role="status">No accessible creation receipt was found. This does not prove the original creation failed. You may retry with the original details and same key.</p>':r.id===null&&r.lookupStatus==="unavailable"?'<p role="alert">Creation receipt could not be verified. Refresh or retry the check; the original request remains unconfirmed.</p>':""}
 ${ready&&r.id===null?btn("Check creation receipt","mg-supplier-receipt","secondary"):""}
 ${ready&&r.id===null?(r.payload?btn("Retry original supplier creation","mg-supplier-retry","secondary"):btn("Re-enter supplier details","mg-supplier-reenter","secondary")):""}
 ${reviewed&&r.id===null?'<p class="muted">The creation receipt identified this reference, but its current details may differ. Review the current record before continuing.</p>':""}
 ${reviewed?btn("I reviewed supplier records","mg-supplier-reviewed","secondary"):""}</section>`;
}
async function mgSuppliers(){
 if(!manager())throw Error("Supplier records are available to the store manager.");
 const current=mgReadCurrent(),rows=await mgReadSuppliers(current);if(!current())return null;
 const queue=await mgSupplierPurchases(rows,current);if(!current())return null;
 managementState().supplierQueue=queue;const f=mgFilter("suppliers"),{visible,html}=mgSupplierResults(rows,f,queue);
 return title("Suppliers","Manage purchasing partners, contacts, lead times and purchase follow-up.",`<div class="actions mg-supplier-actions">${btn("Refresh","reload","secondary")}${btn("Purchase orders","nav:Purchase orders","secondary")}${mgSupplierPending()?"":btn("Add supplier","newsupplier")}</div>`)+mgSupplierWarning(rows)+mgSupplierOverview(rows,queue)+
 `<section class="card mg-page mg-supplier-panel"><div class="sectionhead"><h2>Supplier directory</h2></div>${mgFilterBox("suppliers",mgSearch("Search supplier or contact","q",f.q)+select("Status","status",[["","All statuses"],["1","Active"],["0","Inactive"]],f.status))}${mgTableBox("suppliers",html,visible.length)}</section>`;
}
async function mgSupplierDetail(){
 if(!manager())throw Error("Supplier records are available to the store manager.");
 const current=mgReadCurrent(),selected=managementState().selected,rows=await mgReadSuppliers(current);if(!current())return null;
 const x=mgId(rows,selected);if(!x)throw Error("Supplier not found.");
 const queue=await mgSupplierPurchases(rows,current);if(!current())return null;
 const orders=queue?.rows.filter(p=>p.supplier_id===x.id);
 const actions=`<div class="actions">${mgSupplierPending()?"":btn("Edit supplier","editsupplier:"+x.id)}${btn("Purchase orders","nav:Purchase orders","secondary")}</div>`;
 return mgBack("Suppliers","Suppliers")+title(x.name,"Supplier details",actions)+mgSupplierWarning(rows)+
 `<section class="card mg-page"><div class="sectionhead"><h2>Supplier information</h2>${pill(x.active?"Active":"Inactive")}</div>${mgDetails([["Supplier",e(x.name)],["Contact",e(x.contact||"—")],["Lead time",fmt(x.lead_days)+" days"]])}${mgNotice("Inactive suppliers cannot be selected for new purchase orders. Existing orders retain the supplier reference and show its current name; receiving remains available.")}</section>
 <section class="card mg-page"><h2>Related purchase orders</h2>${queue?table(["PO reference","Product","Expected","Outstanding","Status","Action"],orders.map(p=>[e(poRef(p.id)),e(p.product),e(p.eta),fmt(p.qty-p.received),pill(p.status)+(procurementOverdue(p,queue.today)?' <span class="pill bad">Overdue</span>':""),btn("Details","po:"+p.id,"secondary")])):mgSupplierPurchaseWarning()}</section>`;
}
async function mgSupplierForm(){
 if(!manager())throw Error("Supplier records are available to the store manager.");
 const m=managementState();m.supplierFormView=null;m.supplierExpected=null;m.supplierReviewView=null;
 const pending=mgSupplierPending(),recovery=pending&&pending.id===null&&!pending.payload&&!pending.inFlight&&m.supplierRecoveryForm===pending&&m.selected===null&&mgSupplierWriteCurrent(pending)?pending:null;
 if(pending&&!recovery)return title("Review supplier changes","Review supplier records before another submission.",btn("View suppliers","nav:Suppliers","secondary"));
 const current=mgReadCurrent(),id=m.selected,edit=id!==null;
 const rows=await mgReadSuppliers(current);if(!current())return null;
 const x=edit?mgId(rows,id):null;
 if(edit&&(!x||x.id>mgAdjustmentLimit))throw Error("Supplier not found or editing this reference is not supported.");
 m.supplierExpected=x?mgSupplierSnapshot(x):null;
 m.supplierFormView={version:renderId,id,rows,baseline:rows.map(x=>({...x})),before:x?{...x}:null,recovery};
 return mgBack("Suppliers","Suppliers")+title(recovery?"Recover supplier creation":edit?"Edit supplier":"New supplier",recovery?"Re-enter the original details. This retries the same request key, not a new creation.":edit?"Update the supplier record for your store.":"Add a purchasing partner to your store.")+(recovery?mgNotice("If the original request committed, the server will accept only identical normalized details. If it did not commit, the re-entered details will create one supplier. No supplier details were saved in browser storage."):"")+
 `<form class="card mg-page mg-editor" id="mg-supplier-form"><h2>Supplier information</h2>${field("Supplier name","name","text",x?.name||"","required maxlength=500")}${field("Contact details","contact","text",x?.contact||"","maxlength=500")}${edit&&x.contact===null?mgNotice("Contact not recorded. Enter the contact details, or leave blank to save an empty contact."):""}${field("Lead time (days)","lead_days","number",recovery?"":x?.lead_days??5,"required min=0 max=2147483647 step=1")}${edit?select("Supplier status","active",[[1,"Active"],[0,"Inactive"]],x.active)+mgNotice("Setting a supplier inactive prevents new purchase orders; existing orders remain available and display the current supplier name."):""}<div class="error" role="alert" data-mg-error></div><div class="actions"><button type="submit">${recovery?"Retry original creation":edit?"Save changes":"Create supplier"}</button>${mgBack("Cancel",edit?"Supplier detail":"Suppliers")}</div></form>`;
}
// A02 store directory, profile and status review share one validated snapshot.
// Never turn malformed or stale records into activation actions or counts.
function mgStoreSnapshotValid(rows){
 const seen=new Set(),text=x=>typeof x==="string"&&!!mgAdjustmentTrim(x)&&[...x].length<=500&&!x.includes("\0");
 return Array.isArray(rows)&&rows.every(x=>{
  if(!x||!Number.isSafeInteger(x.id)||x.id<=0||seen.has(x.id)||!text(x.name)||!text(x.location)||![0,1].includes(x.active))return false;
  seen.add(x.id);return true;
 });
}
async function mgReadStores(current){
 if(user?.role!=="admin")throw Error("Platform administrator access is required.");
 const scope=mgStoreScope();
 state.stores=null;state.storeSnapshotVersion=null;state.storeDirectoryView=null;managementState().storeFormView=null;managementState().storeReviewView=null;
 const rows=await api("/admin/stores");if(!current()||!mgStoreScopeCurrent(scope))return null;
 if(!mgStoreSnapshotValid(rows))throw Error("Store records could not be verified. Refresh to load a valid store snapshot.");
 state.stores=rows.map(({id,name,location,active})=>({id,name,location,active}));state.storeSnapshotVersion=renderId;state.storeDirectoryView=mgStoreView(state.stores);
 return state.stores;
}
const mgStoreCurrent=()=>state.storeSnapshotVersion===renderId&&mgStoreViewCurrent(state.storeDirectoryView);
const mgStoreRows=(rows,f)=>rows.filter(x=>(mgFind(x,f.q,["name","location","id"])||String(x.id)===(f.q||"").trim().replace(/^#\s*/,""))&&(!f.status||String(x.active)===f.status)).sort((a,b)=>a.name.localeCompare(b.name)||a.id-b.id);
const mgStoreStatus=x=>mgAdminPending("store")?btn("Review earlier change","nav:Stores","secondary"):btn(x.active===1?"Deactivate":"Activate","storestatus:"+x.id,x.active===1?"danger":"secondary",(x.active===1?"Deactivate ":"Activate ")+x.name);
const mgStoreTable=rows=>table(["Store","Location","Status","Action"],rows.map(x=>[`<strong>${e(x.name)}</strong><div class="muted">Store #${e(x.id)}</div>`,e(x.location),mgAccountPill(x.active),`<div class="actions">${btn("Details","mg-store:"+x.id,"secondary","Details for "+x.name)}${mgStoreStatus(x)}</div>`]));
function mgStoreResults(rows,f){
 const visible=mgStoreRows(rows,f);
 return {visible,html:visible.length?mgStoreTable(visible):`<div class="empty mg-stock-empty"><strong>${rows.length?"No matching stores.":"No stores found."}</strong><p>${rows.length?"Change or clear the filters to see other stores.":"No store workspaces were returned."}</p></div>`};
}
const mgStoreShortcut=(label,value,note,status,f)=>`<button type="button" class="card mg-stat mg-account-shortcut" data-act="mg-store-filter:${status||"all"}" data-store-status="${status}" aria-pressed="${(f.status||"")===status}"><span>${e(label)}</span><strong>${fmt(value)}</strong><small>${e(note)}</small></button>`;
function mgStoreOverview(rows,f){
 const active=rows.filter(x=>x.active===1).length;
 return `<div class="mg-account-overview mg-store-overview"><div class="mg-stats" role="group" aria-label="Store summary">${mgStoreShortcut("Total stores",rows.length,"Registered workspaces","",f)}${mgStoreShortcut("Active stores",active,"Store enabled","1",f)}${mgStoreShortcut("Inactive stores",rows.length-active,"Store access disabled","0",f)}</div><p class="muted mg-account-scope">Platform-wide current snapshot · select a status card to filter stores.</p></div>`;
}
async function mgStores(){
 const current=mgReadCurrent(),rows=await mgReadStores(current);if(!current()||!rows)return null;const f=mgFilter("stores"),{visible,html}=mgStoreResults(rows,f);
 return title("Stores","Onboard and manage agricultural store workspaces.",mgAdminPending("store")?"":btn("Add store","newstore"))+mgAdminWarning("store",rows)+mgStoreOverview(rows,f)+
 `<section class="card mg-page">${mgFilterBox("stores",mgSearch("Store name or location","q",f.q)+select("Status","status",[["","All statuses"],["1","Active"],["0","Inactive"]],f.status))}${mgTableBox("stores",html,visible.length)}</section>`;
}
async function mgStoreDetail(){
 if(user?.role!=="admin")throw Error("Platform administrator access is required.");
 const current=mgReadCurrent(),selected=managementState().selected;state.accounts=null;
 const rows=await mgReadStores(current);if(!current()||!rows)return null;const x=mgId(rows,selected);
 if(!x)throw Error("Store not found.");
 let accounts=null;
 try{
  const users=await api("/admin/users");if(!current())return null;
  if(mgAccountsValid(users,rows))accounts=users.filter(a=>a.store_id===x.id);
 }catch(err){if(!current())return null;}
 if(!current()||!mgStoreCurrent())return null;
 const assigned=accounts===null?`<div class="empty" role="status"><strong>Assigned accounts unavailable</strong><p>Account records could not be verified. The store profile is still available.</p>${btn("Retry assigned accounts","mg-store-accounts-retry","secondary")}</div>`:accounts.length?table(["Name","Role","Status"],accounts.map(a=>[e(a.name),e(mgRole(a.role)),mgAccountPill(a.active)])):'<div class="empty">No accounts assigned to this store.</div>';
 return mgBack("Stores","Stores")+title(x.name,"Store #"+x.id,mgStoreStatus(x))+mgAdminWarning("store",rows)+
 `<section class="card mg-page"><h2>Store profile</h2>${mgDetails([["Location",e(x.location)],["Status",mgAccountPill(x.active)],["Assigned accounts",accounts===null?"Unavailable":fmt(accounts.length)]])}</section>
 <section class="card mg-page"><div class="sectionhead"><h2>Assigned accounts</h2>${btn("Manage users","nav:Users","secondary")}</div>${assigned}${mgNotice("Owner assignment and contact or profile editing are not supported yet.")}</section>`;
}
// Account status is the account's enabled flag, not evidence of a recent login
// or effective access to an inactive store. Manager scope is enforced by /staff;
// that projection intentionally omits store_id.
const mgAccountRoles=()=>user.role==="admin"?["farmer","manager","staff","admin"]:["manager","staff"];
const mgAccountId=id=>Number.isSafeInteger(id)&&id>0;
const mgAccountText=value=>typeof value==="string"&&value.trim().length>0;
function mgAccountStoresValid(rows){
 const ids=new Set();
 return Array.isArray(rows)&&rows.every(x=>{
  if(!x||!mgAccountId(x.id)||ids.has(x.id)||!mgAccountText(x.name)||![0,1].includes(x.active))return false;
  ids.add(x.id);return true;
 });
}
function mgAccountsValid(rows,stores){
 const isAdmin=user.role==="admin",ids=new Set(),emails=new Set();
 if(!isAdmin&&(!manager()||!mgAccountId(user.store_id)))return false;
 if(isAdmin&&!mgAccountStoresValid(stores))return false;
 const roles=mgAccountRoles(),storeIds=new Set((stores||[]).map(x=>x.id));
 return Array.isArray(rows)&&rows.every(x=>{
  if(!x||!mgAccountId(x.id)||ids.has(x.id)||!mgAccountText(x.name)||!mgAccountText(x.email)||emails.has(x.email.toLowerCase())||!roles.includes(x.role)||![0,1].includes(x.active))return false;
  if(isAdmin){
   if(["manager","staff"].includes(x.role)?!mgAccountId(x.store_id)||!storeIds.has(x.store_id):x.store_id!==null)return false;
  }else if(Object.hasOwn(x,"store_id")&&x.store_id!==user.store_id)return false;
  ids.add(x.id);emails.add(x.email.toLowerCase());return true;
 });
}
async function mgReadAccounts(current){
 if(!mgAdminAllowed("account"))throw Error("Account management access is required.");
 state.accounts=null;managementState().accountFormView=null;managementState().accountReviewView=null;
 const rows=await api(mgAdminBase("account"));if(!current())return null;
 const stores=user.role==="admin"?await api("/admin/stores"):null;if(!current())return null;
 if(stores!==null&&!mgAccountStoresValid(stores))throw Error("Store records could not be verified.");
 if(!mgAccountsValid(rows,stores))throw Error("Account records could not be verified.");
 state.accounts=rows;if(stores!==null)state.stores=stores;
 return {rows,stores};
}
const mgAccountRows=(rows,f)=>rows.filter(x=>
 (!f.q||mgFind(x,f.q,["name","email","id"])||String(x.id)===(f.q||"").trim().replace(/^#/,""))&&
 (!f.status||String(x.active)===f.status)&&(!f.role||x.role===f.role)&&
 (!f.store||(f.store==="unassigned"?x.store_id===null:String(x.store_id)===f.store)))
 .sort((a,b)=>String(a.name).localeCompare(String(b.name))||a.id-b.id);
const mgAccountStore=x=>user.role==="admin"?(mgId(state.stores||[],x.store_id)?.name||(x.store_id?"Store #"+x.store_id:"Not assigned")):user.store_name||"Your store";
const mgAccountCanManage=x=>String(x.id)!==String(user.id)&&(user.role==="admin"||manager()&&x.role==="staff");
const mgAccountPill=active=>active?pill("Active"):'<span class="pill bad">Inactive</span>';
const mgAccountStatus=x=>mgAccountCanManage(x)?mgAdminPending("account")?btn("Review earlier change","nav:"+mgAdminList("account"),"secondary"):btn(x.active?"Deactivate":"Activate","userstatus:"+x.id,x.active?"danger":"secondary",(x.active?"Deactivate ":"Activate ")+x.name):"";
const mgAccountTable=rows=>table(["Name / ID","Email","Role",...(user.role==="admin"?["Store"]:[]),"Status","Action"],rows.map(x=>[`<strong>${e(x.name)}</strong><div class="muted">#${e(x.id)}</div>`,e(x.email),e(mgRole(x.role)),...(user.role==="admin"?[e(mgAccountStore(x))+(mgId(state.stores||[],x.store_id)?.active===0?' <div class="muted">Inactive store</div>':"")]:[]),mgAccountPill(x.active),`<div class="actions">${btn("Details","mg-account:"+x.id,"secondary","Details for "+x.name)}${mgAccountStatus(x)}${String(x.id)===String(user.id)?'<span class="muted">Current account</span>':""}</div>`]));
function mgAccountResults(rows,f){
 const visible=mgAccountRows(rows,f);
 return {visible,html:visible.length?mgAccountTable(visible):`<div class="empty mg-stock-empty"><strong>${rows.length?"No matching accounts.":"No accounts found."}</strong><p>${rows.length?"Change or clear the filters to see other accounts.":"No accounts were returned for this workspace."}</p></div>`};
}
const mgAccountShortcut=(label,value,note,status,f,tone="")=>`<button type="button" class="card mg-stat mg-account-shortcut ${tone}" data-act="mg-account-filter:${status||"all"}" data-account-status="${status}" aria-pressed="${(f.status||"")===status}"><span>${e(label)}</span><strong>${fmt(value)}</strong><small>${e(note)}</small></button>`;
function mgAccountOverview(rows,f){
 const active=rows.filter(x=>x.active===1).length;
 return `<div class="mg-account-overview"><div class="mg-stats" role="group" aria-label="Account summary">${mgAccountShortcut("Total accounts",rows.length,"Registered accounts in scope","",f)}${mgAccountShortcut("Active accounts",active,"Account enabled","1",f,"mg-account-active")}${mgStat("Roles represented",fmt(new Set(rows.map(x=>x.role)).size),"Distinct roles in current scope")}${mgAccountShortcut("Disabled accounts",rows.length-active,"Account access removed","0",f,"mg-account-disabled")}</div><p class="muted mg-account-scope">${user.role==="admin"?"Platform-wide":"Store-wide"} counts · select a status card to filter accounts. Active account status alone does not guarantee sign-in access.</p></div>`;
}
function mgAccountPermissions(){
 const roles=user.role==="admin"?[["Farmer","Browse, order and manage their own orders."],["Store manager","Manage their assigned store's catalog, inventory, operations and authorized staff."],["Store staff","Perform authorized store operations; no account management or financial reporting."],["Platform admin","Manage platform stores and accounts; review authorized aggregate reports and audit history."]]:[["Store manager","View store membership and manage store staff; cannot modify other managers."],["Store staff","Perform authorized store operations; cannot manage accounts or access financial reporting."]];
 return `<details class="card mg-account-permissions"><summary>Role permissions</summary><p class="muted">Read-only overview of current role boundaries. Role changes, custom permissions and invitations are not available through the current API.</p>${mgDetails(roles.map(([name,description])=>[name,e(description)]))}</details>`;
}
async function mgAccounts(){
 const isAdmin=user.role==="admin",current=mgReadCurrent(),snapshot=await mgReadAccounts(current);if(!current()||!snapshot)return null;
 const {rows,stores}=snapshot,kind=isAdmin?"users":"staff",f=mgFilter(kind),{visible,html}=mgAccountResults(rows,f);
 return title(isAdmin?"Users and roles":"Store staff",isAdmin?"Manage platform accounts, roles and access.":"Manage membership and access for your current store.",mgAdminPending("account")?"":btn(isAdmin?"Add user":"Add staff","newuser"))+
 mgAdminWarning("account",rows)+mgAccountOverview(rows,f)+mgAccountPermissions()+
 `<section class="card mg-page mg-account-panel"><div class="sectionhead"><h2>User accounts</h2></div>${mgFilterBox(kind,mgSearch("Search name, email or ID","q",f.q)+select("Role","role",[["","All roles"],...mgAccountRoles().map(r=>[r,mgRole(r)])],f.role)+select("Status","status",[["","All statuses"],["1","Active"],["0","Inactive"]],f.status)+(isAdmin?select("Store","store",[["","All stores"],["unassigned","Not assigned"],...stores.map(s=>[s.id,s.name+(s.active?"":" (inactive)")])],f.store):""))}${mgTableBox(kind,html,visible.length)}</section>`;
}
async function mgAccountDetail(){
 const isAdmin=user.role==="admin",current=mgReadCurrent(),selected=managementState().selected,snapshot=await mgReadAccounts(current);if(!current()||!snapshot)return null;
 const {rows}=snapshot,x=mgId(rows,selected);if(!x)throw Error("Account not found.");
 return mgBack(isAdmin?"Users":"Staff",isAdmin?"Users":"Staff")+title(x.name,"Account membership",mgAccountStatus(x))+mgAdminWarning("account",rows)+
 `<section class="card mg-page"><h2>Account information</h2>${mgDetails([["Account ID","#"+e(x.id)],["Email",e(x.email)],["Role",e(mgRole(x.role))],["Workspace",e(mgAccountStore(x))+(isAdmin&&mgId(state.stores||[],x.store_id)?.active===0?" (inactive store)":"")],["Status",mgAccountPill(x.active)]])}${mgNotice("Account status is not a last-login record. Changes to role, store assignment and invitation workflow are not exposed by the current API.")}</section>`;
}
// These endpoints do not provide an idempotency contract. Never keep a
// password in the recovery state or retry a provision/status request blindly.
const mgAdminAllowed=kind=>kind==="store"?user?.role==="admin":kind==="account"&&["manager","admin"].includes(user?.role);
const mgAdminList=kind=>kind==="store"?"Stores":user.role==="admin"?"Users":"Staff";
const mgAdminBase=kind=>kind==="store"?"/admin/stores":user.role==="admin"?"/admin/users":"/staff";
const mgAdminDetail=kind=>kind==="store"?"Store detail":"Account detail";
const mgAdminPending=kind=>mgAdminAllowed(kind)?managementState().adminWrites?.[kind]:null;
// Store creation/status requests have no idempotency key. Bind verified
// records, submitted intent and review to the current administrator/session.
const mgStoreScope=()=>({actor:user,actorId:user.id,actorRole:user.role,actorStore:user.store_id,session:token});
const mgStoreScopeCurrent=v=>!!v&&user?.role==="admin"&&v.actor===user&&v.actorId===user.id&&v.actorRole===user.role&&v.actorStore===user.store_id&&v.session===token;
const mgStoreIdentity=(a,b)=>!!a&&!!b&&["id","name","location"].every(k=>a[k]===b[k]);
const mgStoreSameRows=(a,b)=>a.length===b.length&&a.every(x=>{const old=b.find(t=>t.id===x.id);return mgStoreIdentity(x,old)&&x.active===old.active;});
function mgStoreView(rows){
 return {...mgStoreScope(),version:renderId,page,selected:managementState().selected,rows,baseline:rows.map(x=>({...x}))};
}
function mgStoreViewCurrent(v){
 return mgStoreScopeCurrent(v)&&v.version===renderId&&v.page===page&&v.selected===managementState().selected&&v.rows===state.stores&&
 mgStoreSnapshotValid(v.rows)&&mgStoreSnapshotValid(v.baseline)&&mgStoreSameRows(v.rows,v.baseline);
}
function mgStoreReviewCurrent(r){
 const v=managementState().storeReviewView;
 return mgStoreScopeCurrent(r)&&!r.inFlight&&v?.request===r&&mgStoreCurrent()&&mgStoreViewCurrent(v)&&
 (page!=="Store detail"||!!mgId(v.rows,v.selected))&&(r.id===null||mgStoreIdentity(mgId(v.rows,r.id),r.before));
}
function mgStorePayload(values,id,before){
 if(id!==null)return before&&before.id===id&&["0","1"].includes(values.active)&&Number(values.active)===1-before.active?{active:Number(values.active)}:null;
 if(![values.name,values.location].every(x=>typeof x==="string"&&[...x].length<=500&&!x.includes("\0")&&!!mgAdjustmentTrim(x)))return null;
 return {name:mgAdjustmentTrim(values.name),location:mgAdjustmentTrim(values.location)};
}
// Account writes are non-idempotent. Bind the form and recovery to a verified
// account/store snapshot in this session, not to an ID from the DOM alone.
const mgAccountScope=()=>({actor:user,actorId:user.id,actorRole:user.role,actorStore:user.store_id,session:token});
const mgAccountScopeCurrent=v=>!!v&&mgAdminAllowed("account")&&v.actor===user&&v.actorId===user.id&&v.actorRole===user.role&&v.actorStore===user.store_id&&v.session===token;
const mgAccountIdentity=(a,b)=>!!a&&!!b&&["id","name","email","role"].every(k=>a[k]===b[k])&&(user.role!=="admin"||a.store_id===b.store_id);
const mgAccountSameRows=(a,b)=>a.length===b.length&&a.every(x=>{const old=b.find(t=>t.id===x.id);return mgAccountIdentity(x,old)&&x.active===old.active;});
const mgAccountSameStores=(a,b)=>a===null&&b===null||mgAccountStoresValid(a)&&mgAccountStoresValid(b)&&a.length===b.length&&a.every(x=>{const old=b.find(t=>t.id===x.id);return !!old&&x.name===old.name&&x.active===old.active;});
function mgAccountView(rows,stores){
 return {...mgAccountScope(),version:renderId,page,selected:managementState().selected,rows,stores,baseline:rows.map(x=>({...x})),storeBaseline:stores?.map(x=>({...x}))??null};
}
function mgAccountViewCurrent(v){
 return mgAccountScopeCurrent(v)&&v.version===renderId&&v.page===page&&v.selected===managementState().selected&&v.rows===state.accounts&&
 (user.role!=="admin"||v.stores===state.stores)&&mgAccountsValid(v.rows,v.stores)&&mgAccountsValid(v.baseline,v.storeBaseline)&&
 mgAccountSameRows(v.rows,v.baseline)&&mgAccountSameStores(v.stores,v.storeBaseline);
}
function mgAccountReviewCurrent(r){
 const v=managementState().accountReviewView;
 return mgAccountScopeCurrent(r)&&!r.inFlight&&v?.request===r&&mgAccountViewCurrent(v)&&
 (page!=="Account detail"||!!mgId(v.rows,v.selected))&&(r.id===null||mgAccountIdentity(mgId(v.rows,r.id),r.before));
}
function mgAccountPayload(v,id,before,stores,rows){
 if(id!==null)return before&&mgAccountCanManage(before)&&["0","1"].includes(v.active)&&Number(v.active)===1-before.active?{active:Number(v.active)}:null;
 if(typeof v.name!=="string"||!mgAdjustmentTrim(v.name)||v.name.length>120||
 typeof v.email!=="string"||v.email.length>254||typeof v.password!=="string"||[...v.password].length<12||v.password.length>256)return null;
 const name=mgAdjustmentTrim(v.name),email=mgAdjustmentTrim(v.email).toLowerCase();
 // Match the API's non-whitespace email contract (including Python's Unicode
 // whitespace characters). Native email validity remains an additional check.
 if(!/^[^\s@\u001c-\u001f\u0085]+@[^\s@\u001c-\u001f\u0085]+\.[^\s@\u001c-\u001f\u0085]+$/u.test(email)||email.length>254||rows.some(x=>x.email.toLowerCase()===email))return null;
 if(user.role==="manager")return mgAccountId(user.store_id)&&user.store_id<=mgAdjustmentLimit?{name,email,password:v.password}:null;
 if(!["farmer","admin","manager","staff"].includes(v.role))return null;
 const needsStore=["manager","staff"].includes(v.role),sid=needsStore&&typeof v.store_id==="string"&&/^\d{1,10}$/.test(v.store_id)?Number(v.store_id):null;
 if(needsStore?(!mgAccountId(sid)||sid>mgAdjustmentLimit||!stores.some(s=>s.id===sid&&s.active===1)):(v.store_id!==""&&v.store_id!==undefined))return null;
 return {name,email,password:v.password,role:v.role,store_id:sid};
}
function mgAccountAcknowledged(ack,r){
 if(!ack||typeof ack!=="object"||Array.isArray(ack)||!mgAccountId(ack.id)||ack.id>mgAdjustmentLimit)return false;
 if(r.id!==null)return Object.keys(ack).length===2&&ack.id===r.id&&ack.active===r.active;
 return Object.keys(ack).length===6&&!r.existingIds.includes(ack.id)&&ack.name===r.name&&ack.email===r.email&&ack.role===r.role&&ack.store_id===r.store_id&&ack.active===1;
}
function mgAccountReconciled(ack,r,rows,stores){
 if(!mgAccountAcknowledged(ack,r)||!mgAccountsValid(rows,stores))return false;
 const x=rows.find(x=>x.id===ack.id);
 return !!x&&(r.id!==null?mgAccountIdentity(x,r.before)&&x.active===r.active:
 x.name===r.name&&x.email===r.email&&x.role===r.role&&x.active===1&&(user.role!=="admin"||x.store_id===r.store_id));
}
function mgAccountWarning(rows){
 const m=managementState(),r=mgAdminPending("account");m.accountReviewView=null;if(!r)return "";
 if(!mgAccountScopeCurrent(r))return mgNotice("Account recovery belongs to a different account or store session. Sign in again before editing.");
 const matches=rows.filter(x=>r.id!==null?x.id===r.id:x.id===r.ackId||x.email.toLowerCase()===r.email);
 const stores=user.role==="admin"?state.stores:null;
 const ready=!r.inFlight&&rows===state.accounts&&mgAccountsValid(rows,stores)&&(r.id===null||mgAccountIdentity(matches[0],r.before));
 if(ready)m.accountReviewView={...mgAccountView(rows,stores),request:r};
 const current=matches.length?matches.map(x=>"#"+e(x.id)+" · "+e(x.name)+" · "+e(x.email)+" · "+e(mgRole(x.role))+" · "+e(x.active?"Active":"Inactive")+(user.role==="admin"&&x.store_id?" · Store #"+e(x.store_id):"")).join("; "):"No matching record found";
 const submitted=r.id!==null?e(r.name)+" (#"+e(r.id)+") · "+(r.active?"Activate":"Deactivate"):e(r.name)+" · "+e(r.email)+" · "+e(mgRole(r.role))+(r.store_id?" · Store #"+e(r.store_id):"");
 return '<section class="card fields mg-write-warning"><h2>'+(r.inFlight?"Administration request in progress":"Administration change not confirmed")+'</h2><p role="status">'+(r.inFlight?"Wait for the server response before making another change.":"Review the refreshed records before another change. A matching record or status is not proof that the earlier request succeeded. Do not submit it again automatically. Review is available in this tab only and is lost on reload or sign-out.")+'</p>'+mgDetails([["Submitted change",submitted],["Current records",current]])+
 (r.id!==null&&!r.inFlight&&!ready?'<p class="error" role="alert">The original account identity is missing from the verified scope. Refresh before resolving this review.</p>':"")+'<div class="actions">'+(matches.length===1?btn("View matching record","mg-account:"+matches[0].id,"secondary"):"")+(ready?btn("I reviewed the records","mg-admin-reviewed:account","secondary"):"")+'</div></section>';
}
function mgAdminWarning(kind,rows){
 if(kind==="account")return mgAccountWarning(rows);
 if(kind!=="store")return "";
 const m=managementState(),r=mgAdminPending("store");m.storeReviewView=null;if(!r)return "";
 if(!mgStoreScopeCurrent(r))return mgNotice("Store recovery belongs to a different administrator session. Sign in again before editing.");
 const matches=rows.filter(x=>r.id!==null?x.id===r.id:x.id===r.ackId||x.name===r.name&&x.location===r.location);
 const ready=!r.inFlight&&rows===state.stores&&mgStoreCurrent()&&(r.id===null||mgStoreIdentity(matches[0],r.before));
 if(ready)m.storeReviewView={...mgStoreView(rows),request:r};
 const current=matches.length?matches.map(x=>"#"+e(x.id)+" · "+e(x.name)+" · "+e(x.active?"Active":"Inactive")+" · "+e(x.location)).join("; "):"No matching record found";
 const submitted=r.id!==null?e(r.name)+" (#"+e(r.id)+") · "+(r.active?"Activate":"Deactivate"):e(r.name)+" · "+e(r.location);
 return '<section class="card fields mg-write-warning"><h2>'+(r.inFlight?"Administration request in progress":"Administration change not confirmed")+'</h2><p role="status">'+(r.inFlight?"Wait for the server response before making another change.":"Review the refreshed records before another change. A matching record or status is not proof that the earlier request succeeded. Do not submit it again automatically. Review is available in this tab only and is lost on reload or sign-out.")+'</p>'+mgDetails([["Submitted change",submitted],["Current records",current]])+
 (r.id!==null&&!r.inFlight&&!ready?'<p class="error" role="alert">The original store identity is missing from the verified scope. Refresh before resolving this review.</p>':r.id===null&&!r.inFlight?'<p class="muted">Store names and locations need not be unique. Matching records alone do not prove a new store was created.</p>':"")+'<div class="actions">'+(matches.length===1?btn("View matching record","mg-store:"+matches[0].id,"secondary"):"")+(ready?btn("I reviewed the records","mg-admin-reviewed:store","secondary"):"")+'</div></section>';
}
async function mgAdminForm(kind,status=false){
 if(!mgAdminAllowed(kind))throw Error("Administration access is required.");
 if(kind==="account"){managementState().accountFormView=null;managementState().accountReviewView=null;}
 else{managementState().storeFormView=null;managementState().storeReviewView=null;}
 if(mgAdminPending(kind))return title("Review earlier change","Review current records before another administration request.",btn("View records","nav:"+mgAdminList(kind),"secondary"));
 const current=mgReadCurrent(),id=managementState().selected,isAdmin=user.role==="admin",base=mgAdminBase(kind);
 const snapshot=kind==="account"?await mgReadAccounts(current):null;if(!current())return null;
 const rows=kind==="account"?snapshot.rows:await mgReadStores(current);if(!current()||!rows)return null;
 const x=status?mgId(rows,id):null;if(status&&(!x||kind==="account"&&!mgAccountCanManage(x)))throw Error("This record cannot be managed by your account.");
 const storeOptions=kind==="account"&&!status&&isAdmin?snapshot.stores.filter(s=>s.active===1):[];if(!current())return null;
 if(kind==="account"){
  if(status&&(!mgAccountId(x.id)||x.id>mgAdjustmentLimit))throw Error("This account reference cannot be managed.");
  managementState().accountFormView={...mgAccountView(rows,snapshot.stores),id:status?x.id:null,before:x?{...x}:null};
 }else{
  if(status&&(!Number.isSafeInteger(x.id)||x.id>mgAdjustmentLimit||x.id!==id))throw Error("This store reference cannot be managed.");
  managementState().storeFormView={...mgStoreView(rows),id:status?x.id:null,before:x?{...x}:null};
 }
 let fields,heading,description,submit;
 if(status){
  const active=x.active?0:1;submit=active?"Activate":"Deactivate";heading=submit+" "+x.name;
  description=kind==="store"?(active?"Restore access to this store?":"Deactivating this store revokes its staff and manager sessions. Records are retained."):(active?"Enable this account? An inactive store still prevents its staff and managers from signing in.":"Deactivating this account revokes its sessions. Existing records are retained.");
  fields=mgDetails([["Record",e(x.name)+" (#"+e(x.id)+")"],["Current status",kind==="account"?mgAccountPill(x.active):pill(x.active?"Active":"Inactive")],["Requested status",kind==="account"?mgAccountPill(active):pill(active?"Active":"Inactive")]])+'<input type="hidden" name="active" value="'+active+'">';
 }else if(kind==="store"){
  heading="Onboard store";description="Create an agricultural store workspace.";submit="Create store";
  fields=field("Store name","name","text","","required maxlength=500")+field("Location","location","text","","required maxlength=500");
 }else{
  heading=isAdmin?"Create user account":"Create staff account";description=isAdmin?"Choose the existing role and workspace for the new account.":"This account will be store staff in your current workspace.";submit="Create account";
  fields='<div class="mg-form-grid">'+field("Full name","name","text","","required maxlength=120 autocomplete=name")+field("Email address","email","email","","required maxlength=254 autocomplete=email")+field("Temporary password","password","password","","required minlength=12 maxlength=256 autocomplete=new-password")+'</div>'+
  (isAdmin?'<div class="mg-form-grid">'+select("Account role","role",storeOptions.length?[["farmer","Farmer"],["manager","Store manager"],["staff","Store staff"],["admin","Platform administrator"]]:[["farmer","Farmer"],["admin","Platform administrator"]])+select("Store assignment","store_id",[["","Not assigned"],...storeOptions.map(s=>[s.id,s.name])])+'</div>':mgNotice("Store: "+(user.store_name||user.store_id)))+mgNotice("Provide a unique password; it will not be saved in the recovery notice. Account invitation and password reset are not yet supported.");
 }
 return mgBack(mgAdminList(kind),mgAdminList(kind))+title(heading,description)+
 '<form class="card mg-page mg-editor" id="mg-admin-form" data-kind="'+kind+'" data-id="'+(status?x.id:"")+'">'+fields+'<div class="error" role="alert" data-mg-error></div><div class="actions"><button type="submit" '+(status&&x.active?'class="danger"':"")+'>'+e(submit)+'</button>'+mgBack("Cancel",mgAdminList(kind))+'</div></form>';
}
async function mgAdminAction(op,val){
 const kind=["newstore","storestatus"].includes(op)?"store":["newuser","userstatus"].includes(op)?"account":op==="mg-admin-reviewed"?val:null;
 if(!kind)return false;
 if(!mgAdminAllowed(kind))throw Error("Administration access is required.");
 if(op==="mg-admin-reviewed"){
  const r=mgAdminPending(kind);if(!r||r.inFlight||![mgAdminList(kind),mgAdminDetail(kind)].includes(page)||(kind==="account"&&!mgAccountReviewCurrent(r))||(kind==="store"&&!mgStoreReviewCurrent(r)))throw Error("Review the current records first.");
  delete managementState().adminWrites[kind];if(kind==="account")managementState().accountReviewView=null;else managementState().storeReviewView=null;await render(true);return true;
 }
 if(mgAdminPending(kind)){page=mgAdminList(kind);await render(true);return true;}
 const status=op.endsWith("status"),id=status?Number(val):null;
 if(status&&(!Number.isSafeInteger(id)||id<=0))throw Error("Record not found.");
 managementState().selected=id;page=(kind==="store"?"Store":"Account")+(status?" status":" form");if(dialog.open)dialog.close();await render(true);return true;
}
function mgStoreWriteResultValid(result,r){
 if(!result||typeof result!=="object"||Array.isArray(result)||!Number.isSafeInteger(result.id)||result.id<=0||result.id>mgAdjustmentLimit)return false;
 return r.id===null?Object.keys(result).length===1&&!r.existingIds.includes(result.id):
 Object.keys(result).length===2&&result.id===r.id&&result.active===r.active;
}
function mgStoreWriteReconciled(rows,result,r){
 if(!mgStoreWriteResultValid(result,r)||!mgStoreSnapshotValid(rows))return false;
 const x=rows.find(x=>x.id===result.id);
 return !!x&&(r.id===null?x.name===r.name&&x.location===r.location&&x.active===1:mgStoreIdentity(x,r.before)&&x.active===r.active);
}
function mgBindStoreForm(f,id,currentForm){
 const m=managementState(),view=m.storeFormView;
 f.addEventListener("submit",async ev=>{
  ev.preventDefault();const b=f.querySelector('button[type="submit"]'),err=f.querySelector("[data-mg-error]");
  if(!currentForm()||!f.isConnected||!mgAdminAllowed("store")||b.disabled||mgAdminPending("store")||!f.reportValidity())return;
  if(m.storeFormView!==view||!mgStoreCurrent()||!mgStoreViewCurrent(view)||view.id!==id||view.selected!==id||page!==(id===null?"Store form":"Store status")){
   err.textContent="Refresh the store records before continuing.";return;
  }
  const payload=mgStorePayload(Object.fromEntries(new FormData(f)),id,view.before);
  if(!payload){err.textContent="Enter valid store details or review the requested status.";return;}
  const captured=state,scope=mgStoreScope(),r={...scope,id,inFlight:true,existingIds:view.baseline.map(x=>x.id),...(id===null?payload:{name:view.before.name,location:view.before.location,before:{...view.before},active:payload.active})};
  const controls=[...f.elements],original=controls.map(c=>c.disabled);
  const same=()=>state===captured&&mgStoreScopeCurrent(r)&&mgAdminPending("store")===r;
  const onForm=()=>currentForm()&&f.isConnected&&m.selected===id,related=()=>["Stores","Store detail"].includes(page);
  (m.adminWrites||={}).store=r;controls.forEach(c=>c.disabled=true);err.textContent="";
  let result,writeFailure;
  try{result=await api("/admin/stores"+(id===null?"":"/"+id),id===null?"POST":"PATCH",payload);}
  catch(ex){writeFailure=ex;}
  if(!same())return;
  // Only a known rejection of the original write releases the lock. A fresh
  // directory read error, including 4xx, cannot establish non-commit.
  if(writeFailure&&[400,403,404,409,422].includes(writeFailure.status)){
   r.inFlight=false;delete m.adminWrites.store;
   if(onForm()){err.textContent="The server rejected this store change. Check the current details and try again.";controls.forEach((c,i)=>c.disabled=original[i]);}
   else if(related())await render(true);
   return;
  }
  let verified=false;
  if(!writeFailure&&mgStoreWriteResultValid(result,r)){
   r.ackId=result.id;
   try{
    const rows=await api("/admin/stores");if(!same())return;
    verified=mgStoreWriteReconciled(rows,result,r);
   }catch{if(!same())return;}
  }
  if(!same())return;
  r.inFlight=false;
  if(verified){
   delete m.adminWrites.store;toast("Administration change saved");
   if(onForm()){m.selected=result.id;page="Store detail";await render(true);}else if(related())await render(true);
  }else{
   toast("Administration change not confirmed. Review the current records.");
   if(onForm()){page="Stores";await render(true);}else if(related())await render(true);
  }
 });
}
function mgBindAccountForm(f,id,currentForm){
 const m=managementState(),view=m.accountFormView;
 f.addEventListener("submit",async ev=>{
  ev.preventDefault();const b=f.querySelector('button[type="submit"]'),err=f.querySelector("[data-mg-error]");
  if(!currentForm()||!f.isConnected||!mgAdminAllowed("account")||b.disabled||mgAdminPending("account")||!f.reportValidity())return;
  if(m.accountFormView!==view||!mgAccountViewCurrent(view)||view.id!==id||view.selected!==id||page!==(id===null?"Account form":"Account status")){
   err.textContent="Refresh the account records before continuing.";return;
  }
  const v=Object.fromEntries(new FormData(f)),payload=mgAccountPayload(v,id,view.before,view.stores,view.rows);
  delete v.password;
  if(!payload){err.textContent="Enter valid account details, an unused email and the required active store, or review the requested status.";return;}
  const scope=mgAccountScope(),base=mgAdminBase("account"),captured=state;
  const r={...scope,id,inFlight:true,existingIds:view.baseline.map(x=>x.id),...(id===null?{name:payload.name,email:payload.email,role:payload.role||"staff",store_id:scope.actorRole==="admin"?payload.store_id:scope.actorStore}:{name:view.before.name,before:{...view.before},active:payload.active})};
  const controls=[...f.elements],original=controls.map(c=>c.disabled);
  const same=()=>state===captured&&mgAccountScopeCurrent(r)&&mgAdminPending("account")===r;
  const onForm=()=>currentForm()&&f.isConnected,related=()=>[mgAdminList("account"),mgAdminDetail("account")].includes(page);
  (m.adminWrites||={}).account=r;controls.forEach(c=>c.disabled=true);err.textContent="";
  if(f.elements.password)f.elements.password.value="";
  let result,writeFailure;
  try{result=await api(base+(id===null?"":"/"+id),id===null?"POST":"PATCH",payload);}
  catch(ex){writeFailure=ex;}
  finally{delete payload.password;}
  if(!same())return;
  // Only an explicit rejection of the original request releases the lock.
  // A fresh GET error, even 4xx, cannot establish that the write failed.
  if(writeFailure&&[400,403,404,409,422].includes(writeFailure.status)){
   r.inFlight=false;delete m.adminWrites.account;
   if(onForm()){err.textContent="The server rejected this account change. Check the current details and try again.";controls.forEach((c,i)=>c.disabled=original[i]);}
   else if(related())await render(true);
   return;
  }
  let verified=false;
  if(!writeFailure&&mgAccountAcknowledged(result,r)){
   r.ackId=result.id;
   try{
    const rows=await api(base);if(!same())return;
    const stores=scope.actorRole==="admin"?await api("/admin/stores"):null;if(!same())return;
    verified=mgAccountReconciled(result,r,rows,stores);
   }catch{if(!same())return;}
  }
  if(!same())return;
  r.inFlight=false;
  if(verified){
   delete m.adminWrites.account;toast("Administration change saved");
   if(onForm()){m.selected=result.id;page=mgAdminDetail("account");await render(true);}else if(related())await render(true);
  }else{
   toast("Administration change not confirmed. Review the current records.");
   if(onForm()){page=mgAdminList("account");await render(true);}else if(related())await render(true);
  }
 });
}
function mgAdminBind(main){
 const f=main.querySelector("#mg-admin-form");if(!f)return;
 const kind=f.dataset.kind,id=f.dataset.id?Number(f.dataset.id):null,role=f.elements.role,store=f.elements.store_id,currentForm=mgReadCurrent();
 if(role&&store){
  const update=()=>{const needs=["manager","staff"].includes(role.value);store.disabled=!needs;store.required=needs;store.closest("label").hidden=!needs;if(!needs)store.value="";};
  role.addEventListener("change",update);update();
 }
 if(kind==="account")mgBindAccountForm(f,id,currentForm);
 else if(kind==="store")mgBindStoreForm(f,id,currentForm);
}
const mgAuditKeys=["q","entity","action","store_id","start","end"];
const mgAuditDefault=()=>Object.fromEntries(mgAuditKeys.map(k=>[k,""]));
const mgAuditAllowed=()=>["manager","admin"].includes(user?.role);
const mgAuditState=()=>managementState().auditHistory||(managementState().auditHistory={filters:mgAuditDefault(),cursors:[null],loaded:null,options:{entities:[],actions:[],stores:[]}});
const mgAuditID=id=>Number.isSafeInteger(id)&&id>0;
const mgAuditStoreOK=(x,f)=>user.role==="manager"?x.store_id===user.store_id:(!f.store_id||String(x.store_id)===f.store_id);
function mgAuditRecordOK(x,f={}){
 return !!x&&mgAuditID(x.id)&&mgAuditID(x.ref)&&(x.store_id===null||mgAuditID(x.store_id))&&
  ["actor","entity","action","reason","created"].every(k=>typeof x[k]==="string")&&
  !Number.isNaN(Date.parse(x.created))&&mgAuditStoreOK(x,f);
}
function mgAuditURL(filters,before){
 const q=new URLSearchParams();q.set("limit","50");
 for(const k of mgAuditKeys)if(filters[k]&&(k!=="store_id"||user.role==="admin"))q.set(k,filters[k]);
 if(before!==null)q.set("before_id",String(before));
 return "/audit/history?"+q.toString();
}
function mgAuditResponseOK(result,f,before){
 if(!result||!result.filters||!mgAuditKeys.every(k=>result.filters[k]===f[k])||
  !Array.isArray(result.items)||result.items.length>50||
  !result.options||!Array.isArray(result.options.entities)||!Array.isArray(result.options.actions)||
  !result.options.entities.every(x=>typeof x==="string"&&x.length>0)||
  !result.options.actions.every(x=>typeof x==="string"&&x.length>0)||
  !Array.isArray(result.options.stores)||!result.options.stores.every(mgAuditID)||
  user.role==="manager"&&result.options.stores.length!==0)return false;
 const items=result.items;
 if(!items.every((x,i)=>mgAuditRecordOK(x,f)&&
  (before===null||x.id<before)&&(i===0||x.id<items[i-1].id)&&
  (!f.entity||x.entity===f.entity)&&(!f.action||x.action===f.action)&&
  (!f.start||x.created.slice(0,10)>=f.start)&&(!f.end||x.created.slice(0,10)<=f.end)))return false;
 return result.next_before_id===null||
  (items.length===50&&mgAuditID(result.next_before_id)&&result.next_before_id===items[items.length-1].id);
}
const mgAuditTable=rows=>table(["Timestamp (PHT)","Actor",...(user.role==="admin"?["Store"]:[]),"Record","Action","Reason","Details"],rows.map(x=>[e(mgTime(x.created)),e(x.actor),...(user.role==="admin"?[e(x.store_id??"Platform")]:[]),e(x.entity)+" #"+e(x.ref),e(x.action),e(x.reason||"—"),btn("Details","mg-audit:"+x.id,"secondary","Audit event "+x.id)]));
function mgAuditOptions(values,selected,label){
 // Keep an applied selection visible even if the option disappears while
 // reading. Never invent a store name or select a different store implicitly.
 return mgOptions([...values,...(selected?[selected]:[])],x=>String(x),label);
}
function mgAuditApplied(f){
 const labels=[f.q?"Search: "+f.q:"",f.entity?"Entity: "+f.entity:"",f.action?"Action: "+f.action:"",f.store_id?"Store #"+f.store_id:"",f.start?"From "+f.start:"",f.end?"Through "+f.end:""].filter(Boolean);
 return labels.length?"Applied filters: "+labels.join(" · "):"Showing all authorized audit events.";
}
function mgAuditForm(f,options){
 return `<form class="mg-filter tools" data-mg-filter="audit" id="mg-audit-form">
 ${field("Actor, record or reason","q","search",f.q,"maxlength=200 autocomplete=off")}
 ${select("Entity","entity",mgAuditOptions(options.entities,f.entity,"All entities"),f.entity)}
 ${select("Action","action",mgAuditOptions(options.actions,f.action,"All actions"),f.action)}
 ${user.role==="admin"?select("Store","store_id",mgAuditOptions(options.stores,f.store_id,"All stores and platform"),f.store_id):""}
 ${field("From (UTC)","start","date",f.start)}${field("Through (UTC)","end","date",f.end)}
 <button type="submit">Apply filters</button>${btn("Clear filters","mg-clear:audit","secondary")}
 </form><p class="error" role="alert" id="mg-audit-error"></p>
 ${mgNotice("Filters apply to the full authorized history, not only this page. Date filters use UTC calendar dates; displayed timestamps use Philippine time (PHT). Applying filters resets to the newest matching events. Paging and refresh use applied filters and current server records.")}`;
}
async function mgAudit(){
 if(!mgAuditAllowed())throw Error("Audit access is not available.");
 const current=mgReadCurrent(),a=mgAuditState(),f={...a.filters},before=a.cursors[a.cursors.length-1];
 a.loaded=null;
 let result,error="";
 try{
  result=await api(mgAuditURL(f,before));
  if(!current())return null;
  if(!mgAuditResponseOK(result,f,before))throw Error("The server returned an invalid or mismatched audit page.");
  a.options=result.options;
  a.loaded={version:renderId,next:result.next_before_id};
 }catch(err){
  if(!current())return null;
  result=null;error=err.message||"Audit history could not be loaded.";
 }
 const count=result?.items.length??0;
 return title(user.role==="admin"?"Platform audit":"Audit trail","Read-only activity history, scoped to your authorized workspace.",btn("Refresh audit","mg-audit-refresh","secondary"))+
 `<section class="card mg-page mg-audit">${mgAuditForm(f,a.options)}
 ${result?`${mgNotice(mgAuditApplied(f))}<p class="muted mg-results" role="status" data-mg-count="audit">Page ${a.cursors.length} · ${fmt(count)} ${count===1?"record":"records"} on this page</p>
 <div data-mg-table="audit">${count?mgAuditTable(result.items):'<div class="empty">No matching audit events.</div>'}</div>`:
 `<p class="error" role="alert">Could not load audit history: ${e(error)}</p>`}
 <div class="actions">${a.cursors.length>1?btn("Newer events","mg-audit-newer","secondary"):""}${result&&result.next_before_id!==null?btn("Older events","mg-audit-older","secondary"):""}${result&&result.next_before_id===null&&count?'<span class="muted">No older matching events.</span>':""}</div>
 ${mgNotice("Recorded actions are read-only. Before/after value snapshots are not stored by the current audit API.")}</section>`;
}
async function mgAuditDetail(){
 if(!mgAuditAllowed())throw Error("Audit access is not available.");
 const current=mgReadCurrent(),selected=managementState().selected;
 if(!mgAuditID(selected))throw Error("Audit event was not found.");
 const x=await api("/audit/history/"+selected);if(!current())return null;
 if(!mgAuditRecordOK(x)||x.id!==selected)throw Error("Audit event could not be verified.");
 return mgBack("Audit trail","Audit")+title("Audit event #"+x.id,"Read-only audit event.")+
 `<section class="card mg-page"><h2>Activity details</h2>${mgDetails([["Timestamp (PHT)",e(mgTime(x.created))],["Actor",e(x.actor)],["Store",e(x.store_id??"Platform")],["Record",e(x.entity)+" #"+e(x.ref)],["Action",e(x.action)],["Reason",e(x.reason||"—")]])}
 ${mgNotice("Before/after value snapshots are not stored by the current audit API.")}</section>`;
}
async function mgAuditApply(values){
 if(page!=="Audit"||!mgAuditAllowed())throw Error("Audit access is not available.");
 const f=mgAuditDefault();for(const k of mgAuditKeys)f[k]=String(values[k]??"");
 f.q=f.q.trim();
 if(user.role!=="admin"&&f.store_id)throw Error("Store scope is fixed for store managers.");
 if(f.q.length>200||f.entity.length>100||f.action.length>100||
  f.store_id&&(!/^[1-9]\d*$/.test(f.store_id)||!mgAuditID(Number(f.store_id))||Number(f.store_id)>2147483647)||
  f.start&&f.end&&f.start>f.end)throw Error("Check the audit filters and date range.");
 const a=mgAuditState();a.filters=f;a.cursors=[null];a.loaded=null;await render(true);
}
async function mgAuditAction(op,val){
 if(!["mg-audit-older","mg-audit-newer","mg-audit-refresh"].includes(op)&&!(op==="mg-clear"&&val==="audit"))return false;
 if(page!=="Audit"||!mgAuditAllowed())throw Error("Audit access is not available.");
 const a=mgAuditState();
 if(op==="mg-clear")a.filters=mgAuditDefault();
 if(op==="mg-audit-older"){
  if(a.loaded?.version!==renderId||!mgAuditID(a.loaded.next))return true;
  a.cursors.push(a.loaded.next);
 }else if(op==="mg-audit-newer"){
  if(a.cursors.length<=1)return true;
  a.cursors.pop();
 }else a.cursors=[null];
 a.loaded=null;await render(true);return true;
}
async function managementScreen(){
 if(!managementPages.has(page))return null;
 if(["Inventory","Catalog","Stock alerts","Inventory detail","Listing detail","Listing form","Stock adjustment"].includes(page)&&!mgIsStore())throw Error("Store access is required.");
 if(page==="Catalog"&&!manager())throw Error("The catalog editor is only available to store managers.");
 switch(page){
  case "Inventory": case "Catalog": case "Stock alerts":return mgInventory();
  case "Inventory detail":return mgStockDetail();
  case "Listing detail":return mgStockDetail(true);
  case "Listing form":return mgListingForm();
  case "Stock adjustment":return mgAdjustment();
  case "Adjustment review":return mgAdjustmentReview();
  case "Store settings":return mgSettings();
  case "Suppliers":return mgSuppliers();
  case "Supplier detail":return mgSupplierDetail();
  case "Supplier form":return mgSupplierForm();
  case "Stores":return mgStores();
  case "Store detail":return mgStoreDetail();
  case "Store form":return mgAdminForm("store");
  case "Store status":return mgAdminForm("store",true);
  case "Users": case "Staff":return mgAccounts();
  case "Account detail":return mgAccountDetail();
  case "Account form":return mgAdminForm("account");
  case "Account status":return mgAdminForm("account",true);
  case "Audit":return mgAudit();
  case "Audit detail":return mgAuditDetail();
 }
 return null;
}
function mgRefresh(kind){
 const f=mgFilter(kind),m=managementState();let visible,html,countLabel;
 switch(kind){
  case "catalog": case "inventory": case "alerts":if(!Array.isArray(state.inventory))return;({visible,html,countLabel}=mgStockResults(state.inventory,f,kind));break;
  case "movements":if(!mgLedgerCurrent())return;({visible,html,countLabel}=mgMovementResults(m.movements,f,m.stockDetailView.unit));break;
  case "suppliers":if(!Array.isArray(state.suppliers))return;({visible,html}=mgSupplierResults(state.suppliers,f,m.supplierQueue));break;
  case "stores":if(!mgStoreCurrent()||page!=="Stores")return;({visible,html}=mgStoreResults(state.stores,f));break;
  case "staff": case "users":if(!Array.isArray(state.accounts)||!mgAdminAllowed("account"))return;({visible,html}=mgAccountResults(state.accounts,f));break;
  default:return;
 }
 const root=document.querySelector('[data-mg-table="'+kind+'"]'),count=document.querySelector('[data-mg-count="'+kind+'"]');if(root&&count){root.innerHTML=html;count.textContent=countLabel||fmt(visible.length)+" "+(visible.length===1?"record":"records");}
 if(["inventory","alerts"].includes(kind))document.querySelectorAll("[data-stock-status]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.stockStatus===(f.status||""))));
 if(kind==="stores")document.querySelectorAll("[data-store-status]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.storeStatus===(f.status||""))));
 if(["staff","users"].includes(kind))document.querySelectorAll("[data-account-status]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.accountStatus===(f.status||""))));
}
async function managementAction(op,val,other){
 if(await mgAdminAction(op,val)||await mgAuditAction(op,val)||await mgAdjustmentReviewAction(op,val)||await mgLotAction(op))return true;
 if(op==="mg-settings-refresh"){
  if(user?.role!=="manager"||page!=="Store settings")throw Error("Open Store settings as a store manager to refresh.");
  await render(true);return true;
 }
 if(op==="mg-ledger-retry"){
  if(!mgStockDetailCurrent())throw Error("Open a verified inventory listing to retry.");
  await render(true);return true;
 }
 const moves={"mg-stock":"Inventory detail","mg-listing":"Listing detail","mg-supplier":"Supplier detail","mg-store":"Store detail","mg-account":"Account detail","mg-audit":"Audit detail","edit":"Listing form","newlisting":"Listing form","adjust":"Stock adjustment","ledger":"Inventory detail","newsupplier":"Supplier form","editsupplier":"Supplier form"};
 if(op==="mg-supplier-reviewed"){
  const r=mgSupplierPending();
  if(!manager()||!["Suppliers","Supplier detail"].includes(page)||!mgSupplierReviewCurrent(r)||!mgSupplierCreateReviewable(r,state.suppliers))throw Error("Review supplier records first.");
  mgSupplierClear(managementState(),r);await render(true);return true;
 }
 if(op==="mg-supplier-receipt"){
  const r=mgSupplierPending(),m=managementState(),captured=state,version=renderId,origin=page,selected=m.selected;
  if(!manager()||!["Suppliers","Supplier detail"].includes(page)||!mgSupplierReviewCurrent(r)||r.id!==null||typeof r.idem!=="string"||!r.idem)throw Error("Review supplier records first.");
  const same=()=>state===captured&&state.management===m&&m.supplierWrite===r&&mgSupplierWriteCurrent(r);
  const onView=()=>same()&&renderId===version&&page===origin&&m.selected===selected;
  r.inFlight=true;r.lookupInFlight=true;r.lookupStatus=null;m.supplierReviewView=null;
  for(const action of ["mg-supplier-receipt","mg-supplier-retry","mg-supplier-reenter","mg-supplier-reviewed"]){
   const button=document.querySelector('[data-act="'+action+'"]');if(button)button.disabled=true;
  }
  let ack,rows,status="unavailable";
  try{
   ack=await api("/suppliers/creation-receipt","GET",undefined,r.idem);
   if(onView()&&mgSupplierAcknowledged(ack,r))rows=await api("/suppliers");
   if(onView()&&mgSupplierAcknowledged(ack,r)&&mgSupplierValid(rows)&&rows.some(x=>x.id===ack.id&&x.store_id===r.storeId))status="found";
  }catch(ex){if(ex.status===404&&ex.message==="Creation receipt not found")status="missing";}
  if(!same())return true;
  const current=onView();
  r.inFlight=false;r.lookupInFlight=false;
  if(current){
   r.lookupStatus=status;
   if(status==="found"){r.ackId=ack.id;r.receiptVerified=true;mgSupplierPersist(r);}
  }
  if(["Suppliers","Supplier detail","Supplier form"].includes(page))await render(true);
  return true;
 }
 if(op==="mg-supplier-reenter"){
  const r=mgSupplierPending(),m=managementState();
  if(!manager()||!["Suppliers","Supplier detail"].includes(page)||!mgSupplierReviewCurrent(r)||r.id!==null||r.payload)throw Error("Review supplier records first.");
  m.supplierRecoveryForm=r;m.selected=null;page="Supplier form";await render(true);return true;
 }
 if(op==="mg-supplier-retry"){
  const r=mgSupplierPending(),m=managementState(),captured=state,version=renderId,origin=page,selected=m.selected;
  if(!manager()||!["Suppliers","Supplier detail"].includes(page)||!mgSupplierReviewCurrent(r)||r.id!==null||!r.payload||typeof r.idem!=="string"||!r.idem)throw Error("Review supplier records first.");
  const same=()=>state===captured&&state.management===m&&m.supplierWrite===r&&mgSupplierWriteCurrent(r);
  const onView=()=>same()&&page===origin&&renderId===version&&m.selected===selected;
  r.inFlight=true;m.supplierReviewView=null;
  for(const action of ["mg-supplier-retry","mg-supplier-reviewed"]){
   const button=document.querySelector('[data-act="'+action+'"]');if(button)button.disabled=true;
  }
  let ack,rows;
  try{
   ack=await api("/suppliers","POST",r.payload,r.idem);
   if(!same())return true;
   if(mgSupplierAcknowledged(ack,r)){r.ackId=ack.id;r.receiptVerified=true;mgSupplierPersist(r);rows=await api("/suppliers");}
  }catch(ex){if(same()&&r.restored&&ex.status===409&&ex.message==="Idempotency key already used for different data")r.payload=null;}
  if(!same())return true;
  r.inFlight=false;
  const current=onView();
  if(mgSupplierVerified(ack,rows,r)){
   mgSupplierClear(m,r);toast("Supplier created");
   if(current){m.selected=ack.id;page="Supplier detail";}
  }else toast("Supplier creation not confirmed. Review supplier records and retry the original request.");
  if(["Suppliers","Supplier detail","Supplier form"].includes(page))await render(true);
  return true;
 }
 if(op==="mg-listing-reviewed"){
  const r=mgListingPending();
  if(!manager()||!["Catalog","Listing detail"].includes(page)||!mgListingReviewCurrent(r)||!mgListingReviewed(r,state.inventory))throw Error("Review the catalog first.");
  mgListingClear(managementState(),r);await render(true);return true;
 }
 if(op==="mg-listing-retry"){
  const r=mgListingPending(),m=managementState(),captured=state,version=renderId,origin=page,selected=m.selected;
  if(!manager()||!["Catalog","Listing detail"].includes(page)||!mgListingReviewCurrent(r)||r.id!==null||typeof r.idem!=="string"||!r.idem)throw Error("Review the catalog first.");
  const same=()=>state===captured&&state.management===m&&m.listingWrite===r&&mgListingWriteCurrent(r);
  const onView=()=>same()&&page===origin&&renderId===version&&m.selected===selected;
  r.inFlight=true;m.listingReviewView=null;
  for(const action of ["mg-listing-retry","mg-listing-reviewed"]){
   const button=document.querySelector('[data-act="'+action+'"]');if(button)button.disabled=true;
  }
  let ack,rows;
  try{
   ack=await api("/listings","POST",r.payload,r.idem);
   if(!same())return true;
   if(mgListingAcknowledged(ack,r)){r.ackId=ack.id;mgListingPersist(r);rows=await api("/inventory");}
  }catch{/* A failed retry never proves that the original request failed. */}
  if(!same())return true;
  r.inFlight=false;
  const current=onView();
  if(mgListingVerified(ack,rows,r)){
   mgListingClear(m,r);toast("Listing created");
   if(current){m.selected=ack.id;page="Listing detail";}
  }else toast("Listing creation not confirmed. Review the current catalog and retry the original request.");
  if(["Catalog","Listing detail","Listing form"].includes(page))await render(true);
  return true;
 }
 if(op==="mg-store-filter"){
  if(page!=="Stores"||!mgStoreCurrent()||!["all","0","1"].includes(val))return false;
  const f=mgFilter("stores");f.status=val==="all"?"":val;
  const control=document.querySelector('[data-mg-filter="stores"] select[name="status"]');if(control)control.value=f.status;
  mgRefresh("stores");return true;
 }
 if(op==="mg-store-accounts-retry"){
  if(page!=="Store detail"||!mgStoreCurrent()||!mgId(state.stores,managementState().selected))return false;
  await render(true);return true;
 }
 if(op==="mg-account-filter"){
  const kind=page==="Users"&&user.role==="admin"?"users":page==="Staff"&&manager()?"staff":null;
  if(!kind||!Array.isArray(state.accounts)||!["all","0","1"].includes(val))return false;
  const f=mgFilter(kind);f.status=val==="all"?"":val;
  const control=document.querySelector('[data-mg-filter="'+kind+'"] select[name="status"]');if(control)control.value=f.status;
  mgRefresh(kind);return true;
 }
 if(op==="mg-stock-filter"){
  const kind=page==="Inventory"?"inventory":page==="Stock alerts"?"alerts":null;
  if(!mgIsStore()||!kind||!Array.isArray(state.inventory)||!(val==="all"||mgStockStatuses(kind).includes(val)))return false;
  const f=mgFilter(kind);f.status=val==="all"?"":val;
  const control=document.querySelector('[data-mg-filter="'+kind+'"] select[name="status"]');if(control)control.value=f.status;
  mgRefresh(kind);return true;
 }
 if(op==="mg-clear"){
  if(!managementPages.has(page))return false;
  if(val==="movements"){if(!mgLedgerCurrent())return false;mgClearMovementFilters();}else managementState().filters[val]={};const group=document.querySelector('[data-mg-filter="'+val+'"]');
  if(group){Array.from(group.querySelectorAll("input,select")).forEach(x=>x.value="");mgRefresh(val);}return true;
 }
 if(op==="mg-back"){
  if(!managementPages.has(val))return false;
  page=val;if(dialog.open)dialog.close();await render(true);return true;
 }
 if(!(op in moves))return false;
 if(["mg-stock","mg-listing","ledger"].includes(op)&&!mgIsStore())throw Error("Store access is required.");
 if(["edit","newlisting","adjust","newsupplier","editsupplier","mg-supplier"].includes(op)&&!manager())throw Error("Store manager access is required.");
 if(op==="mg-store"&&user.role!=="admin")throw Error("Platform administrator access is required.");
 if(op==="mg-account"&&!["manager","admin"].includes(user.role))throw Error("Account management access is required.");
 if(op==="mg-audit"&&!["manager","admin"].includes(user.role))throw Error("Audit access is required.");
 const m=managementState();
 if(["Inventory","Stock alerts","Catalog"].includes(page))m.origin=page;
 else if(["mg-stock","ledger"].includes(op)&&!["Inventory detail","Stock adjustment","Listing detail"].includes(page))m.origin="Inventory";
 const newId=op==="newlisting"||op==="newsupplier"?null:Number(val);
 if(newId!==null&&(!Number.isSafeInteger(newId)||newId<=0))throw Error("Record not found.");
 m.selected=newId;
 page=moves[op];if(dialog.open)dialog.close();await render(true);return true;
}
function mgForm(form,submit){
 if(!form)return;
 form.addEventListener("submit",async ev=>{
  ev.preventDefault();if(!form.reportValidity())return;
  const b=form.querySelector('button[type="submit"]'),error=form.querySelector("[data-mg-error]"),captured=state,capturedRole=user?.role,capturedPage=page;
  if(b.disabled)return;b.disabled=true;error.textContent="";
  try{await submit(Object.fromEntries(new FormData(form)),()=>state===captured&&user?.role===capturedRole&&page===capturedPage&&form.isConnected);}
  catch(err){if(form.isConnected){error.textContent=err.message||"Could not save. Try again.";b.disabled=false;}}
 });
}
function managementBind(){
 const main=document.querySelector("#main");if(!main)return;
 mgAdminBind(main);
 const auditForm=main.querySelector("#mg-audit-form"),auditCurrent=mgReadCurrent();
 if(auditForm)auditForm.addEventListener("submit",async ev=>{
  ev.preventDefault();
  const b=auditForm.querySelector('button[type="submit"]'),error=main.querySelector("#mg-audit-error");
  if(!auditCurrent()||!auditForm.isConnected||page!=="Audit"||!mgAuditAllowed()||b.disabled||!auditForm.reportValidity())return;
  error.textContent="";b.disabled=true;
  try{await mgAuditApply(Object.fromEntries(new FormData(auditForm)));}
  catch(err){if(auditCurrent()&&auditForm.isConnected){error.textContent=err.message||"Check the audit filters.";b.disabled=false;}}
 });
 const adjustmentForm=main.querySelector("#mg-adjustment-review-form"),adjustmentCurrent=mgReadCurrent();
 if(adjustmentForm)adjustmentForm.addEventListener("submit",async ev=>{
  ev.preventDefault();
  const b=adjustmentForm.querySelector('button[type="submit"]'),error=main.querySelector("#mg-adjustment-review-error");
  if(!adjustmentCurrent()||!adjustmentForm.isConnected||page!=="Adjustment review"||!manager()||b.disabled||!adjustmentForm.reportValidity())return;
  b.disabled=true;error.textContent="";
  try{await mgAdjustmentReviewApply(Object.fromEntries(new FormData(adjustmentForm)));}
  catch(err){if(adjustmentCurrent()&&adjustmentForm.isConnected){error.textContent=err.message||"Check the adjustment filters.";b.disabled=false;}}
 });
 main.querySelectorAll("[data-mg-filter]").forEach(el=>{
  const kind=el.dataset.mgFilter;if(["audit","adjustment-review"].includes(kind))return;
  const filterCurrent=mgReadCurrent();
  const update=()=>{if(kind==="movements"&&(!filterCurrent()||!mgLedgerCurrent()||!el.isConnected))return;const f=mgFilter(kind);el.querySelectorAll("input,select").forEach(x=>f[x.name]=x.value);mgRefresh(kind);};
  el.addEventListener("input",update);
 });
 const listingForm=main.querySelector("#mg-listing-form");
 if(listingForm){
  const m=managementState(),view=m.listingFormView,id=m.selected,edit=id!==null,before=view?.before,captured=state,actor=user,storeId=user.store_id,actorId=user.id,session=token;
  const same=()=>state===captured&&user===actor&&manager()&&user.store_id===storeId&&user.id===actorId&&token===session&&state.management===m;
  const onForm=()=>same()&&page==="Listing form"&&m.selected===id&&listingForm.isConnected&&view?.version===renderId&&m.listingFormView===view&&state.inventory===view.rows;
  const activeSelect=edit?listingForm.querySelector('[name="active"]'):null,confirmation=edit&&before?.active===1?listingForm.querySelector("#mg-inactive-confirmation"):null;
  if(activeSelect&&confirmation){
   const box=confirmation.querySelector('[name="confirm_inactive"]');
   const sync=()=>{const needed=activeSelect.value==="0";confirmation.hidden=!needed;box.disabled=!needed;box.required=needed;if(!needed)box.checked=false;};
   activeSelect.addEventListener("change",sync);sync();
  }
  listingForm.addEventListener("submit",async ev=>{
   ev.preventDefault();const b=listingForm.querySelector('button[type="submit"]'),err=listingForm.querySelector("[data-mg-error]");
   if(!onForm()||view.id!==id||b.disabled||mgListingPending()||!mgListingSameRows(view.rows,view.baseline)||!listingForm.reportValidity()||
      (edit&&(!before||before.id!==id||!mgListingIdentity(mgId(view.rows,id),before))))return;
   const v=Object.fromEntries(new FormData(listingForm)),payload=mgListingPayload(v,before,view.rows);
   if(!payload){err.textContent="Enter valid listing details, a unique SKU for new listings, an exact PHP price and whole threshold.";return;}
   if(edit&&before.active===1&&payload.active===0&&v.confirm_inactive!=="yes"){err.textContent="Confirm the deactivation impact before saving.";return;}
   const r={id,storeId,actor,actorId,session,sku:edit?before.sku:payload.sku,payload:edit?payload:Object.freeze({...payload}),idem:edit?undefined:key(),before:before?{...before}:null,
     existingIds:view.rows.map(x=>x.id),existingSKUs:view.rows.map(x=>x.sku),inFlight:true};
   m.listingWrite=r;m.listingReviewView=null;mgListingPersist(r);
   const sameWrite=()=>same()&&m.listingWrite===r;
   const controls=[...listingForm.elements],disabled=controls.map(c=>c.disabled);controls.forEach(c=>c.disabled=true);err.textContent="";
   const refresh=async(uncertain=false)=>{
    if(!same())return;
    if(uncertain&&onForm())page="Catalog";
    if(["Catalog","Listing detail","Listing form"].includes(page))await render(true);
   };
   const unconfirmed=async(conflict=false)=>{
    if(!sameWrite())return;
    r.inFlight=false;r.conflict=conflict;toast(conflict?"Listing changed since editing. Review the current catalog.":"Listing change not confirmed. Review the current catalog.");await refresh(true);
   };
   let ack;
   try{ack=await api(edit?"/listings/"+id:"/listings",edit?"PATCH":"POST",r.payload,r.idem);}
   catch(ex){
    if(!sameWrite())return;
    const conflict=edit&&ex.status===409&&ex.message==="Listing changed since you opened the form. Review the current listing before editing again.";
    if([400,403,404,422].includes(ex.status)||!edit&&ex.status===409&&ex.message==="SKU already exists"){
     mgListingClear(m,r);
     if(onForm()){err.textContent="Request rejected. Check the listing details and try again.";controls.forEach((c,i)=>c.disabled=disabled[i]);}
     else await refresh();
    }else await unconfirmed(conflict);
    return;
   }
   if(!sameWrite())return;
   if(!mgListingAcknowledged(ack,r)){await unconfirmed();return;}
   r.ackId=ack.id;mgListingPersist(r);
   let rows;
   try{rows=await api("/inventory");}
   catch{await unconfirmed();return;}
   if(!sameWrite())return;
   if(!mgListingVerified(ack,rows,r)){await unconfirmed();return;}
   mgListingClear(m,r);toast(edit?"Listing updated":"Listing created");
   if(onForm()){m.selected=ack.id;page="Listing detail";}
   await refresh();
  });
 }

 const supplierForm=main.querySelector("#mg-supplier-form");
 if(supplierForm){
  const m=managementState(),view=m.supplierFormView,id=m.selected,edit=id!==null,before=view?.before,captured=state,actor=user,storeId=user.store_id,actorId=user.id,session=token;
  const same=()=>state===captured&&user===actor&&user?.role==="manager"&&user.store_id===storeId&&user.id===actorId&&token===session&&state.management===m;
  const onForm=()=>same()&&page==="Supplier form"&&m.selected===id&&supplierForm.isConnected&&view?.version===renderId&&m.supplierFormView===view&&state.suppliers===view.rows;
  supplierForm.addEventListener("submit",async ev=>{
   ev.preventDefault();const b=supplierForm.querySelector('button[type="submit"]'),err=supplierForm.querySelector("[data-mg-error]");
   const pending=mgSupplierPending(),recovery=view?.recovery;
   if(!onForm()||view.id!==id||b.disabled||(recovery?pending!==recovery||recovery.inFlight||recovery.payload||!mgSupplierWriteCurrent(recovery):!!pending)||!mgSupplierSameRows(view.rows,view.baseline)||!supplierForm.reportValidity()||
    (edit&&(!before||before.id!==id||!mgSupplierSame(mgId(view.rows,id),before))))return;
   const payload=mgSupplierPayload(Object.fromEntries(new FormData(supplierForm)),before);
   if(!payload){err.textContent="Enter valid supplier details and a whole non-negative lead time.";return;}
   const r=recovery||{id,storeId,actor,actorId,session,payload:edit?payload:Object.freeze({...payload}),idem:edit?undefined:key(),existingIds:view.baseline.map(x=>x.id),inFlight:true};
   if(recovery){r.payload=Object.freeze({...payload});r.inFlight=true;}
   m.supplierWrite=r;m.supplierReviewView=null;m.supplierRecoveryForm=null;mgSupplierPersist(r);
   const controls=[...supplierForm.elements],disabled=controls.map(c=>c.disabled);controls.forEach(c=>c.disabled=true);err.textContent="";
   const sameWrite=()=>same()&&m.supplierWrite===r;
   const refresh=async(uncertain=false)=>{
    if(!same())return;
    if(uncertain&&onForm())page="Suppliers";
    if(["Suppliers","Supplier detail","Supplier form"].includes(page))await render(true);
   };
   const unconfirmed=async(conflict=false)=>{
    if(!sameWrite())return;
    r.inFlight=false;r.conflict=conflict;
    toast(conflict?"Supplier changed. Review the current supplier record.":"Supplier change not confirmed. Review supplier records.");
    await refresh(true);
   };
   let ack;
   try{ack=await api(edit?"/suppliers/"+id:"/suppliers",edit?"PATCH":"POST",r.payload,r.idem);}
   catch(ex){
    if(!sameWrite())return;
    const conflict=edit&&ex.status===409&&ex.message==="Supplier changed since you opened the form. Review the current supplier before editing again.";
    if(recovery){
     r.payload=null;await unconfirmed();return;
    }
    if([400,403,404,422].includes(ex.status)){
     mgSupplierClear(m,r);
     if(onForm()){err.textContent="Request rejected. Check the supplier details and try again.";controls.forEach((c,i)=>c.disabled=disabled[i]);}
     else await refresh();
    }else await unconfirmed(conflict);
    return;
   }
   if(!sameWrite())return;
   if(!mgSupplierAcknowledged(ack,r)){if(recovery)r.payload=null;await unconfirmed();return;}
   r.ackId=ack.id;if(r.id===null)r.receiptVerified=true;mgSupplierPersist(r);
   let rows;
   try{rows=await api("/suppliers");}
   catch{await unconfirmed();return;}
   if(!sameWrite())return;
   if(!mgSupplierVerified(ack,rows,r)){await unconfirmed();return;}
   mgSupplierClear(m,r);toast(edit?"Supplier updated":"Supplier created");
   if(onForm()){m.selected=ack.id;page="Supplier detail";}
   await refresh();
  });
 }
 const f=main.querySelector("#mg-adjust-form");if(!f)return;
 const m=managementState(),view=m.adjustmentView,x=view?.listing;
 if(!view||!x)return;
 const current=mgReadCurrent(),formCurrent=()=>current()&&f.isConnected&&page==="Stock adjustment"&&user?.role==="manager"&&m.selected===x.id&&m.adjustmentView===view&&view.version===renderId;
 const preview=f.querySelector("#mg-adjust-preview"),quantity=f.elements.qty,reason=f.elements.reason;
 const update=()=>{
  if(!formCurrent())return;
  const q=quantity.valueAsNumber,direction=f.elements.direction.value,d=Number(direction)*q,pending=mgAdjustmentPending(x.id);
  const valid=["1","-1"].includes(direction)&&Number.isSafeInteger(q)&&q>0&&q<=mgAdjustmentLimit&&x.available+d>=0&&x.on_hand+d<=mgAdjustmentLimit;
  quantity.setCustomValidity(pending||valid||!quantity.value?"":"Quantity cannot consume reserved stock or exceed supported stock limits.");
  reason.setCustomValidity(pending||!reason.value||mgAdjustmentTrim(reason.value)&&reason.value.length<=500?"":"Enter a reason of up to 500 characters.");
  preview.textContent=pending?"The original adjustment may already be recorded; retrying does not create a new request.":valid?"On hand: "+fmt(x.on_hand)+" → "+fmt(x.on_hand+d)+" · Reserved: "+fmt(x.reserved)+" · Available: "+fmt(x.available)+" → "+fmt(x.available+d):"Enter a valid whole quantity within the available balance.";
 };
 f.addEventListener("input",update);update();
 f.addEventListener("submit",async ev=>{
  ev.preventDefault();const b=f.querySelector('button[type="submit"]'),err=f.querySelector("[data-mg-error]"),pending=mgAdjustmentPending(x.id);
  if(!formCurrent()||b.disabled||pending?.inFlight||!f.reportValidity())return;
  const v=Object.fromEntries(new FormData(f)),direction=v.direction,q=Number(v.qty),p={delta:Number(direction)*q,reason:v.reason};
  if(!pending&&(!["1","-1"].includes(direction)||!Number.isSafeInteger(q)||q<1||!mgAdjustmentRequestValid(p,x))){err.textContent="Enter a valid quantity within the available balance and stock limits, and a reason.";return;}
  const captured=state,actor=user,same=()=>state===captured&&user===actor&&user?.role==="manager";
  const request=pending||{id:x.id,payload:p,idem:key(),before:{...x},history:view.history.map(row=>({...row})),actor:user.name};
  if(request.id!==x.id||!mgAdjustmentIdentity(x,request.before)||!mgAdjustmentRequestValid(request.payload,request.before)||!mgMovementLedgerValid(request.history,x.id)||typeof request.actor!=="string"||!request.actor||typeof request.idem!=="string"||!request.idem){
   err.textContent="The original adjustment could not be verified. Review the current inventory before retrying.";return;
  }
  request.inFlight=true;delete request.retryRejected;(m.adjustments||={})[x.id]=request;
  b.disabled=true;f.querySelector("fieldset").disabled=true;err.textContent="";
  const refresh=async()=>{if(formCurrent()||["Stock adjustment","Inventory detail"].includes(page)&&m.selected===x.id){page="Inventory detail";await render(true);}else if(["Inventory","Stock alerts"].includes(page))await render(true);};
  const uncertain=async(rejected=false)=>{if(!same())return;request.inFlight=false;request.retryRejected=rejected;toast(rejected?"Adjustment retry rejected. Original request remains unconfirmed.":"Adjustment request not confirmed. Recover the same adjustment.");await refresh();};
  let ack;
  try{ack=await api("/inventory/"+x.id+"/adjust","POST",request.payload,request.idem);}
  catch(ex){
   if(!same())return;
   if(!pending&&mgWriteDefinitive(ex)){
    delete m.adjustments[x.id];
    if(ex.status===422&&formCurrent()){f.querySelector("fieldset").disabled=false;err.textContent="Adjustment rejected. Check the inputs and try again.";b.disabled=false;update();return;}
    toast("Adjustment rejected. Review the current inventory.");await refresh();return;
   }
   await uncertain(!!pending&&mgWriteDefinitive(ex));return;
  }
  if(!same())return;
  if(!mgAdjustmentIdentity(ack,request.before)){await uncertain();return;}
  let rows,history;
  try{rows=await api("/inventory");if(!same())return;history=await api("/inventory/"+x.id+"/movements");}
  catch{await uncertain();return;}
  if(!same())return;
  if(!mgAdjustmentVerified(ack,rows,history,request)){await uncertain();return;}
  delete m.adjustments[x.id];toast("Adjustment acknowledged. Review the recorded ledger.");await refresh();
 });
}
