/*
 * Frontend business intelligence. Every metric comes from the existing
 * reports API (integer centavos, UTC date buckets and current stock snapshot).
 * This module does not estimate forecasts, lead times, margin or service levels.
 */
"use strict";

const biDefaultFilters=()=>({start:"2000-01-01",end:"2099-12-31",category:""});
const biTabs=[["sales","Sales"],["orders","Orders"],["inventory","Inventory"],["purchasing","Purchasing"],["movements","Movements"]];
const biArray=value=>Array.isArray(value)?value:[];
const biSum=(items,field)=>biArray(items).reduce((total,item)=>total+(Number(item[field])||0),0);
// Keep the original integer centavos exact, including values near MAX_SAFE_INTEGER.
const biMoney=cents=>{
 if(!Number.isSafeInteger(cents)||cents<0)return "Unavailable";
 const n=BigInt(cents);
 return "₱"+new Intl.NumberFormat("en-PH").format(n/100n)+"."+String(n%100n).padStart(2,"0");
};
const biPct=(part,total)=>total>0?Math.min(100,Math.max(0,Number(part)/Number(total)*100)):0;
const biPercent=(part,total)=>total>0?new Intl.NumberFormat("en-PH",{maximumFractionDigits:1}).format(biPct(part,total))+"%":"—";
const biRangeLabel=f=>f.start==="2000-01-01"&&f.end==="2099-12-31"?"All recorded dates":f.start+" – "+f.end;
// A selected store is an administrator-only query filter; managers remain
// implicitly scoped by their authenticated membership on the server.
function biStoreFilter(filters,value){
 if(user.role!=="admin"||value===null||value===undefined||value==="")return filters;
 const id=Number(value);
 if(!/^[1-9]\d*$/.test(String(value))||!Number.isSafeInteger(id))throw Error("Select a valid store.");
 return {...filters,store_id:id};
}
const biStoreDirectory=value=>Array.isArray(value)&&value.every(x=>x&&Number.isSafeInteger(x.id)&&x.id>0&&typeof x.name==="string"&&[0,1].includes(x.active))&&new Set(value.map(x=>x.id)).size===value.length?value:null;
const biStoreLabel=store=>store.name+" (#"+store.id+")"+(store.active?"":" · Inactive");
function biScope(filters,stores=null){
 if(user.role!=="admin")return "Your store · "+(user.store_name||"Store "+user.store_id);
 if(filters.store_id==null)return "All stores (aggregate)";
 const selected=biArray(stores).find(x=>x.id===filters.store_id);
 return selected?"Store · "+biStoreLabel(selected):"Store #"+filters.store_id+" (name unavailable)";
}
const biNowLabel=iso=>iso&&!Number.isNaN(Date.parse(iso))?new Date(iso).toLocaleString("en-PH",{timeZone:"Asia/Manila",dateStyle:"medium",timeStyle:"short"})+" PHT":"Refresh time unavailable";
const biStockStatus=x=>Number(x.available)<=0?"Out of stock":Number(x.available)<=Number(x.threshold)?"Low stock":"In stock";
const biSections=()=>state.biTab&&biTabs.some(([id])=>id===state.biTab)?state.biTab:"sales";
const biActions=()=>user.role==="manager";
const biSameFilters=(a,b)=>!!a&&!!b&&["start","end","category"].every(k=>a[k]===b[k])&&(a.store_id??null)===(b.store_id??null);
// Reject a missing echo or any scope mismatch instead of silently presenting
// aggregate results under a selected-store label (or vice versa).
const biReportMatches=(r,f)=>biSameFilters(r,f)&&r.store_id===(f.store_id??null);
const biReportReady=()=>page==="Reports"&&["manager","admin"].includes(user?.role)&&state.biReportVersion===renderId&&!!state.report&&biReportMatches(state.report,state.filters);
// One request at a time even across section/filter changes in the same session.
// A response for an obsolete report must finish (without downloading) before
// another export control can start another request.
const biExportBusy=()=>!!state.biExportRequest;
const biExportNote="CSV exports use applied filters, not unsubmitted edits, and fetch current server data.";
function biSetExportBusy(busy){
 for(const op of ["export","bi-movements-export","bi-orders-export","bi-procurement-export","bi-inventory-export"]){
  const button=document.querySelector('[data-act="'+op+'"]');
  if(button)button.disabled=busy;
 }
}

function biRange(kind,category=""){
 const now=new Date(), end=now.toISOString().slice(0,10), start=new Date(now);
 if(kind==="all")return {...biDefaultFilters(),category};
 if(kind==="month")return {start:end.slice(0,7)+"-01",end,category};
 start.setUTCDate(start.getUTCDate()-(kind==="week"?6:29));
 return {start:start.toISOString().slice(0,10),end,category};
}
function biRangeTitle(f){return e(biRangeLabel(f))+(f.category?" · "+e(f.category):" · All categories");}
function biEmpty(heading,message){
 return `<div class="bi-empty"><h3>${e(heading)}</h3><p>${e(message)}</p></div>`;
}
function biHead(heading,description,actions=""){
 return `<header class="bi-section-head"><div><h2>${e(heading)}</h2><p>${e(description)}</p></div>${actions}</header>`;
}
function biMetric(heading,value,description,section){
 return `<article class="card bi-metric"><p class="bi-metric-label">${e(heading)}</p><strong>${value}</strong><p class="bi-muted">${e(description)}</p>${section?btn("View breakdown","bi-open:"+section,"bi-metric-link","View breakdown for "+heading):""}</article>`;
}
function biSummary(r){
 const orders=biSum(r.orders,"count"), purchases=biSum(r.procurement,"count"), low=Number(r.low_stock)||0;
 return `<div class="bi-grid-metrics">
  ${biMetric("Net sales",biMoney(r.sales),biArray(r.trend).length?"Completed line sales less accepted returns":"No completed sales records in selected dates","sales")}
  ${biMetric("Orders created",fmt(orders),biArray(r.orders).length?"All current statuses of orders created in this period":"No order records in selected dates","orders")}
  ${biMetric("Low-stock listings",fmt(low),biArray(r.inventory).length?"Available at/below threshold · current snapshot":"No active listing records in this scope","inventory")}
  ${biMetric("Purchase orders",fmt(purchases),biArray(r.procurement).length?"Purchase orders created in this period":"No purchase orders in selected dates","purchasing")}
 </div>`;
}
// Reports overview follows the draft's report-family cards, but only uses
// metrics supplied by the current scoped report contract.
function biReportSummary(r){
 const purchases=biSum(r.procurement,"count"), orders=biSum(r.orders,"count"), movements=biMovementRows(r);
 const purchaseNote=r.procurement.length?fmt(biSum(r.procurement,"received"))+" accepted recorded units · POs created in period":"No purchase orders in selected dates";
 return `<div class="bi-grid-metrics bi-report-metrics">
  ${biMetric("Inventory report",fmt(r.inventory.length),r.inventory.length?fmt(r.low_stock)+" at/below threshold · current active listings":"No active listings in scope","inventory")}
  ${biMetric("Net sales",biMoney(r.sales),r.trend.length?"Completed line sales less accepted returns · selected UTC dates":"No completed sales records in selected dates","sales")}
  ${biMetric("Procurement report",fmt(purchases),purchaseNote,"purchasing")}
  ${biMetric("Supplier performance","Unavailable","On-time full receipt metrics are not recorded",null)}
 </div><div class="bi-report-secondary">
  <div><span>Orders created in period</span><strong>${fmt(orders)}</strong>${btn("View orders","bi-open:orders","bi-metric-link")}</div>
  <div><span>Posted stock movement groups</span><strong>${movements===null?"Unavailable":fmt(movements.length)}</strong>${btn("View movements","bi-open:movements","bi-metric-link")}</div>
 </div>`;
}
// Only months with recorded completion rows are shown; do not assume missing
// months have zero demand or align PO counts to a currency series.
function biMonthlySales(r){
 const months=new Map();
 for(const row of r.trend){
  const month=row.date.slice(0,7), value=months.get(month)||{month,sales:0,units:0};
  value.sales+=row.sales;value.units+=row.units;months.set(month,value);
 }
 return [...months.values()].sort((a,b)=>a.month.localeCompare(b.month));
}
function biReportOverview(r){
 const months=biMonthlySales(r), displayed=months.slice(-6), max=displayed.reduce((n,x)=>Math.max(n,x.sales),0);
 const chart=months.length?`<p class="bi-chart-note"><span>PHP · UTC completion month</span><span>${e(displayed.length<months.length?"Latest 6 of "+months.length+" activity months":"All recorded activity months")}</span></p>
  <div class="bi-month-scroll" tabindex="0" role="region" aria-label="Monthly net sales chart, scroll if needed"><div class="bi-month-chart" style="--bi-months:${displayed.length}" role="group" aria-label="Monthly net sales">
  ${displayed.map(x=>`<div class="bi-month-column"><span class="bi-month-amount">${biMoney(x.sales)}</span><div class="bi-month-track" aria-hidden="true"><div class="bi-month-fill" style="--bi-height:${biPct(x.sales,max)}%"></div></div><span class="bi-month-label">${e(x.month)}</span></div>`).join("")}
  </div></div>
  <details class="bi-details bi-month-table"><summary>Monthly source totals · ${fmt(months.length)} months</summary>${table(["Completion month (UTC)","Net sales (PHP)","Net listing units"],months.map(x=>[e(x.month),biMoney(x.sales),fmt(x.units)]))}<p class="bi-note">Total: <strong>${biMoney(r.sales)}</strong>. Recorded units may differ by product; no weight or pack conversion is applied.</p></details>`:biEmpty("No completed sales data","No completed order lines match the applied date and category filters. No monthly activity is shown.");
 return `<div class="bi-report-overview">
  <section class="card">${biHead("Monthly net sales","Recorded completed sales less accepted returns; months follow UTC dates.")}${chart}
  <p class="bi-note">Monthly procurement values unavailable. The current report supplies purchase order counts and quantities only, not monthly procurement costs.</p></section>
  <section class="card bi-outlook-card">${biHead("Seasonal demand outlook","Forecasts and replenishment are conditional analytical features.")}<div class="bi-outlook-unavailable"><strong>Unavailable</strong><p>No validated SKU-level seasonal forecast, baseline, or holdout error is available. Historic sales alone do not establish future demand.</p></div><p class="bi-note">Review recorded sales and stock risks in the existing breakdowns; no demand ratings or automated recommendations are generated.</p></section>
 </div>`;
}
// Bars reflect the actual maximum in the displayed subset, including zero.
function biSalesBars(r,limit=12){
 const trend=biArray(r.trend);
 if(!trend.length)return biEmpty("No completed sales data","No completed order lines match the selected date range and category. Net sales total is ₱0.00.");
 const display=trend.slice(-limit), max=Math.max(0,...display.map(x=>Number(x.sales)||0));
 return `<div class="bi-bars" role="group" aria-label="Net sales by completion date, most recent activity dates">
  <div class="bi-chart-note"><span>Net sales (PHP)</span><span>${display.length<trend.length?e("Latest "+display.length+" of "+trend.length+" activity dates"):"All activity dates in scope"}</span></div>
  ${display.map(x=>`<div class="bi-bar-row"><span class="bi-bar-label">${e(x.date)}</span><div class="bi-bar-track"><div class="bi-bar-fill" style="--bi-size:${biPct(x.sales,max)}%"></div></div><strong>${biMoney(x.sales)}</strong></div>`).join("")}
 </div>`;
}
function biSalesPanel(r){
 const trend=biArray(r.trend);
 return `<section class="card">
  ${biHead("Daily net sales","Completed order lines less accepted returns; grouped by recorded UTC completion date.")}
  ${biSalesBars(r)}
  ${trend.length?`<details class="bi-details" open><summary>Daily source totals · ${fmt(trend.length)} dates</summary>${table(["Completion date (UTC)","Net sales (PHP)","Net units",...(biActions()?["Detail"]:[])],trend.map(x=>[e(x.date),biMoney(x.sales),fmt(x.units),...(biActions()?[btn("View lines","bi-sales-detail:"+x.date,"secondary","View sales lines for "+x.date)]:[])]))}<p class="bi-note">Total: <strong>${biMoney(r.sales)}</strong> across ${fmt(biSum(trend,"units"))} recorded listing units. Mixed listing units are not converted to weight or volume.</p></details>`:""}
  ${biActions()?'<div id="biSalesDetail" class="bi-sales-detail" tabindex="-1" aria-live="polite"></div>':""}
  <p class="bi-note">Returns reduce the original completion-date total; this is not cash collected or an accounting statement. Export sales CSV requests the latest daily source rows using the applied filters. Refresh the report before comparing if transactions have changed.</p>
 </section>`;
}
// The CSV is fetched freshly from the existing authorized report scope, not
// synthesized from the chart rows. Keep its action tied to a verified view.
const biReportIdentity=()=>({actor:user,id:user?.id,role:user?.role,store:user?.store_id,session:token});
const biReportIdentityCurrent=v=>!!v&&v.actor===user&&v.id===user?.id&&v.role===user?.role&&v.store===user?.store_id&&v.session===token;
function biScopedExportReady(section,r=state.report){
 const view=state.biScopedExportView;
 return biReportReady()&&biSections()===section&&!!view&&biReportIdentityCurrent(view)&&view.version===renderId&&view.report===r&&r===state.report&&biSameFilters(view.filters,state.filters)&&biReportCore(r,state.filters);
}
function biOrderExportReady(r=state.report){return biScopedExportReady("orders",r);}
function biProcurementExportReady(r=state.report){return biScopedExportReady("purchasing",r);}
function biInventoryExportReady(r=state.report){return biScopedExportReady("inventory",r);}
// One selected UTC completion date; transaction detail contains no customer,
// payment, contact or address data. Require exact reconciliation to the
// verified, applied report before exposing any lines or claiming a total.
const biSalesPageSize=25;
const biSalesEmptyPrefix=()=>({count:0,sales:0n,units:0n});
function biSalesDetailValid(result,view){
 const integer=n=>Number.isSafeInteger(n)&&n>=0,id=n=>integer(n)&&n>0;
 const exact=(x,keys)=>!!x&&typeof x==="object"&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
 const keys=["order_id","store_id","date","line_id","listing_id","name","sku","unit","category","qty","returned","price"];
 if(!exact(result,["date","category","store_id","count","sales","units","limit","before_id","items","next_before_id"])||
  result.date!==view.date||result.category!==view.filters.category||result.store_id!==view.store||
  !id(result.count)||view.count!==null&&result.count!==view.count||result.sales!==view.sales||result.units!==view.units||
  result.limit!==biSalesPageSize||result.before_id!==view.before||!Array.isArray(result.items)||
  view.prefix.count>=result.count||result.items.length!==Math.min(biSalesPageSize,result.count-view.prefix.count))return null;
 const pairs=new Set();let last=view.before??Infinity,sales=0n,units=0n;
 for(const x of result.items){
  if(!exact(x,keys)||!id(x.order_id)||!id(x.line_id)||x.line_id>=last||!id(x.listing_id)||
   x.store_id!==view.store||x.date!==view.date||pairs.has(x.order_id+":"+x.listing_id)||
   !["name","sku","unit","category"].every(k=>typeof x[k]==="string"&&x[k].trim())||
   (view.filters.category&&x.category!==view.filters.category)||!id(x.qty)||!integer(x.returned)||x.returned>x.qty||!integer(x.price))return null;
  last=x.line_id;pairs.add(x.order_id+":"+x.listing_id);
  const net=BigInt(x.qty-x.returned);units+=net;sales+=net*BigInt(x.price);
 }
 const cumulative={count:view.prefix.count+result.items.length,sales:view.prefix.sales+sales,units:view.prefix.units+units};
 const complete=cumulative.count===result.count;
 if(cumulative.sales>BigInt(view.sales)||cumulative.units>BigInt(view.units)||
   (complete?(result.next_before_id!==null||cumulative.sales!==BigInt(view.sales)||cumulative.units!==BigInt(view.units)):
    (!id(result.next_before_id)||result.next_before_id!==last)))return null;
 return {cumulative,sales,units,complete};
}
function biSalesDetailCurrent(view){
 if(user?.role!=="manager"||state.biSalesDetailRequest!==view||!biScopedExportReady("sales",view.report)||
  !biReportIdentityCurrent(view)||view.version!==renderId||view.sectionVersion!==state.biSectionVersion||!biSameFilters(view.filters,state.filters))return false;
 const day=state.report.trend.find(x=>x.date===view.date);
 return day?.sales===view.sales&&day?.units===view.units;
}
async function biSalesDetail(date,before=null,prefix=biSalesEmptyPrefix(),count=null){
 if(user?.role!=="manager"||!biScopedExportReady("sales"))throw Error("Open the current verified Sales report first.");
 const day=state.report.trend.find(x=>x.date===date);
 if(!day)throw Error("Select a completion date in the current Sales report.");
 const panel=document.querySelector("#biSalesDetail");if(!panel)throw Error("Open the current verified Sales report first.");
 const previous=state.biSalesDetailRequest;
 if(previous?.pending&&previous.date===date&&previous.before===before&&biSalesDetailCurrent(previous))return;
 const view={...biReportIdentity(),report:state.report,version:renderId,sectionVersion:state.biSectionVersion,
  filters:{...state.filters},date,sales:day.sales,units:day.units,before,prefix,count,next:null,cumulative:null,pending:true};
 state.biSalesDetailRequest=view;
 const current=()=>biSalesDetailCurrent(view)&&document.querySelector("#biSalesDetail")===panel;
 const heading=biHead("Sales lines · "+date,"UTC completion date · "+(view.filters.category||"All categories"),btn("Close detail","bi-sales-close","secondary"));
 panel.innerHTML=heading+'<p role="status">Loading sales lines…</p>';
 try{
  const query=new URLSearchParams({date,category:view.filters.category,limit:String(biSalesPageSize)});
  if(before!==null)query.set("before_id",String(before));
  const result=await api("/reports/sales-detail-page?"+query);
  if(!current())return;
  const verified=biSalesDetailValid(result,view);
  if(!verified)throw Error("Sales lines do not reconcile to the selected report. Refresh the report before retrying.");
  view.count=result.count;view.next=result.next_before_id;view.cumulative=verified.cumulative;
  panel.innerHTML=heading+'<p role="status">'+fmt(result.items.length)+' lines on this page · '+fmt(result.count)+' current matching lines</p>'+
   table(["Order","Line","Product / SKU","Current category","Unit","Ordered","Returned","Net units","Unit price","Net sales"],result.items.map(x=>[
    "ORD-"+String(x.order_id).padStart(4,"0"),e(x.line_id),e(x.name)+" · "+e(x.sku),e(x.category),e(x.unit),fmt(x.qty),fmt(x.returned),fmt(x.qty-x.returned),biMoney(x.price),biMoney((x.qty-x.returned)*x.price)
   ]))+'<p class="bi-note">This page: '+biMoney(Number(verified.sales))+' · '+fmt(Number(verified.units))+' net listing units.</p>'+
   '<p class="bi-note">'+(before===null&&verified.complete?"Reconciled to selected daily total":verified.complete?"Visited pages reconcile to selected daily total":"Current matching daily total")+': <strong>'+biMoney(view.sales)+'</strong> · '+fmt(view.units)+' net listing units. Prices are order-time snapshots; accepted returns reduce the original completion date. Category is the current listing category. No customer details are included.</p>'+
   '<div class="actions">'+(before!==null?btn("Newest sales lines","bi-sales-newest","secondary"):"")+
   (view.next!==null?btn("Older sales lines","bi-sales-older","secondary"):"")+'</div>'+
   '<p class="bi-note">Each page is a fresh read, not a frozen snapshot. Refresh the report if sales or returns change. Visited totals compare only the lines actually read; unlike units are not converted.</p>';
 }catch(ex){
  if(!current())return;
  const message=!ex.status&&ex.message==="Sales lines do not reconcile to the selected report. Refresh the report before retrying."?ex.message:"Sales detail could not be loaded. Retry or refresh the report.";
  panel.innerHTML=heading+biEmpty("Sales detail unavailable",message)+btn("Retry sales detail","bi-sales-retry","secondary");
 }finally{
  view.pending=false;if(current())panel.focus();
 }
}
async function biSalesPageAction(op,val){
 if(!["bi-sales-detail","bi-sales-close","bi-sales-older","bi-sales-newest","bi-sales-retry"].includes(op))return false;
 if(user?.role!=="manager"||!biScopedExportReady("sales"))throw Error("Open the current verified Sales report first.");
 if(op==="bi-sales-detail"){await biSalesDetail(val);return true;}
 const view=state.biSalesDetailRequest;
 if(op==="bi-sales-close"){
  delete state.biSalesDetailRequest;
  const panel=document.querySelector("#biSalesDetail");if(panel)panel.innerHTML="";
  if(view)document.querySelector('[data-act="bi-sales-detail:'+view.date+'"]')?.focus();
  return true;
 }
 if(!view||!biSalesDetailCurrent(view))throw Error("Open sales detail first.");
 if(view.pending)return true;
 if(op==="bi-sales-older"){
  if(view.next===null||!view.cumulative)throw Error("No older verified sales lines.");
  await biSalesDetail(view.date,view.next,view.cumulative,view.count);
 }else if(op==="bi-sales-newest")await biSalesDetail(view.date,null,biSalesEmptyPrefix(),view.count);
 else await biSalesDetail(view.date,view.before,view.prefix,view.count);
 return true;
}
// Status drill-through uses live pages, never private customer/supplier data.
// A fresh aggregate count (and procurement quantities) must match the report.
const biStatusDetailPageSize=25;
const biStatusDetailConfig={
 orders:{key:"orders",panel:"#biOrderDetail",prefix:"bi-order",endpoint:"order-detail",noun:"order",plural:"orders",heading:"Order references",tab:"Orders"},
 purchasing:{key:"procurement",panel:"#biPurchaseDetail",prefix:"bi-purchase",endpoint:"procurement-detail",noun:"purchase order",plural:"purchase orders",heading:"Purchase order references",tab:"Purchasing"}
};
function biStatusDetailRecord(v){
 return state.report?.[v.config.key]?.find(x=>x.status===v.status);
}
function biStatusDetailCurrent(v){
 const record=biStatusDetailRecord(v);
 return user?.role==="manager"&&state.biStatusDetailRequest===v&&biScopedExportReady(v.section,v.report)&&
  biReportIdentityCurrent(v)&&v.version===renderId&&v.sectionVersion===state.biSectionVersion&&
  biSameFilters(v.filters,state.filters)&&record?.count===v.count&&
  (v.section!=="purchasing"||record?.ordered===v.ordered&&record?.received===v.received);
}
function biStatusDetailValid(p,v){
 const exact=(x,keys)=>!!x&&typeof x==="object"&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
 const id=n=>Number.isSafeInteger(n)&&n>0;
 const day=d=>typeof d==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d+"T00:00:00Z").toISOString().slice(0,10)===d;
 const purchase=v.section==="purchasing",extra=purchase?["ordered","received"]:[];
 if(!exact(p,["start","end","category","status","store_id","count","limit","before_id","items","next_before_id",...extra])||
  p.start!==v.filters.start||p.end!==v.filters.end||p.category!==v.filters.category||p.status!==v.status||p.store_id!==v.store||
  p.count!==v.count||p.limit!==biStatusDetailPageSize||p.before_id!==v.before||!Array.isArray(p.items)||
  p.items.length>Math.min(p.limit,p.count)||(v.before===null&&p.items.length!==Math.min(p.limit,p.count))||
  purchase&&(p.ordered!==v.ordered||p.received!==v.received))return false;
 let last=v.before??Infinity,ordered=0n,received=0n;
 for(const x of p.items){
  if(!exact(x,["id","store_id","status","date",...(purchase?["listing_id","sku","unit","category",...extra]:[])])||
   !id(x.id)||x.id>=last||x.store_id!==v.store||x.status!==v.status||!day(x.date)||x.date<v.filters.start||x.date>v.filters.end)return false;
  if(purchase){
   if(!id(x.listing_id)||!["sku","unit","category"].every(k=>typeof x[k]==="string"&&x[k].trim())||
    v.filters.category&&x.category!==v.filters.category||!id(x.ordered)||!Number.isSafeInteger(x.received)||x.received<0||x.received>x.ordered||
    (x.status==="Received"?x.received!==x.ordered:x.received===x.ordered))return false;
   ordered+=BigInt(x.ordered);received+=BigInt(x.received);
  }
  last=x.id;
 }
 if(purchase&&(ordered>BigInt(v.ordered)||received>BigInt(v.received)||
  ordered-received>BigInt(v.ordered-v.received)||
  v.before===null&&p.count<=p.limit&&(ordered!==BigInt(v.ordered)||received!==BigInt(v.received))))return false;
 if(v.before===null&&p.count>p.limit&&p.next_before_id===null)return false;
 return p.next_before_id===null||p.items.length===p.limit&&p.count>p.limit&&id(p.next_before_id)&&p.next_before_id===last;
}
function biStatusDetailTable(items,purchase){
 return purchase?table(["Purchase order","Created (UTC)","Current status","Listing SKU","Current category","Unit","Ordered","Accepted","Outstanding","Action"],items.map(x=>[
  e(poRef(x.id)),e(x.date),pill(x.status),e(x.sku),e(x.category),e(x.unit),fmt(x.ordered),fmt(x.received),fmt(x.ordered-x.received),
  btn("View purchase order","po:"+x.id,"secondary","View purchase order "+poRef(x.id))])):
  table(["Order","Created (UTC)","Current status","Action"],items.map(x=>[
   e(orderRef(x.id)),e(x.date),pill(x.status),btn("View order","order:"+x.id,"secondary","View order "+orderRef(x.id))]));
}
async function biStatusDetail(section,status,before=null){
 const config=biStatusDetailConfig[section],purchase=section==="purchasing";
 if(user?.role!=="manager"||!biScopedExportReady(section))throw Error("Open the current verified "+config.tab+" report first.");
 const record=state.report[config.key].find(x=>x.status===status&&x.count>0);
 if(!record)throw Error("Select a status in the current "+config.tab+" report.");
 const panel=document.querySelector(config.panel);if(!panel)throw Error("Open the current verified "+config.tab+" report first.");
 const previous=state.biStatusDetailRequest;
 if(previous?.pending&&previous.section===section&&previous.status===status&&previous.before===before&&biStatusDetailCurrent(previous))return;
 const v={...biReportIdentity(),report:state.report,version:renderId,sectionVersion:state.biSectionVersion,
  filters:{...state.filters},section,config,status,count:record.count,ordered:record.ordered,received:record.received,before,next:null,pending:true};
 state.biStatusDetailRequest=v;
 const current=()=>biStatusDetailCurrent(v)&&document.querySelector(config.panel)===panel;
 const heading=biHead(config.heading+" · "+status,biRangeLabel(v.filters)+" · UTC creation dates · "+(v.filters.category||"All categories"),btn("Close detail",config.prefix+"-close","secondary"));
 panel.innerHTML=heading+'<p role="status">Loading '+config.noun+' references…</p>';
 try{
  const query=new URLSearchParams({start:v.filters.start,end:v.filters.end,category:v.filters.category,status,limit:String(biStatusDetailPageSize)});
  if(before!==null)query.set("before_id",String(before));
  const result=await api("/reports/"+config.endpoint+"?"+query);
  if(!current())return;
  if(!biStatusDetailValid(result,v))throw Error("Status detail does not match the applied report.");
  v.next=result.next_before_id;
  panel.innerHTML=heading+'<p role="status">'+fmt(result.items.length)+' references on this page · '+fmt(result.count)+' current matching '+config.plural+'</p>'+
   (purchase?'<p class="bi-note">Matching status totals: '+fmt(v.ordered)+' ordered · '+fmt(v.received)+' accepted · '+fmt(v.ordered-v.received)+' outstanding recorded listing units (not converted).</p>':"")+
   (result.items.length?biStatusDetailTable(result.items,purchase):biEmpty("No older matching references","The current population may have changed. Return to newest records or refresh the report."))+
   '<div class="actions">'+(before!==null?btn("Newest matching "+config.plural,config.prefix+"-newest","secondary"):"")+
   (v.next!==null?btn("Older matching "+config.plural,config.prefix+"-older","secondary"):"")+'</div>'+
   '<p class="bi-note">'+(purchase?"The current matching count and quantities agree with the applied report. Each page is a fresh read, not a frozen snapshot; status and receipts may affect pages. Current listing category and unit; no supplier, cost or contact details are included.":"The current matching count agrees with the applied report. Each page is a fresh read, not a frozen snapshot; status changes may affect pages. A category filter includes each order once if any line matches. No customer details are included.")+'</p>';
 }catch{
  if(!current())return;
  panel.innerHTML=heading+biEmpty(purchase?"Purchase order detail unavailable":"Order detail unavailable","The current references could not be verified against the applied report. Retry this page or refresh the report.")+btn("Retry "+config.noun+" detail",config.prefix+"-retry","secondary");
 }finally{
  v.pending=false;if(current())panel.focus();
 }
}
async function biStatusDetailAction(op,val){
 const match=/^bi-(order|purchase)-(detail|close|retry|older|newest)$/.exec(op);
 if(!match)return false;
 const section=match[1]==="order"?"orders":"purchasing",config=biStatusDetailConfig[section],action=match[2];
 if(user?.role!=="manager"||!biScopedExportReady(section))throw Error("Open the current verified "+config.tab+" report first.");
 if(action==="detail"){await biStatusDetail(section,val);return true;}
 const v=state.biStatusDetailRequest;
 if(action==="close"){
  delete state.biStatusDetailRequest;
  const panel=document.querySelector(config.panel);if(panel)panel.innerHTML="";
  if(v?.section===section)document.querySelector('[data-act="'+config.prefix+'-detail:'+v.status+'"]')?.focus();
  return true;
 }
 if(!v||v.section!==section||!biStatusDetailCurrent(v))throw Error("Open a status detail first.");
 if(v.pending)return true;
 if(action==="older"&&v.next===null)throw Error("No older verified references.");
 await biStatusDetail(section,v.status,action==="older"?v.next:action==="newest"?null:v.before);
 return true;
}
function biOrderPanel(r,compact=false){
 const orders=biArray(r.orders), total=biSum(orders,"count");
 const queue=!compact&&biActions()?btn("Open order queue","nav:Orders","secondary"):"";
 const exportButton=!compact&&biOrderExportReady(r)?'<button type="button" class="secondary" data-act="bi-orders-export" '+(biExportBusy()?"disabled":"")+'>Export orders CSV</button>':"";
 const actions=queue||exportButton?'<div class="actions">'+queue+exportButton+'</div>':"";
 const list=orders.map(x=>`<div class="bi-status-row"><div>${pill(x.status)}<strong>${fmt(x.count)} <small>· ${biPercent(x.count,total)}</small></strong></div><div class="bi-bar-track"><div class="bi-bar-fill" style="--bi-size:${biPct(x.count,total)}%"></div></div></div>`).join("");
 return `<section class="card">
  ${biHead("Orders by current status","Orders created within selected UTC dates.",actions)}
  ${orders.length?`<div class="bi-status-list">${list}</div><p class="bi-note">Denominator: ${fmt(total)} matching orders. A category filter includes an order once if any order line matches.</p>`:biEmpty("No matching orders","No order records match the selected dates and category.")}
  ${exportButton?'<p class="bi-note">CSV contains current status and matching order counts only, using applied filters and freshly fetched server data.</p>':""}
  ${!compact&&orders.length?`<details class="bi-details"><summary>Order status source totals</summary>${table(["Current status","Order count","Share of matching orders",...(biActions()?["Action"]:[])],orders.map(x=>[pill(x.status),fmt(x.count),biPercent(x.count,total),...(biActions()?[x.count?btn("View orders","bi-order-detail:"+x.status,"secondary","View orders with status "+x.status):"—"]:[])]))}</details>`:""}
  ${!compact&&biActions()?'<div id="biOrderDetail" class="bi-sales-detail" tabindex="-1" aria-live="polite"></div>':""}
 </section>`;
}
function biInventoryCategories(items){
 const by=new Map();
 for(const row of items){
  const name=row.category||"Uncategorized", cat=by.get(name)||{name,listings:0,low:0,out:0};
  ++cat.listings;if(Number(row.available)<=Number(row.threshold))++cat.low;if(Number(row.available)<=0)++cat.out;
  by.set(name,cat);
 }
 return [...by.values()].sort((a,b)=>b.low-a.low||a.name.localeCompare(b.name));
}
function biInventoryPanel(r,compact=false){
 const items=biArray(r.inventory), low=items.filter(x=>Number(x.available)<=Number(x.threshold)), out=items.filter(x=>Number(x.available)<=0);
 const scopeNote="Active listings at the time of refresh, not a historical stock balance.";
 const queue=biActions()?btn("Open inventory","nav:Inventory","secondary"):"";
 const exportButton=!compact&&biInventoryExportReady(r)?'<button type="button" class="secondary" data-act="bi-inventory-export" '+(biExportBusy()?"disabled":"")+'>Export inventory CSV</button>':"";
 const actions=queue||exportButton?'<div class="actions">'+queue+exportButton+'</div>':"";
 const rows=user.role==="admin"?biInventoryCategories(items):[...items].sort((a,b)=>Number(a.available> a.threshold)-Number(b.available> b.threshold)||a.name.localeCompare(b.name));
 let content;
 if(!items.length)content=biEmpty("No active listings in scope","There is no current active-listing inventory for this category and store scope.");
 else if(user.role==="admin"){
  content=table(["Category","Active listings","At/below threshold","Out of stock"],(compact?rows.slice(0,5):rows).map(x=>[e(x.name),fmt(x.listings),fmt(x.low),fmt(x.out)]));
 }else if(compact){
  content=low.length?`<div class="bi-stock-list">${[...low].sort((a,b)=>a.available-b.available).slice(0,5).map(x=>`<div class="lineitem"><div><strong>${e(x.name)}</strong><p>${fmt(x.available)} ${e(x.unit)} available · Threshold ${fmt(x.threshold)}</p></div>${pill(biStockStatus(x))}</div>`).join("")}</div>`:biEmpty("No stock alerts","All active listings in scope are above threshold.");
 }else{
  content=`<div class="bi-table-filter"><label class="field">Find product<input type="search" id="biInventorySearch" placeholder="Search product or unit"></label><label class="field">Stock status<select id="biStockFilter"><option value="all">All stock positions</option><option value="risk">At/below threshold</option><option value="out">Out of stock</option><option value="healthy">Above threshold</option></select></label></div><p id="biInventoryResult" class="bi-note" role="status">${fmt(rows.length)} matching listings</p><div id="biInventoryRows">${biInventoryTable(rows)}</div>`;
 }
 return `<section class="card">
  ${biHead(compact?"Stock risks":"Inventory position",scopeNote,actions)}
  <div class="bi-mini-metrics"><div><span>Active listings</span><strong>${fmt(items.length)}</strong></div><div><span>At/below threshold</span><strong>${fmt(low.length)}</strong></div><div><span>Out of stock</span><strong>${fmt(out.length)}</strong></div></div>
  ${content}
  <p class="bi-note">Low stock includes out-of-stock listings. Date filters do not affect current inventory. Quantities are shown in their recorded units.${user.role==="admin"?" Platform view groups listing counts by category.":""}</p>
  ${exportButton?'<p class="bi-note">Inventory CSV uses the applied category and store scope and fresh current stock, not a historical balance. '+(user.role==="admin"?"Platform CSV contains category-level listing counts only.":"Local product search and stock-status refinements are not exported.")+'</p>':""}
 </section>`;
}
function biInventoryTable(rows){
 return table(["Product","Category","Unit","On hand","Reserved","Available","Threshold","Stock status"],rows.map(x=>[e(x.name),e(x.category),e(x.unit),fmt(x.on_hand),fmt(x.reserved),fmt(x.available),fmt(x.threshold),pill(biStockStatus(x))]));
}
function biPurchasePanel(r,compact=false){
 const purchases=biArray(r.procurement), total=biSum(purchases,"count"), ordered=biSum(purchases,"ordered"), received=biSum(purchases,"received");
 const queue=biActions()?btn("Open purchase orders","nav:Purchase orders","secondary"):"";
 const exportButton=!compact&&biProcurementExportReady(r)?'<button type="button" class="secondary" data-act="bi-procurement-export" '+(biExportBusy()?"disabled":"")+'>Export procurement CSV</button>':"";
 const actions=queue||exportButton?'<div class="actions">'+queue+exportButton+'</div>':"";
 return `<section class="card">
  ${biHead("Purchase orders","Current status and accepted quantities for POs created within the selected UTC dates.",actions)}
  ${purchases.length?`<div class="bi-mini-metrics"><div><span>POs created</span><strong>${fmt(total)}</strong></div><div><span>Ordered units</span><strong>${fmt(ordered)}</strong></div><div><span>Accepted units</span><strong>${fmt(received)}</strong></div></div>
   <div class="bi-status-list">${purchases.map(x=>`<div class="bi-status-row"><div>${pill(x.status)}<strong>${fmt(x.count)} POs · ${fmt(x.received)}/${fmt(x.ordered)} units</strong></div><div class="bi-bar-track"><div class="bi-bar-fill" style="--bi-size:${biPct(x.received,x.ordered)}%"></div></div></div>`).join("")}</div>
   ${compact?"":`<details class="bi-details" open><summary>Purchasing source totals</summary>${table(["Current status","Purchase orders","Ordered units","Accepted units","Remaining units",...(biActions()?["Action"]:[])],purchases.map(x=>[pill(x.status),fmt(x.count),fmt(x.ordered),fmt(x.received),fmt(Math.max(0,Number(x.ordered)-Number(x.received))),...(biActions()?[btn("View purchase orders","bi-purchase-detail:"+x.status,"secondary","View purchase orders with status "+x.status)]:[])]))}</details>`}
   <p class="bi-note">Units combine recorded listing units without pack or weight conversion. Acceptance is measured against ordered quantity, not a supplier performance score.</p>`:biEmpty("No matching purchase orders","No purchase orders match the selected date range and category.")}
  ${exportButton?'<p class="bi-note">CSV contains current status, PO counts and ordered, accepted and outstanding listing units only. Units combine recorded listing units without pack or weight conversion. Outstanding is ordered minus accepted. Uses applied filters and fresh server data.</p>':""}
  ${!compact&&biActions()?'<div id="biPurchaseDetail" class="bi-sales-detail" tabindex="-1" aria-live="polite"></div>':""}
 </section>`;
}
// An absent or malformed aggregate is not a verified empty period. Do not
// substitute zeroes for missing metrics or combine unlike recorded units.
function biMovementRows(r){
 const rows=r?.movements;
 return Array.isArray(rows)&&rows.every(x=>x&&typeof x.category==="string"&&typeof x.unit==="string"&&typeof x.kind==="string"&&Number.isSafeInteger(x.count)&&x.count>0&&Number.isSafeInteger(x.inbound)&&x.inbound>=0&&Number.isSafeInteger(x.outbound)&&x.outbound>=0&&Number.isSafeInteger(x.net)&&x.net===x.inbound-x.outbound)&&
  new Set(rows.map(x=>JSON.stringify([x.category,x.unit,x.kind]))).size===rows.length?rows:null;
}
// The group index is local to the verified applied report; never interpolate
// arbitrary category/unit strings into action selectors or trust pending edits.
const biMovementKinds=["Opening","Adjustment","Receipt","Issue","Return"];
function biMovementGroup(index,rows=biMovementRows(state.report)){
 if(!rows||!Number.isSafeInteger(index)||index<0||index>=rows.length)return null;
 const x=rows[index];
 if(!x.category.trim()||!x.unit.trim()||[x.category,x.unit].some(t=>t.length>500||t.includes("\0"))||!biMovementKinds.includes(x.kind))return null;
 return x;
}
function biMovementDetailCurrent(v){
 if(user?.role!=="manager"||state.biMovementDetailRequest!==v||!biScopedExportReady("movements",v.report)||
    !biReportIdentityCurrent(v)||v.version!==renderId||v.sectionVersion!==state.biSectionVersion||
    !biSameFilters(v.filters,state.filters))return false;
 const group=biMovementGroup(v.index);
 return !!group&&["category","unit","kind","count","inbound","outbound","net"].every(k=>group[k]===v.group[k]);
}
function biMovementDetailValid(p,v){
 const exact=(x,keys)=>!!x&&typeof x==="object"&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
 const id=n=>Number.isSafeInteger(n)&&n>0;
 const day=d=>typeof d==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d+"T00:00:00Z").toISOString().slice(0,10)===d;
 const g=v.group,limit=biStatusDetailPageSize;
 if(!exact(p,["start","end","category","group_category","unit","kind","store_id","count","inbound","outbound","net","limit","before_id","items","next_before_id"])||
    p.start!==v.filters.start||p.end!==v.filters.end||p.category!==v.filters.category||p.group_category!==g.category||
    p.unit!==g.unit||p.kind!==g.kind||p.store_id!==v.store||p.limit!==limit||p.before_id!==v.before||
    !["count","inbound","outbound","net"].every(k=>p[k]===g[k])||
    !Array.isArray(p.items)||p.items.length>Math.min(limit,g.count)||
    v.before===null&&p.items.length!==Math.min(limit,g.count))return false;
 let last=v.before??Infinity,inbound=0n,outbound=0n;
 for(const x of p.items){
  if(!exact(x,["id","store_id","listing_id","sku","category","unit","kind","date","delta"])||!id(x.id)||x.id>=last||
    x.store_id!==v.store||!id(x.listing_id)||typeof x.sku!=="string"||!x.sku.trim()||x.category!==g.category||
    x.unit!==g.unit||x.kind!==g.kind||!day(x.date)||x.date<v.filters.start||x.date>v.filters.end||
    !Number.isSafeInteger(x.delta)||x.delta===0)return false;
  if(x.delta>0)inbound+=BigInt(x.delta);else outbound-=BigInt(x.delta);
  last=x.id;
 }
 if(inbound>BigInt(g.inbound)||outbound>BigInt(g.outbound)||
    v.before===null&&g.count<=limit&&(inbound!==BigInt(g.inbound)||outbound!==BigInt(g.outbound)))return false;
 if(v.before===null&&g.count>limit&&p.next_before_id===null)return false;
 return p.next_before_id===null||p.items.length===limit&&g.count>limit&&id(p.next_before_id)&&p.next_before_id===last;
}
async function biMovementDetail(index,before=null){
 if(user?.role!=="manager"||!biScopedExportReady("movements"))throw Error("Open the current verified Movements report first.");
 const group=biMovementGroup(index),panel=document.querySelector("#biMovementDetail");
 if(!group||!panel||state.filters.category&&group.category!==state.filters.category)throw Error("Select a verified movement group.");
 const previous=state.biMovementDetailRequest;
 if(previous?.pending&&previous.index===index&&previous.before===before&&biMovementDetailCurrent(previous))return;
 const v={...biReportIdentity(),report:state.report,version:renderId,sectionVersion:state.biSectionVersion,
  filters:{...state.filters},group:{...group},index,before,next:null,pending:true};
 state.biMovementDetailRequest=v;
 const current=()=>biMovementDetailCurrent(v)&&document.querySelector("#biMovementDetail")===panel;
 const heading=biHead("Stock movement references · "+group.category+" · "+group.unit+" · "+group.kind,
  biRangeLabel(v.filters)+" · UTC posting dates",btn("Close detail","bi-movement-close","secondary"));
 panel.innerHTML=heading+'<p role="status">Loading movement references…</p>';
 try{
  const query=new URLSearchParams({start:v.filters.start,end:v.filters.end,category:v.filters.category,group_category:group.category,
   unit:group.unit,kind:group.kind,limit:String(biStatusDetailPageSize)});
  if(before!==null)query.set("before_id",String(before));
  const result=await api("/reports/movement-detail?"+query);
  if(!current())return;
  if(!biMovementDetailValid(result,v))throw Error("Movement detail does not match the applied report.");
  v.next=result.next_before_id;
  panel.innerHTML=heading+'<p role="status">'+fmt(result.items.length)+' references on this page · '+fmt(group.count)+' current matching movements</p>'+
   '<p class="bi-note">Matching group totals: '+fmt(group.inbound)+' inbound · '+fmt(group.outbound)+' outbound · '+fmt(group.net)+' net recorded '+e(group.unit)+' units.</p>'+
   (result.items.length?table(["Movement","Posted (UTC)","Listing SKU","Movement type","Unit","Change"],result.items.map(x=>[
    e("MOV-"+String(x.id).padStart(4,"0")),e(x.date),e(x.sku),e(x.kind),e(x.unit),(x.delta>0?"+":"")+fmt(x.delta)])):
    biEmpty("No older matching references","The current population may have changed. Return to newest records or refresh the report."))+
   '<div class="actions">'+(before!==null?btn("Newest matching movements","bi-movement-newest","secondary"):"")+
   (v.next!==null?btn("Older matching movements","bi-movement-older","secondary"):"")+'</div>'+
   '<p class="bi-note">Current matching count and quantities agree with the applied report. Each page is a fresh read, not a frozen snapshot. Current listing category and unit; no actor, source or reason details. This is recorded movement, not historical stock balance.</p>';
 }catch{
  if(!current())return;
  panel.innerHTML=heading+biEmpty("Movement detail unavailable","The current references could not be verified against the applied report. Retry this page or refresh the report.")+btn("Retry movement detail","bi-movement-retry","secondary");
 }finally{
  v.pending=false;if(current())panel.focus();
 }
}
async function biMovementDetailAction(op,val){
 const match=/^bi-movement-(detail|close|retry|older|newest)$/.exec(op);
 if(!match)return false;
 if(user?.role!=="manager"||!biScopedExportReady("movements"))throw Error("Open the current verified Movements report first.");
 const action=match[1];
 if(action==="detail"){
  if(typeof val!=="string"||! /^(0|[1-9][0-9]*)$/.test(val))throw Error("Select a verified movement group.");
  await biMovementDetail(Number(val));return true;
 }
 const v=state.biMovementDetailRequest;
 if(action==="close"){
  delete state.biMovementDetailRequest;
  const panel=document.querySelector("#biMovementDetail");if(panel)panel.innerHTML="";
  if(v)document.querySelector('[data-act="bi-movement-detail:'+v.index+'"]')?.focus();
  return true;
 }
 if(!v||!biMovementDetailCurrent(v))throw Error("Open a movement detail first.");
 if(v.pending)return true;
 if(action==="older"&&v.next===null)throw Error("No older verified references.");
 await biMovementDetail(v.index,action==="older"?v.next:action==="newest"?null:v.before);
 return true;
}
function biMovementPanel(r,compact=false){
 const rows=biMovementRows(r);
 const action=compact?btn("View movement report","bi-open:movements","secondary"):rows!==null?'<button type="button" class="secondary" data-act="bi-movements-export" '+(biExportBusy()?"disabled":"")+'>Export movements CSV</button>':"";
 const content=rows===null?biEmpty("Movement data unavailable","The report did not include valid stock movement totals. Refresh to try again."):!rows.length?biEmpty("No matching stock movements","No posted stock movement records match the applied date, category and store filters."):compact?'<p><strong>'+fmt(rows.length)+'</strong> category, unit and movement-type groups in scope.</p>':table(["Category","Unit","Movement type","Entries","Inbound units","Outbound units","Net change",...(biActions()?["Action"]:[])],rows.map((x,i)=>[e(x.category),e(x.unit),e(x.kind),fmt(x.count),fmt(x.inbound),fmt(x.outbound),fmt(x.net),...(biActions()?[biMovementGroup(i,rows)?btn("View entries","bi-movement-detail:"+i,"secondary","View stock movements for "+x.category+" · "+x.unit+" · "+x.kind):"—"]:[])]));
 return `<section class="card">${biHead("Stock movements","Posted stock ledger entries within the selected UTC dates.",action)}
 ${content}<p class="bi-note">Inbound adds stock; outbound removes stock (shown as a positive magnitude); net change is inbound less outbound. Entry counts are ledger records, not units. Totals are grouped by the listing’s current category and unit and by movement type, including history from inactive listings. Unlike units are not added or converted. This is period movement, not a historical stock balance or inventory accuracy measure.</p>
  ${!compact&&biActions()?'<div id="biMovementDetail" class="bi-sales-detail" tabindex="-1" aria-live="polite"></div>':""}</section>`;
}
function biReportHeader(r,f,stores){
 const categories=[...new Set(["Seeds","Fertilizers","Tools","Equipment",...(state.biCategories||[]),...biArray(r.inventory).map(x=>x.category),...(biMovementRows(r)||[]).map(x=>x.category),...(f.category?[f.category]:[])].filter(Boolean))].sort();
 state.biCategories=categories;
 const admin=user.role==="admin";
 const storeOptions=[["","All stores (aggregate)"],...biArray(stores).map(x=>[x.id,biStoreLabel(x)])];
 // The selected ID was echoed by the report API. Retain it without inventing
 // its name if the independent directory request failed or changed.
 if(admin&&f.store_id!=null&&!biArray(stores).some(x=>x.id===f.store_id))storeOptions.push([f.store_id,"Store #"+f.store_id+" (name unavailable)"]);
 const storeSelector=admin?select("Store","store_id",storeOptions,f.store_id??""):"";
 return `<form class="card bi-filter-card" id="biReportFilters">
  <div class="bi-section-head"><div><h2>Report filters</h2><p>Transaction dates follow UTC calendar days. Inventory remains current.</p></div><div class="bi-range-buttons">${btn("Last 7 days","bi-range:week","secondary")}${btn("Last 30 days","bi-range:month30","secondary")}${btn("This month","bi-range:month","secondary")}${btn("All dates","bi-range:all","secondary")}</div></div>
  <div class="bi-filters${admin?" bi-filters-admin":""}">${field("Start date","start","date",f.start,"required")}${field("End date","end","date",f.end,"required")}${select("Category","category",[["","All categories"],...categories],f.category)}${storeSelector}<button type="submit">Apply filters</button></div>
  ${admin&&stores===null?'<p class="bi-note" role="status">Store list unavailable. Refresh to see available stores.</p>':admin&&stores.length===0?'<p class="bi-note" role="status">No registered stores found.</p>':""}
  <p id="biFilterError" class="error" role="alert"></p>
 </form>
 <div class="bi-scope-bar"><div><strong>${e(biScope(f,stores))}</strong><p>${biRangeTitle(f)}</p></div><div><span>${config.demo===true?"Local demo data · ":""}Refreshed ${e(biNowLabel(r.refreshed_at))}</span>${btn("Refresh","reload","secondary")}</div></div>`;
}
function biReportSection(r,active){return active==="sales"?biSalesPanel(r):active==="orders"?biOrderPanel(r):active==="inventory"?biInventoryPanel(r):active==="movements"?biMovementPanel(r):biPurchasePanel(r);}
function biReportView(r,f,stores){
 const active=biSections();
 const tabs=biTabs.map(([id,label])=>`<button class="bi-tab" data-act="bi-tab:${id}" type="button" aria-pressed="${id===active}">${e(label)}</button>`).join("");
 return title("Business intelligence","Reports & analytics · inventory, sales, orders, movements and procurement.",'<div class="bi-report-actions"><button type="button" class="secondary" data-act="export" '+(biExportBusy()?"disabled":"")+'>Export sales CSV</button><span class="bi-note">PDF export unavailable</span></div>')+
  `<div class="bi-page">${biReportHeader(r,f,stores)}<p id="biExportStatus" class="bi-note" role="status">${e(biExportBusy()?"A CSV request is finishing. Exports are available when it completes.":biExportNote)}</p>${biReportSummary(r)}${biReportOverview(r)}<div class="bi-tablist" role="group" aria-label="Report sections">${tabs}</div><div id="biBreakdown">${biReportSection(r,active)}</div>
  <p class="bi-note">Stock accuracy, historical stockout rates, delivery service levels, supplier lead-time performance and forecasts require additional verified records. These metrics are not calculated here.</p></div>`;
}
// S01 reads only the first bounded S16 store queue page. The status counts
// cover the entire authorized store, not the preview or the report period.
// Reuse the exact queue envelope/record validator without touching the Orders
// screen's retained filters, selected tracking, or paging state.
const biPendingStatuses=["Submitted","Confirmed","Ready"];
function biTaskPending(queue){
 if(!orderUIQueueValid(queue,{},1))return null;
 const counts=Object.fromEntries(biPendingStatuses.map(status=>[status,queue.counts[status]]));
 const total=biPendingStatuses.reduce((sum,status)=>sum+counts[status],0);
 const items=queue.items.filter(o=>biPendingStatuses.includes(o.status)).slice(0,5);
 // The unfiltered first page is ranked with every pending status ahead of
 // completed/cancelled. A preview of min(5,total) rows must therefore exist.
 if(items.length!==Math.min(5,total))return null;
 return {counts,total,items};
}
function biTaskOrderRead(){return api(orderUIHistoryEndpoint({},1)).catch(()=>null);}
function biStockRows(rows){
 return Array.isArray(rows)&&rows.every(x=>x&&Number.isSafeInteger(x.id)&&x.id>0&&typeof x.name==="string"&&typeof x.unit==="string"&&Number.isSafeInteger(x.available)&&x.available>=0&&Number.isSafeInteger(x.threshold)&&x.threshold>=0)?rows:null;
}
function biManagerOpenPO(rows){
 return Array.isArray(rows)&&rows.every(x=>x&&["Draft","Approved","Partial","Received"].includes(x.status)&&Number.isSafeInteger(x.count)&&x.count>0&&Number.isSafeInteger(x.ordered)&&x.ordered>=0&&Number.isSafeInteger(x.received)&&x.received>=0&&x.received<=x.ordered)?biSum(rows.filter(x=>["Approved","Partial"].includes(x.status)),"count"):null;
}
function biTaskMetric(heading,value,description,target,label){
 return `<article class="card bi-metric"><p class="bi-metric-label">${e(heading)}</p><strong>${value===null?"Unavailable":fmt(value)}</strong><p class="bi-muted">${e(description)}</p>${btn(label,target,"bi-metric-link")}</article>`;
}
function biTaskStockPanel(inventory,risks){
 return `<section class="card">${biHead("Stock risks","Current available quantity at or below the reorder threshold.",btn("View stock alerts","nav:Stock alerts","secondary"))}
  ${risks===null?biEmpty("Stock data unavailable","Refresh the overview to try again."):risks.length?`<p class="bi-note">Showing ${fmt(Math.min(5,risks.length))} of ${fmt(risks.length)} stock alerts · lowest availability first</p>${table(["Product","Available","Threshold","Status","Action"],risks.slice(0,5).map(x=>[e(x.name),fmt(x.available)+" "+e(x.unit),fmt(x.threshold)+" "+e(x.unit),pill(biStockStatus(x)),btn("Details","mg-stock:"+x.id,"secondary","Details for "+x.name)]))}`:biEmpty("No stock alerts",inventory.length?"All active listings in scope are above threshold.":"No active listings in this store.")}</section>`;
}
function biTaskOrderPanel(pending,description="Current pending orders, regardless of report period."){
 return `<section class="card">${biHead("Store order queue",description,btn("Open orders","nav:Orders","secondary"))}
  ${pending===null?biEmpty("Order queue unavailable","Refresh the overview to try again."):pending.total?`<div class="bi-mini-metrics"><div><span>New orders</span><strong>${fmt(pending.counts.Submitted)}</strong></div><div><span>To prepare</span><strong>${fmt(pending.counts.Confirmed)}</strong></div><div><span>Ready for handover</span><strong>${fmt(pending.counts.Ready)}</strong></div></div><p class="bi-note">Showing ${fmt(pending.items.length)} of ${fmt(pending.total)} pending orders · task priority, newest reference within each status</p>${table(["Reference","Created","Status","Payment","Total","Action"],pending.items.map(x=>[e(orderRef(x.id)),date(x.created),pill(x.status),pill(x.payment_status),orderUIMoney(x.total),btn("View","order:"+x.id,"secondary","View "+orderRef(x.id))]))}`:biEmpty("No pending orders","No orders are currently submitted, confirmed or ready for handover.")}</section>`;
}
const biTaskRisks=inventory=>inventory===null?null:inventory.filter(x=>x.available<=x.threshold).sort((a,b)=>a.available-b.available||a.name.localeCompare(b.name)||a.id-b.id);
function biManagerOverview(r,f,orders){
 const inventory=biStockRows(r.inventory);
 const risks=biTaskRisks(inventory);
 const pending=biTaskPending(orders);
 const open=biManagerOpenPO(r.procurement);
 const stockPanel=biTaskStockPanel(inventory,risks);
 const queuePanel=biTaskOrderPanel(pending);
 const actions='<div class="actions">'+btn("Explore reports","bi-open:sales","secondary")+(state.procurementDraftNotice?"":btn("Create purchase order","newpo"))+'</div>';
 return title("Store overview","Monitor daily operations and supply chain performance.",actions)+
  `<div class="bi-page"><div class="bi-scope-bar"><div><strong>${e(biScope(f))}</strong><p>${biRangeTitle(f)}</p></div><div><span>${config.demo===true?"Local demo data · ":""}Report refreshed ${e(biNowLabel(r.refreshed_at))}</span>${btn("Refresh","reload","secondary")}</div></div>
  <div class="bi-grid-metrics bi-task-metrics">
   ${biTaskMetric("Active listings",inventory===null?null:inventory.length,"Current active listing records","nav:Inventory","Open inventory")}
   ${biTaskMetric("Low-stock listings",risks===null?null:risks.length,"At/below threshold, including zero stock","nav:Stock alerts","View stock alerts")}
   ${biTaskMetric("Pending orders",pending===null?null:pending.total,"Submitted, confirmed or ready","nav:Orders","Open orders")}
   ${biTaskMetric("Open purchase orders",open,"Approved or partial · all recorded dates","nav:Purchase orders","Open purchase orders")}
  </div>
  <div class="bi-grid-panels bi-task-panels">${stockPanel}${queuePanel}</div>
  <div class="bi-grid-metrics bi-overview-report-metrics">${biMetric("Net sales",biMoney(r.sales),"Completed line sales less accepted returns","sales")}${biMetric("Orders created",fmt(biSum(r.orders,"count")),"All current statuses of orders created in this period","orders")}</div>
  <div class="bi-grid-panels"><section class="card">${biHead("Net sales trend","Daily net sales by UTC completion date.",btn("View sales report","bi-open:sales","secondary"))}${biSalesBars(r,8)}</section>${biOrderPanel(r,true)}</div>
  ${open===null?`<section class="card">${biHead("Purchase orders","Current purchase order status.",btn("Open purchase orders","nav:Purchase orders","secondary"))}${biEmpty("Purchase order data unavailable","Refresh the overview to try again.")}</section>`:biPurchasePanel(r,true)}
  ${biMovementPanel(r,true)}
  <p class="bi-note">Inventory and order queue are current snapshots. Report and queue data are loaded separately and may refresh at different moments. No forecasts or unsupported service-level estimates are shown.</p></div>`;
}
function biStaffInventory(rows){
 const validated=biStockRows(rows);
 return validated===null||!validated.every(x=>x.store_id===user.store_id&&[0,1].includes(x.active))?null:validated.filter(x=>x.active===1);
}
function biStaffOpenPO(rows){
 const open=["Approved","Partial"];
 const valid=Array.isArray(rows)&&rows.every(p=>p&&Number.isSafeInteger(p.id)&&p.id>0&&p.store_id===user.store_id&&["Draft",...open,"Received"].includes(p.status)&&typeof p.product==="string"&&typeof p.eta==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(p.eta)&&!Number.isNaN(Date.parse(p.eta))&&Number.isSafeInteger(p.qty)&&p.qty>0&&Number.isSafeInteger(p.received)&&p.received>=0&&p.received<=p.qty&&(p.status==="Received")===(p.received===p.qty));
 return valid?rows.filter(p=>open.includes(p.status)).sort((a,b)=>a.eta.localeCompare(b.eta)||b.id-a.id):null;
}
function biStaffPurchasePanel(open){
 return `<section class="card bi-task-purchasing">${biHead("Purchase orders awaiting receipt","Approved and partially received purchase orders in your store.",btn("Open purchase orders","nav:Purchase orders","secondary"))}
 ${open===null?biEmpty("Purchase order data unavailable","Refresh the overview to try again."):open.length?`<p class="bi-note">Showing ${fmt(Math.min(5,open.length))} of ${fmt(open.length)} open purchase orders · earliest expected date first</p>${table(["Reference","Product","Expected date","Outstanding","Status","Action"],open.slice(0,5).map(p=>[e(poRef(p.id)),e(p.product),e(p.eta),fmt(p.qty-p.received),pill(p.status),btn("View","po:"+p.id,"secondary","View "+poRef(p.id))]))}`:biEmpty("No open purchase orders","No approved or partial purchase orders are awaiting receipt.")}</section>`;
}
function biStaffOverview(inventoryRows,orders,poRows){
 const inventory=biStaffInventory(inventoryRows),risks=biTaskRisks(inventory),pending=biTaskPending(orders),open=biStaffOpenPO(poRows);
 return title("Store overview","Your daily operational tasks")+
 `<div class="bi-page"><div class="bi-scope-bar"><div><strong>${e(biScope(biDefaultFilters()))}</strong><p>Current store records</p></div><div><span>${config.demo===true?"Local demo data · ":""}Each section is loaded independently</span>${btn("Refresh","reload","secondary")}</div></div>
 <div class="bi-grid-metrics bi-task-metrics">
  ${biTaskMetric("Active listings",inventory===null?null:inventory.length,"Current active listing records","nav:Inventory","Open inventory")}
  ${biTaskMetric("Low-stock listings",risks===null?null:risks.length,"At/below threshold, including zero stock","nav:Stock alerts","View stock alerts")}
  ${biTaskMetric("Pending orders",pending===null?null:pending.total,"Submitted, confirmed or ready","nav:Orders","Open orders")}
  ${biTaskMetric("Open purchase orders",open===null?null:open.length,"Approved or partial · outstanding stock","nav:Purchase orders","Open purchase orders")}
 </div>
 <div class="bi-grid-panels bi-task-panels">${biTaskStockPanel(inventory,risks)}${biTaskOrderPanel(pending,"Current pending orders in your store.")}</div>
 ${biStaffPurchasePanel(open)}</div>`;
}
// The overview must not convert a failed or malformed aggregate into a
// successful zero-valued KPI. Validate data needed by its summary panels.
function biAdminAggregate(r,f){
 const integer=n=>Number.isSafeInteger(n)&&n>=0;
 return biReportMatches(r,f)&&integer(r.sales)&&
  Array.isArray(r.trend)&&r.trend.every(x=>x&&typeof x.date==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(x.date)&&integer(x.sales)&&integer(x.units))&&
  biSum(r.trend,"sales")===r.sales&&
  Array.isArray(r.orders)&&r.orders.every(x=>x&&[...biPendingStatuses,"Completed","Cancelled"].includes(x.status)&&integer(x.count)&&x.count>0)&&
  biStockRows(r.inventory)!==null&&r.inventory.every(x=>typeof x.category==="string")&&
  integer(r.low_stock)&&r.low_stock===r.inventory.filter(x=>x.available<=x.threshold).length&&
  biManagerOpenPO(r.procurement)!==null;
}
// Core aggregates are a single report snapshot. Reject partial, malformed or
// inconsistent data rather than converting it to zero totals. Movement data
// remains independently optional/unavailable on its established contract.
function biReportCore(r,f){
 const integer=n=>Number.isSafeInteger(n)&&n>=0;
 const unique=(rows,key)=>new Set(rows.map(x=>x[key])).size===rows.length;
 const validDay=value=>typeof value==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value+"T00:00:00Z").toISOString().slice(0,10)===value;
 const safeTotals=(rows,keys)=>keys.every(k=>integer(biSum(rows,k)));
 return biAdminAggregate(r,f)&&
  typeof r.refreshed_at==="string"&&Number.isFinite(Date.parse(r.refreshed_at))&&
  unique(r.trend,"date")&&r.trend.every(x=>validDay(x.date)&&x.date>=f.start&&x.date<=f.end)&&safeTotals(r.trend,["sales","units"])&&
  unique(r.inventory,"id")&&r.inventory.every(x=>x.name.trim()&&x.unit.trim()&&(!f.category||x.category===f.category)&&integer(x.on_hand)&&integer(x.reserved)&&x.reserved<=x.on_hand&&x.available===x.on_hand-x.reserved)&&
  unique(r.orders,"status")&&safeTotals(r.orders,["count"])&&
  unique(r.procurement,"status")&&r.procurement.every(x=>x.ordered>=x.count&&(x.status==="Received"?x.received===x.ordered:x.received<x.ordered))&&safeTotals(r.procurement,["count","ordered","received"]);
}
function biPlatformHealth(health){
 const valid=health?.status==="ok"&&["sqlite","supabase"].includes(health.database);
 return `<section class="card">${biHead("Platform health","Point-in-time API and database connectivity check.")}
 ${valid?`<div class="bi-health-result"><strong>Database check passed</strong><span>${health.database==="supabase"?"Supabase PostgreSQL":"Local SQLite"}</span></div><p class="bi-note">The health endpoint responded and its database check completed. This does not establish uptime, service availability for every function or historical incident status.</p>`:biEmpty("Health check unavailable","The platform did not return a recognized health response. Refresh to try again.")}</section>`;
}
function biPlatformStores(stores){
 return `<section class="card">${biHead("Store administration","Registered stores and current activation status.",btn("Open stores","nav:Stores","secondary"))}
 ${stores===null?biEmpty("Store information unavailable","Refresh the overview to try again."):`
 <div class="bi-mini-metrics"><div><span>Registered stores</span><strong>${fmt(stores.length)}</strong></div><div><span>Active</span><strong>${fmt(stores.filter(x=>x.active).length)}</strong></div><div><span>Inactive</span><strong>${fmt(stores.filter(x=>!x.active).length)}</strong></div></div>
 ${stores.length?`<p class="bi-note">Showing ${fmt(Math.min(stores.length,5))} of ${fmt(stores.length)} registered stores</p>${table(["Store","Status","Action"],[...stores].sort((a,b)=>a.active-b.active||a.name.localeCompare(b.name)||a.id-b.id).slice(0,5).map(x=>[e(x.name)+" · #"+fmt(x.id),pill(x.active?"Active":"Inactive"),btn("Details","mg-store:"+x.id,"secondary","Details for "+x.name)]))}`:biEmpty("No registered stores","Onboard a store from the Stores workspace.")}`}</section>`;
}
function biAdminOverview(r,f,stores,health){
 const report=biAdminAggregate(r,f)?r:null;
 return title("Platform overview","Monitor platform connectivity, store activation and authorized aggregate performance.",btn("Explore reports","bi-open:sales","secondary"))+
  `<div class="bi-page">
  <div class="bi-grid-panels bi-task-panels">${biPlatformHealth(health)}${biPlatformStores(stores)}</div>
  <div class="bi-scope-bar"><div><strong>${e(biScope(f,stores))}</strong><p>${biRangeTitle(f)}</p></div><div><span>${config.demo===true?"Local demo data · ":""}${report?"Refreshed "+e(biNowLabel(report.refreshed_at)):"Aggregate refresh unavailable"}</span>${btn("Refresh","reload","secondary")}</div></div>
  ${report?`${biSummary(report)}
  <div class="bi-grid-panels"><section class="card">${biHead("Net sales trend","Daily net sales by UTC completion date.",btn("View sales report","bi-open:sales","secondary"))}${biSalesBars(report,8)}</section>${biOrderPanel(report,true)}</div>
  <div class="bi-grid-panels">${biInventoryPanel(report,true)}${biPurchasePanel(report,true)}</div>
  ${biMovementPanel(report,true)}
  <p class="bi-note">${fmt(biSum(report.orders,"count"))} orders match the overview period. Inventory is a current snapshot; no forecasts or unsupported service-level estimates are shown.</p>`:`<section class="card">${biEmpty("Aggregate report unavailable","No verified aggregate totals are available. Refresh to try again.")}</section>`}
  </div>`;
}
async function biScreen(){
 if(!user||!["manager","admin","staff"].includes(user.role)||!["Reports","Overview"].includes(page))return null;
 const currentPage=page,currentState=state,currentUser=user,version=renderId,identity=biReportIdentity();
 const current=()=>currentState===state&&biReportIdentityCurrent(identity)&&page===currentPage&&renderId===version;
 if(currentUser.role==="staff"){
  if(currentPage!=="Overview")return null;
  // Staff receive only existing store-scoped operational endpoints, never
  // manager/admin reports. Independent failures do not imply zero records.
  const [inventory,orders,pos]=await Promise.all([api("/inventory").catch(()=>null),biTaskOrderRead(),api("/purchase-orders").catch(()=>null)]);
  if(!current())return "";
  return biStaffOverview(inventory,orders,pos);
 }
 const requested=currentPage==="Reports"?(state.biRequestedFilters||biDefaultFilters()):biDefaultFilters();
 const filters=biStoreFilter({start:requested.start,end:requested.end,category:requested.category},requested.store_id);
 const query="/reports?"+new URLSearchParams(filters);
 if(currentPage==="Overview"){
  if(currentUser.role==="admin"){
   const [report,stores,health]=await Promise.all([api(query).catch(()=>null),api("/admin/stores").then(biStoreDirectory).catch(()=>null),api("/health").catch(()=>null)]);
   if(!current())return "";
   state.biOverviewFilters=filters;
   return biAdminOverview(report,filters,stores,health);
  }
  const [report,orders]=await Promise.all([api(query),biTaskOrderRead()]);
  if(!current())return "";
  if(!biReportMatches(report,filters))throw Error("The report response does not match the requested filters. Refresh to try again.");
  state.biOverviewFilters=filters;
  return biManagerOverview(report,filters,orders);
 }
 const [report,stores]=await Promise.all([api(query),user.role==="admin"?api("/admin/stores").then(biStoreDirectory).catch(()=>null):Promise.resolve(null)]);
 if(!current())return "";
 if(!biReportMatches(report,filters))throw Error("The report response does not match the requested filters. Refresh to try again.");
 if(!biReportCore(report,filters))throw Error("The report response contains invalid or unreconciled totals. Refresh to try again.");
 delete state.biSalesDetailRequest;delete state.biStatusDetailRequest;delete state.biMovementDetailRequest;state.report=report;state.filters=filters;state.biRequestedFilters=filters;state.biReportVersion=version;
 state.biScopedExportView={...identity,report,version,filters:{...filters}};
 return biReportView(report,filters,stores);
}
function biSwitchTab(val){
 if(!biReportReady())return false;
 if(biSections()!==val)state.biSectionVersion=(state.biSectionVersion||0)+1;
 delete state.biSalesDetailRequest;delete state.biStatusDetailRequest;delete state.biMovementDetailRequest;
 state.biTab=val;
 const panel=document.querySelector("#biBreakdown");
 if(!panel)return false;
 panel.innerHTML=biReportSection(state.report,val);
 document.querySelectorAll(".bi-tab").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.act==="bi-tab:"+val)));
 biBindInventory();document.querySelector('[data-act="bi-tab:'+val+'"]')?.focus();return true;
}
async function biExport(kind="sales"){
 if(!biReportReady())throw Error("Open a current authorized report before exporting.");
 if(!["sales","movements","orders","procurement","inventory"].includes(kind))throw Error("Unknown CSV export.");
 if(biExportBusy())return;
 if(kind==="movements"&&biMovementRows(state.report)===null)throw Error("Refresh a report with valid movement data before exporting.");
 if(kind==="orders"&&!biOrderExportReady())throw Error("Open the current verified Orders report before exporting.");
 if(kind==="procurement"&&!biProcurementExportReady())throw Error("Open the current verified Purchasing report before exporting.");
 if(kind==="inventory"&&!biInventoryExportReady())throw Error("Open the current verified Inventory report before exporting.");
 const section={orders:"orders",procurement:"purchasing",inventory:"inventory"}[kind];
 const label={sales:"Sales",movements:"Movements",orders:"Orders",procurement:"Procurement",inventory:"Inventory"}[kind],path="/api/v1/reports/export"+(kind==="sales"?"":"/"+kind);
 const filename="agrigrow-"+kind+".csv";
 const captured=state,requestToken=token,report=state.report,version=renderId,filters={...state.filters};
 const identity=biReportIdentity(),sectionVersion=state.biSectionVersion;
 const req={version,kind};state.biExportRequest=req;
 const sameSession=()=>state===captured&&biReportIdentityCurrent(identity);
 const current=()=>sameSession()&&biReportReady()&&renderId===version&&state.report===report&&biSameFilters(state.filters,filters)&&(!section||(biScopedExportReady(section,report)&&sectionVersion===state.biSectionVersion));
 const message=msg=>{if(current()){const n=document.querySelector("#biExportStatus");if(n)n.textContent=msg;}};
 biSetExportBusy(true);
 message("Preparing "+label.toLowerCase()+" CSV for the applied filters…");
 try{
  const res=await fetch(path+"?"+new URLSearchParams(filters),{headers:{Authorization:"Bearer "+requestToken}});
  if(!sameSession())return;
  if(res.status===401){clearSession();if(dialog.open)dialog.close();login();return;}
  if(!current())return;
  if(!res.ok)throw Error("CSV export failed. Try again after refreshing the report.");
  if(!/^text\/csv(?:;|$)/i.test(res.headers.get("content-type")||""))throw Error("The server did not return a "+label.toLowerCase()+" CSV. No file was downloaded.");
  const blob=await res.blob();if(!current())return;
  const url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download=filename;
  try{a.click();message(label+" CSV download requested. The export uses current server data and the applied filters.");}
  finally{setTimeout(()=>URL.revokeObjectURL(url),30000);}
 }catch(ex){message(ex.message||"CSV export failed. No file was downloaded.");}
 finally{
  if(state===captured&&state.biExportRequest===req){
   delete state.biExportRequest;
   if(biReportReady()){
    biSetExportBusy(false);
    if(!current()){const n=document.querySelector("#biExportStatus");if(n)n.textContent=biExportNote;}
   }
  }
 }
}
async function biAction(op,val,other){
 if(await biStatusDetailAction(op,val))return true;
 if(await biMovementDetailAction(op,val))return true;
 if(await biSalesPageAction(op,val))return true;
 if(!["bi-open","bi-tab","bi-range","export","bi-movements-export","bi-orders-export","bi-procurement-export","bi-inventory-export"].includes(op))return false;
 if(!user||!["manager","admin"].includes(user.role))throw Error("Reports are unavailable for your role.");
 if(["export","bi-movements-export","bi-orders-export","bi-procurement-export","bi-inventory-export"].includes(op)){await biExport(op==="export"?"sales":op==="bi-orders-export"?"orders":op==="bi-procurement-export"?"procurement":op==="bi-inventory-export"?"inventory":"movements");return true;}
 if(op==="bi-open"||op==="bi-tab"){
  if(!biTabs.some(([id])=>id===val))throw Error("Unknown report section.");
  if(page==="Reports"&&biSwitchTab(val))return true;
  if(op==="bi-tab"&&page!=="Reports")return false;
  if(page==="Overview")state.biRequestedFilters={...(state.biOverviewFilters||biDefaultFilters())};
  state.biTab=val;page="Reports";await render(true);return true;
 }
 if(page!=="Reports")return false;
 if(!["week","month30","month","all"].includes(val))throw Error("Unknown report period.");
 const category=document.querySelector("#biReportFilters [name=category]")?.value??state.filters?.category??"";
 const storeId=document.querySelector("#biReportFilters [name=store_id]")?.value??state.filters?.store_id;
 state.biRequestedFilters=biStoreFilter(biRange(val,category),storeId);
 await render(true);return true;
}
function biBind(){
 if(!biReportReady())return;
 const form=document.querySelector("#biReportFilters");
 if(form){
  form.onsubmit=async ev=>{
   ev.preventDefault();
   const filters=Object.fromEntries(new FormData(form)),error=form.querySelector("#biFilterError");
   if(!form.reportValidity()||filters.start>filters.end){error.textContent="Start date must be on or before the end date.";return;}
   try{state.biRequestedFilters=biStoreFilter({start:filters.start,end:filters.end,category:filters.category},filters.store_id);}
   catch(err){error.textContent=err.message;return;}
   await render(true);
  };
 }
 biBindInventory();
}
function biBindInventory(){
 if(!biReportReady())return;
 const search=document.querySelector("#biInventorySearch"), status=document.querySelector("#biStockFilter"), results=document.querySelector("#biInventoryRows");
 if(search&&status&&results){
  const update=()=>{
   const q=search.value.trim().toLowerCase(), type=status.value;
   const filtered=biArray(state.report.inventory).filter(x=>{
    const risk=Number(x.available)<=Number(x.threshold);
    return (!q||[x.name,x.unit,x.category].some(v=>String(v||"").toLowerCase().includes(q)))&&(type==="all"||(type==="risk"&&risk)||(type==="out"&&Number(x.available)<=0)||(type==="healthy"&&!risk));
   });
   results.innerHTML=biInventoryTable(filtered);
   document.querySelector("#biInventoryResult").textContent=fmt(filtered.length)+" matching listings";
  };
  search.oninput=update;status.onchange=update;
 }
}
