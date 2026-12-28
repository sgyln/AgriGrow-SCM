// Node VM smoke tests for the classic-script frontend. These are not browser,
// accessibility or end-to-end tests; all API responses are local fixtures.
"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const {webcrypto}=require("node:crypto");
const root=path.resolve(__dirname,"../static");
const html=fs.readFileSync(path.join(root,"index.html"),"utf8");
const scripts=[...html.matchAll(/<script\b[^>]*\bsrc=["']\/static\/([^"']+)["']/g)].map(m=>m[1]);
const required=["common-ui.js","farmer-ui.js","order-ui.js","management-ui.js","procurement-ui.js","bi-ui.js","navigation-ui.js","app.js"];
const date="2026-12-17T01:00:00Z";
const product={id:101,store_id:1,name:"Rice <unsafe>",sku:"SEED-1",category:"Seeds",unit:"bag",price:12500,available:3,on_hand:5,reserved:2,threshold:4,active:1,store_name:"QA Store"};
const supplier={id:301,store_id:1,name:"Supply <unsafe>",contact:"QA contact",lead_days:3,active:1};
const po={id:401,store_id:1,supplier_id:301,listing_id:101,supplier:supplier.name,product:product.name,sku:product.sku,qty:5,cost:1500,received:2,eta:"2026-12-18",status:"Partial",created:date,outstanding:3,rejected_total:1,history_reconciled:true,receipt_history:[{id:601,created:date,accepted:2,rejected:1,lot:"Lot 1",expiry:"2027-01-01",reason:"QA reason"}]};
const draft={...po,id:402,status:"Draft",received:0,outstanding:5,rejected_total:0,receipt_history:[]};
const order={id:201,store_id:1,farmer_id:2,contact:"Synthetic contact",address:"",status:"Ready",fulfillment:"Pickup",payment_method:"Cash",payment_status:"Unpaid",total:25000,created:date,updated:date,completed_at:null,notes:"QA notes",lines:[{id:502,order_id:201,listing_id:101,name:product.name,sku:product.sku,unit:product.unit,qty:2,price:product.price,returned:0}]};
const completed={...order,id:202,status:"Completed",completed_at:date,payment_status:"Paid",lines:[{...order.lines[0],id:501,order_id:202}]};
const store={id:1,name:"QA Store",location:"Bacolod",active:1};
const account={id:3,name:"QA Staff",email:"staff@example.invalid",role:"staff",store_id:1,active:1};
const audit={id:701,entity:"Inventory",ref:101,actor:"QA manager",created:date,action:"Adjusted",reason:"QA reason",store_id:1};
const auditFilterKeys=["q","entity","action","store_id","start","end"];
const movementRows=[{category:"Seeds",unit:"bag",kind:"Receipt",count:2,inbound:7,outbound:0,net:7},{category:"Seeds",unit:"bag",kind:"Issue",count:1,inbound:0,outbound:3,net:-3},{category:"Historic <unsafe>",unit:"pack <unsafe>",kind:"Adjustment",count:2,inbound:2,outbound:2,net:0}];
const report={sales:25000,trend:[{date:"2026-12-17",sales:25000,units:2}],inventory:[product],orders:[{status:"Ready",count:1},{status:"Completed",count:1}],procurement:[{status:"Partial",count:1,ordered:5,received:2}],low_stock:1,refreshed_at:date};
function node(){
 const classes=new Set();
 return {innerHTML:"",textContent:"",dataset:{},style:{},open:false,hidden:false,
  addEventListener(){},removeEventListener(){},setAttribute(){},removeAttribute(){},focus(){},scrollIntoView(){},close(){this.open=false;},
  showModal(){this.open=true;},querySelector(){return node();},querySelectorAll(){return [];},
  classList:{contains:k=>classes.has(k),toggle:(k,v)=>v?classes.add(k):classes.delete(k),add:k=>classes.add(k),remove:k=>classes.delete(k)}};
}
function form(values){const n=node();n._values=values;n.reportValidity=()=>true;return n;}
class FixtureFormData{constructor(f){this.values=Object.entries(f._values||{});}[Symbol.iterator](){return this.values[Symbol.iterator]();}}
function response(value,status=200){return {ok:status>=200&&status<300,status,json:async()=>JSON.parse(JSON.stringify(value))};}
async function harness(role,{hash="#/sign-in",bootstrapOnly=false,session=null,demo=true,failConfig=false}={}){
 const elements=new Map(),storage=new Map(),requests=[],listeners=new Map();
 if(session)storage.set("agri_token",session);
 const location={pathname:"/",hash,search:""};
 function historyUpdate(_state,_title,url){
  const value=String(url??""), index=value.indexOf("#");
  location.hash=index===-1?"":value.slice(index);
 }
 const who={id:role==="farmer"?2:role==="staff"?3:role==="admin"?4:1,name:"QA "+role,email:role+"@example.invalid",role,store_id:["manager","staff"].includes(role)?1:null,store_name:"QA Store",active:1};
 const fixture={timeoutCheckout:false,movements:movementRows,suppliers:[{...supplier}],stores:[store],audits:[audit],notifications:[{id:1,user_id:who.id,message:"ORD-0201 <unsafe> ready",created:date,read:0}]},downloads=[];
 async function fetch(url,opts={}){
  const endpoint=String(url).replace(/^\/api\/v1/,"").split("?")[0],query=Object.fromEntries(new URLSearchParams(String(url).split("?")[1]||""));
  const method=opts.method||"GET";requests.push({endpoint,method,headers:opts.headers,body:opts.body,query});
  if(method==="POST"&&["/auth/sign-in","/auth/demo-sign-in"].includes(endpoint)){
   const result=fixture.invalidCredentials?response({detail:"Invalid credentials"},401):response({token:"fixture-new-session"});
   if(fixture.holdSignIn){fixture.holdSignIn=false;return await new Promise(resolve=>fixture.releaseSignIn=()=>resolve(result));}
   return result;
  }
  if(method==="POST"&&endpoint==="/auth/sign-out"){
   if(fixture.failSignOut)return response({detail:"Service unavailable"},503);
   return response({ok:true});
  }
  if(method==="POST"&&endpoint==="/notifications/read"){
   const finish=()=>{if(fixture.failRead)return response({detail:"Unavailable"},503);if(fixture.noticeWrite)return response(fixture.noticeWrite());if(Object.hasOwn(fixture,"readAck"))return response(fixture.readAck);fixture.notifications=fixture.notifications.map(n=>({...n,read:1}));return response({ok:true});};
   if(fixture.holdRead){fixture.holdRead=false;return await new Promise(resolve=>fixture.releaseRead=()=>resolve(finish()));}
   return finish();
  }
  if(endpoint==="/notifications/summary"&&method==="GET"){
   const summary=Object.hasOwn(fixture,"noticeSummary")?fixture.noticeSummary:{user_id:who.id,total:fixture.notifications.length,unread:fixture.notifications.filter(n=>n.read===0).length};
   const result=fixture.noticeSummaryFailure?response({detail:"Unavailable"},fixture.noticeSummaryFailureStatus??503):response(summary);
   if(fixture.holdNoticeSummary){fixture.holdNoticeSummary=false;return await new Promise(resolve=>fixture.releaseNoticeSummary=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/notifications/page"&&method==="GET"){
   const mode=query.mode||"all",limit=Number(query.limit||25),before=query.before_id?Number(query.before_id):null;
   const all=Array.isArray(fixture.notifications)?[...fixture.notifications].sort((a,b)=>(b?.id??0)-(a?.id??0)):null;
   const unread=all?.filter(n=>n?.read===0).length;
   const filtered=all?.filter(n=>mode==="all"||(mode==="unread"?n?.read===0:n?.read===1));
   const scoped=filtered?.filter(n=>before===null||n?.id<before);
   const items=scoped?.slice(0,limit);
   const payload=all===null?fixture.notifications:{user_id:who.id,total:all.length,unread,count:filtered.length,mode,limit,before_id:before,items,next_before_id:scoped.length>limit?items.at(-1)?.id:null};
   const projected=Object.hasOwn(fixture,"noticePage")?fixture.noticePage:fixture.modifyNoticePage?fixture.modifyNoticePage(payload):payload;
   const result=fixture.noticeFailure||fixture.noticePageFailure?response({detail:"Unavailable"},fixture.noticePageFailureStatus??fixture.noticeFailureStatus??503):response(projected);
   if(fixture.holdNoticePage||fixture.holdNotice){fixture.holdNoticePage=false;fixture.holdNotice=false;return await new Promise(resolve=>fixture.releaseNoticePage=fixture.releaseNotice=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/notifications"&&method==="GET"){
   const result=fixture.noticeFailure?response({detail:"Unavailable"},fixture.noticeFailureStatus??503):response(fixture.notifications);
   if(fixture.holdNotice){fixture.holdNotice=false;return await new Promise(resolve=>fixture.releaseNotice=()=>resolve(result));}
   return result;
  }
  if(method==="POST"&&endpoint==="/orders"){
   if(fixture.timeoutCheckout){fixture.timeoutCheckout=false;throw Error("Synthetic network timeout");}
   if(fixture.checkoutReject)return response({detail:fixture.checkoutReject.detail},fixture.checkoutReject.status);
   const submitted=JSON.parse(opts.body), listings=fixture.browseListings||[product];
   const lines=submitted.lines.map((x,i)=>{
    const listing=listings.find(l=>l.id===x.listing_id)||product;
    return {...order.lines[0],id:503+i,order_id:203,listing_id:x.listing_id,name:listing.name,
      sku:listing.sku,unit:listing.unit,qty:x.quantity,price:x.expected_unit_price,returned:0};
   });
   const confirmed={...order,id:203,farmer_id:who.id,store_id:submitted.store_id,
    status:"Submitted",payment_status:"Unpaid",fulfillment:submitted.fulfillment,payment_method:submitted.payment_method,
    contact:submitted.contact,address:submitted.address,notes:"",total:lines.reduce((n,x)=>n+x.qty*x.price,0),lines};
   // A separate order snapshot represents the persisted response independently
   // from the acknowledgement, even if the latter has been altered or lost.
   fixture.checkoutCreated=confirmed;
   const result=response(fixture.modifyCheckoutResponse?fixture.modifyCheckoutResponse(confirmed):confirmed);
   if(fixture.holdCheckoutPost){fixture.holdCheckoutPost=false;return await new Promise(resolve=>fixture.releaseCheckoutPost=()=>resolve(result));}
   return result;
  }
  // Only tests explicitly providing a store mutation fixture may write.
  // Return the actual API's response shape or a deliberately malformed
  // acknowledgement; this never contacts any remote service.
  if(["POST","PATCH"].includes(method)&&/^\/(?:staff|admin\/users)(?:\/\d+)?$/.test(endpoint)&&fixture.accountWrite){
   const result=await fixture.accountWrite({endpoint,method,payload:JSON.parse(opts.body)});
   return response(result,fixture.accountWriteStatus??200);
  }
  if(["POST","PATCH"].includes(method)&&/^\/admin\/stores(?:\/\d+)?$/.test(endpoint)&&fixture.storeWrite){
   return response(await fixture.storeWrite({endpoint,method,payload:JSON.parse(opts.body)}),fixture.storeWriteStatus??200);
  }
  if(["POST","PATCH"].includes(method)&&/^\/listings(?:\/\d+)?$/.test(endpoint)&&fixture.listingWrite){
   const result=await fixture.listingWrite({endpoint,method,payload:JSON.parse(opts.body),headers:opts.headers});
   const ack=method==="POST"&&!fixture.rawListingAck&&result&&typeof result==="object"&&Object.hasOwn(result,"id")?{request_key:opts.headers["Idempotency-Key"],...result}:result;
   return response(ack,fixture.listingWriteStatus??200);
  }
  if(["POST","PATCH"].includes(method)&&/^\/suppliers(?:\/\d+)?$/.test(endpoint)&&fixture.supplierWrite){
   const result=await fixture.supplierWrite({endpoint,method,payload:JSON.parse(opts.body),headers:opts.headers});
   // Legacy shorthand fixtures represent the valid keyed creation receipt;
   // explicitly raw fixtures exercise missing/wrong correlation.
   const ack=method==="POST"&&!fixture.rawSupplierAck&&result&&Object.keys(result).length===1&&Object.hasOwn(result,"id")?{...result,request_key:opts.headers["Idempotency-Key"]}:result;
   return response(ack,fixture.supplierWriteStatus??200);
  }
  if(method==="POST"&&endpoint==="/purchase-orders"&&fixture.draftWrite){
   const result=await fixture.draftWrite({endpoint,method,payload:JSON.parse(opts.body)});
   return response(result,fixture.draftWriteStatus??200);
  }
  if(method==="POST"&&/^\/orders\/\d+\/(?:confirm|prepare|handover|payment|cancel|return)$/.test(endpoint)&&fixture.orderMutation){
   const result=await fixture.orderMutation({endpoint,method,payload:JSON.parse(opts.body),headers:opts.headers});
   return response(result,fixture.orderMutationStatus??200);
  }
  if(method==="POST"&&/^\/purchase-orders\/\d+\/(?:approve|receipts)$/.test(endpoint)&&fixture.poMutation){
   const result=await fixture.poMutation({endpoint,method,payload:opts.body===undefined?undefined:JSON.parse(opts.body),headers:opts.headers});
   return response(result,fixture.poMutationStatus??200);
  }
  if(method==="POST"&&/^\/inventory\/\d+\/adjust$/.test(endpoint)&&fixture.adjustmentMutation){
   const result=await fixture.adjustmentMutation({endpoint,method,payload:JSON.parse(opts.body),headers:opts.headers});
   return response(result,fixture.adjustmentMutationStatus??200);
  }
  if(method!=="GET")throw Error("Unexpected fixture mutation "+method+" "+endpoint);
  if(endpoint==="/listings"){
   if(fixture.listingsFailure)return response({detail:"Product catalog unavailable"},503);
   const result=response(Object.hasOwn(fixture,"browseListings")?fixture.browseListings:[product]);
   if(fixture.holdListings){fixture.holdListings=false;return await new Promise(resolve=>fixture.releaseListings=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/config"&&failConfig)return response({detail:"Configuration unavailable"},503);
  if(endpoint==="/me"){
   const result=fixture.failMe?response({detail:"Identity unavailable"},503):
    response(Object.hasOwn(fixture,"meResponse")?fixture.meResponse:who,fixture.meStatus??200);
   if(fixture.holdMe){fixture.holdMe=false;return await new Promise(resolve=>fixture.releaseMe=()=>resolve(result));}
   return result;
  }
  if(["/reports/export","/reports/export/movements","/reports/export/orders","/reports/export/procurement","/reports/export/inventory"].includes(endpoint)){
   const status=fixture.csvStatus??200;
   const result={ok:status>=200&&status<300,status,headers:{get:()=>fixture.invalidCsv?"application/json":"text/csv; charset=utf-8"},blob:async()=>{
    if(fixture.holdExportBlob){fixture.holdExportBlob=false;return await new Promise(resolve=>fixture.releaseExportBlob=()=>resolve({fixture:true}));}
    return {fixture:true};
   }};
   if(fixture.holdExport){fixture.holdExport=false;return await new Promise(resolve=>fixture.releaseExport=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/reports/order-detail"){
   const rows=(fixture.orderDetailRows||[]).filter(x=>x.status===query.status&&x.date>=query.start&&x.date<=query.end).sort((a,b)=>b.id-a.id);
   const before=query.before_id?Number(query.before_id):null,limit=Number(query.limit),matching=rows.filter(x=>before===null||x.id<before),items=matching.slice(0,limit);
   const payload={start:query.start,end:query.end,category:query.category,status:query.status,store_id:who.store_id,count:rows.length,limit,before_id:before,items,next_before_id:matching.length>limit?items.at(-1).id:null};
   const result=response(fixture.modifyOrderDetail?fixture.modifyOrderDetail(payload):payload,fixture.orderDetailStatus??200);
   if(fixture.holdOrderDetail){fixture.holdOrderDetail=false;return await new Promise(resolve=>fixture.releaseOrderDetail=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/reports/procurement-detail"){
   const rows=(fixture.purchaseDetailRows||[]).filter(x=>x.status===query.status&&x.date>=query.start&&x.date<=query.end&&(!query.category||x.category===query.category)).sort((a,b)=>b.id-a.id);
   const before=query.before_id?Number(query.before_id):null,limit=Number(query.limit),matching=rows.filter(x=>before===null||x.id<before),items=matching.slice(0,limit);
   const payload={start:query.start,end:query.end,category:query.category,status:query.status,store_id:who.store_id,count:rows.length,
    ordered:rows.reduce((n,x)=>n+x.ordered,0),received:rows.reduce((n,x)=>n+x.received,0),limit,before_id:before,items,next_before_id:matching.length>limit?items.at(-1).id:null};
   const result=response(fixture.modifyPurchaseDetail?fixture.modifyPurchaseDetail(payload):payload,fixture.purchaseDetailStatus??200);
   if(fixture.holdPurchaseDetail){fixture.holdPurchaseDetail=false;return await new Promise(resolve=>fixture.releasePurchaseDetail=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/reports/movement-detail"){
   const rows=(fixture.movementDetailRows||[]).filter(x=>x.store_id===who.store_id&&x.category===query.group_category&&x.unit===query.unit&&x.kind===query.kind&&x.date>=query.start&&x.date<=query.end&&(!query.category||x.category===query.category)).sort((a,b)=>b.id-a.id);
   const before=query.before_id?Number(query.before_id):null,limit=Number(query.limit),matching=rows.filter(x=>before===null||x.id<before),items=matching.slice(0,limit);
   const inbound=rows.reduce((n,x)=>n+Math.max(x.delta,0),0),outbound=rows.reduce((n,x)=>n+Math.max(-x.delta,0),0);
   const payload={start:query.start,end:query.end,category:query.category,group_category:query.group_category,unit:query.unit,kind:query.kind,store_id:who.store_id,count:rows.length,inbound,outbound,net:inbound-outbound,limit,before_id:before,items,next_before_id:matching.length>limit?items.at(-1).id:null};
   const result=response(fixture.modifyMovementDetail?fixture.modifyMovementDetail(payload):payload,fixture.movementDetailStatus??200);
   if(fixture.holdMovementDetail){fixture.holdMovementDetail=false;return await new Promise(resolve=>fixture.releaseMovementDetail=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/reports/sales-detail-page"){
   const rows=(fixture.salesDetailRows||[]).filter(x=>x.store_id===who.store_id&&x.date===query.date&&(!query.category||x.category===query.category)).sort((a,b)=>b.line_id-a.line_id);
   const before=query.before_id?Number(query.before_id):null,limit=Number(query.limit),matching=rows.filter(x=>before===null||x.line_id<before),items=matching.slice(0,limit);
   const payload={date:query.date,category:query.category,store_id:who.store_id,count:rows.length,sales:rows.reduce((n,x)=>n+(x.qty-x.returned)*x.price,0),units:rows.reduce((n,x)=>n+x.qty-x.returned,0),limit,before_id:before,items,next_before_id:matching.length>limit?items.at(-1).line_id:null};
   const result=response(fixture.salesDetail??(fixture.modifySalesDetail?fixture.modifySalesDetail(payload):payload),fixture.salesDetailStatus??200);
   if(fixture.holdSalesDetail){fixture.holdSalesDetail=false;return await new Promise(resolve=>fixture.releaseSalesDetail=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/reports"){
   if(fixture.reportFailure)return response({detail:"Report unavailable"},503);
   // Default synthetic transactions are in Seeds on 2026-12-17; honor
   // requested filters unless a case supplies explicit response overrides.
   const categoryMatches=!query.category||query.category==="Seeds";
   const periodMatches=categoryMatches&&(!query.start||query.start<="2026-12-17")&&(!query.end||query.end>="2026-12-17");
   const scoped={...report,...(!categoryMatches?{inventory:[],low_stock:0}:{}),...(!periodMatches?{sales:0,trend:[],orders:[],procurement:[]}: {})};
   const result=response({...scoped,...fixture.dashboardReport,movements:fixture.movementMissing?undefined:fixture.movements,...query,store_id:fixture.wrongStoreEcho?999:query.store_id?Number(query.store_id):null,...(fixture.wrongReportEcho?{category:"wrong"}:{})});
   if(fixture.holdReport){fixture.holdReport=false;return await new Promise(resolve=>fixture.releaseReport=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/audit/history"||endpoint.startsWith("/audit/history/")){
   if(!["manager","admin"].includes(role))return response({detail:"Access denied"},403);
   const scoped=fixture.audits.filter(x=>role==="admin"||x.store_id===who.store_id);
   if(endpoint!=="/audit/history"){
    const id=Number(endpoint.split("/").at(-1)),row=scoped.find(x=>x.id===id);
    return row?response(row):response({detail:"Record not found"},404);
   }
   if(fixture.failAudit)return response({detail:"Audit unavailable"},503);
   const filters=Object.fromEntries(auditFilterKeys.map(k=>[k,query[k]||""])),size=Number(query.limit||50);
   const values=key=>[...new Set(scoped.map(x=>x[key]).filter(x=>x!==null&&x!==undefined))].sort();
   const options={entities:values("entity"),actions:values("action"),stores:role==="admin"?values("store_id"):[]};
   const sorted=scoped.filter(x=>
    (!filters.q||["actor","entity","action","reason","ref"].some(k=>String(x[k]??"").toLowerCase().includes(filters.q.toLowerCase())))&&
    (!filters.entity||x.entity===filters.entity)&&(!filters.action||x.action===filters.action)&&
    (!filters.store_id||String(x.store_id)===filters.store_id)&&(!filters.start||x.created.slice(0,10)>=filters.start)&&
    (!filters.end||x.created.slice(0,10)<=filters.end)&&(!query.before_id||x.id<Number(query.before_id))).sort((a,b)=>b.id-a.id);
   const items=sorted.slice(0,size);
   const page={items:fixture.invalidAudit?undefined:items,next_before_id:sorted.length>size?items.at(-1).id:null,
    filters:fixture.wrongAuditEcho?{...filters,q:"wrong"}:filters,options};
   const result=response(fixture.modifyAuditResponse?fixture.modifyAuditResponse(page):page);
   if(fixture.holdAudit){fixture.holdAudit=false;return await new Promise(resolve=>fixture.releaseAudit=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/inventory"){
   const result=fixture.inventoryFailure?response({detail:"Inventory unavailable"},fixture.inventoryFailureStatus??503):
    response(Object.hasOwn(fixture,"dashboardInventory")?fixture.dashboardInventory:[product]);
   if(fixture.holdInventory){fixture.holdInventory=false;return await new Promise(resolve=>fixture.releaseInventory=()=>resolve(result));}
   return result;
  }
  const lotPath=endpoint.match(/^\/inventory\/(\d+)\/receipt-lots$/);
  if(lotPath){
   const id=Number(lotPath[1]),expiry=query.expiry_through||"",before=query.before_id?Number(query.before_id):null;
   const items=(fixture.lotRows||[]).filter(x=>x.listing_id===id&&(!expiry||x.expiry&&x.expiry<=expiry)&&(before===null||x.id<before)).sort((a,b)=>b.id-a.id);
   const limit=Number(query.limit||25),selected=items.slice(0,limit);
   const payload={store_id:who.store_id,listing_id:id,expiry_through:expiry,before_id:before,limit,items:selected,next_before_id:items.length>limit?selected.at(-1).id:null};
   const result=fixture.lotFailure?response({detail:"Sensitive synthetic error"},503):response(fixture.modifyLotResponse?fixture.modifyLotResponse(payload):payload);
   if(fixture.holdLot){fixture.holdLot=false;return await new Promise(resolve=>fixture.releaseLot=()=>resolve(result));}return result;
  }
  const ledgerPath=endpoint.match(/^\/inventory\/(\d+)\/movements$/);
  if(ledgerPath){
   const listingId=Number(ledgerPath[1]),data=fixture.ledgerByListing&&Object.hasOwn(fixture.ledgerByListing,listingId)?
    fixture.ledgerByListing[listingId]:Object.hasOwn(fixture,"ledgerMovements")?fixture.ledgerMovements:
    [{id:11,listing_id:101,created:date,kind:"Adjustment",delta:1,source:"Manual",actor:"QA manager",reason:"QA reason"}];
   const result=fixture.ledgerFailure?response({detail:"Ledger unavailable"},fixture.ledgerFailureStatus??503):response(data);
   if(fixture.holdLedger){fixture.holdLedger=false;return await new Promise(resolve=>fixture.releaseLedger=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/suppliers/creation-receipt"){
   const result=response(fixture.supplierLookup??{detail:"Creation receipt not found"},fixture.supplierLookupStatus??404);
   if(fixture.holdSupplierLookup){fixture.holdSupplierLookup=false;return await new Promise(resolve=>fixture.releaseSupplierLookup=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/suppliers"){
   const result=fixture.supplierFailure?response({detail:fixture.draftSupplierError?"Sensitive synthetic supplier upstream failure":"Supplier directory unavailable"},fixture.supplierFailureStatus??503):response(fixture.suppliers);
   if(fixture.holdSuppliers){fixture.holdSuppliers=false;return await new Promise(resolve=>fixture.releaseSuppliers=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/purchase-orders"&&fixture.purchaseOrdersFailure)return response({detail:"Purchase orders unavailable"},503);
  if(endpoint==="/purchase-orders"&&Object.hasOwn(fixture,"dashboardPurchaseOrders"))return response(fixture.dashboardPurchaseOrders);
  const poDetailPath=endpoint.match(/^\/purchase-orders\/(\d+)$/);
  if(poDetailPath){
   const id=Number(poDetailPath[1]),original=[po,draft].find(p=>p.id===id),scoped=original&&role==="staff"?Object.fromEntries(Object.entries(original).filter(([k])=>k!=="cost")):original;
   const data=fixture.poDetails&&Object.hasOwn(fixture.poDetails,id)?fixture.poDetails[id]:scoped;
   const result=fixture.poDetailStatus?response({detail:"Sensitive synthetic upstream detail <unsafe>"},fixture.poDetailStatus):
    data===undefined?response({detail:"Record not found"},404):response(data);
   if(fixture.holdPoDetail){fixture.holdPoDetail=false;return await new Promise(resolve=>fixture.releasePoDetail=()=>resolve(result));}
   return result;
  }
  if(["/orders/history","/orders/queue"].includes(endpoint)&&method==="GET"){
   const queue=endpoint==="/orders/queue";
   if(queue?!["manager","staff"].includes(role):role!=="farmer")return response({detail:"Access denied"},403);
   const statuses=["All","Submitted","Confirmed","Ready","Completed","Cancelled"];
   const filters={status:query.status||"All",search:(query.search||"").trim(),start:query.start||"",end:query.end||"",fulfillment:query.fulfillment||"",payment:query.payment||""};
   const source=Object.hasOwn(fixture,"dashboardOrders")?fixture.dashboardOrders:[order,completed,...(fixture.checkoutCreated?[fixture.checkoutCreated]:[])];
   const requested=Number(query.page||1),size=10;
   const counts=Object.fromEntries(statuses.map(status=>[status,Array.isArray(source)?source.filter(o=>status==="All"||o?.status===status).length:0]));
   const day=t=>{const ms=new Date(t).getTime();return Number.isFinite(ms)?new Date(ms+8*3600000).toISOString().slice(0,10):"";};
   const filtered=Array.isArray(source)?source.filter(o=>{
    if(!o)return true; // Malformed fixture is intentionally passed to client validation.
    const fields=[String(o.id),String(o.store_id),"ORD-"+String(o.id).padStart(4,"0"),...(queue?[String(o.farmer_id),o.contact]:[]),...(o.lines||[]).flatMap(l=>[l?.name,l?.sku])];
    return (filters.status==="All"||o.status===filters.status)&&
      (!filters.search||fields.some(v=>String(v??"").toLowerCase().includes(filters.search.toLowerCase())))&&
      (!filters.fulfillment||o.fulfillment===filters.fulfillment)&&(!filters.payment||o.payment_status===filters.payment)&&
      (!filters.start||day(o.created)>=filters.start)&&(!filters.end||day(o.created)<=filters.end);
   }).sort((a,b)=>(queue?statuses.indexOf(a?.status)-statuses.indexOf(b?.status):0)||((b?.id||0)-(a?.id||0))):[];
   const count=filtered.length,page=Math.max(1,Math.min(requested,Math.ceil(count/size))),items=filtered.slice((page-1)*size,page*size);
   const today=fixture.deliveryDay||day(new Date());
   const deliveries=Array.isArray(source)?source.filter(o=>o?.fulfillment==="Delivery"):[];
   const delivery={day:today,ready:deliveries.filter(o=>o.status==="Ready").length,completed_today:deliveries.filter(o=>o.status==="Completed"&&day(o.completed_at)===today).length};
   const payload=Array.isArray(source)?{...(queue?{store_id:who.store_id,delivery}:{farmer_id:who.id}),total:source.length,counts,count,page,page_size:size,filters,items}:source;
   const key=queue?"queuePage":"historyPage",modify=queue?fixture.modifyQueuePage:fixture.modifyHistoryPage;
   const projected=Object.hasOwn(fixture,key)?fixture[key]:modify?modify(payload):payload;
   const result=(queue?fixture.orderQueueFailure:fixture.historyFailure||fixture.orderQueueFailure)?response({detail:queue?"Queue unavailable":"History unavailable"},(queue?fixture.orderQueueFailureStatus:fixture.historyFailureStatus??fixture.orderQueueFailureStatus)??503):response(projected);
   const holdKey=queue?"holdQueuePage":"holdHistoryPage",releaseKey=queue?"releaseQueuePage":"releaseHistoryPage";
   if(fixture[holdKey]){fixture[holdKey]=false;return await new Promise(resolve=>fixture[releaseKey]=()=>resolve(result));}
   return result;
  }
  const selectedOrderPath=endpoint.match(/^\/orders\/(\d+)$/);
  if(selectedOrderPath){
   const id=Number(selectedOrderPath[1]);
   const rows=Object.hasOwn(fixture,"dashboardOrders")?fixture.dashboardOrders:[order,completed,...(fixture.checkoutCreated?[fixture.checkoutCreated]:[])];
   const selected=Array.isArray(rows)?rows.find(o=>o?.id===id):rows;
   const checkoutRead=role==="farmer"&&fixture.checkoutCreated?.id===id;
   const payload=Object.hasOwn(fixture,"selectedOrder")?fixture.selectedOrder:fixture.modifySelectedOrder?fixture.modifySelectedOrder(selected,id):
    checkoutRead&&fixture.modifyCheckoutRead?fixture.modifyCheckoutRead(selected):selected;
   const result=fixture.selectedOrderFailure?response({detail:"Synthetic private upstream detail <unsafe>"},fixture.selectedOrderFailureStatus??503):
    payload===undefined?response({detail:"Record not found"},404):response(payload);
   if(checkoutRead&&fixture.holdCheckoutRead){fixture.holdCheckoutRead=false;return await new Promise(resolve=>fixture.releaseCheckoutRead=()=>resolve(result));}
   if(fixture.holdSelectedOrder){fixture.holdSelectedOrder=false;return await new Promise(resolve=>fixture.releaseSelectedOrder=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/orders"&&fixture.orderQueueFailure)return response({detail:"Queue unavailable"},fixture.orderQueueFailureStatus??503);
  if(endpoint==="/orders"&&Object.hasOwn(fixture,"dashboardOrders"))return response(fixture.dashboardOrders);
  if(endpoint==="/admin/users"||endpoint==="/staff"){
   if(fixture.accountListFailure)return response({detail:"Accounts unavailable"},fixture.accountListFailureStatus??503);
   const key=endpoint==="/admin/users"?"adminAccounts":"staffAccounts";
   const result=response(Object.hasOwn(fixture,key)?fixture[key]:[account]);
   if(fixture.holdAccounts){fixture.holdAccounts=false;return await new Promise(resolve=>fixture.releaseAccounts=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/admin/stores"){
   const result=fixture.storeListFailure?response({detail:"Store directory unavailable"},fixture.storeListFailureStatus??503):response(fixture.stores);
   if(fixture.holdStores){fixture.holdStores=false;return await new Promise(resolve=>fixture.releaseStores=()=>resolve(result));}
   return result;
  }
  if(endpoint==="/health"&&fixture.healthFailure)return response({detail:"Health unavailable"},503);
  if(endpoint==="/health"&&Object.hasOwn(fixture,"dashboardHealth"))return response(fixture.dashboardHealth);
  const poRows=()=>[po,draft].map(p=>role==="staff"?Object.fromEntries(Object.entries(p).filter(([k])=>k!=="cost")):p);
  const endpoints={"/config":{demo,database:demo?"Local SQLite":"Supabase PostgreSQL"},"/me":who,"/listings":[product],
   "/inventory":[product],
   "/suppliers":fixture.suppliers,"/purchase-orders":poRows(),"/purchase-orders/401":poRows()[0],"/purchase-orders/402":poRows()[1],
   "/orders":[order,completed],"/notifications":fixture.notifications,"/health":{status:"ok",database:"sqlite"},
   "/audit":[audit],"/admin/stores":fixture.stores,"/admin/users":[account],"/staff":[account],"/reports":report};
  if(!Object.hasOwn(endpoints,endpoint))throw Error("Unexpected fixture endpoint "+endpoint);
  return response(endpoints[endpoint]);
 }
 const context=vm.createContext({console,fetch,crypto:webcrypto,URLSearchParams,Intl,Date,FormData:FixtureFormData,
  URL:{createObjectURL:()=>"blob:fixture",revokeObjectURL(){}},
  document:{createElement(){return {click(){downloads.push(this.download)}};},querySelector(s){if(!elements.has(s))elements.set(s,node());return elements.get(s);},querySelectorAll(){return [];},addEventListener(){},getElementById(s){return this.querySelector("#"+s);}},
  sessionStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,String(v)),removeItem:k=>storage.delete(k)},
  matchMedia:()=>({matches:false,addEventListener(){}}),location,history:{replaceState:historyUpdate,pushState:historyUpdate},
  addEventListener(type,fn){if(!listeners.has(type))listeners.set(type,[]);listeners.get(type).push(fn);},
  removeEventListener(type,fn){listeners.set(type,(listeners.get(type)||[]).filter(x=>x!==fn));},setTimeout(){return 1;},clearTimeout(){},confirm:()=>true});
 context.window=context;context.globalThis=context;
 const run=js=>vm.runInContext(js,context);
 for(const script of scripts)vm.runInContext(fs.readFileSync(path.join(root,script),"utf8"),context,{filename:script});
 await new Promise(setImmediate); // wait for bootstrap's mocked config/session response
 const navigate=async (hash,event="popstate")=>{
  location.hash=hash;
  for(const fn of listeners.get(event)||[])await fn({type:event});
  await new Promise(setImmediate);
  return run("app.innerHTML");
 };
 if(bootstrapOnly)return {context,run,navigate,requests,storage,fixture,downloads};
 context.fixtureUser=who;
 run('user=fixtureUser;token="test-only";page=user.role==="farmer"?"Browse":"Overview";cart=[];state={};');
 // Capture the actual route function and navigation action handlers without
 // assuming fake DOM nodes implement browser parsing or input binding.
 run('render=async()=>{++renderId;globalThis.lastMarkup=await screen();return lastMarkup};');
 const render=async page=>{context.fixturePage=page;const markup=await run('page=fixturePage;render()');return validate(markup,page);};
 const action=async value=>{context.fixtureAction=value;await run('action(fixtureAction)');return validate(context.lastMarkup,run("page"));};
 return {context,run,render,action,navigate,requests,storage,fixture,downloads};
}
function validate(markup,page){
 assert.equal(typeof markup,"string",page+" returned no HTML");
 assert.match(markup,/<h1(?:\s|>)/,page+" has no heading");
 assert.doesNotMatch(markup,/<unsafe>/,page+" did not escape a fixture value");
 assert.doesNotMatch(markup,/\b(?:NaN|undefined)\b/,page+" has invalid display data");
 return markup;
}
test("public landing presents all planned workflows honestly and makes no private requests",async()=>{
 const h=await harness("farmer",{hash:"",bootstrapOnly:true});
 const landing=h.run("app.innerHTML");
 assert.match(landing,/<h1[^>]*>Supply Chain Management System<\/h1>/);
 assert.match(landing,/Ten modules, one connected supply chain/);
 assert.equal((landing.match(/class="landing-module(?:\s|")/g)||[]).length,10);
 assert.equal((landing.match(/class="landing-step(?:\s|")/g)||[]).length,5);
 assert.equal((landing.match(/class="landing-benefit(?:\s|")/g)||[]).length,6);
 for(const heading of ["Modules","How it works","Benefits","Demand Forecasting","Planned"]){assert.ok(landing.includes(heading),heading+" not present");}
 assert.match(landing,/href="#\/sign-in"/);
 const images=[...landing.matchAll(/<img\b[^>]*src="([^"]+)"/g)].map(m=>m[1]);
 assert.ok(images.length>=12,"Original hero, brand and module icons must be present");
 for(const src of new Set(images)){
  assert.match(src,/^\/static\/[a-zA-Z0-9_./-]+$/);
  assert.ok(fs.statSync(path.join(root,src.replace(/^\/static\//,""))).size>0,"Missing or empty landing asset: "+src);
 }
 assert.doesNotMatch(landing,/id="loginform"|data-act="demo:|type="password"|QA farmer|Rice &lt;unsafe&gt;|Synthetic contact/);
 assert.deepEqual(h.requests.map(r=>[r.method,r.endpoint]),[["GET","/config"]]);
 assert.equal(h.storage.has("agri_token"),false);
 assert.equal(h.run("user"),null);
 const signIn=await h.navigate("#/sign-in");
 assert.match(signIn,/Sign in/);
 assert.match(signIn,/id="loginform"/);
 assert.match(signIn,/href="#\/landing"/);
 assert.equal(h.run("user"),null);
 assert.deepEqual(h.requests.map(r=>r.endpoint),["/config"]);
 const recovery=await h.navigate("#/password-reset");
 assert.match(recovery,/Self-service password reset is not connected/);
 assert.doesNotMatch(recovery,/id="loginform"/);
 const home=await h.navigate("#/landing");
 assert.match(home,/Supply Chain Management System/);
 assert.doesNotMatch(home,/id="loginform"|data-act="demo:/);
 assert.deepEqual(h.requests.map(r=>r.endpoint),["/config"]);
 // Public marketing content is not dependent on live database configuration.
 const unavailable=await harness("farmer",{hash:"",bootstrapOnly:true,failConfig:true});
 assert.match(unavailable.run("app.innerHTML"),/Supply Chain Management System/);
 const unavailableSignIn=await unavailable.navigate("#/sign-in");
 assert.match(unavailableSignIn,/configuration could not be loaded/);
 assert.doesNotMatch(unavailableSignIn,/data-act="demo:/);
});

test("public routes neither bypass sign-in nor replace an authenticated role workspace",async()=>{
 const denied=await harness("farmer",{hash:"#/inventory",bootstrapOnly:true,demo:false});
 assert.match(denied.run("app.innerHTML"),/id="loginform"/);
 assert.doesNotMatch(denied.run("app.innerHTML"),/data-act="demo:/);
 assert.deepEqual(denied.requests.map(r=>r.endpoint),["/config"]);
 const existing=await harness("farmer",{hash:"#/product-detail/101",bootstrapOnly:true,session:"fixture-existing"});
 assert.equal(existing.run("user.role"),"farmer");
 assert.equal(existing.run("page"),"Product detail");
 assert.equal(existing.run("state.farmer.productId"),101);
 assert.ok(existing.requests.some(r=>r.endpoint==="/listings"));
 assert.ok(existing.requests.some(r=>r.endpoint==="/me"&&r.headers.Authorization==="Bearer fixture-existing"));
 const active=await harness("manager",{hash:"",bootstrapOnly:true,session:"fixture-existing"});
 assert.equal(active.run("user.role"),"manager");
 assert.equal(active.run("page"),"Overview");
 assert.doesNotMatch(active.run("app.innerHTML"),/landing-module|id="loginform"/);
 const returned=await active.navigate("#/landing");
 assert.doesNotMatch(returned,/landing-module|id="loginform"/);
 assert.equal(active.run("user.role"),"manager");
});
test("index registers the shared shell and all frontend modules",()=>{
 for(const name of required)assert.ok(scripts.includes(name),"Missing script: "+name);
 assert.equal(new Set(scripts).size,scripts.length,"Duplicate script asset");
 for(const name of required.filter(n=>!["app.js","navigation-ui.js"].includes(n))){
  assert.ok(fs.existsSync(path.join(root,name.replace(".js",".css"))));
  assert.ok(html.includes(name.replace(".js",".css")),"Missing style: "+name);
 }
});
for(const role of ["farmer","manager","staff","admin"]){
 test(role+" renders each role navigation destination and rejects an unauthorized nav",async()=>{
  const h=await harness(role);
  const expected={farmer:["Browse","Cart","Orders","Account","Notifications"],manager:["Overview","Inventory","Catalog","Orders","Suppliers","Purchase orders","Reports","Audit","Staff","Notifications","Account"],staff:["Overview","Inventory","Orders","Purchase orders","Notifications","Account"],admin:["Overview","Stores","Users","Reports","Audit","Notifications","Account"]}[role];
  const pages=h.run("navs().flatMap(x=>x[1])");
  for(const p of expected)assert.ok(pages.includes(p),role+" missing "+p);
  for(const p of pages)await h.render(p);
  await assert.rejects(h.action(role==="admin"?"nav:Cart":"nav:Stores"),/unavailable|access|required|denied/i);
 });
}
test("farmer product → cart → checkout retries the same request after an uncertain result",async()=>{
 const h=await harness("farmer");
 assert.match(await h.render("Browse"),/Rice &lt;unsafe&gt;/);
 await h.action("productdetail:101");assert.equal(h.run("page"),"Product detail");
 await h.action("add:101");assert.equal(h.run("cart.length"),1);
 await h.action("increment:101");assert.equal(h.run("cart[0].qty"),2);
 await h.action("checkout");assert.equal(h.run("page"),"Checkout");
 const payload={fulfillment:"Pickup",payment_method:"Cash",contact:"Private fixture contact",address:"Private fixture address"};
 h.fixture.timeoutCheckout=true;
 await bindCheckout(h,payload).send();
 assert.equal(h.run("page"),"Checkout");
 assert.equal(h.run("cart.length"),1);
 const pending=h.storage.get("agri_pending_checkout:2");assert.ok(pending);
 assert.doesNotMatch(pending,/Private fixture|contact|address/);
 await bindCheckout(h,payload).send();
 assert.equal(h.run("page"),"Order confirmation");
 assert.equal(h.run("cart.length"),0);
 assert.equal(h.storage.has("agri_pending_checkout:2"),false);
 assert.match(h.context.lastMarkup,/ORD-0203/);
 const posted=h.requests.filter(r=>r.endpoint==="/orders"&&r.method==="POST");
 assert.equal(posted.length,2);
 assert.ok(posted[0].headers["Idempotency-Key"]);
 assert.equal(posted[0].headers["Idempotency-Key"],posted[1].headers["Idempotency-Key"]);
 assert.equal(posted[0].body,posted[1].body);
});
const stockList=[
 product,
 {...product,id:102,sku:"TOOL-2",name:"Healthy tool",category:"Tools",unit:"pc",on_hand:12,reserved:2,available:10},
 {...product,id:103,sku:"ZERO-3",name:"Reserved everything",on_hand:5,reserved:5,available:0},
 {...product,id:104,sku:"OLD-4",name:"Inactive listing",active:0,on_hand:0,reserved:0,available:0}
];
const stockActionIds=html=>[...html.matchAll(/data-act="mg-stock:(\d+)"/g)].map(m=>Number(m[1])).sort((a,b)=>a-b);
test("inventory summary distinguishes positive low stock, fully reserved stock and inactive listings",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role);h.fixture.dashboardInventory=stockList;
  const html=await h.render("Inventory");
  assert.match(html,/Current stock/i);
  for(const label of ["On hand","Reserved","Available","Threshold","Unit"])assert.ok(html.includes("<th scope=\"col\">"+label+"</th>"),label+" column missing");
  assert.deepEqual(stockActionIds(html),[101,102,103,104]);
  assert.match(html,/Rice &lt;unsafe&gt;/);
  for(const [label,count] of [["Total listings",4],["Low stock",1],["Out of stock",1],["Inactive listings",1]]){
   assert.match(html,new RegExp(label+"<\\/[^>]+>\\s*<strong[^>]*>"+count+"<\\/strong>","i"));
  }
  assert.match(html,/3 active listings/i);
  if(role==="manager")assert.match(html,/data-act="adjust:101"/);else assert.doesNotMatch(html,/data-act="adjust:/);
  assert.match(html,/data-act="mg-stock-filter:Low stock"/);
  await h.action("mg-stock-filter:Low stock");
  assert.equal(h.run('mgFilter("inventory").status'),"Low stock");
  const lows=await h.render("Inventory");
  assert.deepEqual(stockActionIds(lows),[101]);
  assert.match(lows,/<option value="Low stock" selected>/);
  await h.action("mg-stock-filter:Out of stock");
  assert.deepEqual(stockActionIds(await h.render("Inventory")),[103]);
  await h.action("mg-stock-filter:Inactive");
  assert.deepEqual(stockActionIds(await h.render("Inventory")),[104]);
  await h.action("mg-stock-filter:all");
  assert.equal(h.run('mgFilter("inventory").status')||"","");
  assert.deepEqual(stockActionIds(await h.render("Inventory")),[101,102,103,104]);
  const alerts=await h.render("Stock alerts");
  assert.deepEqual(stockActionIds(alerts),[101,103],"only active listings at or below threshold qualify");
  assert.match(alerts,/Total alerts<\/[^>]+>\s*<strong[^>]*>2<\/strong>/i);
  assert.doesNotMatch(alerts,/data-act="mg-stock-filter:Inactive"/);
  assert.match(alerts,/Expiry alerts and acknowledgement/);
  await h.action("mg-stock-filter:Out of stock");
  assert.deepEqual(stockActionIds(await h.render("Stock alerts")),[103]);
  h.run('mgFilter("alerts").q="not-a-real-sku"');
  const filteredAlerts=await h.render("Stock alerts");
  assert.match(filteredAlerts,/No matching alerts\./i);
  assert.doesNotMatch(filteredAlerts,/data-act="mg-stock:/);
  await h.action("mg-clear:alerts");
  assert.deepEqual(stockActionIds(await h.render("Stock alerts")),[101,103]);
  assert.ok(h.requests.every(r=>r.method==="GET"),"stock filters must never post stock mutations");
  assert.ok(h.requests.filter(r=>r.endpoint==="/inventory").every(r=>!Object.hasOwn(r.query,"store_id")),"inventory requests must use the authenticated store scope");
 }
});

test("inventory, stock alerts and catalog reject malformed and neighboring-store snapshots",async()=>{
 const h=await harness("manager");
 const invalid=[
  {bad:true},[null],[product,{...product,store_id:2,id:999,name:"Foreign store private stock"}],
  [product,{...product,name:"Duplicate record"}],[{...product,id:0}],
  [{...product,on_hand:-1}],[{...product,reserved:6}],[{...product,available:4}],
  [{...product,available:"3"}],[{...product,threshold:1.5}],[{...product,price:-1}],
  [{...product,price:Number.MAX_SAFE_INTEGER+1}],[{...product,active:2}],
  [{...product,sku:""}],[{...product,unit:null}],
  [{...product,name:42}],[{...product,category:"   "}]
 ];
 for(const page of ["Inventory","Stock alerts","Catalog"]){
  h.fixture.dashboardInventory=[product];
  assert.match(await h.render(page),/Rice &lt;unsafe&gt;/);
  for(const payload of invalid){
   h.fixture.dashboardInventory=payload;
   // The production render catches a thrown validation error and shows the workspace error.
   // This VM harness invokes the screen directly, so check both supported error paths.
   const outcome=await h.render(page).then(html=>({html}),error=>({error}));
   if(outcome.error){assert.match(outcome.error.message,/Inventory data unavailable/i);assert.doesNotMatch(outcome.error.message,/Foreign store private stock|Duplicate record/);}
   else{
    assert.match(outcome.html,/Inventory data unavailable/i);
    assert.doesNotMatch(outcome.html,/data-act="(?:mg-stock|mg-listing|adjust|edit):|Foreign store private stock|Duplicate record|Rice &lt;unsafe&gt;|No inventory listings|No alerts|No records yet/);
   }
  }
 }
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("a failed inventory reload replaces existing records with a retryable workspace error",async()=>{
 const h=await harness("manager",{hash:"#/inventory",bootstrapOnly:true,session:"fixture-existing"});
 // Binding requires parsed DOM form nodes, which the VM deliberately does not provide.
 h.run("farmerBind=orderBind=managementBind=biBind=procurementBind=commonBind=()=>{}");
 await h.run('action("reload")');
 const main=()=>h.run('document.querySelector("#main").innerHTML');
 assert.equal(h.run("page"),"Inventory");
 assert.match(main(),/Rice &lt;unsafe&gt;/);
 h.fixture.dashboardInventory=[{...product,id:999,store_id:2,name:"Foreign store private stock"}];
 await h.run('action("reload")');
 assert.match(main(),/Inventory data unavailable/i);
 assert.match(main(),/role="alert"/);
 assert.match(main(),/data-act="reload"/);
 assert.doesNotMatch(main(),/Foreign store private stock|Rice &lt;unsafe&gt;|data-act="(?:mg-stock|adjust):|No inventory listings yet/);
 h.fixture.inventoryFailure=true;
 await h.run('action("reload")');
 assert.match(main(),/Inventory unavailable/i);
 assert.doesNotMatch(main(),/Foreign store private stock|Rice &lt;unsafe&gt;|No inventory listings yet/);
 h.fixture.inventoryFailure=false;h.fixture.dashboardInventory=[product];
 await h.run('action("reload")');
 assert.match(main(),/Rice &lt;unsafe&gt;/);
 assert.doesNotMatch(main(),/role="alert"/);
});
test("inventory reports distinguish a verified empty store from stock filtered out of view",async()=>{
 const h=await harness("staff");
 h.fixture.dashboardInventory=[];
 const empty=await h.render("Inventory");
 assert.match(empty,/No inventory listings yet\./i);
 assert.doesNotMatch(empty,/unavailable|data-act="mg-stock:/i);
 h.fixture.dashboardInventory=stockList;
 h.run('mgFilter("inventory").q="not-a-real-sku"');
 const filtered=await h.render("Inventory");
 assert.match(filtered,/No matching listings\./i);
 assert.doesNotMatch(filtered,/data-act="mg-stock:/);
 await h.action("mg-clear:inventory");
 assert.deepEqual(stockActionIds(await h.render("Inventory")),[101,102,103,104]);
 h.fixture.dashboardInventory=[stockList[1],stockList[3]];
 const noAlerts=await h.render("Stock alerts");
 assert.match(noAlerts,/No stock alerts\./i);
 assert.doesNotMatch(noAlerts,/data-act="mg-stock:/);
});

test("store manager gets inventory, supplier, PO, return and reporting drill-downs",async()=>{
 const h=await harness("manager");
 await h.render("Inventory");
 assert.match(await h.action("mg-stock:101"),/Stock movement ledger/);
 assert.equal(h.run("page"),"Inventory detail");
 await h.action("adjust:101");assert.equal(h.run("page"),"Stock adjustment");
 await h.render("Catalog");
 await h.action("newlisting");assert.equal(h.run("page"),"Listing form");
 await h.render("Suppliers");
 await h.action("mg-supplier:301");assert.equal(h.run("page"),"Supplier detail");
 await h.render("Purchase orders");
 assert.match(await h.action("po:401"),/Unit cost/);
 await h.action("receive:401");assert.equal(h.run("page"),"Goods receipt");
 await h.action("newpo");assert.equal(h.run("page"),"Purchase order draft");
 await h.action("approve:402");assert.equal(h.run("page"),"Purchase order approval");
 await h.render("Orders");
 await h.action("order:201");assert.equal(h.run("page"),"Order detail");
 await h.action("transition:201:handover");assert.equal(h.run("page"),"Order action");
 await h.action("return:202:501");
 assert.equal(h.run('orderUIAllowed(state.orders.find(o=>o.id===202),"return",501)'),true);
 await h.render("Reports");
 await h.action("bi-tab:inventory");assert.equal(h.run("state.biTab"),"inventory");
});
test("staff cannot access manager approval, adjustment or return controls",async()=>{
 const h=await harness("staff");
 assert.doesNotMatch(await h.render("Inventory"),/data-act="adjust:/);
 await assert.rejects(h.action("adjust:101"),/manager/i);
 await h.render("Purchase orders");
 assert.doesNotMatch(await h.action("po:401"),/Unit cost|Ordered cost|data-act="approve:/);
 await assert.rejects(h.action("newpo"),/manager/i);
 await h.render("Orders");
 assert.equal(h.run('orderUIAllowed(state.orders.find(o=>o.id===202),"return",501)'),false);
 assert.doesNotMatch(await h.action("order:202"),/data-act="return:/);
});
test("administrator can drill into store, account and audit records",async()=>{
 const h=await harness("admin");
 await h.render("Stores");
 await h.action("mg-store:1");assert.equal(h.run("page"),"Store detail");
 await h.render("Users");
 await h.action("mg-account:3");assert.equal(h.run("page"),"Account detail");
 await h.render("Audit");
 assert.match(await h.action("mg-audit:701"),/Audit event #701/);
});

test("deep links are role scoped and restore write routes to read-only details",async()=>{
 const f=await harness("farmer");
 assert.equal(f.run('applyRoute("#/product-detail/101")'),true);
 assert.equal(f.run("page"),"Product detail");
 assert.equal(f.run("routePath()"),"#/product-detail/101");
 assert.equal(f.run('applyRoute("#/stores")'),false);
 assert.equal(f.run('applyRoute("#/order-action/201")'),true);
 assert.equal(f.run("page"),"Order detail");
 assert.equal(f.run('applyRoute("#/product-detail/9999999999999999999999")'),false);
 const staff=await harness("staff");
 assert.equal(staff.run('applyRoute("#/purchase-order-approval/402")'),true);
 assert.equal(staff.run("page"),"Purchase order detail");
 assert.equal(staff.run('applyRoute("#/purchase-order-draft")'),false);
 assert.equal(staff.run('applyRoute("#/account-detail/3")'),false);
 const admin=await harness("admin");
 assert.equal(admin.run('applyRoute("#/inventory-detail/101")'),false);
 assert.equal(admin.run('applyRoute("#/store-detail/1")'),true);
});
test("uncertain receipt retry remains available after its PO becomes fully received",async()=>{
 const h=await harness("staff");
 h.run('state.procurementPendings={401:{id:401,payload:{accepted:3,rejected:0,lot:"",expiry:"",reason:""},idem:"fixture-key"}}');
 assert.match(h.run('poActions({id:401,status:"Received"})'),/Recover receipt/);
 assert.match(await h.action("po:401"),/Recover receipt/);
 const markup=await h.action("receive:401");
 assert.match(markup,/Retry same receipt/);
 assert.match(markup,/<fieldset disabled/);
});

test("uncertain stock adjustment is recoverable from inventory detail",async()=>{
 const h=await harness("manager");
 h.run('managementState().adjustments={101:{payload:{delta:-2,reason:"QA correction"},idem:"fixture-key"}}');
 assert.match(await h.action("mg-stock:101"),/Recover adjustment/);
 const markup=await h.action("adjust:101");
 assert.match(markup,/<fieldset disabled/);
 assert.match(markup,/Retry same adjustment/);
 assert.match(markup,/QA correction/);
});

test("mobile drawer makes background inert and restores its keyboard trigger",async()=>{
 const h=await harness("staff");
 const nodes=new Map(), make=()=>{
   const n=node(),attrs=new Map();n.setAttribute=(k,v)=>attrs.set(k,v);
   n.removeAttribute=k=>attrs.delete(k);n.attrs=attrs;n.focus=()=>{n.focused=true};return n;
 };
 for(const name of ["#sidebar",'[data-act="menu"]',".nav-scrim",".content",".shell .skip-link"])nodes.set(name,make());
 const sidebar=nodes.get("#sidebar"),close=make(),toggle=nodes.get('[data-act="menu"]');
 sidebar.querySelector=()=>close;
 h.context.document.querySelector=s=>nodes.get(s)||null;
 h.run("setDrawer(true)");
 assert.equal(sidebar.attrs.get("role"),"dialog");
 assert.equal(sidebar.attrs.get("aria-modal"),"true");
 assert.equal(nodes.get(".content").inert,true);
 assert.equal(nodes.get(".shell .skip-link").inert,true);
 assert.equal(nodes.get(".nav-scrim").hidden,false);
 assert.equal(close.focused,true);
 h.run("setDrawer(false)");
 assert.equal(sidebar.attrs.has("role"),false);
 assert.equal(sidebar.attrs.has("aria-modal"),false);
 assert.equal(nodes.get(".content").inert,false);
 assert.equal(nodes.get(".shell .skip-link").inert,false);
 assert.equal(nodes.get(".nav-scrim").hidden,true);
 assert.equal(toggle.focused,true);
});

test("order recovery survives status changes without editing the saved payload",async()=>{
 const h=await harness("manager");
 h.run('orderUIState().pending["202:handover:"]={orderId:202,operation:"handover",lineId:null,payload:{notes:"QA <unsafe>"},key:"fixture-key",before:'+JSON.stringify({...completed,status:"Ready",completed_at:null})+'}');
 const detail=await h.action("order:202");
 assert.match(detail,/Unconfirmed order request/);
 assert.match(detail,/Recover complete handover/);
 assert.doesNotMatch(detail,/data-act="return:/);
 const recovery=await h.action("transition:202:handover");
 assert.match(recovery,/Retry same request/);
 assert.match(recovery,/QA &lt;unsafe&gt;/);
 assert.doesNotMatch(recovery,/<textarea/);
 assert.match(await h.action("return:202:501"),/Resolve prior request/);
 // A fully returned line is still eligible for recovery of its old request.
 h.run('orderUIState().pending={"202:return:501":{orderId:202,operation:"return",lineId:501,payload:{line_id:501,qty:2,reason:"QA inspection"},key:"fixture-key",before:'+JSON.stringify(completed)+'}};state.orders.find(o=>o.id===202).lines[0].returned=2;');
 const returned=h.run('state.orders.find(o=>o.id===202)');
 h.context.returnedOrder=returned;
 assert.match(h.run('orderUIDetail(returnedOrder)'),/Recover record accepted return/);
 assert.match(h.run('orderUIActionScreen(returnedOrder,"return",501)'),/QA inspection/);
 h.run('user={...user,role:"staff"}');
 assert.doesNotMatch(h.run('orderUIDetail(returnedOrder)'),/Recover record accepted return/);
 assert.match(h.run('orderUIActionScreen(returnedOrder,"return",501)'),/Recovery unavailable/);
});


// December 19, 16:00 UTC is December 20 at midnight in the business's
// timezone; overdue comparisons must never use a UTC-day cutoff instead.
function fixProcurementClock(h,value="2026-12-19T16:00:00Z"){
 h.context.fixtureClock=value;
 h.run('Date=class extends Date{constructor(...args){super(...(args.length?args:[fixtureClock]));}static now(){return new Date(fixtureClock).getTime();}}');
}
const purchaseList=[
 {...po,id:411,supplier_id:303,supplier:"First supplier <unsafe>",eta:"2026-12-19",status:"Approved",received:0,cost:987654},
 {...po,id:412,eta:"2026-12-18",status:"Partial",received:2},
 {...po,id:413,eta:"2026-12-20",status:"Approved",received:0},
 {...po,id:414,eta:"2026-12-21",status:"Partial",received:2,supplier_id:302,supplier:"Another supplier",sku:"TOOL-2"},
 {...draft,id:415,eta:"2026-12-18"},
 {...po,id:416,eta:"2026-12-18",status:"Received",received:5},
 // Rejected-only receipt is Partial with zero accepted (not Approved).
 {...po,id:417,eta:"2026-12-18",status:"Partial",received:0}
];
const purchaseActionIds=html=>[...html.matchAll(/data-act="po:(\d+)"/g)].map(m=>Number(m[1])).sort((a,b)=>a-b);
const purchaseRow=(html,id)=>[...html.matchAll(/<tr(?:\s[^>]*)?>[\s\S]*?<\/tr>/g)].map(m=>m[0]).find(row=>row.includes('data-act="po:'+id+'"'));
function purchaseCard(html,action,label,count){
 const markup=[...html.matchAll(/<button\b[\s\S]*?<\/button>/g)].map(m=>m[0]).find(card=>card.includes('data-act="po-list-filter:'+action+'"'));
 assert.ok(markup,"Missing purchase order shortcut: "+action);
 assert.match(markup,new RegExp(label,"i"));
 assert.match(markup,new RegExp("<strong[^>]*>\\s*"+count+"\\s*<\\/strong>"));
}

test("purchase order summaries reconcile store-wide statuses and Manila overdue dates",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role);fixProcurementClock(h);
  // Deliberately include an unexpected cost field on the staff response:
  // actual API omits it, and the UI must not leak it even when supplied.
  h.fixture.dashboardPurchaseOrders=purchaseList;
  assert.equal(h.run("procurementToday()"),"2026-12-20");
  assert.equal(h.run('procurementToday(new Date("2026-12-19T15:59:59Z"))'),"2026-12-19");
  const html=await h.render("Purchase orders");
  assert.deepEqual(purchaseActionIds(html),[411,412,413,414,415,416,417]);
  for(const [action,label,count] of [["open","Open orders",5],["Draft","Drafts",1],["overdue","Overdue",3],["Received","Received",1]])purchaseCard(html,action,label,count);
  assert.match(purchaseRow(html,411),/Overdue/i);
  assert.match(purchaseRow(html,412),/Overdue/i);
  assert.match(purchaseRow(html,417),/Overdue/i);
  for(const id of [413,414,415,416])assert.doesNotMatch(purchaseRow(html,id),/Overdue/i,"Due today, future, draft or received must not be marked overdue");
  assert.match(purchaseRow(html,412),/Partial/);
  assert.ok(html.includes(h.run('date("2026-12-17T01:00:00Z")')),"Show real creation date");
  assert.match(html,/First supplier &lt;unsafe&gt;/);
  assert.doesNotMatch(html,/Pending confirmation|Received this month|Created by|In transit/i);
  if(role==="manager"){
   assert.ok(html.includes(h.run("money(5*987654)")),"Manager sees the actual ordered cost");
   assert.match(html,/data-act="approve:415"|data-act="newpo"/);
  }else{
   assert.doesNotMatch(html,/Ordered cost|Unit cost|data-act="(?:approve:|newpo")/);
   assert.ok(!html.includes(h.run("money(5*987654)")),"Staff must not see ordered cost");
   assert.match(html,/data-act="receive:411"/);
  }
  assert.ok(h.requests.every(r=>r.method==="GET"));
  assert.ok(h.requests.filter(r=>r.endpoint==="/purchase-orders").every(r=>!Object.hasOwn(r.query,"store_id")));
 }
});


test("purchase order filters combine supplier, status, expected date, and overdue without mutating records",async()=>{
 const h=await harness("manager");
 fixProcurementClock(h);
 h.context.purchaseFixture=purchaseList;
 const filterIds=filters=>{
  h.context.filterFixture={query:"",status:"",supplier:"",eta:"",timing:"",...filters};
  return Array.from(h.run('procurementListRows(purchaseFixture,filterFixture,"2026-12-20").map(p=>p.id)')).sort((a,b)=>a-b);
 };
 assert.deepEqual(filterIds({}),[411,412,413,414,415,416,417]);
 assert.deepEqual(filterIds({status:"open"}),[411,412,413,414,417]);
 assert.deepEqual(filterIds({status:"Draft"}),[415]);
 assert.deepEqual(filterIds({status:"Received"}),[416]);
 assert.deepEqual(filterIds({timing:"overdue"}),[411,412,417]);
 assert.deepEqual(filterIds({status:"Partial",timing:"overdue"}),[412,417]);
 assert.deepEqual(filterIds({status:"Draft",timing:"overdue"}),[]);
 assert.deepEqual(filterIds({eta:"2026-12-19",status:"open"}),[411,412,417]);
 assert.deepEqual(filterIds({query:"TOOL-2",supplier:"302",status:"open",eta:"2026-12-21"}),[414]);
 assert.deepEqual(filterIds({query:"  first supplier  "}),[411]);
 assert.deepEqual(filterIds({query:"PO-0413"}),[413]);
 assert.deepEqual(filterIds({query:"missing item"}),[]);
 h.fixture.dashboardPurchaseOrders=[];
 const empty=await h.render("Purchase orders");
 assert.match(empty,/No purchase orders yet/i);
 assert.doesNotMatch(empty,/No matching purchase orders|Purchase order data unavailable|data-act="po:/i);
 h.fixture.dashboardPurchaseOrders=purchaseList;
 assert.deepEqual(purchaseActionIds(await h.render("Purchase orders")),[411,412,413,414,415,416,417]);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});


test("purchase order status shortcuts synchronize controls, result count and pressed state",async()=>{
 const h=await harness("manager");fixProcurementClock(h);
 h.fixture.dashboardPurchaseOrders=purchaseList;
 await h.render("Purchase orders");
 // Minimal DOM form double: native input changes and FormData observe the same
 // values. The real browser suite covers actual selectors and interaction.
 const values={query:"",status:"",supplier:"",eta:"",timing:""};
 const controls=Object.fromEntries(Object.keys(values).map(k=>[k,{get value(){return values[k]},set value(v){values[k]=v}}]));
 const filters=node();Object.defineProperty(filters,"_values",{get:()=>values});
 filters.querySelector=selector=>controls[selector.match(/name="([^"]+)"/)?.[1]];
 filters.reset=()=>Object.keys(values).forEach(k=>values[k]="");
 const result=node(),count=node();
 const cards=["open","Draft","overdue","Received"].map(key=>{
  const n=node();n.dataset.poFilter=key;n.setAttribute=(name,v)=>{if(name==="aria-pressed")n.pressed=v;};return n;
 });
 const fallback=h.context.document.querySelector, allFallback=h.context.document.querySelectorAll;
 h.context.document.querySelector=selector=>({"#procurementFilters":filters,"#procurementTable":result,"#procurementCount":count}[selector]||fallback(selector));
 h.context.document.querySelectorAll=selector=>selector==="[data-po-filter]"?cards:allFallback(selector);
 await h.action("po-list-filter:open");
 assert.equal(values.status,"open");
 assert.equal(values.timing,"");
 assert.deepEqual(purchaseActionIds(result.innerHTML),[411,412,413,414,417]);
 assert.equal(count.textContent,"5 purchase orders");
 assert.equal(cards[0].pressed,"true");
 values.supplier="301";
 await h.action("po-list-filter:overdue");
 assert.equal(values.status,"");
 assert.equal(values.timing,"overdue");
 assert.equal(values.supplier,"301","Shortcut should retain supplier filter");
 assert.deepEqual(purchaseActionIds(result.innerHTML),[412,417]);
 assert.equal(cards[0].pressed,"false");assert.equal(cards[2].pressed,"true");
 values.status="Draft";h.run("procurementFiltered()");
 assert.match(result.innerHTML,/No matching purchase orders/i);
 assert.doesNotMatch(result.innerHTML,/No purchase orders yet|data-act="po:/i);
 assert.equal(count.textContent,"0 purchase orders");
 assert.equal(cards.every(c=>c.pressed==="false"),true);
 await h.action("po-clear-filters");
 assert.ok(Object.values(values).every(v=>v===""));
 assert.deepEqual(purchaseActionIds(result.innerHTML),[411,412,413,414,415,416,417]);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("purchase order ordered cost uses exact centavo arithmetic for large legitimate quantities",async()=>{
 const h=await harness("manager");
 const amount=2147483647;
 h.fixture.dashboardPurchaseOrders=[{...purchaseList[0],qty:amount,cost:amount}];
 const markup=await h.render("Purchase orders");
 const total=BigInt(amount)*BigInt(amount);
 const pesos=new Intl.NumberFormat("en-PH").format(total/100n),cents=String(total%100n).padStart(2,"0");
 assert.ok(markup.includes("₱"+pesos+"."+cents),"Unsafe Number multiplication would change centavos");
 assert.doesNotMatch(markup,/NaN|Infinity/);
});

test("purchase order lists reject malformed or foreign store snapshots rather than fabricating counts",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role);
  const first=role==="manager"?purchaseList[0]:Object.fromEntries(Object.entries(purchaseList[0]).filter(([k])=>k!=="cost"));
  const invalid=[
   {bad:true},[null],[first,{...first,id:999,store_id:2,supplier:"Foreign supplier private record"}],
   [first,{...first,sku:"Duplicate record"}],[{...first,id:0}],[{...first,supplier_id:0}],[{...first,listing_id:-1}],
   [{...first,id:Number.MAX_SAFE_INTEGER+1}],[{...first,supplier:"  "}],[{...first,product:null}],
   [{...first,sku:42}],[{...first,qty:0}],[{...first,qty:1.5}],[{...first,qty:Number.MAX_SAFE_INTEGER+1}],
   [{...first,received:-1}],[{...first,received:6}],[{...first,received:"0"}],[{...first,status:"In transit"}],
   [{...first,status:"Draft",received:1}],[{...first,status:"Approved",received:1}],
   [{...first,status:"Partial",received:5}],
   [{...first,status:"Received",received:4}],[{...first,eta:"2026-02-29"}],[{...first,eta:"2026-12-1"}],
   [{...first,eta:"2026-13-01"}],[{...first,created:null}],[{...first,created:"not-a-date"}],
   [{...first,created:"2026-12-17T01:00:00"}],[{...first,created:"2026-02-29T01:00:00Z"}]
  ];
  if(role==="manager")invalid.push([{...first,cost:-1}],[{...first,cost:"10"}],[{...first,cost:Number.MAX_SAFE_INTEGER+1}],[{...first,cost:undefined}]);
  for(const payload of invalid){
   h.fixture.dashboardPurchaseOrders=payload;
   const result=await h.render("Purchase orders").then(markup=>({markup}),error=>({error}));
   if(result.error){
    assert.match(result.error.message,/Purchase order data unavailable/i);
    assert.doesNotMatch(result.error.message,/Foreign supplier private record|Duplicate record/);
   }else{
    assert.match(result.markup,/Purchase order data unavailable/i);
    assert.doesNotMatch(result.markup,/Foreign supplier private record|Duplicate record|data-act="(?:po:|receive:|approve:|po-list-filter:)|No purchase orders yet|No matching purchase orders/);
   }
  }
  h.fixture.dashboardPurchaseOrders=[first];
  assert.deepEqual(purchaseActionIds(await h.render("Purchase orders")),[411],"A valid snapshot recovers after invalid data");
  assert.ok(h.requests.every(r=>r.method==="GET"));
 }
});

test("purchase order reload replaces earlier rows with a retryable error and restores only verified records",async()=>{
 const h=await harness("manager",{hash:"#/purchase-orders",bootstrapOnly:true,session:"fixture-existing"});
 // VM fake nodes do not parse the DOM, but real screen rendering and reload are exercised.
 h.run("farmerBind=orderBind=managementBind=biBind=procurementBind=commonBind=()=>{}");
 await h.run('action("reload")');
 const main=()=>h.run('document.querySelector("#main").innerHTML');
 assert.equal(h.run("page"),"Purchase orders");
 assert.match(main(),/Rice &lt;unsafe&gt;/);
 h.fixture.dashboardPurchaseOrders=[{...po,id:999,store_id:2,supplier:"Foreign supplier private record"}];
 await h.run('action("reload")');
 assert.match(main(),/Purchase order data unavailable/i);
 assert.match(main(),/role="alert"/);
 assert.match(main(),/data-act="reload"/);
 assert.doesNotMatch(main(),/Foreign supplier private record|Rice &lt;unsafe&gt;|data-act="(?:po:|receive:|approve:)|No purchase orders yet/);
 h.fixture.purchaseOrdersFailure=true;
 await h.run('action("reload")');
 assert.match(main(),/Purchase orders unavailable/i);
 assert.doesNotMatch(main(),/Foreign supplier private record|Rice &lt;unsafe&gt;|No purchase orders yet/);
 h.fixture.purchaseOrdersFailure=false;h.fixture.dashboardPurchaseOrders=[po];
 await h.run('action("reload")');
 assert.match(main(),/Rice &lt;unsafe&gt;/);
 assert.doesNotMatch(main(),/role="alert"/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("procurement uncertainty blocks additional drafts and exposes only manager same-key retry",async()=>{
 const h=await harness("manager");
 h.fixture.draftWrite=()=>null;
 h.fixture.dashboardPurchaseOrders=[draftCreated(),draftCreated({id:500})];
 await h.action("newpo");
 await bindProcurementDraft(h).send();
 const markup=h.context.lastMarkup;
 assert.match(markup,/Draft creation not confirmed/);
 assert.match(markup,/Supply &lt;unsafe&gt;/);
 assert.match(markup,/PO-0499, PO-0500/);
 assert.match(markup,/data-act="po-draft-retry"/);
 assert.doesNotMatch(markup,/data-act="newpo"|po-draft-reviewed/);
 assert.match(await h.action("newpo"),/Review earlier draft/);
 await h.render("Purchase orders");
 h.run("state.procurementDraftNotice.inFlight=true");
 assert.doesNotMatch(await h.render("Purchase orders"),/data-act="po-draft-retry"/);
 const before=draftPosts(h).length;
 await assert.rejects(h.action("po-draft-retry"));
 assert.equal(draftPosts(h).length,before);
 h.run("state.procurementDraftNotice.inFlight=false");
 // Mere review never clears an unresolved keyed submission or creates again.
 assert.equal(await h.run('procurementAction("po-draft-reviewed","")'),false);
 assert.ok(h.run("state.procurementDraftNotice"));
 const staff=await harness("staff");
 staff.run('state.procurementDraftNotice={actor:user,storeId:user.store_id,idem:"fixture-key",payload:{supplier_id:301,listing_id:101,qty:5,cost:1500,eta:"2026-12-18"},supplier:"Private supplier",product:"Private product"}');
 assert.doesNotMatch(await staff.render("Purchase orders"),/Private supplier|Unit cost|po-draft-retry/);
});
test("receipt recovery treats 408 and 429 as ambiguous and locks in-flight actions",async()=>{
 const h=await harness("staff");
 for(const status of [408,429,500,503])assert.equal(h.run("procurementDefinitive({status:"+status+"})"),false);
 for(const status of [400,403,409,422])assert.equal(h.run("procurementDefinitive({status:"+status+"})"),true);
 h.run('state.procurementPendings={401:{id:401,payload:{accepted:3,rejected:0,lot:"QA",expiry:"",reason:""},idem:"fixture-key",inFlight:true}}');
 assert.match(await h.action("po:401"),/Waiting for receipt response/);
 assert.doesNotMatch(h.context.lastMarkup,/data-act="receive:401"/);
 assert.match(await h.action("receive:401"),/type="submit" disabled/);
});

test("catalog writes with uncertain responses require manager review and escape values",async()=>{
 const h=await harness("manager");
 h.run('managementState().listingWrite={id:null,sku:"SEED-1",actor:user,actorId:user.id,storeId:user.store_id,session:token,payload:{price:12500,threshold:4},inFlight:true}');
 assert.match(await h.render("Catalog"),/Listing submission in progress/);
 assert.doesNotMatch(h.context.lastMarkup,/data-act="newlisting"|mg-listing-reviewed/);
 await assert.rejects(h.action("mg-listing-reviewed"),/Review the catalog first/);
 h.run("managementState().listingWrite.inFlight=false");
 assert.match(await h.render("Catalog"),/Listing change not confirmed/);
 assert.match(h.context.lastMarkup,/Rice &lt;unsafe&gt;/);
 assert.match(await h.action("newlisting"),/Review listing changes/);
 await h.render("Catalog");
 await h.action("mg-listing-reviewed");
 assert.match(h.context.lastMarkup,/data-act="newlisting"/);
 const staff=await harness("staff");
 staff.run('managementState().listingWrite={id:null,sku:"PRIVATE-SKU",payload:{price:12500,threshold:4},inFlight:false}');
 assert.doesNotMatch(await staff.render("Inventory"),/PRIVATE-SKU|mg-listing-reviewed/);
});
test("stock adjustment locks in flight and preserves ambiguity for 408 and 429",async()=>{
 const h=await harness("manager");
 for(const status of [408,429,500,503])assert.equal(h.run("mgWriteDefinitive({status:"+status+"})"),false);
 for(const status of [400,403,409,422])assert.equal(h.run("mgWriteDefinitive({status:"+status+"})"),true);
 h.run('managementState().adjustments={101:{payload:{delta:3,reason:"QA <unsafe>"},idem:"fixture-key",inFlight:true}}');
 assert.match(await h.action("mg-stock:101"),/Waiting for adjustment response/);
 assert.doesNotMatch(h.context.lastMarkup,/data-act="adjust:101"/);
 assert.match(await h.action("adjust:101"),/type="submit" disabled/);
 assert.match(h.context.lastMarkup,/QA &lt;unsafe&gt;/);
 h.run("managementState().adjustments[101].inFlight=false");
 assert.match(await h.action("mg-stock:101"),/Recover adjustment/);
});

test("administration write recovery is scoped, escaped and deliberately acknowledged",async()=>{
 const h=await harness("admin");
 await h.render("Stores");
 assert.match(await h.action("newstore"),/Onboard store/);
 h.run('managementState().adminWrites={store:{id:null,name:"QA Store",location:"Bacolod",inFlight:true,actor:user,actorId:user.id,actorRole:user.role,actorStore:user.store_id,session:token}}');
 assert.match(await h.render("Stores"),/Administration request in progress/);
 assert.doesNotMatch(h.context.lastMarkup,/data-act="newstore"|mg-admin-reviewed/);
 await assert.rejects(h.action("mg-admin-reviewed:store"),/Review the current records/);
 h.run("managementState().adminWrites.store.inFlight=false");
 assert.match(await h.render("Stores"),/Administration change not confirmed/);
 assert.match(h.context.lastMarkup,/#1 · QA Store[^<]*Active/);
 await h.action("mg-admin-reviewed:store");
 assert.match(h.context.lastMarkup,/data-act="newstore"/);
 assert.match(await h.action("storestatus:1"),/Deactivate QA Store/);
 assert.equal(h.run('applyRoute("#/store-status/1")'),true);
 assert.equal(h.run("page"),"Store detail");
 h.run('managementState().adminWrites={account:{id:null,email:"new<unsafe>@example.invalid",role:"staff",store_id:1,inFlight:false,actor:user,actorId:user.id,actorRole:user.role,actorStore:user.store_id,session:token}}');
 assert.match(await h.render("Users"),/new&lt;unsafe&gt;@example.invalid/);
 assert.doesNotMatch(h.context.lastMarkup,/data-act="newuser"/);
 const staff=await harness("staff");
 staff.run('managementState().adminWrites={account:{id:null,email:"private@example.invalid",role:"staff",inFlight:false}}');
 assert.equal(staff.run('mgAdminWarning("account",[])'),"");
 for(const op of ["newuser","newstore","userstatus:3","storestatus:1"])await assert.rejects(staff.action(op),/access is required/);
});
test("manager account provisioning stays scoped and never exposes a role or store assignment",async()=>{
 const h=await harness("manager");
 assert.match(await h.render("Staff"),/Store staff/);
 assert.match(await h.action("newuser"),/Create staff account/);
 assert.doesNotMatch(h.context.lastMarkup,/name="role"|name="store_id"/);
 assert.match(h.context.lastMarkup,/autocomplete=new-password/);
 assert.equal(h.run('applyRoute("#/account-form")'),true);
 assert.equal(h.run("page"),"Staff");
 await assert.rejects(h.action("newstore"),/access is required/);
 await assert.rejects(h.action("userstatus:1"),/cannot be managed/);
 assert.match(await h.action("userstatus:3"),/Deactivate QA Staff/);
});


test("reports discard a stale same-page response and reject mismatched filter echoes",async()=>{
 const h=await harness("manager");
 await h.render("Reports");
 h.fixture.holdReport=true;
 h.run('state.biRequestedFilters={start:"2026-01-01",end:"2026-12-31",category:"Seeds"}');
 const old=h.run("render()");
 await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseReport,"function");
 h.run('state.biRequestedFilters={start:"2026-02-01",end:"2026-12-31",category:"Tools"}');
 await h.run("render()");
 h.fixture.releaseReport();await old;
 assert.equal(h.run("state.filters.category"),"Tools");
 assert.equal(h.run("state.report.category"),"Tools");
 assert.equal(h.run("biReportReady()"),true);
 h.fixture.wrongReportEcho=true;
 await assert.rejects(h.run("render()"),/does not match the requested filters/);
 assert.equal(h.run("biReportReady()"),false);
 await assert.rejects(h.run("biExport()"),/current authorized report/);
});
test("CSV export uses applied filters, locks duplicates and discards obsolete responses",async()=>{
 const h=await harness("manager");
 h.run('state.biRequestedFilters={start:"2026-12-17",end:"2026-12-17",category:"Seeds"}');
 await h.render("Reports");
 h.fixture.holdExport=true;
 const pending=h.run("biExport()");
 await new Promise(setImmediate);
 assert.equal(h.run("biExportBusy()"),true);
 await h.run("biExport()");
 assert.equal(h.requests.filter(r=>r.endpoint==="/reports/export").length,1);
 assert.deepEqual(h.requests.find(r=>r.endpoint==="/reports/export").query,{start:"2026-12-17",end:"2026-12-17",category:"Seeds"});
 await h.render("Overview");
 h.fixture.releaseExport();await pending;
 assert.deepEqual(h.downloads,[]);
 await h.render("Reports");
 h.fixture.invalidCsv=true;await h.run("biExport()");
 assert.deepEqual(h.downloads,[]);
 h.fixture.invalidCsv=false;await h.run("biExport()");
 assert.deepEqual(h.downloads,["agrigrow-sales.csv"]);
 const staff=await harness("staff");
 await assert.rejects(staff.action("export"),/unavailable for your role/);
 assert.equal(staff.requests.filter(r=>r.endpoint==="/reports/export").length,0);
});


test("admin reports use applied store scope, include inactive stores and retain filters through presets and tabs",async()=>{
 const h=await harness("admin");
 h.fixture.stores=[store,{id:2,name:"Historical <unsafe>",location:"QA",active:0}];
 let markup=await h.render("Reports");
 assert.match(markup,/name="store_id"/);
 assert.match(markup,/All stores \(aggregate\)/);
 assert.match(markup,/Historical &lt;unsafe&gt; \(#2\) · Inactive/);
 const defaultQuery=h.requests.find(r=>r.endpoint==="/reports").query;
 assert.equal(Object.hasOwn(defaultQuery,"store_id"),false);
 // Apply the form using the same binding as the real report screen.
 h.run('Object.assign(document.querySelector("#biReportFilters"),{_values:{start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:"2"},reportValidity(){return true;}});biBind()');
 await h.run('document.querySelector("#biReportFilters").onsubmit({preventDefault(){}})');
 assert.match(h.context.lastMarkup,/Store · Historical &lt;unsafe&gt; \(#2\) · Inactive/);
 assert.equal(h.run("state.filters.store_id"),2);
 let query=h.requests.filter(r=>r.endpoint==="/reports").at(-1).query;
 assert.deepEqual(query,{start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:"2"});
 // Change the unsubmitted store selection and switch a report section.
 h.run('document.querySelector("#biReportFilters [name=store_id]").value="1"');
 await h.action("bi-tab:inventory");
 assert.equal(h.run("state.filters.store_id"),2);
 await h.run("biExport()");
 assert.equal(h.requests.filter(r=>r.endpoint==="/reports/export").at(-1).query.store_id,"2");
 assert.deepEqual(h.downloads,["agrigrow-sales.csv"]);
 // A date preset applies the currently selected store and category.
 h.run('document.querySelector("#biReportFilters [name=category]").value="Seeds"');
 await h.action("bi-range:all");
 assert.equal(h.run("state.filters.store_id"),1);
 assert.equal(h.requests.filter(r=>r.endpoint==="/reports").at(-1).query.store_id,"1");
 assert.match(h.context.lastMarkup,/Store · QA Store \(#1\)/);
 const overview=await h.render("Overview");
 assert.match(overview,/All stores \(aggregate\)/);
 assert.doesNotMatch(overview,/name="store_id"/);
 assert.equal(Object.hasOwn(h.requests.filter(r=>r.endpoint==="/reports").at(-1).query,"store_id"),false);
 const manager=await harness("manager");
 manager.run('state.biRequestedFilters={...biDefaultFilters(),store_id:2}');
 const own=await manager.render("Reports");
 assert.match(own,/Your store · QA Store/);
 assert.doesNotMatch(own,/name="store_id"/);
 assert.equal(Object.hasOwn(manager.requests.filter(r=>r.endpoint==="/reports").at(-1).query,"store_id"),false);
 assert.equal(manager.requests.some(r=>r.endpoint==="/admin/stores"),false);
 await manager.run("biExport()");
 assert.equal(Object.hasOwn(manager.requests.find(r=>r.endpoint==="/reports/export").query,"store_id"),false);
});
test("admin report scope is not silently widened after a directory failure, stale result or mismatched echo",async()=>{
 const h=await harness("admin");
 h.fixture.stores=[store,{id:2,name:"Historical store",location:"QA",active:0}];
 h.run('state.biRequestedFilters={...biDefaultFilters(),store_id:1}');
 await h.render("Reports");
 h.fixture.holdReport=true;
 const stale=h.run("render()");
 await new Promise(setImmediate);
 h.run('state.biRequestedFilters={...biDefaultFilters(),store_id:2}');
 h.fixture.storeListFailure=true;
 await h.run("render()");
 assert.match(h.context.lastMarkup,/Store list unavailable/);
 assert.match(h.context.lastMarkup,/Store #2 \(name unavailable\)/);
 assert.match(h.context.lastMarkup,/<option value="2" selected>Store #2/);
 assert.equal(h.run("state.filters.store_id"),2);
 h.fixture.releaseReport();await stale;
 assert.equal(h.run("state.filters.store_id"),2);
 assert.equal(h.run("state.report.store_id"),2);
 assert.equal(h.run("biReportReady()"),true);
 await h.run("biExport()");
 assert.equal(h.requests.filter(r=>r.endpoint==="/reports/export").at(-1).query.store_id,"2");
 h.fixture.storeListFailure=false;
 h.fixture.wrongStoreEcho=true;
 await assert.rejects(h.run("render()"),/does not match the requested filters/);
 assert.equal(h.run("biReportReady()"),false);
 await assert.rejects(h.run("biExport()"),/current authorized report/);
 h.fixture.wrongStoreEcho=false;
 await h.run("render()");
 assert.match(h.context.lastMarkup,/Store · Historical store \(#2\) · Inactive/);
 // A store-specific export which finishes after another scope is applied
 // must not download an obsolete store's CSV.
 h.fixture.holdExport=true;
 const exporting=h.run("biExport()");await new Promise(setImmediate);
 h.run('state.biRequestedFilters={...biDefaultFilters(),store_id:1}');
 await h.run("render()");
 h.fixture.releaseExport();await exporting;
 assert.deepEqual(h.downloads,["agrigrow-sales.csv"]);
 assert.equal(h.run("state.filters.store_id"),1);
});

test("shared sign-in serializes credentials and demo requests and keeps recovery closed until complete",async()=>{
 const h=await harness("farmer");
 h.run("clearSession();login()");
 h.fixture.holdSignIn=true;
 const pending=h.run('runSignIn("/auth/sign-in",{email:"qa@example.invalid",password:"synthetic-only"})');
 await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseSignIn,"function");
 assert.equal(h.run("!!authFlight"),true);
 await h.run('action("demo:manager")');
 await h.run('commonAction("forgot-password")');
 const pendingNavigation=await h.navigate("#/landing");
 assert.match(pendingNavigation,/id="loginform"/);
 assert.doesNotMatch(pendingNavigation,/landing-module/);
 assert.equal(h.run("location.hash"),"#/sign-in");
 assert.equal(h.requests.filter(r=>r.endpoint==="/auth/demo-sign-in").length,0);
 assert.doesNotMatch(h.run("app.innerHTML"),/Self-service password reset/);
 h.fixture.releaseSignIn();await pending;
 assert.equal(h.run("user.role"),"farmer");
 assert.equal(h.run("!!authFlight"),false);
 assert.equal(h.storage.get("agri_token"),"fixture-new-session");
 h.run("clearSession();login()");
 h.fixture.invalidCredentials=true;
 await h.run('runSignIn("/auth/sign-in",{email:"qa@example.invalid",password:"wrong"})');
 assert.equal(h.run("user"),null);
 assert.equal(h.run("!!authFlight"),false);
 assert.equal(h.run('document.querySelector("#loginerror").textContent'),"Invalid credentials");
 assert.equal(h.storage.has("agri_token"),false);
 await h.run('commonAction("forgot-password")');
 assert.match(h.run("app.innerHTML"),/Self-service password reset is not connected/);
 await h.run('commonAction("back-sign-in")');
 h.fixture.invalidCredentials=false;h.fixture.failMe=true;
 await h.run('runSignIn("/auth/sign-in",{email:"qa@example.invalid",password:"synthetic-only"})');
 assert.equal(h.run("user"),null);
 assert.equal(h.storage.has("agri_token"),false);
 assert.equal(h.run("location.hash"),"#/sign-in");
 assert.match(h.run("app.innerHTML"),/id="loginform"/);
 assert.equal(h.run('document.querySelector("#loginerror").textContent'),"Identity unavailable");
});
// The VM does not parse HTML into DOM nodes. Use deliberately tiny badge
// elements to exercise the actual update function; the Chromium suite verifies
// the real rendered navigation, visibility, responsive layout and accessible name.
function fixtureNoticeBadges(h){
 const attrs=()=>new Map();
 const nodes=Array.from({length:2},()=>{
  const parentAttrs=attrs(),badgeAttrs=attrs();
  const button={setAttribute:(k,v)=>parentAttrs.set(k,String(v)),getAttribute:k=>parentAttrs.get(k)??null};
  const badge={textContent:"",hidden:true,dataset:{},parentElement:button,closest:s=>s==="button"?button:null,
   setAttribute(k,v){badgeAttrs.set(k,String(v));if(k==="data-state")this.dataset.state=String(v);if(k==="data-count")this.dataset.count=String(v);},
   removeAttribute(k){badgeAttrs.delete(k);if(k==="data-state")delete this.dataset.state;if(k==="data-count")delete this.dataset.count;},
   getAttribute(k){if(k==="data-state")return this.dataset.state??null;if(k==="data-count")return this.dataset.count??null;return badgeAttrs.get(k)??null;}};
  return {button,badge};
 });
 const fallback=h.context.document.querySelectorAll;
 h.context.document.querySelectorAll=s=>s==="[data-notice-badge]"?nodes.map(n=>n.badge):fallback(s);
 return nodes;
}
function assertNoticeBadges(nodes,count){
 for(const {button,badge} of nodes){
  if(count===undefined){
   assert.equal(badge.getAttribute("data-state"),"loading");
   assert.equal(badge.getAttribute("data-count"),null);
   assert.equal(badge.hidden,true);
   assert.equal(button.getAttribute("aria-label"),"Notifications");
  }else if(count===null){
   assert.equal(badge.getAttribute("data-state"),"unknown");
   assert.equal(badge.getAttribute("data-count"),null);
   assert.equal(badge.hidden,false);
   assert.equal(badge.textContent,"?");
   assert.equal(button.getAttribute("aria-label"),"Notifications (unread count unavailable)");
  }else{
   assert.equal(badge.getAttribute("data-state"),"ready");
   assert.equal(badge.getAttribute("data-count"),String(count));
   assert.equal(badge.hidden,count===0);
   if(count>0)assert.equal(badge.textContent,count>99?"99+":String(count));
   assert.equal(button.getAttribute("aria-label"),"Notifications ("+new Intl.NumberFormat("en-PH").format(count)+" unread)");
  }
 }
}
const noticeGetCount=h=>h.requests.filter(r=>r.method==="GET"&&r.endpoint==="/notifications").length;
const noticePageReads=h=>h.requests.filter(r=>r.method==="GET"&&r.endpoint==="/notifications/page");
const noticeSummaryGetCount=h=>h.requests.filter(r=>r.method==="GET"&&r.endpoint==="/notifications/summary").length;
const noticePostCount=h=>h.requests.filter(r=>r.method==="POST"&&r.endpoint==="/notifications/read").length;
function assertNoticeUncertain(h){
 assert.match(h.run("state.noticeMessage"),/could not be confirmed|not confirmed|unconfirmed|uncertain/i);
 assert.doesNotMatch(h.run("state.noticeMessage"),/Read status updated|All notifications marked read/i);
}
async function assertNoticeRetryBlocked(h){
 const posts=noticePostCount(h);
 await h.run("markNotificationsRead()");
 assert.equal(noticePostCount(h),posts,"An unconfirmed write must not be retried without a fresh verified inbox");
}
test("shared notification badge renders for every role and uses only a verified count summary",async()=>{
 for(const role of ["farmer","manager","staff","admin"]){
  const h=await harness(role);
  const shell=h.run("shell()");
  assert.equal((shell.match(/data-act="nav:Notifications"/g)||[]).length,2);
  assert.equal((shell.match(/data-notice-badge(?:[\s=>])/g)||[]).length,2);
  assert.doesNotMatch(shell,/ORD-0201|unsafe/);
  const nodes=fixtureNoticeBadges(h),recipient=h.run("user.id");
  const valid={user_id:recipient,total:2,unread:1};
  const gets=noticeGetCount(h),summaries=noticeSummaryGetCount(h);
  h.fixture.noticeSummary=valid;
  // A normal navigation count must not load or depend on inbox messages.
  h.fixture.noticeFailure=true;
  await h.run("noticeBadgeRefresh()");
  assertNoticeBadges(nodes,1);
  assert.equal(h.run("state.noticeBadgeCount"),1);
  h.fixture.noticeSummary={...valid,unread:0};
  await h.run("noticeBadgeRefresh()");
  assertNoticeBadges(nodes,0);
  h.fixture.noticeSummary={...valid,unread:123456,total:987654};
  await h.run("noticeBadgeRefresh()");
  assertNoticeBadges(nodes,123456);
  h.fixture.noticeSummary={...valid,total:0,unread:0};
  await h.run("noticeBadgeRefresh()");
  assertNoticeBadges(nodes,0);
  assert.equal(noticeGetCount(h),gets,"Ordinary nav counts do not fetch private inbox messages");
  assert.equal(noticeSummaryGetCount(h),summaries+4);
  assert.ok(h.requests.filter(r=>r.endpoint==="/notifications/summary").every(r=>r.method==="GET"&&Object.keys(r.query).length===0&&r.headers.Authorization==="Bearer test-only"));
  // Unknown fields (including private messages), foreign recipients, missing
  // counts and structurally/numerically invalid summaries are all unavailable.
  for(const snapshot of [null,[],[valid],{},7,{...valid,message:"Private fixture message"},{...valid,user_id:recipient+100},{...valid,user_id:String(recipient)},{...valid,user_id:undefined},{...valid,unread:3},
   ...["unread","total"].flatMap(key=>[undefined,null,-1,true,1.5,"1",Number.MAX_SAFE_INTEGER+1].map(value=>({...valid,[key]:value})))]){
   h.fixture.noticeSummary=snapshot;
   await h.run("noticeBadgeRefresh()");
   assertNoticeBadges(nodes,null);
   assert.doesNotMatch(h.run("shell()"),/Private fixture message/);
  }
  h.fixture.noticeSummary=valid;
  h.fixture.noticeSummaryFailure=true;
  await h.run("noticeBadgeRefresh()");
  assertNoticeBadges(nodes,null);
  assert.equal(noticeGetCount(h),gets,"No full inbox fallback on malformed or failed summary");
  assert.equal(h.run("user.id"),recipient);
  assert.equal(noticePostCount(h),0);
 }
});
test("notification badge summary refresh is nonblocking and obsolete render or session results cannot overwrite it",async()=>{
 // Keep the actual render() implementation for this test, unlike the
 // component-only harness that intentionally substitutes render for DOM binding.
 const h=await harness("farmer",{bootstrapOnly:true,session:"fixture-session"});
 // Ignore unrelated screen event binders: the VM has no parsed form DOM.
 h.run("farmerBind=orderBind=managementBind=biBind=procurementBind=commonBind=()=>{}");
 const nodes=fixtureNoticeBadges(h);
 const valid={user_id:2,total:1,unread:1};
 h.fixture.noticeSummary=valid;
 h.fixture.holdNoticeSummary=true;
 const gets=noticeSummaryGetCount(h),inboxGets=noticeGetCount(h);
 await h.run("page='Account';render()");
 await new Promise(setImmediate);
 assert.equal(noticeSummaryGetCount(h),gets+1);
 assert.match(h.run('document.querySelector("#main").innerHTML'),/Account settings/);
 assertNoticeBadges(nodes,undefined);
 const releaseOlder=h.fixture.releaseNoticeSummary;
 assert.equal(typeof releaseOlder,"function");
 h.fixture.noticeSummary={...valid,unread:0};
 await h.run("page='Browse';render()");
 await new Promise(setImmediate);
 assertNoticeBadges(nodes,0);
 releaseOlder();await new Promise(setImmediate);
 assertNoticeBadges(nodes,0);
 // Also invalidate an old pending response when the authenticated token and
 // state are replaced, even if a new session belongs to the same recipient.
 h.fixture.noticeSummary={...valid,total:2,unread:2};
 h.fixture.holdNoticeSummary=true;
 const old=h.run("noticeBadgeRefresh()");
 await new Promise(setImmediate);
 const releaseSession=h.fixture.releaseNoticeSummary;
 h.run("globalThis.previousIdentity=user;clearSession();user=previousIdentity;token='replacement-session';page='Browse';state={}");
 h.fixture.noticeSummary=valid;
 await h.run("noticeBadgeRefresh()");
 assertNoticeBadges(nodes,1);
 releaseSession();await old;
 assertNoticeBadges(nodes,1);
 // Even a newer request on the same render supersedes an older one.
 h.fixture.noticeSummary={...valid,unread:0};
 h.fixture.holdNoticeSummary=true;
 const obsolete=h.run("noticeBadgeRefresh()");
 await new Promise(setImmediate);
 const releaseObsolete=h.fixture.releaseNoticeSummary;
 h.fixture.noticeSummary=valid;
 await h.run("noticeBadgeRefresh()");
 assertNoticeBadges(nodes,1);
 releaseObsolete();await obsolete;
 assertNoticeBadges(nodes,1);
 h.fixture.noticeSummaryFailure=true;
 await h.run("page='Account';render()");
 await new Promise(setImmediate);
 assert.match(h.run('document.querySelector("#main").innerHTML'),/Account settings/);
 assertNoticeBadges(nodes,null);
 assert.equal(noticeGetCount(h),inboxGets);
});
test("notification badge reuses the actual inbox snapshot and only reconciles mark-read after acknowledgement",async()=>{
 const h=await harness("farmer",{bootstrapOnly:true,session:"fixture-session"});
 // Ignore unrelated screen event binders: the VM has no parsed form DOM.
 h.run("farmerBind=orderBind=managementBind=biBind=procurementBind=commonBind=()=>{}");
 const nodes=fixtureNoticeBadges(h);
 const valid={id:1,user_id:2,message:"Own notification",created:date,read:0};
 h.fixture.notifications=[valid,{...valid,id:2}];
 let gets=noticeGetCount(h);
 const summaries=noticeSummaryGetCount(h),pages=noticePageReads(h).length;
 await h.run("page='Notifications';render()");
 assert.equal(noticeGetCount(h),gets,"Ordinary inbox must not download full history");
 assert.equal(noticePageReads(h).length,pages+1,"Inbox must not issue a second GET just for the badge");
 assert.deepEqual(noticePageReads(h).at(-1).query,{mode:"all",limit:"25"});
 assert.equal(noticeSummaryGetCount(h),summaries,"Inbox itself supplies the count");
 assertNoticeBadges(nodes,2);
 h.fixture.failRead=true;
 await h.run("markNotificationsRead()");
 assertNoticeBadges(nodes,null);
 assert.ok(h.run("state.notifications?.every(n=>n.read===0)??true"),"A failed write must not fabricate a read status");
 assertNoticeUncertain(h);
 await assertNoticeRetryBlocked(h);
 h.fixture.failRead=false;
 await h.run('commonAction("notice-refresh")');
 assertNoticeBadges(nodes,2);
 h.fixture.holdRead=true;
 const pending=h.run("markNotificationsRead()");
 await new Promise(setImmediate);
 assert.notEqual(h.run("state.noticeBadgeCount"),2,"Pending update invalidates the previous count");
 gets=noticeGetCount(h);
 await h.run("page='Account';render()");
 assert.equal(noticeGetCount(h),gets,"No competing count GET while write is pending");
 assert.equal(noticeSummaryGetCount(h),summaries,"No summary while a write is pending");
 h.fixture.releaseRead();
 await pending;
 await new Promise(setImmediate);
 assert.equal(h.run("page"),"Account");
 assertNoticeBadges(nodes,0);
 assert.equal(noticeGetCount(h),gets+1,"Refresh after navigation must reconcile prior identities from the server");
 assert.equal(noticeSummaryGetCount(h),summaries,"Summary is not sufficient to verify an earlier write");
 // Reopening the inbox queries once and reconciles the same count.
 gets=noticeGetCount(h);
 await h.run("page='Notifications';render()");
 assert.equal(noticeGetCount(h),gets+1);
 assert.match(h.run('document.querySelector("#main").innerHTML'),/0 unread · 2 total/);
 assert.equal(noticeSummaryGetCount(h),summaries);
 await h.run("page='Account';render()");
 await new Promise(setImmediate);
 assert.equal(noticeSummaryGetCount(h),summaries+1,"After inbox verification, resume count-only navigation");
 assert.equal(noticeGetCount(h),gets+1);
 assertNoticeBadges(nodes,0);
});
test("inbox ignores obsolete loads and only confirms mark-read after server response",async()=>{
 const h=await harness("farmer");
 await h.render("Notifications");
 h.fixture.holdNotice=true;
 const old=h.run("render()");
 await new Promise(setImmediate);
 h.fixture.notifications=[{id:2,user_id:2,message:"ORD-0202 new",created:date,read:0}];
 await h.render("Notifications");
 h.fixture.releaseNotice();await old;
 assert.equal(h.run("state.notifications[0].id"),2);
 h.fixture.failRead=true;
 await h.run("markNotificationsRead()");
 assert.ok(h.run("state.notifications?.every(n=>n.read===0)??true"),"A failed write must not fabricate a read status");
 assertNoticeUncertain(h);
 await assertNoticeRetryBlocked(h);
 h.fixture.failRead=false;
 await h.run('commonAction("notice-refresh")');
 h.fixture.holdRead=true;
 const read=h.run("markNotificationsRead()");
 await new Promise(setImmediate);
 await h.run("markNotificationsRead()");
 assert.equal(h.requests.filter(r=>r.endpoint==="/notifications/read").length,2);
 await h.render("Account");
 h.fixture.releaseRead();await read;
 assert.equal(h.run("page"),"Account");
 assert.ok(h.run("state.notifications?.every(n=>n.read===0)??true"),"Do not mutate the old inbox on navigation");
 assert.match(await h.render("Notifications"),/0 unread · 1 total/);
 assert.match(h.run('notificationRows([],"unread")'),/No unread notifications/);
 assert.match(h.run('notificationRows([],"read")'),/No read notifications/);
});
test("notification inbox rejects unverifiable snapshots and drops stale actionable rows",async()=>{
 const h=await harness("farmer");
 const valid={id:5,user_id:2,message:"ORD-0201 verified",created:date,read:0};
 h.fixture.notifications=[{...valid,private_fixture:"Do not retain this field"}];
 let markup=await h.render("Notifications");
 assert.match(markup,/ORD-0201 verified/);
 assert.match(markup,/1 unread · 1 total/);
 assert.equal(h.run('Object.hasOwn(state.notifications[0],"private_fixture")'),false);
 assert.doesNotMatch(markup,/Do not retain this field/);
 h.run('filterNotifications("unread")');
 const badSnapshots=[
  null,{},[null],
  [valid,{...valid,message:"Duplicate"}],
  [valid,{...valid,id:6,user_id:3,message:"Foreign notification"}],
  [{...valid,user_id:undefined}],[{...valid,user_id:"2"}],
  ...[undefined,0,-1,1.5,"5",Number.MAX_SAFE_INTEGER+1].map(id=>[{...valid,id}]),
  ...[undefined,"",null,"not a timestamp","2026-12-17"].map(created=>[{...valid,created}]),
  ...[undefined,null,"", "   ",42].map(message=>[{...valid,message}]),
  ...[undefined,null,"0",true,-1,2].map(read=>[{...valid,read}])
 ];
 for(const snapshot of badSnapshots){
  h.fixture.notifications=snapshot;
  markup=await h.render("Notifications");
  assert.match(markup,/unavailable|could not be/i);
  assert.match(markup,/data-act="notice-refresh"/);
  assert.doesNotMatch(markup,/data-act="read"|ORD-0201 verified|Foreign notification|1 unread · 1 total|No notifications/);
  assert.ok(!h.run("state.notifications?.length"),"Invalid snapshot must clear prior actionable rows");
  const posts=h.requests.filter(r=>r.endpoint==="/notifications/read").length;
  await h.run("markNotificationsRead()");
  assert.equal(h.requests.filter(r=>r.endpoint==="/notifications/read").length,posts);
 }
 h.fixture.noticeFailure=true;
 markup=await h.render("Notifications");
 assert.match(markup,/unavailable|could not be/i);
 assert.doesNotMatch(markup,/data-act="read"|No notifications/);
 delete h.fixture.noticeFailure;
 h.fixture.notifications=[{...valid,created:"2026-12-17T01:00:00.123456+00:00"},{...valid,id:6,read:1,created:"2026-12-17T09:00:00+08:00"}];
 markup=await h.action("notice-refresh");
 assert.match(markup,/1 unread · 2 total/);
 assert.match(markup,/data-notice-mode="unread" aria-pressed="true"/);
 h.fixture.notifications=[];
 markup=await h.render("Notifications");
 assert.match(markup,/0 unread · 0 total/);
 assert.match(markup,/No unread notifications/);
});
test("an obsolete malformed notification response cannot erase the latest verified snapshot",async()=>{
 const h=await harness("farmer");
 h.fixture.holdNotice=true;
 h.fixture.notifications=[{id:5,user_id:3,message:"Foreign response",created:date,read:0}];
 const older=h.run("page='Notifications';render()");
 await new Promise(setImmediate);
 h.fixture.notifications=[{id:6,user_id:2,message:"Verified response",created:date,read:1}];
 const markup=await h.render("Notifications");
 assert.match(markup,/Verified response/);
 h.fixture.releaseNotice();await older;
 assert.equal(h.run("state.notifications[0].id"),6);
 assert.equal(h.run("state.notificationVersion"),h.run("renderId"));
});
test("mark-read requires explicit acknowledgement and guards pending refresh",async()=>{
 const h=await harness("farmer");
 await h.render("Notifications");
 for(const ack of [{ok:false},{ok:1},{ok:"true"},{},{ok:true,extra:1},[{ok:true}],null]){
  h.fixture.readAck=ack;
  const posts=noticePostCount(h), gets=noticeGetCount(h);
  await h.run("markNotificationsRead()");
  assert.equal(noticePostCount(h),posts+1,"A fresh verified inbox permits one write attempt");
  assert.equal(noticeGetCount(h),gets,"A nonexact acknowledgement must not start successful-write reconciliation");
  assert.ok(h.run("state.notifications?.every(n=>n.read===0)??true"),"A malformed acknowledgement must not fabricate read rows");
  assertNoticeUncertain(h);
  assert.ok(!h.run("state.noticeWrite?.inFlight"));
  await assertNoticeRetryBlocked(h);
  await h.run('commonAction("notice-refresh")');
 }
 delete h.fixture.readAck;
 h.fixture.holdRead=true;
 const read=h.run("markNotificationsRead()");
 await new Promise(setImmediate);
 const gets=h.requests.filter(r=>r.endpoint==="/notifications").length;
 const posts=h.requests.filter(r=>r.endpoint==="/notifications/read").length;
 await h.run('commonAction("notice-refresh")');
 await h.run("markNotificationsRead()");
 assert.equal(h.requests.filter(r=>r.endpoint==="/notifications").length,gets);
 assert.equal(h.requests.filter(r=>r.endpoint==="/notifications/read").length,posts);
 h.fixture.releaseRead();await read;
 assert.equal(h.run("state.notifications[0].read"),1);
 assert.ok(!h.run("state.noticeWrite?.inFlight"));
 assert.match(h.context.lastMarkup,/0 unread · 1 total/);
});
test("mark-all-read reconciles the entire earlier inbox for all roles while preserving new unread rows, filter and focus",async()=>{
 for(const role of ["farmer","manager","staff","admin"]){
  const h=await harness(role),recipient=h.run("user.id"),nodes=fixtureNoticeBadges(h);
  const earlier={id:40,user_id:recipient,message:"Earlier notice <unsafe>",created:date,read:0};
  const priorRead={...earlier,id:41,message:"Already read",read:1};
  const arrival={...earlier,id:42,message:"Arrived during update"};
  h.fixture.notifications=[earlier,priorRead];
  assert.match(await h.render("Notifications"),/1 unread · 2 total/);
  assertNoticeBadges(nodes,1);
  h.run('filterNotifications("unread")');
  // Simulate the focused Unread control being replaced by an inbox render.
  // The real browser test covers its actual visibility and keyboard interaction.
  const doc=h.context.document,oldFilter={dataset:{noticeMode:"unread"},isConnected:false};
  doc.activeElement=oldFilter;
  let restoredFocus=0;
  const newFilter={dataset:{noticeMode:"unread"},getClientRects:()=>[{}],focus:()=>{restoredFocus++;}};
  const selectAll=doc.querySelectorAll;
  doc.querySelectorAll=selector=>selector==="[data-notice-mode], [data-act]"?[newFilter]:selectAll(selector);
  h.fixture.holdRead=true;
  h.fixture.noticeWrite=()=>{
   // Response order is immaterial; every pre-existing identity must still be
   // present and read. A concurrent notification can legitimately be unread.
   h.fixture.notifications=[arrival,priorRead,{...earlier,read:1}];
   return {ok:true};
  };
  const gets=noticeGetCount(h),posts=noticePostCount(h);
  const pending=h.run("markNotificationsRead()");
  await new Promise(setImmediate);
  assert.equal(h.run("state.notifications.find(n=>n.id===40).read"),0,"Do not mark any row optimistically");
  assertNoticeBadges(nodes,undefined);
  assert.equal(noticeGetCount(h),gets,"Readback must not race the pending write");
  h.fixture.releaseRead();await pending;
  assert.equal(noticeGetCount(h),gets+1);
  assert.equal(noticePostCount(h),posts+1);
  assert.match(h.run("state.noticeMessage"),/Read status updated for the earlier inbox/);
  assert.match(h.context.lastMarkup,/1 unread · 3 total/);
  assert.match(h.context.lastMarkup,/data-notice-mode="unread" aria-pressed="true"/);
  assert.match(h.context.lastMarkup,/Arrived during update/);
  assert.doesNotMatch(h.context.lastMarkup,/Earlier notice|Already read|<unsafe>/);
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(state.notifications.map(n=>[n.id,n.read]).sort((a,b)=>a[0]-b[0]))')),[[40,1],[41,1],[42,0]]);
  assertNoticeBadges(nodes,1);
  assert.equal(restoredFocus,1);
  assert.deepEqual(h.requests.filter(r=>r.endpoint==="/notifications/read").map(r=>r.headers.Authorization),["Bearer test-only"]);
 }
});
test("mark-all-read treats missing changed old-unread and regressed prior-read identities as uncertain",async()=>{
 const earlier={id:40,user_id:2,message:"Earlier notice",created:date,read:0};
 const priorRead={...earlier,id:41,message:"Already read",read:1};
 const updated={...earlier,read:1},arrival={...earlier,id:42,message:"New unread"};
 const cases=[
  ["empty readback",[],true],
  ["missing earlier unread",[priorRead,arrival],true],
  ["missing earlier read",[updated,arrival],true],
  ["changed message",[{...updated,message:"Reassigned identity"},priorRead],true],
  ["changed timestamp",[updated,{...priorRead,created:"2026-12-18T01:00:00Z"}],true],
  ["earlier unread still unread",[earlier,priorRead,arrival],false],
  ["already-read row regressed",[updated,{...priorRead,read:0}],true],
  ["foreign recipient",[updated,priorRead,{...arrival,user_id:3}],true],
  ["duplicate id",[updated,priorRead,{...updated}],true],
  ["malformed flag",[updated,{...priorRead,read:"1"}],true],
  ["missing collection",null,true]
 ];
 for(const [label,snapshot,unavailable] of cases){
  const h=await harness("farmer"),nodes=fixtureNoticeBadges(h);
  h.fixture.notifications=[earlier,priorRead];
  await h.render("Notifications");
  assertNoticeBadges(nodes,1);
  h.fixture.noticeWrite=()=>{h.fixture.notifications=snapshot;return {ok:true};};
  const gets=noticeGetCount(h),posts=noticePostCount(h);
  await h.run("markNotificationsRead()");
  assert.equal(noticeGetCount(h),gets+1,label);
  assert.equal(noticePostCount(h),posts+1,label);
  assertNoticeUncertain(h);
  const markControls=h.context.lastMarkup.match(/<button\b[^>]*data-act="read"[^>]*>/g)||[];
  assert.ok(markControls.every(b=>/\bdisabled\b/.test(b)),label+" must not expose enabled mark-all read");
  if(unavailable){
   assert.match(h.context.lastMarkup,/Inbox unavailable/,label);
   assert.doesNotMatch(h.context.lastMarkup,/Earlier notice|Already read|Reassigned identity|New unread|No notifications/,label);
   assert.ok(!h.run("state.notifications?.length"),label);
   assertNoticeBadges(nodes,null);
  }else{
   assert.match(h.context.lastMarkup,/2 unread · 3 total/,label);
   assert.equal(h.run("state.notifications.find(n=>n.id===40).read"),0,label);
   assertNoticeBadges(nodes,2);
  }
  await assertNoticeRetryBlocked(h);
  // A structurally invalid explicit refresh cannot authorise another broad
  // update either. Only a verified fresh review of intact prior identities can.
  h.fixture.notifications=[{...updated,user_id:999}];
  await h.run('commonAction("notice-refresh")');
  await assertNoticeRetryBlocked(h);
  h.fixture.notifications=[earlier,priorRead];
  delete h.fixture.noticeWrite;
  await h.run('commonAction("notice-refresh")');
  assert.match(h.context.lastMarkup,/1 unread · 2 total/,label);
  assertNoticeBadges(nodes,1);
  await h.run("markNotificationsRead()");
  assert.equal(noticePostCount(h),posts+2,label+" should permit a new deliberate attempt after verified refresh");
  assert.match(h.run("state.noticeMessage"),/Read status updated\./,label);
  assertNoticeBadges(nodes,0);
 }
});
test("mark-all-read keeps a lost write or lost readback uncertain until independently verified inbox review",async()=>{
 for(const failure of ["network-write","malformed-ack-after-write","readback-503","readback-404"]){
  const h=await harness("farmer"),nodes=fixtureNoticeBadges(h),earlier={...h.fixture.notifications[0]};
  await h.render("Notifications");
  h.fixture.noticeWrite=()=>{
   // Mutation may already have happened despite a missing acknowledgement.
   h.fixture.notifications=[{...earlier,read:1},{...earlier,id:2,message:"Concurrent notice"}];
   if(failure==="network-write")throw Error("Synthetic lost response");
   if(failure==="malformed-ack-after-write")return {ok:true,ignored:false};
   h.fixture.noticeFailure=true;
   h.fixture.noticeFailureStatus=failure==="readback-404"?404:503;
   return {ok:true};
  };
  const gets=noticeGetCount(h),posts=noticePostCount(h);
  await h.run("markNotificationsRead()");
  assert.equal(noticeGetCount(h),gets+(failure.startsWith("readback-")?1:0),failure);
  assert.equal(noticePostCount(h),posts+1,failure);
  assertNoticeUncertain(h);
  assertNoticeBadges(nodes,null);
  await assertNoticeRetryBlocked(h);
  delete h.fixture.noticeWrite;
  h.fixture.noticeFailure=false;
  await h.run('commonAction("notice-refresh")');
  assertNoticeBadges(nodes,1);
  assert.match(h.context.lastMarkup,/1 unread · 2 total/,failure);
  if(!failure.startsWith("readback-"))assert.doesNotMatch(h.run("state.noticeMessage"),/Read status updated/,failure+" must not infer a lost acknowledgement");
  await h.run("markNotificationsRead()");
  assert.equal(noticePostCount(h),posts+2,failure);
  assertNoticeBadges(nodes,0);
 }
});
test("mark-all-read compares a copied baseline, not mutable rows at acknowledgement time",async()=>{
 const h=await harness("farmer"),earlier={...h.fixture.notifications[0]};
 h.fixture.notifications=[earlier,{...earlier,id:2,message:"Old read notification",read:1}];
 await h.render("Notifications");
 h.fixture.holdRead=true;
 h.fixture.noticeWrite=()=>{
  h.fixture.notifications=[{...earlier,message:"Wrong identity after write",read:1}];
  return {ok:true};
 };
 const pending=h.run("markNotificationsRead()");
 await new Promise(setImmediate);
 // Replace the currently rendered cache while the acknowledgement is held.
 // A reference to that array, instead of a copied baseline, could incorrectly
 // accept the missing earlier-read row or changed earlier-unread identity.
 h.run('state.notifications[0].message="Wrong identity after write";state.notifications.pop()');
 h.fixture.releaseRead();await pending;
 assertNoticeUncertain(h);
 assert.match(h.context.lastMarkup,/Inbox unavailable/);
 await assertNoticeRetryBlocked(h);
});
test("mark-all-read ignores obsolete session acknowledgement and reconciliation results",async()=>{
 for(const pendingPhase of ["post","readback"]){
  const h=await harness("farmer",{bootstrapOnly:true,session:"fixture-session"});
  h.run("farmerBind=orderBind=managementBind=biBind=procurementBind=commonBind=()=>{}");
  const nodes=fixtureNoticeBadges(h),earlier={...h.fixture.notifications[0]};
  await h.run("page='Notifications';render()");
  h.fixture.noticeWrite=()=>{
   if(pendingPhase==="readback"){h.fixture.notifications=[{...earlier,read:1}];h.fixture.holdNotice=true;}
   return {ok:true};
  };
  if(pendingPhase==="post")h.fixture.holdRead=true;
  const old=h.run("markNotificationsRead()");
  await new Promise(setImmediate);
  const release=pendingPhase==="post"?h.fixture.releaseRead:h.fixture.releaseNotice;
  assert.equal(typeof release,"function",pendingPhase);
  h.run("globalThis.previousIdentity=user;clearSession();user=previousIdentity;token='replacement-session';page='Notifications';state={}");
  h.fixture.notifications=[{...earlier,id:5,message:"Replacement session notice"}];
  await h.run("render()");
  assertNoticeBadges(nodes,1);
  const gets=noticeGetCount(h);
  release();await old;await new Promise(setImmediate);
  assert.equal(noticeGetCount(h),gets,"Obsolete session response may not issue a new GET");
  assert.equal(h.run("state.notifications[0].id"),5);
  assert.match(h.run('document.querySelector("#main").innerHTML'),/Replacement session notice/);
  assert.ok(!h.run("state.noticeMessage"),"No old write status may cross the session boundary");
  assertNoticeBadges(nodes,1);
 }
});
test("mark-all-read does not settle stale readback after navigation or from a background badge count",async()=>{
 const h=await harness("farmer",{bootstrapOnly:true,session:"fixture-session"});
 h.run("farmerBind=orderBind=managementBind=biBind=procurementBind=commonBind=()=>{}");
 const nodes=fixtureNoticeBadges(h),earlier={...h.fixture.notifications[0]},arrival={...earlier,id:7,message:"New arrival"};
 await h.run("page='Notifications';render()");
 h.fixture.noticeWrite=()=>{
  h.fixture.notifications=[{...earlier,read:1}];
  h.fixture.holdNotice=true;
  return {ok:true};
 };
 const old=h.run("markNotificationsRead()");
 await new Promise(setImmediate);
 const release=h.fixture.releaseNotice;
 assert.equal(typeof release,"function");
 h.fixture.notifications=[arrival];
 const summaries=noticeSummaryGetCount(h);
 h.fixture.noticeSummary={user_id:2,total:1,unread:0};
 await h.run("page='Account';render()");await new Promise(setImmediate);
 assertNoticeBadges(nodes,null); // A truncated snapshot isn't a trustworthy count.
 assert.equal(noticeSummaryGetCount(h),summaries,"A valid-looking count cannot bypass pending baseline identity");
 h.fixture.notifications=[earlier,arrival];
 await h.run("render()");await new Promise(setImmediate);
 assertNoticeBadges(nodes,2);
 release();await old;
 assert.equal(h.run("page"),"Account");
 assert.match(h.run('document.querySelector("#main").innerHTML'),/Account settings/);
 assert.doesNotMatch(h.run("state.noticeMessage"),/Read status updated/);
 assertNoticeBadges(nodes,2);
 // A current badge count does not replace the user's review of the inbox.
 // The first inbox read detects the outstanding earlier unread row and must
 // not release the guard until the next deliberate, verified refresh.
 delete h.fixture.noticeWrite;
 await h.run("page='Notifications';render()");
 assertNoticeUncertain(h);
 assert.match(h.run('document.querySelector("#main").innerHTML'),/2 unread · 2 total/);
 await assertNoticeRetryBlocked(h);
 await h.run('commonAction("notice-refresh")');
 await h.run("markNotificationsRead()");
 assert.equal(noticePostCount(h),2);
 assertNoticeBadges(nodes,0);
});
test("mark-all-read never uses a stale render or another recipient's inbox baseline",async()=>{
 for(const invalidate of ["++renderId","token='different-session'","user={...user,id:user.id+1}","user={...user}","user.role='manager'","user.store_id=99","state.notifications[0].message='Changed cached identity'","state.notifications[0].created='2026-12-18T01:00:00Z'","state.notifications=[...state.notifications]","state.notifications.push({...state.notifications[0],id:99})"]){
  const h=await harness("farmer");
  await h.render("Notifications");
  h.run(invalidate);
  const posts=noticePostCount(h);
  await h.run("markNotificationsRead()");
  assert.equal(noticePostCount(h),posts,invalidate);
 }
});
function largeNoticeFixture(h,size=121){
 const recipient=h.run("user.id");
 return Array.from({length:size},(_,i)=>({id:(i+1)*2,user_id:recipient,message:"Synthetic notice "+(i+1),created:date,read:i%3===0?1:0}));
}
function shownNoticeIds(h){return JSON.parse(h.run("JSON.stringify(state.notifications.map(n=>n.id))"));}
test("large notification inbox uses bounded server pages and filtered cursors without downloading history",async()=>{
 const h=await harness("farmer"),nodes=fixtureNoticeBadges(h),notices=largeNoticeFixture(h);
 h.fixture.notifications=notices;
 const full=noticeGetCount(h),summary=noticeSummaryGetCount(h);
 let markup=await h.render("Notifications");
 assert.match(markup,/80 unread · 121 total/);
 assertNoticeBadges(nodes,80);
 const expected=[...notices].sort((a,b)=>b.id-a.id).map(n=>n.id);
 h.fixture.noticePageFailure=true;
 assert.match(await h.action("notice-older"),/Inbox unavailable/);
 const failedQuery={...noticePageReads(h).at(-1).query};
 assert.equal(failedQuery.before_id,String(expected[24]));
 assert.match(h.context.lastMarkup,/data-act="notice-newest"/);
 delete h.fixture.noticePageFailure;
 await h.action("notice-refresh");
 assert.deepEqual(noticePageReads(h).at(-1).query,failedQuery,"Retry repeats the exact failed cursor and mode");
 assert.deepEqual(shownNoticeIds(h),expected.slice(25,50));
 markup=await h.action("notice-newest");
 const got=[];
 for(let offset=0;offset<expected.length;offset+=25){
  const ids=shownNoticeIds(h);
  assert.deepEqual(ids,expected.slice(offset,offset+25));
  got.push(...ids);
  const q=noticePageReads(h).at(-1).query;
  assert.equal(q.mode,"all");assert.equal(q.limit,"25");
  if(offset===0)assert.equal(q.before_id,undefined);else assert.equal(q.before_id,String(expected[offset-1]));
  if(offset+25<expected.length){
   assert.match(markup,/data-act="notice-older"/);
   markup=await h.action("notice-older");
  }
 }
 assert.deepEqual(got,expected);
 assert.equal(new Set(got).size,expected.length);
 const calls=noticePageReads(h).length;
 await h.action("notice-newest");
 assert.equal(noticePageReads(h).length,calls+1);
 assert.equal(noticePageReads(h).at(-1).query.before_id,undefined);
 assert.deepEqual(shownNoticeIds(h),expected.slice(0,25));
 await h.run('filterNotifications("unread")');
 assert.equal(noticePageReads(h).at(-1).query.mode,"unread");
 assert.equal(noticePageReads(h).at(-1).query.before_id,undefined);
 const unread=notices.filter(n=>!n.read).map(n=>n.id).reverse();
 assert.deepEqual(shownNoticeIds(h),unread.slice(0,25));
 await h.action("notice-older");
 assert.deepEqual(shownNoticeIds(h),unread.slice(25,50));
 await h.run('filterNotifications("read")');
 assert.equal(noticePageReads(h).at(-1).query.mode,"read");
 assert.equal(noticePageReads(h).at(-1).query.before_id,undefined);
 const read=notices.filter(n=>n.read===1).map(n=>n.id).reverse();
 assert.deepEqual(shownNoticeIds(h),read.slice(0,25));
 await h.action("notice-older");
 assert.deepEqual(shownNoticeIds(h),read.slice(25,50));
 await h.action("notice-refresh");
 assert.equal(noticePageReads(h).at(-1).query.before_id,undefined);
 assert.equal(noticeGetCount(h),full,"No full history during ordinary paging and filtering");
 assert.equal(noticeSummaryGetCount(h),summary,"Page includes authoritative global counts");
 assert.equal(noticePostCount(h),0);
});
test("large inbox rejects inconsistent page metadata, row scope and cursors without fallback or writes",async()=>{
 const h=await harness("manager"),nodes=fixtureNoticeBadges(h);
 h.fixture.notifications=largeNoticeFixture(h);
 const full=noticeGetCount(h),posts=noticePostCount(h);
 const badPages=[
  x=>({...x,user_id:999}),x=>({...x,total:-1}),x=>({...x,unread:x.total+1}),
  x=>({...x,unread:"80"}),x=>({...x,count:x.total-1}),x=>({...x,mode:"read"}),
  x=>({...x,limit:50}),x=>({...x,before_id:1}),x=>({...x,next_before_id:1}),
  x=>({...x,next_before_id:null}),x=>({...x,items:x.items.slice(1)}),
  x=>({...x,items:[...x.items].reverse()}),x=>({...x,items:[x.items[0],...x.items.slice(0,-1)]}),
  x=>({...x,items:[{...x.items[0],user_id:999},...x.items.slice(1)]}),
  x=>({...x,items:[{...x.items[0],kind:"stock_alert",store_id:2},...x.items.slice(1)]}),
  x=>({...x,private_debug:"Private page metadata"})
 ];
 for(const transform of badPages){
  delete h.fixture.modifyNoticePage;
  assert.match(await h.render("Notifications"),/80 unread · 121 total/);
  h.fixture.modifyNoticePage=transform;
  const markup=await h.render("Notifications");
  assert.match(markup,/Inbox unavailable|could not be verified/);
  assert.doesNotMatch(markup,/Synthetic notice|data-act="read"/);
  assertNoticeBadges(nodes,null);
  await h.run("markNotificationsRead()");
  assert.equal(noticePostCount(h),posts);
 }
 delete h.fixture.modifyNoticePage;
 h.fixture.noticePageFailure=true;
 assert.match(await h.render("Notifications"),/Inbox unavailable/);
 assertNoticeBadges(nodes,null);
 assert.equal(noticeGetCount(h),full,"Malformed/failed pages never fall back to full history");
});
test("obsolete large page replies cannot replace a newer page or session",async()=>{
 const h=await harness("farmer"),nodes=fixtureNoticeBadges(h);
 h.fixture.notifications=largeNoticeFixture(h);
 await h.render("Notifications");
 h.fixture.holdNoticePage=true;
 const old=h.run("commonAction('notice-older')");
 await new Promise(setImmediate);
 const release=h.fixture.releaseNoticePage;
 assert.equal(typeof release,"function");
 h.fixture.notifications=largeNoticeFixture(h,150);
 await h.render("Notifications");
 const verified=shownNoticeIds(h);
 release();await old;
 assert.deepEqual(shownNoticeIds(h),verified);
 assertNoticeBadges(nodes,100);
 h.fixture.holdNoticePage=true;
 const previous=h.run("render()");
 await new Promise(setImmediate);
 const releasePrevious=h.fixture.releaseNoticePage;
 h.run("globalThis.previousIdentity=user;clearSession();user=previousIdentity;token='replacement-session';page='Notifications';state={}");
 h.fixture.notifications=[{...largeNoticeFixture(h,1)[0],id:777,message:"Replacement notice"}];
 await h.run("render()");
 releasePrevious();await previous;
 assert.deepEqual(shownNoticeIds(h),[777]);
 assertNoticeBadges(nodes,0);
});
test("large inbox verifies the full read baseline once before mark-all and rejects truncated or changed preflight",async()=>{
 for(const defect of ["none","truncated","changed","failed","obsolete"]){
  const h=await harness("farmer"),nodes=fixtureNoticeBadges(h),notices=largeNoticeFixture(h);
  h.fixture.notifications=notices;
  await h.render("Notifications");
  // Mark-all applies to the whole inbox even if the visible Read filter
  // contains no unread rows; the authoritative global count enables it.
  if(defect==="none"){
   await h.run('filterNotifications("read")');
   assert.ok(h.run("state.notifications.every(n=>n.read===1)"));
   assert.match(h.context.lastMarkup,/data-act="read"/);
  }
  const visible=shownNoticeIds(h);
  assert.equal(visible.length,25);
  const gets=noticeGetCount(h),posts=noticePostCount(h);
  if(defect==="truncated")h.fixture.notifications=notices.slice(-25);
  if(defect==="changed")h.fixture.notifications=notices.map(n=>n.id===visible[0]?{...n,message:"Changed visible identity"}:n);
  if(defect==="failed")h.fixture.noticeFailure=true;
  if(defect==="obsolete")h.fixture.holdNotice=true;
  const pending=h.run("markNotificationsRead()");
  if(defect==="obsolete"){
   await new Promise(setImmediate);
   const release=h.fixture.releaseNotice;
   assert.equal(typeof release,"function");
   await h.render("Account");
   release();
  }
  await pending;
  if(defect==="none"){
   assert.equal(noticeGetCount(h),gets+2,"One independent full preflight and one post-write reconciliation");
   assert.equal(noticePostCount(h),posts+1);
   assertNoticeBadges(nodes,0);
   assert.match(h.run("state.noticeMessage"),/Read status updated/);
   assert.ok(h.fixture.notifications.every(n=>n.read===1));
  }else{
   assert.equal(noticeGetCount(h),gets+1);
   assert.equal(noticePostCount(h),posts,defect+" must fail before broad write");
   if(defect!=="obsolete"){
    assert.match(h.run("state.noticeMessage"),/No read update was sent/);
    assert.equal(h.run("state.notificationView"),null);
    assertNoticeBadges(nodes,null);
    await h.run("markNotificationsRead()");
    assert.equal(noticeGetCount(h),gets+1,"A failed preflight requires explicit refresh, not direct retries");
    assert.equal(noticePostCount(h),posts);
    h.fixture.notifications=notices;h.fixture.noticeFailure=false;
    await h.run('commonAction("notice-refresh")');
    assertNoticeBadges(nodes,80);
    await h.run("markNotificationsRead()");
    assert.equal(noticePostCount(h),posts+1,"Refreshed complete scope permits a deliberate new mark-all attempt");
    assertNoticeBadges(nodes,0);
   }
  }
 }
});
test("explicit sign-out clears local session even when server confirmation is lost",async()=>{
 const h=await harness("manager");
 h.storage.set("agri_token","test-only");
 h.fixture.failSignOut=true;
 await h.run("commonSignOut()");
 assert.equal(h.run("user"),null);
 assert.equal(h.run("token"),null);
 assert.equal(h.storage.has("agri_token"),false);
 assert.match(h.run("app.innerHTML"),/Server sign-out could not be confirmed/);
 assert.doesNotMatch(h.run("app.innerHTML"),/QA manager/);
});


test("supplier editor preserves snapshot and blocks unauthorized deep links",async()=>{
 const h=await harness("manager");
 assert.match(await h.action("mg-supplier:301"),/data-act="editsupplier:301"/);
 const markup=await h.action("editsupplier:301");
 assert.match(markup,/Edit supplier/);assert.match(markup,/name="name"[^>]*value="Supply &lt;unsafe&gt;"/);
 assert.match(markup,/name="active"/);assert.match(markup,/Inactive/);
 assert.deepEqual(JSON.parse(h.run("JSON.stringify(managementState().supplierExpected)")),{name:supplier.name,contact:supplier.contact,lead_days:3,active:1});
 assert.equal(h.run("routePath()"),"#/supplier-form/301");
 assert.equal(h.run('applyRoute("#/supplier-form/301")'),true);
 assert.equal(h.run("page"),"Supplier detail");
 const staff=await harness("staff");
 await assert.rejects(staff.action("editsupplier:301"),/Store manager access is required/);
 assert.equal(staff.run('applyRoute("#/supplier-form/301")'),false);
});
test("supplier uncertain or stale change requires current record review; inactive partners excluded from new PO",async()=>{
 const h=await harness("manager");
 h.run('managementState().supplierWrite={id:301,storeId:1,actor:user,actorId:user.id,session:token,payload:{name:"New <unsafe>",contact:"Contact <unsafe>",lead_days:4,active:0},inFlight:true}');
 assert.match(await h.render("Suppliers"),/Supplier submission in progress/);
 assert.doesNotMatch(h.context.lastMarkup,/data-act="newsupplier"|mg-supplier-reviewed/);
 await assert.rejects(h.action("mg-supplier-reviewed"),/Review supplier records first/);
 h.run("managementState().supplierWrite.inFlight=false;managementState().supplierWrite.conflict=true");
 assert.match(await h.render("Suppliers"),/Supplier changed since editing/);
 assert.match(h.context.lastMarkup,/New &lt;unsafe&gt;/);
 assert.match(h.context.lastMarkup,/Supply &lt;unsafe&gt;/);
 assert.match(await h.action("editsupplier:301"),/Review supplier changes/);
 await h.render("Suppliers");await h.action("mg-supplier-reviewed");
 assert.match(h.context.lastMarkup,/data-act="newsupplier"/);
 h.fixture.suppliers=[{...supplier,active:0},{...supplier,id:302,name:"Active vendor"}];
 await h.render("Purchase orders");const draft=await h.action("newpo");
 assert.doesNotMatch(draft,/Supply &lt;unsafe&gt;/);assert.match(draft,/Active vendor/);
 const detail=await h.action("mg-supplier:301");assert.match(detail,/PO-0401/);
 assert.match(detail,/Inactive/);
});

test("stock movement report preserves grouped units, history labels and verified no-data states",async()=>{
 const h=await harness("manager");
 const overview=await h.render("Overview");
 assert.match(overview,/View movement report/);
 await h.action("bi-open:movements");
 assert.equal(h.run("page"),"Reports");
 let panel=h.context.lastMarkup;
 assert.match(panel,/Stock movements/);
 assert.match(panel,/Posted stock ledger entries within the selected UTC dates/);
 assert.match(panel,/<th scope="col">Entries<\/th>/);
 assert.match(panel,/<td>Seeds<\/td><td>bag<\/td><td>Issue<\/td><td>1<\/td><td>0<\/td><td>3<\/td><td>-3<\/td><td class="last">/);
 assert.match(panel,/Historic &lt;unsafe&gt;/);
 assert.match(panel,/pack &lt;unsafe&gt;/);
 assert.match(panel,/Unlike units are not added or converted/);
 assert.match(panel,/history from inactive listings/);
 assert.match(panel,/Export movements CSV/);
 assert.match(panel,/Export sales CSV/);
 // Historical categories absent from the current inventory can be selected.
 assert.match(panel,/<option value="Historic &lt;unsafe&gt;"/);
 h.fixture.movements=[];panel=await h.render("Reports");
 assert.match(panel,/No matching stock movements/);
 assert.match(panel,/Export movements CSV/);
 h.fixture.movementMissing=true;panel=await h.render("Reports");
 assert.match(panel,/Movement data unavailable/);
 assert.doesNotMatch(panel,/No matching stock movements|Export movements CSV/);
 await assert.rejects(h.run('biExport("movements")'),/valid movement data/);
 assert.equal(h.requests.filter(r=>r.endpoint==="/reports/export/movements").length,0);
 h.fixture.movementMissing=false;h.fixture.movements=[{...movementRows[0],net:999}];
 assert.match(await h.render("Reports"),/Movement data unavailable/);
 await assert.rejects(h.run('biExport("movements")'),/valid movement data/); h.fixture.movements=[movementRows[0],{...movementRows[0]}];
 assert.match(await h.render("Reports"),/Movement data unavailable/);
 await assert.rejects(h.run('biExport("movements")'),/valid movement data/);
});

test("movement CSV shares one export lock, uses applied filters, and discards obsolete scope",async()=>{
 const h=await harness("admin");
 h.fixture.stores=[store,{id:2,name:"Second store",location:"QA",active:1}];
 h.run('state.biRequestedFilters={start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:2};state.biTab="movements"');
 await h.render("Reports");
 h.run('document.querySelector("#biReportFilters [name=store_id]").value="1";document.querySelector("#biReportFilters [name=category]").value="Tools"');
 h.fixture.holdExport=true;
 const first=h.run('biExport("movements")');await new Promise(setImmediate);
 assert.equal(h.run("biExportBusy()"),true);
 assert.equal(h.run(`document.querySelector('[data-act="export"]').disabled`),true);
 assert.equal(h.run(`document.querySelector('[data-act="bi-movements-export"]').disabled`),true);
 await h.run("biExport()");
 await h.run('biExport("movements")');
 const sent=h.requests.filter(r=>r.endpoint.startsWith("/reports/export"));
 assert.equal(sent.length,1);
 assert.equal(sent[0].endpoint,"/reports/export/movements");
 assert.deepEqual(sent[0].query,{start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:"2"});
 await h.action("bi-tab:sales");
 await h.action("bi-tab:movements");
 assert.match(h.run('document.querySelector("#biBreakdown").innerHTML'),/data-act="bi-movements-export" disabled/);
 await h.run('biExport("movements")');
 assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,1);
 h.fixture.releaseExport();await first;
 assert.deepEqual(h.downloads,["agrigrow-movements.csv"]);
 assert.equal(h.run("biExportBusy()"),false);
 h.fixture.holdExport=true;
 const obsolete=h.run("biExport()");await new Promise(setImmediate);
 h.run('state.biRequestedFilters={...biDefaultFilters(),store_id:1};state.biTab="movements"');
 const changed=await h.render("Reports");
 assert.match(changed,/data-act="export" disabled/);
 assert.match(changed,/data-act="bi-movements-export" disabled/);
 await h.run('biExport("movements")');
 assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,2);
 h.fixture.releaseExport();await obsolete;
 assert.deepEqual(h.downloads,["agrigrow-movements.csv"]);
 assert.equal(h.run("biExportBusy()"),false);
 assert.equal(h.run(`document.querySelector('[data-act="bi-movements-export"]').disabled`),false);
 h.fixture.invalidCsv=true;await h.run('biExport("movements")');
 assert.deepEqual(h.downloads,["agrigrow-movements.csv"]);
 h.fixture.invalidCsv=false;await h.run('biExport("movements")');
 assert.deepEqual(h.downloads,["agrigrow-movements.csv","agrigrow-movements.csv"]);
 assert.equal(h.requests.filter(r=>r.endpoint==="/reports/export/movements").at(-1).query.store_id,"1");
 const manager=await harness("manager");
 await manager.render("Reports");await manager.run('biExport("movements")');
 assert.equal(Object.hasOwn(manager.requests.find(r=>r.endpoint==="/reports/export/movements").query,"store_id"),false);
 const staff=await harness("staff");
 await assert.rejects(staff.action("bi-movements-export"),/unavailable for your role/);
 assert.equal(staff.requests.filter(r=>r.endpoint==="/reports/export/movements").length,0);
});


test("order-status CSV is offered only in current authorized order reports, preserving applied filters and empty results",async()=>{
 const admin=await harness("admin");
 admin.fixture.stores=[store,{id:2,name:"Historical store",location:"QA",active:0}];
 assert.doesNotMatch(await admin.render("Overview"),/Export orders CSV/);
 admin.run('state.biRequestedFilters={start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:2}');
 assert.doesNotMatch(await admin.render("Reports"),/Export orders CSV/);
 await assert.rejects(admin.run('biExport("orders")'),/order.*report|report.*order|order.*section|current authorized report/i);
 await admin.action("bi-tab:orders");
 let panel=admin.run('document.querySelector("#biBreakdown").innerHTML');
 assert.match(panel,/data-act="bi-orders-export"/);
 assert.match(panel,/Export orders CSV/);
 assert.doesNotMatch(panel,/Open order queue/);
 assert.match(panel,/Order status source totals/);
 // Draft edits—even an invalid date pair—are not the authorized applied scope.
 admin.run('document.querySelector("#biReportFilters [name=category]").value="Tools";document.querySelector("#biReportFilters [name=store_id]").value="1";document.querySelector("#biReportFilters [name=start]").value="2027-01-01"');
 await admin.action("bi-orders-export");
 const sent=admin.requests.filter(r=>r.endpoint.startsWith("/reports/export"));
 assert.equal(sent.length,1);
 assert.equal(sent[0].endpoint,"/reports/export/orders");
 assert.equal(sent[0].method,"GET");
 assert.equal(sent[0].headers.Authorization,"Bearer test-only");
 assert.deepEqual(sent[0].query,{start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:"2"});
 assert.deepEqual(admin.downloads,["agrigrow-orders.csv"]);
 assert.match(admin.run('document.querySelector("#biExportStatus").textContent'),/Orders CSV download requested/);
 // Verified empty scope may still download the header-only server export.
 admin.run('state.biRequestedFilters={start:"2026-01-01",end:"2026-01-31",category:"Seeds"}');
 const empty=await admin.render("Reports");
 assert.match(empty,/No matching orders/);
 assert.match(empty,/Export orders CSV/);
 await admin.action("bi-orders-export");
 assert.deepEqual(admin.requests.filter(r=>r.endpoint==="/reports/export/orders").at(-1).query,{start:"2026-01-01",end:"2026-01-31",category:"Seeds"});
 assert.deepEqual(admin.downloads,["agrigrow-orders.csv","agrigrow-orders.csv"]);
 const manager=await harness("manager");
 assert.doesNotMatch(await manager.render("Overview"),/Export orders CSV/);
 manager.run('state.biRequestedFilters={...biDefaultFilters(),store_id:2};state.biTab="orders"');
 const own=await manager.render("Reports");
 assert.match(own,/Open order queue/);
 assert.match(own,/Export orders CSV/);
 await manager.action("bi-orders-export");
 assert.equal(Object.hasOwn(manager.requests.find(r=>r.endpoint==="/reports/export/orders").query,"store_id"),false);
 assert.deepEqual(manager.downloads,["agrigrow-orders.csv"]);
 for(const role of ["farmer","staff"]){
  const denied=await harness(role);
  await assert.rejects(denied.action("bi-orders-export"),/unavailable for your role/);
  assert.equal(denied.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,0);
 }
});

test("order-status CSV shares a lock across all export types and drops obsolete section requests",async()=>{
 const h=await harness("manager");
 h.run('state.biTab="orders"');
 await h.render("Reports");
 h.fixture.holdExport=true;
 const first=h.run('biExport("orders")');first.catch(()=>{});
 await new Promise(setImmediate);
 try{
  assert.equal(typeof h.fixture.releaseExport,"function");
  assert.equal(h.run("biExportBusy()"),true);
  for(const op of ["export","bi-orders-export","bi-movements-export"]){
   assert.equal(h.run(`document.querySelector('[data-act="${op}"]').disabled`),true);
  }
  await h.run("biExport()");
  await h.run('biExport("movements")');
  await h.run('biExport("orders")');
  await h.action("bi-tab:movements");
  assert.match(h.run('document.querySelector("#biBreakdown").innerHTML'),/data-act="bi-movements-export" disabled/);
  await h.run('biExport("movements")');
  await h.action("bi-tab:orders");
  assert.match(h.run('document.querySelector("#biBreakdown").innerHTML'),/data-act="bi-orders-export" disabled/);
  await h.run('biExport("orders")');
  assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,1);
 }finally{
  h.fixture.releaseExport?.();
  await first;
 }
 // Returning to Orders does not revalidate an earlier request.
 assert.deepEqual(h.downloads,[]);
 assert.equal(h.run("biExportBusy()"),false);
 assert.equal(h.run(`document.querySelector('[data-act="bi-orders-export"]').disabled`),false);
 await h.run('biExport("orders")');
 assert.deepEqual(h.downloads,["agrigrow-orders.csv"]);
 // A sales request equally blocks order export after switching sections.
 h.fixture.holdExport=true;
 const sales=h.run("biExport()");
 await new Promise(setImmediate);
 try{
  assert.equal(h.run("biExportBusy()"),true);
  await h.run('biExport("orders")');
  assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,3);
 }finally{
  h.fixture.releaseExport?.();
  await sales;
 }
 assert.deepEqual(h.downloads,["agrigrow-orders.csv","agrigrow-sales.csv"]);
});

test("order-status CSV rejects malformed or obsolete reports, non-CSV responses and authorization failures",async()=>{
 const h=await harness("admin");
 h.fixture.stores=[store,{id:2,name:"Other store",location:"QA",active:1}];
 h.run('state.biRequestedFilters={...biDefaultFilters(),store_id:2};state.biTab="orders"');
 await h.render("Reports");
 h.fixture.holdExportBlob=true;
 const old=h.run('biExport("orders")');old.catch(()=>{});
 await new Promise(setImmediate);
 try{
  assert.equal(typeof h.fixture.releaseExportBlob,"function");
  h.run('state.biRequestedFilters={start:"2026-12-17",end:"2026-12-17",category:"Seeds",store_id:1}');
  const next=await h.render("Reports");
  assert.match(next,/data-act="bi-orders-export" disabled/);
  await h.run('biExport("orders")');
  assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,1);
 }finally{
  h.fixture.releaseExportBlob?.();
  await old;
 }
 assert.deepEqual(h.downloads,[]);
 assert.equal(h.run("biExportBusy()"),false);
 h.fixture.dashboardReport={orders:[{status:"Ready",count:0}]};
 await assert.rejects(h.render("Reports"),/invalid or unreconciled totals/);
 await assert.rejects(h.run('biExport("orders")'),/current authorized report/);
 assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,1);
 h.fixture.dashboardReport={};
 await h.render("Reports");
 h.fixture.wrongStoreEcho=true;
 await assert.rejects(h.render("Reports"),/does not match the requested filters/);
 await assert.rejects(h.run('biExport("orders")'),/current authorized report/);
 h.fixture.wrongStoreEcho=false;
 await h.render("Reports");
 h.fixture.invalidCsv=true;
 await h.run('biExport("orders")');
 assert.deepEqual(h.downloads,[]);
 assert.match(h.run('document.querySelector("#biExportStatus").textContent'),/No file was downloaded/);
 h.fixture.invalidCsv=false;
 h.fixture.csvStatus=503;
 await h.run('biExport("orders")');
 assert.deepEqual(h.downloads,[]);
 assert.match(h.run('document.querySelector("#biExportStatus").textContent'),/CSV export failed/);
 h.fixture.csvStatus=200;
 await h.run('biExport("orders")');
 assert.deepEqual(h.downloads,["agrigrow-orders.csv"]);
 assert.equal(h.requests.filter(r=>r.endpoint==="/reports/export/orders").at(-1).query.store_id,"1");
 h.fixture.csvStatus=401;
 await h.run('biExport("orders")');
 assert.equal(h.run("user"),null);
 assert.equal(h.run("token"),null);
 assert.deepEqual(h.downloads,["agrigrow-orders.csv"]);
});

test("order-status export requires the verified view's identity, report and filter scope",async()=>{
 const cases=[
  ["role", 'user.role="admin"'],
  ["store", "user.store_id=2"],
  ["actor ID", "user.id=987"],
  ["session", 'token="replacement-session"'],
  ["applied filter", 'state.filters.start="2025-01-01";state.report.start="2025-01-01"'],
  ["report data", "state.report.orders[0].count=0"],
  ["report replacement", "state.report={...state.report}"],
 ];
 for(const [label,mutate] of cases){
  const h=await harness("manager");
  h.run('state.biTab="orders"');
  await h.render("Reports");
  assert.equal(h.run("biOrderExportReady()"),true,label);
  h.run(mutate);
  assert.equal(h.run("biOrderExportReady()"),false,label);
  await assert.rejects(h.run('biExport("orders")'),/current verified Orders report/,label);
  assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,0,label);
 }
 for(const [label,mutate] of cases.slice(0,4)){
  const h=await harness("manager");
  h.run('state.biTab="orders"');
  await h.render("Reports");
  // An authorization failure for the previous identity must not clear
  // a changed identity, including role/store drift on the same object.
  h.fixture.csvStatus=401;h.fixture.holdExport=true;
  const pending=h.run('biExport("orders")');pending.catch(()=>{});
  await new Promise(setImmediate);
  try{
   assert.equal(typeof h.fixture.releaseExport,"function",label);
   h.run(mutate);
  }finally{
   h.fixture.releaseExport?.();
   await pending;
  }
  assert.equal(h.run("!!user&&!!token"),true,label);
  assert.deepEqual(h.downloads,[],label);
  assert.equal(h.run("biExportBusy()"),false,label);
 }
});

test("obsolete order-status export cannot download or clear the replacement user's session",async()=>{
 const h=await harness("admin");
 h.run('state.biTab="orders"');
 await h.render("Reports");
 h.fixture.csvStatus=401;
 h.fixture.holdExport=true;
 const pending=h.run('biExport("orders")');pending.catch(()=>{});
 await new Promise(setImmediate);
 try{
  assert.equal(typeof h.fixture.releaseExport,"function");
  h.run('user={...user,id:987};token="replacement-session";state={biTab:"orders"};++renderId;');
  await h.render("Reports");
 }finally{
  h.fixture.releaseExport?.();
  await pending;
 }
 assert.equal(h.run("user.id"),987);
 assert.equal(h.run("token"),"replacement-session");
 assert.equal(h.run("biReportReady()"),true);
 assert.equal(h.run("biExportBusy()"),false);
 assert.deepEqual(h.downloads,[]);
});

test("procurement CSV is restricted to verified Purchasing reports and uses the applied server scope",async()=>{
 const admin=await harness("admin");
 admin.fixture.stores=[store,{id:2,name:"Historical store",location:"QA",active:0}];
 assert.doesNotMatch(await admin.render("Overview"),/Export procurement CSV/);
 admin.run('state.biRequestedFilters={start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:2}');
 assert.doesNotMatch(await admin.render("Reports"),/Export procurement CSV/);
 await assert.rejects(admin.run('biExport("procurement")'),/current verified Purchasing report/i);
 for(const section of ["orders","inventory","movements"]){
  await admin.action("bi-tab:"+section);
  assert.doesNotMatch(admin.run('document.querySelector("#biBreakdown").innerHTML'),/Export procurement CSV/);
 }
 await admin.action("bi-tab:purchasing");
 const panel=admin.run('document.querySelector("#biBreakdown").innerHTML');
 assert.match(panel,/data-act="bi-procurement-export"[^>]*>Export procurement CSV/);
 assert.match(panel,/Purchasing source totals/);
 assert.doesNotMatch(panel,/Open purchase orders/);
 admin.run('document.querySelector("#biReportFilters [name=category]").value="Tools";document.querySelector("#biReportFilters [name=store_id]").value="1";document.querySelector("#biReportFilters [name=start]").value="2027-01-01"');
 await admin.action("bi-procurement-export");
 const sent=admin.requests.filter(r=>r.endpoint.startsWith("/reports/export"));
 assert.equal(sent.length,1);
 assert.equal(sent[0].endpoint,"/reports/export/procurement");
 assert.equal(sent[0].method,"GET");
 assert.equal(sent[0].headers.Authorization,"Bearer test-only");
 assert.deepEqual(sent[0].query,{start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:"2"});
 assert.deepEqual(admin.downloads,["agrigrow-procurement.csv"]);
 assert.match(admin.run('document.querySelector("#biExportStatus").textContent'),/Procurement CSV download requested/);
 // A valid empty reporting period must retain the header-only CSV action.
 admin.run('state.biRequestedFilters={start:"2026-01-01",end:"2026-01-31",category:"Seeds"}');
 const empty=await admin.render("Reports");
 assert.match(empty,/No matching purchase orders/);
 assert.match(empty,/Export procurement CSV/);
 await admin.action("bi-procurement-export");
 assert.deepEqual(admin.requests.filter(r=>r.endpoint==="/reports/export/procurement").at(-1).query,{start:"2026-01-01",end:"2026-01-31",category:"Seeds"});
 assert.deepEqual(admin.downloads,["agrigrow-procurement.csv","agrigrow-procurement.csv"]);
 const manager=await harness("manager");
 assert.doesNotMatch(await manager.render("Overview"),/Export procurement CSV/);
 manager.run('state.biRequestedFilters={...biDefaultFilters(),store_id:2};state.biTab="purchasing"');
 const own=await manager.render("Reports");
 assert.match(own,/Open purchase orders/);
 assert.match(own,/Export procurement CSV/);
 await manager.action("bi-procurement-export");
 assert.equal(Object.hasOwn(manager.requests.find(r=>r.endpoint==="/reports/export/procurement").query,"store_id"),false);
 assert.deepEqual(manager.downloads,["agrigrow-procurement.csv"]);
 for(const role of ["farmer","staff"]){
  const denied=await harness(role);
  await assert.rejects(denied.action("bi-procurement-export"),/unavailable for your role/);
  assert.equal(denied.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,0);
 }
});

test("procurement CSV shares all export locks and never downloads after leaving and revisiting Purchasing",async()=>{
 const h=await harness("manager");
 h.run('state.biTab="purchasing"');
 await h.render("Reports");
 h.fixture.holdExport=true;
 const first=h.run('biExport("procurement")');first.catch(()=>{});
 await new Promise(setImmediate);
 try{
  assert.equal(typeof h.fixture.releaseExport,"function");
  assert.equal(h.run("biExportBusy()"),true);
  for(const op of ["export","bi-orders-export","bi-movements-export","bi-procurement-export"]){
   assert.equal(h.run(`document.querySelector('[data-act="${op}"]').disabled`),true);
  }
  for(const section of ["orders","movements","purchasing"]){
   await h.action("bi-tab:"+section);
   const kind=section==="purchasing"?"procurement":section;
   assert.match(h.run('document.querySelector("#biBreakdown").innerHTML'),new RegExp('data-act="bi-'+kind+'-export" disabled'));
   await h.run(`biExport("${kind}")`);
  }
  await h.run("biExport()");
  assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,1);
 }finally{
  h.fixture.releaseExport?.();
  await first;
 }
 assert.deepEqual(h.downloads,[]);
 assert.equal(h.run("biExportBusy()"),false);
 assert.equal(h.run(`document.querySelector('[data-act="bi-procurement-export"]').disabled`),false);
 await h.action("bi-procurement-export");
 assert.deepEqual(h.downloads,["agrigrow-procurement.csv"]);
 // All the existing export types also block a newly selected Purchasing tab.
 for(const [kind,section] of [["sales","sales"],["orders","orders"],["movements","movements"]]){
  await h.action("bi-tab:"+section);
  h.fixture.holdExport=true;
  const pending=h.run(`biExport("${kind}")`);pending.catch(()=>{});
  await new Promise(setImmediate);
  try{
   assert.equal(typeof h.fixture.releaseExport,"function",kind);
   await h.action("bi-tab:purchasing");
   assert.match(h.run('document.querySelector("#biBreakdown").innerHTML'),/data-act="bi-procurement-export" disabled/);
   const before=h.requests.length;
   await h.run('biExport("procurement")');
   assert.equal(h.requests.length,before);
  }finally{
   h.fixture.releaseExport?.();
   await pending;
  }
 }
 assert.deepEqual(h.downloads.filter(x=>x==="agrigrow-procurement.csv"),["agrigrow-procurement.csv"]);
});

test("procurement CSV rejects obsolete or malformed Purchasing reports, invalid responses and authorization failures",async()=>{
 const h=await harness("admin");
 h.fixture.stores=[store,{id:2,name:"Other store",location:"QA",active:1}];
 h.run('state.biRequestedFilters={...biDefaultFilters(),store_id:2};state.biTab="purchasing"');
 await h.render("Reports");
 h.fixture.holdExportBlob=true;
 const old=h.run('biExport("procurement")');old.catch(()=>{});
 await new Promise(setImmediate);
 try{
  assert.equal(typeof h.fixture.releaseExportBlob,"function");
  h.run('state.biRequestedFilters={start:"2026-12-17",end:"2026-12-17",category:"Seeds",store_id:1}');
  assert.match(await h.render("Reports"),/data-act="bi-procurement-export" disabled/);
  await h.run('biExport("procurement")');
  assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,1);
 }finally{
  h.fixture.releaseExportBlob?.();
  await old;
 }
 assert.deepEqual(h.downloads,[]);
 assert.equal(h.run("biExportBusy()"),false);
 h.fixture.dashboardReport={procurement:[{status:"Received",count:1,ordered:5,received:2}]};
 await assert.rejects(h.render("Reports"),/invalid or unreconciled totals/);
 await assert.rejects(h.run('biExport("procurement")'),/current authorized report/);
 h.fixture.dashboardReport={};h.fixture.wrongStoreEcho=true;
 await assert.rejects(h.render("Reports"),/does not match the requested filters/);
 await assert.rejects(h.run('biExport("procurement")'),/current authorized report/);
 assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,1);
 h.fixture.wrongStoreEcho=false;await h.render("Reports");
 for(const [settings,message] of [[{invalidCsv:true,csvStatus:200},/No file was downloaded/],[{invalidCsv:false,csvStatus:503},/CSV export failed/]]){
  Object.assign(h.fixture,settings);
  await h.run('biExport("procurement")');
  assert.deepEqual(h.downloads,[]);
  assert.match(h.run('document.querySelector("#biExportStatus").textContent'),message);
  assert.equal(h.run("biExportBusy()"),false);
 }
 h.fixture.csvStatus=200;
 await h.run('biExport("procurement")');
 assert.deepEqual(h.downloads,["agrigrow-procurement.csv"]);
 assert.equal(h.requests.filter(r=>r.endpoint==="/reports/export/procurement").at(-1).query.store_id,"1");
 h.fixture.csvStatus=401;
 await h.run('biExport("procurement")');
 assert.equal(h.run("user"),null);
 assert.equal(h.run("token"),null);
 assert.deepEqual(h.downloads,["agrigrow-procurement.csv"]);
});

test("procurement CSV requires the same verified Purchasing view identity, report and scope",async()=>{
 const cases=[
  ["role",'user.role="admin"'],
  ["store","user.store_id=2"],
  ["actor ID","user.id=987"],
  ["session",'token="replacement-session"'],
  ["applied filter",'state.filters.start="2025-01-01";state.report.start="2025-01-01"'],
  ["report data","state.report.procurement[0].received=6"],
  ["report replacement","state.report={...state.report}"],
 ];
 for(const [label,mutate] of cases){
  const h=await harness("manager");
  h.run('state.biTab="purchasing"');
  assert.match(await h.render("Reports"),/Export procurement CSV/,label);
  h.run(mutate);
  await assert.rejects(h.run('biExport("procurement")'),/current verified Purchasing report/i,label);
  assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,0,label);
 }
 for(const [label,mutate] of cases.slice(0,4)){
  const h=await harness("manager");
  h.run('state.biTab="purchasing"');await h.render("Reports");
  h.fixture.csvStatus=401;h.fixture.holdExport=true;
  const pending=h.run('biExport("procurement")');pending.catch(()=>{});
  await new Promise(setImmediate);
  try{
   assert.equal(typeof h.fixture.releaseExport,"function",label);
   h.run(mutate);
  }finally{
   h.fixture.releaseExport?.();
   await pending;
  }
  assert.equal(h.run("!!user&&!!token"),true,label);
  assert.deepEqual(h.downloads,[],label);
  assert.equal(h.run("biExportBusy()"),false,label);
 }
});


test("inventory CSV exports the current applied scope for managers and platform administrators, not local table refinements",async()=>{
 const manager=await harness("manager");
 assert.doesNotMatch(await manager.render("Overview"),/Export inventory CSV/);
 // The reporting date window contains no transactions; active stock is still
 // current and independent of the window. Managers cannot select a store.
 manager.run('state.biRequestedFilters={start:"2026-01-01",end:"2026-01-31",category:"Seeds",store_id:2}');
 assert.doesNotMatch(await manager.render("Reports"),/Export inventory CSV/);
 await assert.rejects(manager.run('biExport("inventory")'),/current verified Inventory report/i);
 for(const section of ["orders","purchasing","movements"]){
  await manager.action("bi-tab:"+section);
  assert.doesNotMatch(manager.run('document.querySelector("#biBreakdown").innerHTML'),/Export inventory CSV/);
 }
 await manager.action("bi-tab:inventory");
 const own=manager.run('document.querySelector("#biBreakdown").innerHTML');
 assert.match(own,/data-act="bi-inventory-export"[^>]*>Export inventory CSV/);
 assert.match(own,/Open inventory/);
 assert.match(own,/Rice &lt;unsafe&gt;/);
 assert.match(own,/Date filters do not affect current inventory/i);
 assert.match(own,/Local product search and stock-status refinements are not exported\./);
 assert.match(own,/fresh current stock, not a historical balance\./);
 // The visible table is narrowed to zero rows by its local search/status;
 // changing unapplied report fields must also leave the server scope intact.
 manager.run('document.querySelector("#biInventorySearch").value="absent";document.querySelector("#biStockFilter").value="healthy";document.querySelector("#biInventorySearch").oninput();document.querySelector("#biReportFilters [name=category]").value="Tools";document.querySelector("#biReportFilters [name=start]").value="2027-01-01"');
 assert.match(manager.run('document.querySelector("#biInventoryResult").textContent'),/^0 matching listings$/);
 await manager.action("bi-inventory-export");
 const ownCall=manager.requests.filter(r=>r.endpoint.startsWith("/reports/export"));
 assert.equal(ownCall.length,1);
 assert.equal(ownCall[0].endpoint,"/reports/export/inventory");
 assert.equal(ownCall[0].method,"GET");
 assert.equal(ownCall[0].headers.Authorization,"Bearer test-only");
 assert.deepEqual(ownCall[0].query,{start:"2026-01-01",end:"2026-01-31",category:"Seeds"});
 assert.deepEqual(manager.downloads,["agrigrow-inventory.csv"]);
 assert.match(manager.run('document.querySelector("#biExportStatus").textContent'),/Inventory CSV download requested/);

 const admin=await harness("admin");
 admin.fixture.stores=[store,{id:2,name:"Historical store",location:"QA",active:0}];
 assert.doesNotMatch(await admin.render("Overview"),/Export inventory CSV/);
 admin.run('state.biRequestedFilters={start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:2};state.biTab="inventory"');
 const selected=await admin.render("Reports");
 assert.match(selected,/Export inventory CSV/);
 assert.match(selected,/Active listings/);
 assert.match(selected,/Out of stock/);
 assert.match(selected,/Platform CSV contains category-level listing counts only\./);
 assert.doesNotMatch(selected,/id="biInventorySearch"|Open inventory|Rice &lt;unsafe&gt;/);
 admin.run('document.querySelector("#biReportFilters [name=store_id]").value="1";document.querySelector("#biReportFilters [name=category]").value="Tools"');
 await admin.action("bi-inventory-export");
 assert.deepEqual(admin.requests.filter(r=>r.endpoint==="/reports/export/inventory").at(-1).query,{start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:"2"});
 // A valid empty inventory scope retains the header-only CSV affordance.
 admin.run('state.biRequestedFilters={...biDefaultFilters(),category:"Tools"}');
 const empty=await admin.render("Reports");
 assert.match(empty,/No active listings in scope/);
 assert.match(empty,/Export inventory CSV/);
 await admin.action("bi-inventory-export");
 assert.deepEqual(admin.requests.filter(r=>r.endpoint==="/reports/export/inventory").at(-1).query,{start:"2000-01-01",end:"2099-12-31",category:"Tools"});
 assert.deepEqual(admin.downloads,["agrigrow-inventory.csv","agrigrow-inventory.csv"]);
 for(const role of ["farmer","staff"]){
  const denied=await harness(role);
  await assert.rejects(denied.action("bi-inventory-export"),/unavailable for your role/);
  assert.equal(denied.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,0);
 }
});

test("inventory CSV shares all five export locks and suppresses a stale download after leaving and returning",async()=>{
 const h=await harness("manager");
 h.run('state.biTab="inventory"');
 await h.render("Reports");
 h.fixture.holdExport=true;
 const first=h.run('biExport("inventory")');first.catch(()=>{});
 await new Promise(setImmediate);
 try{
  assert.equal(typeof h.fixture.releaseExport,"function");
  assert.equal(h.run("biExportBusy()"),true);
  for(const op of ["export","bi-movements-export","bi-orders-export","bi-procurement-export","bi-inventory-export"]){
   assert.equal(h.run(`document.querySelector('[data-act="${op}"]').disabled`),true,op);
  }
  for(const [kind,section] of [["orders","orders"],["movements","movements"],["procurement","purchasing"],["inventory","inventory"]]){
   await h.action("bi-tab:"+section);
   assert.match(h.run('document.querySelector("#biBreakdown").innerHTML'),new RegExp('data-act="bi-'+kind+'-export" disabled'));
   await h.run(`biExport("${kind}")`);
  }
  await h.run("biExport()");
  assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,1);
 }finally{
  h.fixture.releaseExport?.();
  await first;
 }
 assert.deepEqual(h.downloads,[]);
 assert.equal(h.run("biExportBusy()"),false);
 assert.equal(h.run('document.querySelector(\'[data-act="bi-inventory-export"]\').disabled'),false);
 await h.action("bi-inventory-export");
 assert.deepEqual(h.downloads,["agrigrow-inventory.csv"]);
 for(const [kind,section] of [["sales","sales"],["orders","orders"],["movements","movements"],["procurement","purchasing"]]){
  await h.action("bi-tab:"+section);
  h.fixture.holdExport=true;
  const pending=h.run(`biExport("${kind}")`);pending.catch(()=>{});
  await new Promise(setImmediate);
  try{
   assert.equal(typeof h.fixture.releaseExport,"function",kind);
   await h.action("bi-tab:inventory");
   assert.match(h.run('document.querySelector("#biBreakdown").innerHTML'),/data-act="bi-inventory-export" disabled/);
   const before=h.requests.length;
   await h.run('biExport("inventory")');
   assert.equal(h.requests.length,before);
  }finally{
   h.fixture.releaseExport?.();
   await pending;
  }
 }
 assert.deepEqual(h.downloads.filter(x=>x==="agrigrow-inventory.csv"),["agrigrow-inventory.csv"]);
});

test("inventory CSV rejects malformed stock reconciliation, mismatched scopes and obsolete or invalid responses",async()=>{
 const h=await harness("admin");
 h.fixture.stores=[store,{id:2,name:"Other store",location:"QA",active:1}];
 h.run('state.biRequestedFilters={...biDefaultFilters(),store_id:2};state.biTab="inventory"');
 await h.render("Reports");
 h.fixture.holdExportBlob=true;
 const old=h.run('biExport("inventory")');old.catch(()=>{});
 await new Promise(setImmediate);
 try{
  assert.equal(typeof h.fixture.releaseExportBlob,"function");
  h.run('state.biRequestedFilters={start:"2026-01-01",end:"2026-01-31",category:"Seeds",store_id:1}');
  assert.match(await h.render("Reports"),/data-act="bi-inventory-export" disabled/);
  await h.run('biExport("inventory")');
  assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,1);
 }finally{
  h.fixture.releaseExportBlob?.();
  await old;
 }
 assert.deepEqual(h.downloads,[]);
 assert.equal(h.run("biExportBusy()"),false);
 for(const invalid of [
  {inventory:null},
  {inventory:[{...product,reserved:6}]},
  {inventory:[{...product,available:2}]},
  {inventory:[product,product],low_stock:2},
  {inventory:[{...product,category:"Tools"}]},
  {low_stock:0}
 ]){
  h.fixture.dashboardReport=invalid;
  await assert.rejects(h.render("Reports"),/invalid or unreconciled totals/);
  await assert.rejects(h.run('biExport("inventory")'),/current authorized report/);
 }
 h.fixture.dashboardReport={};h.fixture.wrongStoreEcho=true;
 await assert.rejects(h.render("Reports"),/does not match the requested filters/);
 await assert.rejects(h.run('biExport("inventory")'),/current authorized report/);
 assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,1);
 h.fixture.wrongStoreEcho=false;await h.render("Reports");
 for(const [settings,message] of [[{invalidCsv:true,csvStatus:200},/No file was downloaded/],[{invalidCsv:false,csvStatus:503},/CSV export failed/],[{csvStatus:403},/CSV export failed/]]){
  Object.assign(h.fixture,settings);
  await h.run('biExport("inventory")');
  assert.deepEqual(h.downloads,[]);
  assert.match(h.run('document.querySelector("#biExportStatus").textContent'),message);
  assert.equal(h.run("biExportBusy()"),false);
 }
 h.fixture.csvStatus=200;
 await h.run('biExport("inventory")');
 assert.deepEqual(h.downloads,["agrigrow-inventory.csv"]);
 assert.equal(h.requests.filter(r=>r.endpoint==="/reports/export/inventory").at(-1).query.store_id,"1");
 h.fixture.csvStatus=401;
 await h.run('biExport("inventory")');
 assert.equal(h.run("user"),null);
 assert.equal(h.run("token"),null);
 assert.deepEqual(h.downloads,["agrigrow-inventory.csv"]);
});

test("inventory CSV verifies the rendered view identity and never lets an obsolete 401 invalidate a changed session",async()=>{
 const cases=[
  ["role",'user.role="admin"'],
  ["store","user.store_id=2"],
  ["actor ID","user.id=987"],
  ["session",'token="replacement-session"'],
  ["applied filter",'state.filters.start="2025-01-01";state.report.start="2025-01-01"'],
  ["stock data","state.report.inventory[0].available=12"],
  ["report replacement","state.report={...state.report}"]
 ];
 for(const [label,mutate] of cases){
  const h=await harness("manager");
  h.run('state.biTab="inventory"');
  assert.match(await h.render("Reports"),/Export inventory CSV/,label);
  h.run(mutate);
  await assert.rejects(h.run('biExport("inventory")'),/current verified Inventory report/i,label);
  assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,0,label);
 }
 for(const [label,mutate] of cases.slice(0,4)){
  const h=await harness("manager");
  h.run('state.biTab="inventory"');await h.render("Reports");
  h.fixture.csvStatus=401;h.fixture.holdExport=true;
  const pending=h.run('biExport("inventory")');pending.catch(()=>{});
  await new Promise(setImmediate);
  try{
   assert.equal(typeof h.fixture.releaseExport,"function",label);
   h.run(mutate);
  }finally{
   h.fixture.releaseExport?.();
   await pending;
  }
  assert.equal(h.run("!!user&&!!token"),true,label);
  assert.deepEqual(h.downloads,[],label);
  assert.equal(h.run("biExportBusy()"),false,label);
 }
});

test("audit history uses scoped server pages, applied filters and direct historical detail",async()=>{
 const h=await harness("manager");
 h.fixture.audits=[audit,...Array.from({length:55},(_,i)=>({...audit,id:800+i,ref:1000+i,reason:"Paging <unsafe>"})),
  {...audit,id:999,store_id:2,actor:"Other store private",reason:"Other tenant"}];
 const first=await h.render("Audit");
 assert.match(first,/Page 1 · 50 records on this page/);
 assert.match(first,/Paging &lt;unsafe&gt;/);
 assert.doesNotMatch(first,/Other store private|name="store_id"|data-act="mg-audit:701"/);
 assert.match(first,/Older events/);
 assert.deepEqual(h.requests.filter(r=>r.endpoint==="/audit/history").at(-1).query,{limit:"50"});
 const older=await h.action("mg-audit-older");
 assert.match(older,/Page 2 · 6 records on this page/);
 assert.match(older,/data-act="mg-audit:701"/);
 assert.match(older,/Newer events/);
 assert.doesNotMatch(older,/data-act="mg-audit:854"|data-act="mg-audit-older"/);
 assert.deepEqual(h.requests.filter(r=>r.endpoint==="/audit/history").at(-1).query,{limit:"50",before_id:"805"});
 await h.action("mg-audit-newer");
 assert.deepEqual(h.requests.filter(r=>r.endpoint==="/audit/history").at(-1).query,{limit:"50"});
 // Move away from newest again: applying a filter must clear the cursor.
 await h.action("mg-audit-older");
 await h.run('mgAuditApply({q:" QA reason ",entity:"Inventory",action:"Adjusted",start:"2026-12-17",end:"2026-12-17"})');
 assert.match(h.context.lastMarkup,/Page 1 · 1 record on this page/);
 assert.match(h.context.lastMarkup,/data-act="mg-audit:701"/);
 assert.doesNotMatch(h.context.lastMarkup,/data-act="mg-audit-older"|data-act="mg-audit-newer"|name="store_id"/);
 assert.deepEqual(h.requests.filter(r=>r.endpoint==="/audit/history").at(-1).query,
  {limit:"50",q:"QA reason",entity:"Inventory",action:"Adjusted",start:"2026-12-17",end:"2026-12-17"});
 const detail=await h.action("mg-audit:701");
 assert.match(detail,/Audit event #701/);
 assert.match(detail,/QA reason/);
 assert.equal(h.requests.at(-1).endpoint,"/audit/history/701");
 assert.equal(h.run("routePath()"),"#/audit-detail/701");
 assert.equal(h.run('applyRoute("#/audit-detail/701")'),true);
 assert.match(await h.render("Audit detail"),/Audit event #701/);
 await h.render("Audit");
 await assert.rejects(h.run('mgAuditApply({store_id:"2"})'),/scope is fixed/);
 await assert.rejects(h.run('mgAuditApply({start:"2026-12-18",end:"2026-12-01"})'),/date range/);
 await h.action("mg-clear:audit");
 assert.deepEqual(h.requests.filter(r=>r.endpoint==="/audit/history").at(-1).query,{limit:"50"});
 assert.equal(h.requests.filter(r=>r.endpoint==="/audit").length,0,"New audit UI must never request the legacy recent-300 list");
 const staff=await harness("staff");
 await assert.rejects(staff.render("Audit"),/Audit access/);
 assert.equal(staff.run('applyRoute("#/audit-detail/701")'),false);
 assert.equal(staff.requests.filter(r=>r.endpoint.startsWith("/audit/")).length,0);
});

test("audit admin filters, stale responses and missing or failed pages remain honest",async()=>{
 const h=await harness("admin");
 h.fixture.audits=[audit,{...audit,id:702,store_id:2,actor:"Other QA <unsafe>",reason:"Historical %_ reason"},
  {...audit,id:703,store_id:null,entity:"User",action:"Password changed",reason:"Platform event"}];
 let page=await h.render("Audit");
 assert.match(page,/name="store_id"/);
 assert.match(page,/<option value="2"/);
 assert.match(page,/Platform event/);
 await h.run('mgAuditApply({store_id:"2",q:"%_"})');
 assert.match(h.context.lastMarkup,/Other QA &lt;unsafe&gt;/);
 assert.doesNotMatch(h.context.lastMarkup,/Platform event|data-act="mg-audit:701"/);
 assert.deepEqual(h.requests.at(-1).query,{limit:"50",q:"%_",store_id:"2"});
 await h.run('mgAuditApply({q:"nothing"})');
 assert.match(h.context.lastMarkup,/No matching audit events/);
 h.fixture.wrongAuditEcho=true;
 page=await h.render("Audit");
 assert.match(page,/invalid or mismatched audit page/);
 assert.doesNotMatch(page,/No matching audit events|data-act="mg-audit:/);
 h.fixture.wrongAuditEcho=false;h.fixture.invalidAudit=true;
 assert.match(await h.render("Audit"),/Could not load audit history/);
 h.fixture.invalidAudit=false;h.fixture.failAudit=true;
 page=await h.render("Audit");
 assert.match(page,/Could not load audit history: Audit unavailable/);
 assert.doesNotMatch(page,/No matching audit events|data-act="mg-audit:/);
 h.fixture.failAudit=false;

 // Older asynchronous report must not repopulate the active cursor/options.
 h.fixture.holdAudit=true;
 const obsolete=h.run('mgAuditApply({store_id:"1"})');
 await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseAudit,"function");
 await h.run('mgAuditApply({store_id:"2"})');
 const latest=JSON.parse(h.run("JSON.stringify(mgAuditState().loaded)"));
 h.fixture.releaseAudit();await obsolete;
 assert.deepEqual(JSON.parse(h.run("JSON.stringify(mgAuditState().loaded)")),latest);
 assert.equal(h.run("mgAuditState().filters.store_id"),"2");
 await h.action("mg-audit-refresh");
 assert.deepEqual(h.requests.at(-1).query,{limit:"50",store_id:"2"});
});


test("manager operational dashboard uses scoped task counts, real stock and pending records",async()=>{
 const h=await harness("manager");
 h.fixture.dashboardOrders=[orderFixture(7,{status:"Submitted"}),orderFixture(4,{status:"Confirmed"}),orderFixture(6,{status:"Ready"}),completed,orderFixture(9,{status:"Cancelled"})];
 h.fixture.dashboardReport={procurement:[{status:"Draft",count:9,ordered:10,received:0},{status:"Approved",count:2,ordered:5,received:0},{status:"Partial",count:1,ordered:5,received:2},{status:"Received",count:5,ordered:5,received:5}]};
 const html=await h.render("Overview");
 assert.match(html,/Active listings<\/p><strong>1<\/strong>/);
 assert.match(html,/Low-stock listings<\/p><strong>1<\/strong>/);
 assert.match(html,/Pending orders<\/p><strong>3<\/strong>/);
 assert.match(html,/Open purchase orders<\/p><strong>3<\/strong>/);
 assert.match(html,/Rice &lt;unsafe&gt;/);
 assert.doesNotMatch(html,/Rice <unsafe>|Synthetic address|Synthetic contact/);
 assert.match(html,/data-act="mg-stock:101"/);
 const queue=html.slice(html.indexOf("Store order queue"),html.indexOf("bi-overview-report-metrics"));
 assert.deepEqual([...queue.matchAll(/data-act="order:(\d+)"/g)].map(x=>x[1]),["7","4","6"]);
 assert.doesNotMatch(queue,/ORD-0202|ORD-0009/);
 assert.ok(html.indexOf("Stock risks")<html.indexOf("Net sales trend"));
 assert.ok(html.indexOf("Store order queue")<html.indexOf("Net sales trend"));
 assert.match(html,/data-act="newpo"/);
 assert.match(html,/data-act="bi-open:sales"/);
 assert.equal(h.requests.some(x=>x.endpoint==="/admin/stores"),false);
 assert.equal(Object.hasOwn(h.requests.find(x=>x.endpoint==="/reports").query,"store_id"),false);
 const admin=await harness("admin"), a=await admin.render("Overview");
 assert.match(a,/Platform overview/);assert.match(a,/Store administration/);
 assert.doesNotMatch(a,/bi-task-metrics|data-act="newpo"|Store order queue/);
 assert.equal(admin.requests.some(x=>x.endpoint.startsWith("/orders")),false);
});

test("store dashboard uses one bounded unfiltered queue page and global pending counts for both roles",async()=>{
 const statuses=[...Array(13).fill("Submitted"),...Array(9).fill("Confirmed"),...Array(8).fill("Ready"),...Array(4).fill("Completed"),...Array(2).fill("Cancelled")];
 const records=statuses.map((status,i)=>orderFixture(1000+i,{status,completed_at:status==="Completed"?date:null,
  contact:"Synthetic customer "+i,fulfillment:"Delivery",address:"Synthetic address"}));
 for(const role of ["manager","staff"]){
  const h=await harness(role);h.fixture.dashboardOrders=records;
  h.run('orderUIState().filters={status:"Completed",q:"old filter"};orderUIState().historyPage=3');
  const before=h.requests.length;
  const html=await h.render("Overview");
  assert.match(html,/Pending orders<\/p><strong>30<\/strong>/);
  assert.match(html,/<span>New orders<\/span><strong>13<\/strong>/);
  assert.match(html,/<span>To prepare<\/span><strong>9<\/strong>/);
  assert.match(html,/<span>Ready for handover<\/span><strong>8<\/strong>/);
  assert.match(html,/Showing 5 of 30 pending orders/);
  assert.deepEqual([...html.matchAll(/data-act="order:(\d+)"/g)].map(x=>Number(x[1])),[1012,1011,1010,1009,1008],
    "Priority chooses Submitted tasks before globally newer statuses; only five preview links");
  assert.doesNotMatch(html,/Synthetic customer|Synthetic address/);
  const reads=h.requests.slice(before).filter(x=>x.endpoint.startsWith("/orders"));
  assert.deepEqual(reads.map(x=>[x.method,x.endpoint,x.query]),[["GET","/orders/queue",
    {status:"All",search:"",start:"",end:"",fulfillment:"",payment:"",page:"1"}]]);
  assert.equal(h.run("orderUIState().historyPage"),3);
  assert.deepEqual(JSON.parse(h.run("JSON.stringify(orderUIState().filters)")),{status:"Completed",q:"old filter"});
 }
});

test("store dashboard fails closed on malformed bounded queue envelopes without fallback or loss of independent tasks",async()=>{
 const records=Array.from({length:18},(_,i)=>orderFixture(2000+i,{status:i<11?"Submitted":"Ready"}));
 const corrupt=[
  x=>({...x,store_id:2}), x=>({...x,total:x.total+1}),x=>({...x,page:2}),
  x=>({...x,page_size:11}),x=>({...x,items:x.items.slice(0,9)}),
  x=>({...x,filters:{...x.filters,status:"Ready"}}),
  x=>({...x,counts:{...x.counts,Submitted:0}}),
  x=>({...x,items:[...x.items].reverse()}),
  x=>({...x,items:[{...x.items[0],store_id:2},...x.items.slice(1)]}),
  x=>({...x,items:[{...x.items[0],lines:[]},...x.items.slice(1)]})
 ];
 for(const role of ["manager","staff"]){
  const h=await harness(role);h.fixture.dashboardOrders=records;
  for(const transform of corrupt){
   const before=h.requests.length;
   h.fixture.modifyQueuePage=transform;
   const html=await h.render("Overview");
   assert.match(html,/Pending orders<\/p><strong>Unavailable<\/strong>/);
   assert.match(html,/Order queue unavailable/);
   assert.doesNotMatch(html,/No pending orders|data-act="order:|ORD-20[0-9]+/);
   assert.match(html,/Active listings<\/p><strong>1<\/strong>/);
   assert.match(html,/Open purchase orders<\/p><strong>1<\/strong>/);
   const reads=h.requests.slice(before).filter(x=>x.endpoint.startsWith("/orders"));
   assert.deepEqual(reads.map(x=>[x.method,x.endpoint]),[["GET","/orders/queue"]]);
  }
  delete h.fixture.modifyQueuePage;
  const restored=await h.render("Overview");
  assert.match(restored,/Pending orders<\/p><strong>18<\/strong>/);
  assert.equal([...restored.matchAll(/data-act="order:(\d+)"/g)].length,5);
 }
});

test("manager dashboard distinguishes failed, malformed and out-of-scope queue from verified empty",async()=>{
 const h=await harness("manager");
 for(const rows of [{bad:true},[{...order,store_id:2}],[{...order,status:"Unknown"}]]){
  h.fixture.dashboardOrders=rows;
  const html=await h.render("Overview");
  assert.match(html,/Pending orders<\/p><strong>Unavailable<\/strong>/);
  assert.match(html,/Order queue unavailable/);
  assert.doesNotMatch(html,/No pending orders|data-act="order:/);
 }
 h.fixture.orderQueueFailure=true;
 assert.match(await h.render("Overview"),/Order queue unavailable/);
 h.fixture.orderQueueFailure=false;
 h.fixture.dashboardOrders=[completed];
 const empty=await h.render("Overview");
 assert.match(empty,/Pending orders<\/p><strong>0<\/strong>/);
 assert.match(empty,/No pending orders/);
 assert.doesNotMatch(empty,/Order queue unavailable/);
 h.fixture.dashboardReport={inventory:null,procurement:null};
 const invalid=await h.render("Overview");
 assert.match(invalid,/Active listings<\/p><strong>Unavailable<\/strong>/);
 assert.match(invalid,/Low-stock listings<\/p><strong>Unavailable<\/strong>/);
 assert.match(invalid,/Open purchase orders<\/p><strong>Unavailable<\/strong>/);
 assert.match(invalid,/Stock data unavailable/);
 assert.match(invalid,/Purchase order data unavailable/);
 assert.doesNotMatch(invalid,/No matching purchase orders/);
 h.fixture.dashboardReport={procurement:[{status:"Approved",count:2,ordered:1,received:2}]};
 assert.match(await h.render("Overview"),/Purchase order data unavailable/);
});


test("staff operational dashboard uses only authorized current tasks, active stock and receipt queues",async()=>{
 const h=await harness("staff");
 const costless=Object.fromEntries(Object.entries(po).filter(([k])=>k!=="cost"));
 h.fixture.dashboardInventory=[product,{...product,id:102,name:"Healthy active",on_hand:15,available:13},{...product,id:103,name:"Inactive risk",active:0}];
 h.fixture.dashboardOrders=[orderFixture(7,{status:"Submitted"}),orderFixture(4,{status:"Confirmed"}),orderFixture(6,{status:"Ready"}),completed,orderFixture(9,{status:"Cancelled"})];
 h.fixture.dashboardPurchaseOrders=[{...costless,id:411,status:"Draft",received:0},{...costless,id:412,status:"Approved",received:0,product:"Approved <unsafe>",supplier:"Private supplier name"},{...costless,id:413,status:"Partial"},{...costless,id:414,status:"Received",received:5}];
 const html=await h.render("Overview");
 assert.match(html,/Active listings<\/p><strong>2<\/strong>/);
 assert.match(html,/Low-stock listings<\/p><strong>1<\/strong>/);
 assert.match(html,/Pending orders<\/p><strong>3<\/strong>/);
 assert.match(html,/Open purchase orders<\/p><strong>2<\/strong>/);
 assert.match(html,/Stock risks/);
 assert.match(html,/Store order queue/);
 assert.match(html,/Purchase orders awaiting receipt/);
 assert.match(html,/Rice &lt;unsafe&gt;/);
 assert.match(html,/Approved &lt;unsafe&gt;/);
 assert.match(html,/data-act="mg-stock:101"/);
 assert.doesNotMatch(html,/Healthy active|Inactive risk|data-act="mg-stock:(102|103)"|Synthetic address|Synthetic contact/);
 assert.deepEqual([...html.matchAll(/data-act="order:(\d+)"/g)].map(x=>x[1]).sort(),["4","6","7"]);
 assert.match(html,/data-act="(?:po|receive):412"/);
 assert.match(html,/data-act="(?:po|receive):413"/);
 assert.doesNotMatch(html,/data-act="(?:po|receive):(411|414)"|data-act="(?:newpo|approve:|bi-open:|mg-adjust:|nav:Reports|nav:Audit|nav:Staff|nav:Users)/);
 const receipt=html.slice(html.indexOf("Purchase orders awaiting receipt"));
 assert.doesNotMatch(receipt,/₱|Unit cost|Total cost|Purchase cost|Private supplier name|data-act="approve:/i);
 const requests=h.requests.filter(x=>x.method==="GET"&&!["/config","/me"].includes(x.endpoint));
 assert.deepEqual(requests.map(x=>x.endpoint).sort(),["/inventory","/orders/queue","/purchase-orders"]);
 assert.ok(requests.every(x=>!Object.hasOwn(x.query,"store_id")));
});

test("staff dashboard failure and invalid scope cannot masquerade as zero or expose neighboring-store records",async()=>{
 const h=await harness("staff");
 const costless=Object.fromEntries(Object.entries(po).filter(([k])=>k!=="cost"));
 const inventory=[product], orders=[order], pos=[costless];
 const cases=[
  ["inventoryFailure","dashboardInventory",[{...product,store_id:2,name:"Foreign stock"}],/Active listings<\/p><strong>Unavailable<\/strong>/,/Stock data unavailable/,/No stock alerts|Foreign stock|data-act="mg-stock:101"/],
  ["orderQueueFailure","dashboardOrders",[{...order,store_id:2}],/Pending orders<\/p><strong>Unavailable<\/strong>/,/Order queue unavailable/,/No pending orders|data-act="order:201"/],
  ["purchaseOrdersFailure","dashboardPurchaseOrders",[{...costless,store_id:2,supplier:"Foreign supplier"}],/Open purchase orders<\/p><strong>Unavailable<\/strong>/,/Purchase order data unavailable/,/No open purchase orders|No purchase orders awaiting receipt|Foreign supplier|data-act="(?:po|receive):401"/]
 ];
 for(const [flag,field,foreign,metric,unavailable,hidden] of cases){
   h.fixture.dashboardInventory=inventory;h.fixture.dashboardOrders=orders;h.fixture.dashboardPurchaseOrders=pos;
   h.fixture[flag]=true;
   let html=await h.render("Overview");
   assert.match(html,metric);assert.match(html,unavailable);assert.doesNotMatch(html,hidden);
   // Independent source failure leaves each unaffected task count truthful.
   const unaffected=[...(field==="dashboardInventory"?[]:["Active listings","Low-stock listings"]),...(field==="dashboardOrders"?[]:["Pending orders"]),...(field==="dashboardPurchaseOrders"?[]:["Open purchase orders"])];
   for(const name of unaffected)assert.ok(html.includes(name+"</p><strong>1</strong>"),name+" should retain its verified count");
   h.fixture[flag]=false;
   for(const invalid of [foreign,{bad:true}]){
    h.fixture[field]=invalid;html=await h.render("Overview");
    assert.match(html,metric);assert.match(html,unavailable);assert.doesNotMatch(html,hidden);
    for(const name of unaffected)assert.ok(html.includes(name+"</p><strong>1</strong>"),name+" should retain its verified count");
   }
 }
 h.fixture.dashboardInventory=[{...product,active:2}];h.fixture.dashboardOrders=[order];h.fixture.dashboardPurchaseOrders=[{...costless,status:"Approved",received:6}];
 const corrupt=await h.render("Overview");
 assert.match(corrupt,/Stock data unavailable/);assert.match(corrupt,/Purchase order data unavailable/);
 h.fixture.dashboardPurchaseOrders=[{...costless,status:"Received",received:2}];
 assert.match(await h.render("Overview"),/Purchase order data unavailable/);
 h.fixture.dashboardInventory=[];h.fixture.dashboardOrders=[completed];h.fixture.dashboardPurchaseOrders=[{...costless,status:"Received",received:5}];
 const empty=await h.render("Overview");
 for(const metric of ["Active listings","Low-stock listings","Pending orders","Open purchase orders"]){
  assert.ok(empty.includes(metric+"</p><strong>0</strong>"),metric+" should show verified zero");
 }
 assert.match(empty,/No stock alerts|No active listings/);
 assert.match(empty,/No pending orders/);
 assert.match(empty,/No open purchase orders|No purchase orders awaiting receipt|No purchase orders due/);
 assert.doesNotMatch(empty,/Unavailable|data-act="(?:mg-stock|order|po|receive):/);
});

test("admin overview shows the verified point-in-time health check, store activation records and scoped aggregate report",async()=>{
 const h=await harness("admin");
 h.fixture.dashboardHealth={status:"ok",database:"supabase"};
 h.fixture.stores=[store,{id:2,name:"Inactive <unsafe>",location:"Private location",active:0},{id:3,name:"Third store",location:"QA",active:1}];
 const overview=await h.render("Overview");
 assert.match(overview,/Platform overview/);
 assert.match(overview,/Platform health/);
 assert.match(overview,/Database check passed/);
 assert.match(overview,/Supabase/);
 assert.match(overview,/Store administration/);
 assert.match(overview,/Registered stores<\/span><strong>3<\/strong>/);
 assert.match(overview,/Active<\/span><strong>2<\/strong>/);
 assert.match(overview,/Inactive<\/span><strong>1<\/strong>/);
 assert.match(overview,/Inactive &lt;unsafe&gt;/);
 assert.match(overview,/data-act="mg-store:2"/);
 assert.match(overview,/data-act="nav:Stores"/);
 assert.match(overview,/All stores \(aggregate\)/);
 assert.match(overview,/Net sales/);
 assert.match(overview,/Low-stock listings<\/p><strong>1<\/strong>/);
 assert.match(overview,/data-act="bi-open:movements"/);
 assert.doesNotMatch(overview,/Synthetic address|Synthetic contact|QA Staff|Rice &lt;unsafe&gt;|data-act="nav:Inventory"|Health check unavailable|Store information unavailable|Aggregate report unavailable/);
 const requests=h.requests.filter(x=>x.method==="GET"&&!["/config","/me"].includes(x.endpoint));
 assert.deepEqual(requests.map(x=>x.endpoint).sort(),["/admin/stores","/health","/reports"]);
 assert.deepEqual(requests.find(x=>x.endpoint==="/reports").query,{start:"2000-01-01",end:"2099-12-31",category:""});
 // Inactive stores are real directory records, not presumed pending applications.
 const storeDetail=await h.action("mg-store:2");
 assert.equal(h.run("page"),"Store detail");
 assert.match(storeDetail,/Inactive &lt;unsafe&gt;/);
 await h.render("Overview");
 await h.action("bi-open:sales");
 assert.equal(h.run("page"),"Reports");
 assert.equal(Object.hasOwn(h.requests.filter(x=>x.endpoint==="/reports").at(-1).query,"store_id"),false);
});

test("admin overview keeps independent data surfaces truthful after failures, invalid data and retries",async()=>{
 const h=await harness("admin");
 h.fixture.healthFailure=true;
 let overview=await h.render("Overview");
 assert.match(overview,/Health check unavailable/);
 assert.doesNotMatch(overview,/Database check passed/);
 assert.match(overview,/Registered stores<\/span><strong>1<\/strong>/);
 assert.match(overview,/Low-stock listings<\/p><strong>1<\/strong>/);
 h.fixture.healthFailure=false;
 for(const invalid of [null,{}, {status:"ok",database:"unknown"}, {status:"error",database:"sqlite"}]){
  h.fixture.dashboardHealth=invalid;
  overview=await h.render("Overview");
  assert.match(overview,/Health check unavailable/);
  assert.doesNotMatch(overview,/Database check passed/);
 }
 h.fixture.dashboardHealth={status:"ok",database:"sqlite"};
 h.fixture.storeListFailure=true;
 overview=await h.render("Overview");
 assert.match(overview,/Database check passed/);
 assert.match(overview,/Local SQLite|SQLite/);
 assert.match(overview,/Store information unavailable/);
 assert.doesNotMatch(overview,/No registered stores|Registered stores<\/span><strong>0<\/strong>/);
 assert.match(overview,/Low-stock listings<\/p><strong>1<\/strong>/);
 h.fixture.storeListFailure=false;
 for(const invalid of [{bad:true},[{...store,active:2}],[{...store,id:"not-a-store"}],[{...store,name:null}],[store,{...store,name:"Duplicate ID"}]]){
  h.fixture.stores=invalid;
  overview=await h.render("Overview");
  assert.match(overview,/Store information unavailable/);
  assert.doesNotMatch(overview,/No registered stores|Registered stores<\/span><strong>0<\/strong>|data-act="mg-store:/);
 }
 h.fixture.stores=[];
 overview=await h.action("reload");
 assert.match(overview,/No registered stores/);
 assert.match(overview,/Registered stores<\/span><strong>0<\/strong>/);
 assert.doesNotMatch(overview,/Store information unavailable/);
 h.fixture.stores=[store];
 h.fixture.reportFailure=true;
 overview=await h.render("Overview");
 assert.match(overview,/Aggregate report unavailable/);
 assert.doesNotMatch(overview,/Low-stock listings<\/p><strong>|Net sales trend/);
 assert.match(overview,/Database check passed/);
 assert.match(overview,/Registered stores<\/span><strong>1<\/strong>/);
 h.fixture.reportFailure=false;
 for(const invalid of [{sales:null},{trend:null},{orders:null},{inventory:null},{procurement:null},{low_stock:99}]){
  h.fixture.dashboardReport=invalid;
  overview=await h.render("Overview");
  assert.match(overview,/Aggregate report unavailable/);
  assert.doesNotMatch(overview,/Net sales trend/);
  assert.match(overview,/Database check passed/);
  assert.match(overview,/Registered stores<\/span><strong>1<\/strong>/);
 }
 h.fixture.dashboardReport={};
 h.fixture.wrongStoreEcho=true;
 overview=await h.render("Overview");
 assert.match(overview,/Aggregate report unavailable/);
 assert.match(overview,/Database check passed/);
 assert.match(overview,/Store administration/);
 h.fixture.wrongStoreEcho=false;
 h.fixture.dashboardReport={sales:0,trend:[],orders:[],inventory:[],procurement:[],low_stock:0};
 overview=await h.action("reload");
 assert.match(overview,/Low-stock listings<\/p><strong>0<\/strong>/);
 assert.match(overview,/No completed sales data/);
 assert.doesNotMatch(overview,/Aggregate report unavailable/);
 for(const role of ["manager","staff"]){
  const scoped=await harness(role);
  const html=await scoped.render("Overview");
  assert.doesNotMatch(html,/Platform health|Store administration/);
  assert.ok(!scoped.requests.some(x=>["/health","/admin/stores","/admin/users"].includes(x.endpoint)));
 }
});

// The supplier directory combines two independently scoped snapshots. Test the
// exact handoff-derived measures without treating an unavailable PO read as zero.
const supplierDirectory=[
 {...supplier},
 {...supplier,id:302,name:"Another supplier",contact:"Another contact",lead_days:0},
 {...supplier,id:303,name:"First supplier <unsafe>",contact:"Retired <unsafe>",active:0}
];
const supplierActionIds=html=>[...html.matchAll(/data-act="mg-supplier:(\d+)"/g)].map(m=>Number(m[1])).sort((a,b)=>a-b);
const supplierRow=(html,id)=>[...html.matchAll(/<tr(?:\s[^>]*)?>[\s\S]*?<\/tr>/g)].map(m=>m[0]).find(row=>row.includes('data-act="mg-supplier:'+id+'"'));
const supplierCells=(html,id)=>[...supplierRow(html,id).matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].map(m=>m[1].replace(/<[^>]+>/g,"").trim());
function supplierMetric(html,label,value){
 const labelMarkup="<span[^>]*>\\s*"+label+"\\s*<\\/span>";
 assert.match(html,new RegExp(labelMarkup+"\\s*<strong[^>]*>\\s*"+value+"\\s*<\\/strong>","i"));
}
test("supplier directory metrics reconcile canonical purchase statuses and Manila delivery date",async()=>{
 const h=await harness("manager");fixProcurementClock(h);
 h.fixture.suppliers=supplierDirectory;
 h.fixture.dashboardPurchaseOrders=purchaseList;
 const markup=await h.render("Suppliers");
 assert.match(markup,/mg-supplier-overview/);
 supplierMetric(markup,"Active suppliers",2);
 supplierMetric(markup,"Open purchase orders",5);
 supplierMetric(markup,"On-time delivery","Unavailable");
 supplierMetric(markup,"Delayed orders",3);
 assert.deepEqual(supplierActionIds(markup),[301,302,303]);
 // Inactive suppliers keep historical and currently outstanding POs. Drafts,
 // received, due-today and future POs must not count as delayed.
 assert.deepEqual(supplierCells(markup,301).slice(3,5),["3","2"]);
 assert.deepEqual(supplierCells(markup,302).slice(3,5),["1","0"]);
 assert.deepEqual(supplierCells(markup,303).slice(3,5),["1","1"]);
 assert.match(supplierRow(markup,303),/Inactive/);
 assert.match(supplierRow(markup,303),/Retired &lt;unsafe&gt;/);
 assert.match(markup,/data-act="nav:Purchase orders"/);
 assert.match(markup,/data-act="newsupplier"/);
 assert.doesNotMatch(markup,/₱|92%|Reliable|Under review|NaN/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
 assert.ok(h.requests.filter(r=>["/suppliers","/purchase-orders"].includes(r.endpoint)).every(r=>!Object.hasOwn(r.query,"store_id")));
 fixProcurementClock(h,"2026-12-19T15:59:59Z");
 const beforeMidnight=await h.render("Suppliers");
 supplierMetric(beforeMidnight,"Delayed orders",2);
 assert.deepEqual(supplierCells(beforeMidnight,303).slice(3,5),["1","0"]);
});

test("supplier directory filters preserve store-wide metrics and distinguish matching and empty states",async()=>{
 const h=await harness("manager");fixProcurementClock(h);
 h.fixture.suppliers=supplierDirectory;h.fixture.dashboardPurchaseOrders=purchaseList;
 const all=await h.render("Suppliers");
 assert.deepEqual(supplierActionIds(all),[301,302,303]);
 h.run('Object.assign(mgFilter("suppliers"),{q:"another contact",status:"1"})');
 const filtered=await h.render("Suppliers");
 assert.deepEqual(supplierActionIds(filtered),[302]);
 supplierMetric(filtered,"Active suppliers",2);
 supplierMetric(filtered,"Open purchase orders",5);
 supplierMetric(filtered,"Delayed orders",3);
 h.run('mgFilter("suppliers").status="0"');
 const noMatch=await h.render("Suppliers");
 assert.match(noMatch,/No matching suppliers/i);
 assert.doesNotMatch(noMatch,/No suppliers yet|data-act="mg-supplier:/i);
 h.run('managementState().filters.suppliers={}');
 h.fixture.suppliers=[];h.fixture.dashboardPurchaseOrders=[];
 const empty=await h.render("Suppliers");
 assert.match(empty,/No suppliers yet/i);
 assert.doesNotMatch(empty,/No matching suppliers|data-act="mg-supplier:/i);
 supplierMetric(empty,"Active suppliers",0);
 supplierMetric(empty,"Open purchase orders",0);
 supplierMetric(empty,"Delayed orders",0);
 supplierMetric(empty,"On-time delivery","Unavailable");
});

test("invalid or unavailable PO snapshots leave verified supplier maintenance and honest metrics intact",async()=>{
 const h=await harness("manager");fixProcurementClock(h);
 h.fixture.suppliers=supplierDirectory;
 h.fixture.dashboardPurchaseOrders=purchaseList;
 supplierMetric(await h.render("Suppliers"),"Open purchase orders",5);
 const invalid=[{bad:true},[null],
  [purchaseList[0],{...purchaseList[1],store_id:2,supplier:"Foreign private supplier"}],
  [{...purchaseList[0],supplier_id:999,supplier:"Unmatched private supplier"}],
  [purchaseList[0],{...purchaseList[0]}],
  [{...purchaseList[0],eta:"2026-02-30"}],
  [{...purchaseList[0],received:6}],
  [{...purchaseList[0],status:"In transit"}],
  [{...purchaseList[0],cost:-1}]];
 const assertUnavailable=markup=>{
  supplierMetric(markup,"Active suppliers",2);
  supplierMetric(markup,"Open purchase orders","Unavailable");
  supplierMetric(markup,"Delayed orders","Unavailable");
  supplierMetric(markup,"On-time delivery","Unavailable");
  assert.deepEqual(supplierActionIds(markup),[301,302,303]);
  for(const id of [301,302,303])assert.deepEqual(supplierCells(markup,id).slice(3,5),["Unavailable","Unavailable"]);
  assert.match(markup,/data-act="reload"/);
  assert.match(markup,/data-act="newsupplier"/);
  assert.doesNotMatch(markup,/Foreign private supplier|Unmatched private supplier|data-act="po:/);
 };
 for(const payload of invalid){h.fixture.dashboardPurchaseOrders=payload;assertUnavailable(await h.render("Suppliers"));}
 h.fixture.purchaseOrdersFailure=true;assertUnavailable(await h.render("Suppliers"));
 h.fixture.purchaseOrdersFailure=false;h.fixture.dashboardPurchaseOrders=[];
 const verifiedEmpty=await h.render("Suppliers");
 supplierMetric(verifiedEmpty,"Open purchase orders",0);
 supplierMetric(verifiedEmpty,"Delayed orders",0);
 for(const id of [301,302,303])assert.deepEqual(supplierCells(verifiedEmpty,id).slice(3,5),["0","0"]);
});

test("malformed or foreign supplier directory fails closed and reload recovers real records",async()=>{
 const h=await harness("manager",{hash:"#/suppliers",bootstrapOnly:true,session:"fixture-existing"});
 h.run("farmerBind=orderBind=managementBind=biBind=procurementBind=commonBind=()=>{}");
 const main=()=>h.run('document.querySelector("#main").innerHTML');
 await h.run('action("reload")');
 assert.match(main(),/Supply &lt;unsafe&gt;/);
 const invalid=[{bad:true},[null],
  [supplier,{...supplier,id:999,store_id:2,name:"Foreign private supplier"}],
  [supplier,{...supplier,name:"Duplicate supplier"}],
  [{...supplier,id:0}],[{...supplier,id:Number.MAX_SAFE_INTEGER+1}],
  [{...supplier,store_id:"1"}],[{...supplier,name:" "}],
  [{...supplier,contact:{email:"private"}}],[{...supplier,lead_days:-1}],
  [{...supplier,lead_days:1.5}],[{...supplier,active:"1"}]];
 for(const payload of invalid){
  h.fixture.suppliers=payload;await h.run('action("reload")');
  assert.match(main(),/supplier.*unavailable/i);
  assert.match(main(),/role="alert"/);
  assert.match(main(),/data-act="reload"/);
  assert.doesNotMatch(main(),/Foreign private supplier|Duplicate supplier|Supply &lt;unsafe&gt;|No suppliers yet|data-act="mg-supplier:/);
 }
 h.fixture.supplierFailure=true;await h.run('action("reload")');
 assert.match(main(),/supplier.*unavailable/i);
 assert.match(main(),/data-act="reload"/);
 h.fixture.supplierFailure=false;h.fixture.suppliers=[supplier];h.fixture.dashboardPurchaseOrders=[po];
 await h.run('action("reload")');
 assert.match(main(),/Supply &lt;unsafe&gt;/);
 assert.doesNotMatch(main(),/role="alert"/);
 assert.match(main(),/data-act="mg-supplier:301"/);
});

test("supplier detail keeps contact and edit available during PO outage; invalid directory cannot enter detail or form",async()=>{
 const h=await harness("manager");
 h.fixture.purchaseOrdersFailure=true;
 const detail=await h.action("mg-supplier:301");
 assert.match(detail,/Supply &lt;unsafe&gt;/);
 assert.match(detail,/QA contact/);
 assert.match(detail,/data-act="editsupplier:301"/);
 assert.match(detail,/purchase order.*unavailable|unavailable.*purchase order/i);
 assert.match(detail,/data-act="reload"/);
 assert.doesNotMatch(detail,/PO-0401|No records yet/);
 const form=await h.action("editsupplier:301");
 assert.match(form,/value="QA contact"/);
 h.fixture.suppliers=[{...supplier,store_id:2,name:"Foreign private supplier"}];
 for(const act of ["mg-supplier:301","editsupplier:301"]){
  await assert.rejects(h.action(act),/supplier.*unavailable/i);
 }
 for(const role of ["staff","farmer","admin"]){
  const other=await harness(role);
  assert.equal(other.run('applyRoute("#/suppliers")'),false);
  assert.equal(other.run('applyRoute("#/supplier-detail/301")'),false);
  assert.equal(other.run('applyRoute("#/supplier-form/301")'),false);
  await assert.rejects(other.action("mg-supplier:301"),/Store manager access is required/);
  assert.ok(other.requests.every(r=>r.endpoint!=="/suppliers"));
 }
});

// Product S02/S03: list counters describe the store snapshot, never sample
// products, inferred supplier relationships or fabricated creation dates.
const catalogRows=[
 {...product},
 {...stockList[1],price:12501},
 {...stockList[2],price:50},
 {...stockList[3],price:0,category:"Retired <unsafe>",unit:"kg"},
 {...product,id:105,sku:"HIST-5",name:"Historical price boundary",category:"Tools",unit:"pc",price:250000,on_hand:7,reserved:1,available:6}
];
const catalogActionIds=html=>[...html.matchAll(/data-act="mg-listing:(\d+)"/g)].map(m=>Number(m[1]));
const catalogRow=(html,id)=>[...html.matchAll(/<tr(?:\s[^>]*)?>[\s\S]*?<\/tr>/g)].map(m=>m[0]).find(row=>row.includes('data-act="mg-listing:'+id+'"'));
const catalogCells=(html,id)=>[...catalogRow(html,id).matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].map(m=>m[1].replace(/<[^>]+>/g,"").trim());
function catalogMetric(html,label,value){
 assert.match(html,new RegExp("<span[^>]*>\\s*"+label+"\\s*<\\/span>\\s*<strong[^>]*>\\s*"+value+"\\s*<\\/strong>","i"));
}
function catalogFilters(h,values){
 h.context.catalogFilterFixture=values;
 h.run('managementState().filters.catalog={...catalogFilterFixture}');
}
test("catalog metrics and explicit listing/stock columns use only verified store rows",async()=>{
 const h=await harness("manager");h.fixture.dashboardInventory=catalogRows;
 const markup=await h.render("Catalog");
 assert.match(markup,/<h1[^>]*>Product catalog<\/h1>/);
 assert.match(markup,/mg-catalog-overview/);
 for(const [label,value] of [["Total products",5],["Categories",3],["Suppliers linked","Unavailable"],["Added this month","Unavailable"]])catalogMetric(markup,label,value);
 const headers=[...markup.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map(m=>m[1]);
 assert.deepEqual(headers,["SKU","Product","Category","Unit / pack","Selling price","On hand","Reserved","Available","Reorder level","Listing status","Stock status","Action"]);
 assert.deepEqual(catalogActionIds(markup).sort((a,b)=>a-b),[101,102,103,104,105]);
 assert.deepEqual(catalogCells(markup,101).slice(0,4),["SEED-1","Rice &lt;unsafe&gt;","Seeds","bag"]);
 assert.deepEqual(catalogCells(markup,101).slice(5,11),["5","2","3","4","Active","Low stock"]);
 assert.match(catalogRow(markup,102),/In stock/);
 assert.match(catalogRow(markup,103),/Out of stock/);
 assert.deepEqual(catalogCells(markup,104).slice(9,11),["Inactive","Not monitored"]);
 assert.match(catalogRow(markup,104),/Retired &lt;unsafe&gt;/);
 assert.match(markup,/data-act="newlisting"/);
 for(const id of [101,102,103,104,105])assert.match(catalogRow(markup,id),new RegExp('data-act="edit:'+id+'"'));
 for(const field of ["q","category","unit","min_price","max_price","active","status","sort"])assert.match(markup,new RegExp('name="'+field+'"'));
 assert.ok(h.requests.every(r=>r.method==="GET"));
 assert.ok(h.requests.filter(r=>r.endpoint==="/inventory").every(r=>!Object.hasOwn(r.query,"store_id")));
 assert.ok(!h.requests.some(r=>r.endpoint==="/suppliers"),"Missing supplier-to-listing relationships must not be inferred from a directory fetch");
});

test("catalog exact inclusive PHP price ranges compose with search, category, unit, status and sorting",async()=>{
 const h=await harness("manager");h.fixture.dashboardInventory=catalogRows;
 const apply=async(values,ids)=>{
  catalogFilters(h,values);
  const markup=await h.render("Catalog");
  assert.deepEqual(catalogActionIds(markup),ids);
  catalogMetric(markup,"Total products",5);catalogMetric(markup,"Categories",3);
  return markup;
 };
 await apply({min_price:"125.00",max_price:"125.01",sort:"price-up"},[101,102]);
 await apply({min_price:"125.00",max_price:"125.01",sort:"price-down"},[102,101]);
 await apply({min_price:"125.01",max_price:"125.01"},[102]);
 await apply({min_price:"0.50",max_price:"0.50"},[103]);
 await apply({max_price:"0"},[104]);
 await apply({min_price:"125.01",sort:"price-up"},[102,105]);
 await apply({q:"Healthy",category:"Tools",unit:"pc",min_price:"125",max_price:"2500",active:"1",status:"In stock",sort:"price-up"},[102]);
 await apply({q:"SEED",category:"Seeds",unit:"bag",min_price:"0",max_price:"125",active:"1",status:"Low stock"},[101]);
 await apply({active:"0",max_price:"0"},[104]);
 await apply({status:"Inactive"},[104]);
 await apply({active:"1",max_price:"0"},[]);
 assert.match(h.context.lastMarkup,/No matching listings\./);
 await h.action("mg-clear:catalog");
 assert.deepEqual(catalogActionIds(await h.render("Catalog")).sort((a,b)=>a-b),[101,102,103,104,105]);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("catalog invalid price inputs hide actionable rows and remain distinct from verified empty or filtered lists",async()=>{
 const h=await harness("manager");h.fixture.dashboardInventory=catalogRows;
 for(const filters of [
  {min_price:"125.01",max_price:"125.00"},
  {min_price:"0.001"},
  {min_price:"1e2"},
  {min_price:"-1"},
  {max_price:"abc"},
  {max_price:"90071992547409.92"},
  {min_price:"1,250.00"},
  {min_price:"<unsafe>"}
 ]){
  catalogFilters(h,filters);
  const invalid=await h.render("Catalog");
  assert.match(invalid,/Enter valid PHP prices with at most two decimal places, and a minimum no greater than the maximum\./);
  assert.match(invalid,/Invalid price range/);
  assert.doesNotMatch(invalid,/data-act="(?:mg-listing|edit):|No matching listings|No product listings yet/);
  catalogMetric(invalid,"Total products",5);
 }
 catalogFilters(h,{q:"missing SKU",min_price:"0"});
 const noMatch=await h.render("Catalog");
 assert.match(noMatch,/No matching listings\./);
 assert.doesNotMatch(noMatch,/Invalid price range|No product listings yet|data-act="mg-listing:/);
 catalogFilters(h,{});
 h.fixture.dashboardInventory=[];
 const empty=await h.render("Catalog");
 assert.match(empty,/No product listings yet\./);
 assert.doesNotMatch(empty,/Invalid price range|No matching listings|data-act="mg-listing:/);
 for(const label of ["Total products","Categories"])catalogMetric(empty,label,0);
 for(const label of ["Suppliers linked","Added this month"])catalogMetric(empty,label,"Unavailable");
});

test("catalog direct detail and edit form reject invalid or foreign inventory snapshots; staff stay read-only",async()=>{
 const h=await harness("manager");
 assert.match(await h.action("mg-listing:101"),/Rice &lt;unsafe&gt;/);
 assert.match(await h.action("edit:101"),/id="mg-listing-form"/);
 for(const payload of [
  [{...product,store_id:2,name:"Foreign private product"}],
  [product,{...product,name:"Duplicate private product"}],
  [{...product,price:-1}],
  [{...product,available:6}]
 ]){
  h.fixture.dashboardInventory=payload;
  for(const act of ["mg-listing:101","edit:101","newlisting"]){
   await assert.rejects(h.action(act),/inventory data unavailable/i);
  }
 }
 h.fixture.dashboardInventory=[product];
 assert.match(await h.action("mg-listing:101"),/Rice &lt;unsafe&gt;/);
 assert.match(await h.action("edit:101"),/id="mg-listing-form"/);
 for(const role of ["staff","farmer","admin"]){
  const other=await harness(role);
  assert.equal(other.run('applyRoute("#/catalog")'),false);
  assert.equal(other.run('applyRoute("#/listing-form/101")'),false);
  await assert.rejects(other.action("nav:Catalog"),/unavailable|access|required|denied/i);
  await assert.rejects(other.action("newlisting"),/Store manager access is required/i);
  await assert.rejects(other.action("edit:101"),/Store manager access is required/i);
  if(role==="staff"){
   const inventory=await other.render("Inventory");
   assert.doesNotMatch(inventory,/data-act="(?:edit:|newlisting|adjust:)/);
   const detail=await other.action("mg-stock:101");
   assert.match(detail,/Rice &lt;unsafe&gt;/);
   assert.doesNotMatch(detail,/data-act="(?:edit:|newlisting|adjust:)/);
  }
 }
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("catalog active listing editor explains and explicitly acknowledges deactivation",async()=>{
 const h=await harness("manager");
 const editor=await h.action("edit:101");
 assert.match(editor,/name="confirm_inactive"/);
 assert.match(editor,/value="yes"/);
 assert.match(editor,/new order|new purchase|farmer/i);
 assert.match(editor,/histor|existing/i);
 assert.match(editor,/name="active"/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("catalog live filter refresh removes previous rows on bad input and restores verified results",async()=>{
 const h=await harness("manager");h.fixture.dashboardInventory=catalogRows;
 await h.render("Catalog");
 const table=()=>h.run('document.querySelector(\'[data-mg-table="catalog"]\').innerHTML');
 const count=()=>h.run('document.querySelector(\'[data-mg-count="catalog"]\').textContent');
 catalogFilters(h,{min_price:"125.00",max_price:"125.01",sort:"price-up"});
 h.run('mgRefresh("catalog")');assert.deepEqual(catalogActionIds(table()),[101,102]);assert.match(count(),/2 records/);
 catalogFilters(h,{min_price:"125.01",max_price:"125.00"});
 h.run('mgRefresh("catalog")');assert.deepEqual(catalogActionIds(table()),[]);assert.match(count(),/Invalid price range/);
 assert.match(table(),/Enter valid PHP prices/);
 catalogFilters(h,{q:"missing SKU"});
 h.run('mgRefresh("catalog")');assert.match(table(),/No matching listings\./);assert.match(count(),/0 records/);
 catalogFilters(h,{});h.run('mgRefresh("catalog")');
 assert.deepEqual(catalogActionIds(table()).sort((a,b)=>a-b),[101,102,103,104,105]);assert.match(count(),/5 records/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("listing deactivation is not sent without explicit acknowledgement even if native form validation passes",async()=>{
 const h=await harness("manager");
 await h.action("edit:101");
 const events={},selectionEvents={},submitButton=node(),error=node(),confirmation=node(),checkbox=node(),selection=node();
 const listingForm=form({name:product.name,sku:product.sku,category:product.category,unit:product.unit,price:"125.00",threshold:"4",active:"1"});
 selection.value="1";selection.addEventListener=(type,fn)=>{selectionEvents[type]=fn};
 checkbox.checked=false;checkbox.value="yes";checkbox.disabled=true;
 confirmation.hidden=true;confirmation.querySelector=s=>s==='[name="confirm_inactive"]'?checkbox:null;
 listingForm.elements=[selection,checkbox,submitButton];listingForm.isConnected=true;
 listingForm.addEventListener=(type,fn)=>{events[type]=fn};
 listingForm.querySelector=s=>({
  '[name="active"]':selection,
  "#mg-inactive-confirmation":confirmation,
  'button[type="submit"]':submitButton,
  "[data-mg-error]":error
 })[s]||null;
 const main={querySelector:s=>s==="#mg-listing-form"?listingForm:null,querySelectorAll:()=>[]};
 const originalQuery=h.context.document.querySelector;
 h.context.document.querySelector=s=>s==="#main"?main:originalQuery.call(h.context.document,s);
 h.run("managementBind()");
 assert.equal(confirmation.hidden,true);assert.equal(checkbox.disabled,true);
 selection.value="0";listingForm._values.active="0";selectionEvents.change();
 assert.equal(confirmation.hidden,false);assert.equal(checkbox.disabled,false);assert.equal(checkbox.required,true);
 // The mocked reportValidity deliberately succeeds to exercise the explicit
 // JavaScript guard as a second line of defence before a PATCH can be sent.
 await events.submit({preventDefault(){}});
 assert.match(error.textContent,/Confirm the deactivation impact/i);
 assert.equal(h.requests.filter(r=>r.method==="PATCH").length,0);
 assert.ok(!h.run("mgListingPending()"));
 checkbox.checked=true;
 selection.value="1";listingForm._values.active="1";selectionEvents.change();
 assert.equal(confirmation.hidden,true);assert.equal(checkbox.disabled,true);assert.equal(checkbox.checked,false);
 selection.value="0";listingForm._values.active="0";selectionEvents.change();
 assert.equal(confirmation.hidden,false);assert.equal(checkbox.checked,false);
 checkbox.checked=true;listingForm._values.confirm_inactive="yes";
 // A stale form must never submit on another page.
 h.run('page="Catalog"');await events.submit({preventDefault(){}});
 assert.equal(h.requests.filter(r=>r.method==="PATCH").length,0);
 h.run('page="Listing form"');
 // The VM fixture intentionally fails unexpected mutation requests. A valid
 // acknowledgement reaches the existing scoped endpoint exactly once and
 // retains the uncertainty recovery state instead of inventing success.
 await events.submit({preventDefault(){}});
 const writes=h.requests.filter(r=>r.method==="PATCH");
 assert.equal(writes.length,1);assert.equal(writes[0].endpoint,"/listings/101");
 assert.deepEqual(JSON.parse(writes[0].body),{price:12500,threshold:4,active:0,expected:{price:12500,threshold:4,active:1}});
 assert.match(h.context.lastMarkup,/Listing change not confirmed/);
});

test("catalog price display and range maintain adjacent centavos at the maximum safe value",async()=>{
 const h=await harness("manager");
 h.fixture.dashboardInventory=[
  {...product,price:Number.MAX_SAFE_INTEGER},
  {...product,id:106,sku:"ADJ-6",name:"One cent lower",price:Number.MAX_SAFE_INTEGER-1},
  {...product,id:107,sku:"HALF-7",name:"Half peso",price:50},
  {...product,id:108,sku:"TWELVE-8",name:"Twelve pesos",price:1200}
 ];
 catalogFilters(h,{min_price:"90071992547409.90",max_price:"90071992547409.91",sort:"price-up"});
 let markup=await h.render("Catalog");
 assert.deepEqual(catalogActionIds(markup),[106,101]);
 assert.equal(catalogCells(markup,106)[4],"₱90,071,992,547,409.90");
 assert.equal(catalogCells(markup,101)[4],"₱90,071,992,547,409.91");
 catalogFilters(h,{min_price:"90071992547409.91",max_price:"90071992547409.91"});
 markup=await h.render("Catalog");assert.deepEqual(catalogActionIds(markup),[101]);
 catalogFilters(h,{min_price:".5",max_price:".5"});
 markup=await h.render("Catalog");assert.deepEqual(catalogActionIds(markup),[107]);
 catalogFilters(h,{min_price:"12.",max_price:"12."});
 markup=await h.render("Catalog");assert.deepEqual(catalogActionIds(markup),[108]);
});

// S16: fixture records share the production order/line schema and represent
// only scoped snapshots, not real customer or transaction data.
function orderFixture(id,options={}){
 const {line={},...fields}=options;
 const o={...order,id,...fields};
 const l={...order.lines[0],id:id+1000,order_id:id,...line};
 return {...o,lines:[l]};
}
const queueOrders=[
 orderFixture(211,{status:"Submitted",contact:"QA <unsafe> contact",created:"2026-12-19T15:59:59Z",updated:"2026-12-19T15:59:59Z"}),
 orderFixture(212,{status:"Submitted",farmer_id:5,created:"2026-12-19T16:00:00Z",updated:"2026-12-19T16:00:00Z"}),
 orderFixture(213,{status:"Confirmed",fulfillment:"Delivery",address:"Synthetic delivery address"}),
 orderFixture(214,{status:"Ready",fulfillment:"Delivery",address:"Synthetic delivery address",payment_status:"Paid"}),
 orderFixture(215,{status:"Completed",completed_at:date,payment_status:"Paid"}),
 orderFixture(216,{status:"Cancelled",line:{name:"Cancelled <unsafe> item",sku:"CANCEL-1"}})
];
const queueRow=(html,id)=>[...html.matchAll(/<tr(?:\s[^>]*)?>[\s\S]*?<\/tr>/g)].map(match=>match[0]).find(row=>row.includes('data-act="order:'+id+'"'));
function queueCard(html,status,label,count){
 const markup=[...html.matchAll(/<button\b[\s\S]*?<\/button>/g)].map(m=>m[0]).find(card=>card.includes('data-ou-status="'+status+'"'));
 assert.ok(markup,"Missing order status shortcut: "+status);
 assert.match(markup,new RegExp(label,"i"));
 assert.match(markup,new RegExp("<strong[^>]*>\\s*"+count+"\\s*<\\/strong>"));
}
function queueFilters(h,filters){
 h.context.orderFilterFixture=filters;
 h.run('orderUIState().filters={...orderFilterFixture}');
}
const queueActionIds=html=>[...new Set([...html.matchAll(/data-act="order:(\d+)"/g)].map(m=>Number(m[1])))].sort((a,b)=>a-b);

test("store order queue cards count actual scoped statuses and retain independent fulfillment and payment",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role);h.fixture.dashboardOrders=queueOrders;
  const html=await h.render("Orders");
  for(const [status,label,count] of [["Submitted","Awaiting confirmation",2],["Confirmed","Processing",1],["Ready","Ready for handover",1],["Completed","Completed",1]])queueCard(html,status,label,count);
  assert.deepEqual(queueActionIds(html),[211,212,213,214,215,216]);
  assert.match(queueRow(html,214),/Ready/);
  assert.match(queueRow(html,214),/Delivery/);
  assert.match(queueRow(html,214),/Paid/);
  assert.match(queueRow(html,216),/Cancelled/);
  assert.match(html,/Order tracking/i);
  assert.doesNotMatch(html,/Synthetic delivery address|QA &lt;unsafe&gt; contact/,"Queue should not display contact/address");
  assert.ok(h.requests.every(r=>r.method==="GET"));
  assert.ok(h.requests.some(r=>r.endpoint==="/orders/queue"));
  assert.equal(h.requests.filter(r=>r.endpoint==="/orders").length,0);
  assert.ok(h.requests.filter(r=>r.endpoint==="/orders/queue").every(r=>!Object.hasOwn(r.query,"store_id")));
  if(role==="staff")assert.doesNotMatch(html,/data-act="return:|data-act="neworder/);
 }
});

test("order queue filters intersect and use Manila calendar days; invalid dates remove actionable rows",async()=>{
 const h=await harness("manager");h.fixture.dashboardOrders=queueOrders;
 const apply=async(filters,expected)=>{
  queueFilters(h,filters);
  const html=await h.render("Orders");
  assert.deepEqual(queueActionIds(html),expected);
  if(!(filters.from&&filters.to&&filters.from>filters.to)){
   queueCard(html,"Submitted","Awaiting confirmation",2);
   queueCard(html,"Confirmed","Processing",1);
  }
  return html;
 };
 await apply({status:"Submitted"},[211,212]);
 await apply({q:"  qa <unsafe> contact ",status:"Submitted"},[211]);
 await apply({status:"Ready",fulfillment:"Delivery",payment:"Paid"},[214]);
 await apply({status:"Confirmed",fulfillment:"Delivery",payment:"Paid"},[]);
 await apply({from:"2026-12-19",to:"2026-12-19",status:"Submitted"},[211]);
 await apply({from:"2026-12-20",to:"2026-12-20",status:"Submitted"},[212]);
 const invalid=await apply({from:"2026-12-20",to:"2026-12-19"},[]);
 assert.match(invalid,/Start date must not be after end date|Invalid date range/i);
 assert.doesNotMatch(invalid,/No orders match|No orders yet\./i);
 const nomatch=await apply({q:"not a real order"},[]);
 assert.match(nomatch,/No orders match|No matching orders/i);
 queueFilters(h,{});h.fixture.dashboardOrders=[];
 const empty=await h.render("Orders");
 assert.match(empty,/No orders yet/i);
 assert.doesNotMatch(empty,/No orders match|No matching orders|Invalid date range/i);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("order snapshot validation rejects duplicates, corrupt totals, invalid line references and unknown workflow states",async()=>{
 const h=await harness("manager",{demo:false});
 const first=queueOrders[0];
 const invalid=[
  null,{orders:[first]},[null],[first,first],[{...first,id:0}],[{...first,id:Number.MAX_SAFE_INTEGER+1}],
  [{...first,store_id:2,contact:"Foreign private contact"}],[{...first,farmer_id:0}],
  [{...first,status:"Dispatched"}],[{...first,fulfillment:"Courier"}],[{...first,payment_method:"Card"}],[{...first,payment_status:"Refunded"}],
  [{...first,total:-1}],[{...first,total:25001}],[{...first,total:"25000"}],[{...first,created:"not-a-date"}],
  [{...first,updated:null}],[{...first,status:"Completed",completed_at:null}],[{...first,contact:null}],
  [{...first,created:"2026-12-17T01:00:00"}],[{...first,created:"2026-12-17"}],
  [{...first,lines:[]}],[{...first,lines:[{...first.lines[0],order_id:999}]}],
  [{...first,lines:[{...first.lines[0],listing_id:0}]}],
  [{...first,lines:[{...first.lines[0],qty:0}]}],
  [{...first,lines:[{...first.lines[0],qty:1.5}]}],
  [{...first,lines:[{...first.lines[0],price:-1}]}],
  [{...first,lines:[{...first.lines[0],returned:3}]}],
  [{...first,total:50000,lines:[first.lines[0],first.lines[0]]}],
  [first,{...queueOrders[1],lines:[{...queueOrders[1].lines[0],id:first.lines[0].id}]}]
 ];
 h.context.validOrders=queueOrders;
 assert.equal(h.run("orderUIValid(validOrders)"),true);
 for(const payload of invalid){
  h.context.invalidOrders=payload;
  assert.equal(h.run("orderUIValid(invalidOrders)"),false,JSON.stringify(payload));
  h.fixture.dashboardOrders=payload;
  await assert.rejects(h.render("Orders"),/order.*unavailable|invalid.*order/i);
  assert.equal(h.run("state.orders==null||state.orders.length===0"),true,"Invalid read must clear stale orders");
 }
 h.fixture.dashboardOrders=queueOrders;
 assert.deepEqual(queueActionIds(await h.render("Orders")),[211,212,213,214,215,216]);
});

test("order read validates manager and staff store scope and farmers' own orders, including direct actions",async()=>{
 for(const role of ["manager","staff","farmer"]){
  const h=await harness(role);
  const foreign=role==="farmer"?{...order,farmer_id:99}:{...order,store_id:99};
  h.fixture.dashboardOrders=[foreign];
  await assert.rejects(h.render("Orders"),/order.*unavailable|invalid.*order/i);
  await assert.rejects(h.action("order:201"),/order.*unavailable|invalid.*order/i);
  if(role!=="farmer")await assert.rejects(h.action("transition:201:handover"),/order.*unavailable|invalid.*order/i);
  h.fixture.dashboardOrders=role==="farmer"?[order,{...completed,store_id:2}]:[order,completed];
  const html=await h.render("Orders");
  assert.ok(html.includes("ORD-0201"));
  assert.ok(html.includes("ORD-0202"));
  const detail=await h.action("order:202");
  if(role!=="manager")assert.doesNotMatch(detail,/data-act="return:/);
  if(role==="farmer")assert.doesNotMatch(detail,/data-act="transition:\d+:(?:confirm|prepare|handover|payment)/);
  assert.ok(h.requests.every(r=>r.method==="GET"));
 }
 const admin=await harness("admin");
 await assert.rejects(admin.action("order:201"),/unavailable/i);
 assert.ok(admin.requests.every(r=>!r.endpoint.startsWith("/orders")));
});

test("selected detail and action read only the requested order, never the complete queue",async()=>{
 for(const role of ["farmer","manager","staff"]){
  const h=await harness(role);
  h.fixture.dashboardOrders=[order,completed,{id:999,contact:"Unrelated invalid order"}];
  h.fixture.orderQueueFailure=true;
  const markup=await h.action("order:201");
  assert.match(markup,/ORD-0201/);assert.doesNotMatch(markup,/Unrelated invalid order|ORD-0202/);
  assert.equal(h.run("state.orders.length"),1);
  assert.equal(h.run("state.orders[0].id"),201);
  if(role==="farmer")await h.action("order-refresh");
  else await h.action("transition:201:handover");
  const reads=h.requests.filter(r=>r.endpoint.startsWith("/orders"));
  assert.deepEqual(reads.map(r=>[r.method,r.endpoint]),[["GET","/orders/201"],["GET","/orders/201"]]);
  assert.ok(reads.every(r=>Object.keys(r.query).length===0));
 }
});

test("selected order validates exact record identity, scope, fields and consistency; 404 stays generic",async()=>{
 const h=await harness("manager");
 const invalid=[
  null,[order],{...order,id:202},{...order,store_id:99,contact:"Foreign private contact"},
  {...order,total:order.total-1},{...order,unexpected:"Private receipt detail"},
  Object.fromEntries(Object.entries(order).filter(([k])=>k!=="notes")),
  {...order,updated:"2020-01-01T00:00:00Z"},
  {...order,lines:[{...order.lines[0],order_id:202}]},
  {...order,lines:[{...order.lines[0],returned:1}]},
  {...order,lines:[{...order.lines[0],private:"Private receipt detail"}]}
 ];
 for(const record of invalid){
  h.fixture.selectedOrder=record;
  await assert.rejects(h.action("order:201"),/Order data unavailable/i);
  assert.equal(h.run("state.orders"),null);
 }
 delete h.fixture.selectedOrder;
 h.fixture.selectedOrderFailure=true;h.fixture.selectedOrderFailureStatus=404;
 const missing=await h.action("order:201");
 assert.match(missing,/Order unavailable/);assert.match(missing,/data-act="orderqueue"/);
 assert.doesNotMatch(missing,/Synthetic private upstream detail|ORD-0201|data-act="transition:|data-act="return:/);
 assert.equal(h.run("state.orders"),null);
 assert.ok(h.requests.filter(r=>r.endpoint.startsWith("/orders")).every(r=>r.endpoint==="/orders/201"&&r.method==="GET"));
});

test("selected order reload with upstream failure discards previous detail and restores only verified data",async()=>{
 const h=await harness("manager",{hash:"#/order-detail/201",bootstrapOnly:true,session:"fixture-existing"});
 h.run("farmerBind=orderBind=managementBind=biBind=procurementBind=commonBind=()=>{}");
 const main=()=>h.run('document.querySelector("#main").innerHTML');
 await h.run('action("reload")');
 assert.match(main(),/ORD-0201/);
 h.fixture.selectedOrderFailure=true;
 await h.run('action("reload")');
 assert.match(main(),/data-act="reload"/);
 assert.doesNotMatch(main(),/ORD-0201|data-act="transition:/);
 assert.equal(h.run("state.orders"),null);
 delete h.fixture.selectedOrderFailure;
 await h.run('action("reload")');
 assert.match(main(),/ORD-0201/);
 assert.equal(h.run("state.orders[0].id"),201);
 assert.ok(h.requests.filter(r=>r.endpoint.startsWith("/orders")).every(r=>r.endpoint==="/orders/201"&&r.method==="GET"));
});

test("late selected order cannot replace a newer selection or populate a changed session",async()=>{
 const h=await harness("manager");
 await h.action("order:201");
 h.fixture.holdSelectedOrder=true;
 const delayed=h.run("orderScreen()");
 assert.equal(typeof h.fixture.releaseSelectedOrder,"function");
 await h.action("order:202");h.fixture.releaseSelectedOrder();
 assert.equal(await delayed,null);
 assert.equal(h.run("state.orders[0].id"),202);
 h.fixture.holdSelectedOrder=true;
 const previousSession=h.run("orderScreen()");
 h.run("user={...user};state={}");
 h.fixture.releaseSelectedOrder();
 assert.equal(await previousSession,null);
 assert.equal(h.run("state.orders"),undefined);
});

test("farmer history requests bounded verified pages, clamps refresh and intersects server filters",async()=>{
 const h=await harness("farmer");
 const records=Array.from({length:13},(_,i)=>orderFixture(900+i,{
  status:i===0?"Completed":i===1?"Cancelled":i===2?"Confirmed":"Ready",
  store_id:i%2+1,completed_at:i===0?date:null,
  line:{name:"QA history "+i,sku:"HIST-"+i,returned:i===0?1:0}
 })).reverse();
 h.fixture.dashboardOrders=records;
 let html=await h.render("Orders");
 assert.deepEqual(queueActionIds(html),Array.from({length:10},(_,i)=>903+i));
 assert.match(html,/Showing 1–10 of 13 matching orders · 13 total/);
 assert.match(html,/Page 1 of 2/);
 assert.equal(Number(h.requests.filter(r=>r.endpoint==="/orders/history").at(-1).query.page||1),1);
 assert.equal(h.requests.filter(r=>r.endpoint==="/orders"&&r.method==="GET").length,0);
 for(const [status,label,count] of [["","All orders",13],["Confirmed","Confirmed",1],["Ready","Ready for handover",10],["Cancelled","Cancelled",1]])queueCard(html,status,label,count);
 h.run("orderUIState().historyPage=2");
 html=await h.render("Orders");
 assert.deepEqual(queueActionIds(html),[900,901,902]);
 assert.match(html,/Showing 11–13 of 13 matching orders/);
 const detail=await h.action("order:900");
 assert.match(detail,/ou-farmer-items/);assert.doesNotMatch(detail,/<table/);
 assert.match(detail,/Accepted returns/);assert.match(detail,/Contact the store to ask about a return/);
 assert.match(detail,/Refund information is not captured/);
 assert.match(detail,/data-act="order-refresh"/);
 assert.doesNotMatch(detail,/data-act="return:|data-act="transition:/);
 assert.deepEqual(queueActionIds(await h.action("orderqueue")),[900,901,902]);
 queueFilters(h,{status:"Confirmed",q:"HIST-2"});
 html=await h.render("Orders");assert.deepEqual(queueActionIds(html),[902]);
 assert.equal(h.requests.filter(r=>r.endpoint==="/orders/history").at(-1).query.status,"Confirmed");
 assert.equal(h.requests.filter(r=>r.endpoint==="/orders/history").at(-1).query.search,"HIST-2");
 assert.doesNotMatch(html,/data-ou-page=/);assert.equal(h.run("orderUIState().historyPage"),1);
 queueFilters(h,{status:"Cancelled",q:"not found"});
 assert.match(await h.render("Orders"),/No orders match your filters/);
 queueFilters(h,{from:"2026-12-20",to:"2026-12-19"});
 assert.match(await h.render("Orders"),/Invalid date range/);
 h.fixture.dashboardOrders=[];queueFilters(h,{});
 assert.match(await h.render("Orders"),/No orders yet/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("farmer history traverses a large bounded own-order result and applies literal filters with Philippine dates",async()=>{
 const h=await harness("farmer");
 const records=Array.from({length:123},(_,i)=>orderFixture(1200+i,{
  status:i%3===0?"Confirmed":"Ready",store_id:i%2+1,
  fulfillment:i%2?"Delivery":"Pickup",address:i%2?"Synthetic address":"",
  payment_status:i%4===1?"Paid":"Unpaid",created:i%2?"2026-12-19T16:00:00Z":"2026-12-19T15:59:59Z",
  updated:i%2?"2026-12-19T16:00:00Z":"2026-12-19T15:59:59Z",
  line:{sku:"LITERAL%_SKU-"+i,name:"Synthetic product "+i}
 }));
 h.fixture.dashboardOrders=records;
 const expected=[...records].sort((a,b)=>b.id-a.id),seen=[];
 for(let offset=0;offset<expected.length;offset+=10){
  h.run("orderUIState().historyPage="+(offset/10+1));
  const markup=await h.render("Orders");
  const ids=[...markup.matchAll(/data-act="order:(\d+)"/g)].map(m=>Number(m[1]));
  assert.deepEqual(ids,expected.slice(offset,offset+10).map(o=>o.id));seen.push(...ids);
 }
 assert.equal(new Set(seen).size,123);
 queueFilters(h,{status:"Confirmed",q:"literal%_sku",fulfillment:"Delivery",payment:"Paid",from:"2026-12-20",to:"2026-12-20"});
 const matching=records.filter(o=>o.status==="Confirmed"&&o.fulfillment==="Delivery"&&o.payment_status==="Paid");
 h.run("orderUIState().historyPage=1");
 const scoped=await h.render("Orders");
 assert.deepEqual(queueActionIds(scoped),matching.map(o=>o.id));
 const request=h.requests.filter(r=>r.endpoint==="/orders/history").at(-1);
 assert.equal(request.query.status,"Confirmed");assert.equal(request.query.search,"literal%_sku");
 assert.equal(request.query.start,"2026-12-20");assert.equal(request.query.end,"2026-12-20");
 assert.equal(request.query.fulfillment,"Delivery");assert.equal(request.query.payment,"Paid");
 assert.equal(h.requests.filter(r=>r.endpoint==="/orders").length,0,"Ordinary list navigation must not fall back to complete history");
 assert.ok(h.requests.every(r=>r.method==="GET"));
});
test("farmer history rejects inconsistent metadata, scope, order and filter echoes without an unbounded fallback",async()=>{
 const h=await harness("farmer");
 h.fixture.dashboardOrders=Array.from({length:13},(_,i)=>orderFixture(950+i,{status:"Ready"}));
 const malformed=[
  x=>({...x,farmer_id:999}),x=>({...x,total:-1}),x=>({...x,total:14}),
  x=>({...x,counts:{...x.counts,Ready:12}}),x=>({...x,counts:{...x.counts,Unknown:0}}),
  x=>({...x,count:x.total+1}),x=>({...x,count:9}),x=>({...x,page:2}),
  x=>({...x,page_size:11}),x=>({...x,filters:{...x.filters,status:"Completed"}}),
  x=>({...x,items:x.items.slice(1)}),x=>({...x,items:[...x.items].reverse()}),
  x=>({...x,items:[x.items[0],...x.items.slice(0,-1)]}),
  x=>({...x,items:[{...x.items[0],farmer_id:999},...x.items.slice(1)]}),
  x=>({...x,items:[{...x.items[0],total:x.items[0].total+1},...x.items.slice(1)]}),
  x=>({...x,private_debug:"Synthetic debug"})
 ];
 for(const transform of malformed){
  delete h.fixture.modifyHistoryPage;
  assert.match(await h.render("Orders"),/Showing 1–10 of 13 matching orders/);
  h.fixture.modifyHistoryPage=transform;
  await assert.rejects(h.render("Orders"),/Order data unavailable/i);
 }
 delete h.fixture.modifyHistoryPage;
 queueFilters(h,{status:"Ready"});
 h.fixture.modifyHistoryPage=x=>({...x,items:[{...x.items[0],status:"Confirmed"},...x.items.slice(1)]});
 await assert.rejects(h.render("Orders"),/Order data unavailable/i);
 delete h.fixture.modifyHistoryPage;
 h.fixture.historyFailure=true;
 await assert.rejects(h.render("Orders"),/unavailable/i);
 delete h.fixture.historyFailure;
 assert.match(await h.render("Orders"),/Showing 1–10 of 13 matching orders/);
 assert.equal(h.requests.filter(r=>r.endpoint==="/orders").length,0);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("farmer history filter races and failed page retries retain current scope and suppress stale results",async()=>{
 const h=await harness("farmer"),records=Array.from({length:26},(_,i)=>orderFixture(2000+i,{
  status:i%2?"Ready":"Confirmed",line:{sku:i%2?"READY-SKU":"CONFIRMED-SKU"}
 }));
 h.fixture.dashboardOrders=records;await h.render("Orders");
 const values={q:"",status:"",fulfillment:"",payment:"",from:"",to:""};
 const controls=Object.keys(values).map(name=>({name,get value(){return values[name]},set value(v){values[name]=v}}));
 for(const c of controls)controls[c.name]=c;
 const events={},resultEvents={},filters=node(),results=node(),count=node(),error=node();
 filters.elements=controls;Object.defineProperty(filters,"_values",{get:()=>values});
 filters.addEventListener=(type,fn)=>{events[type]=fn};filters.querySelector=()=>error;
 results.addEventListener=(type,fn)=>{resultEvents[type]=fn};
 count.focus=()=>{count.focused=true};
 const shortcuts=["","Submitted","Confirmed","Ready","Completed","Cancelled"].map(status=>{
  const n=node();n.dataset.ouStatus=status;n.strong=node();n.querySelector=()=>n.strong;
  n.setAttribute=(_name,value)=>{n.pressed=value};n.addEventListener=(type,fn)=>{n[type]=fn};return n;
 });
 const fallback=h.context.document.querySelector,all=h.context.document.querySelectorAll;
 h.context.document.querySelector=s=>s==="#ou-operation-form"?null:({"#ou-filters":filters,"#ou-results":results,"#ou-results-count":count}[s]||fallback(s));
 h.context.document.querySelectorAll=s=>s==="[data-ou-status]"?shortcuts:all(s);
 h.run("orderBind()");
 const clickPage=which=>resultEvents.click({target:{closest:s=>s==="[data-ou-page]"?{dataset:{ouPage:which},disabled:false}:null}});
 h.fixture.holdHistoryPage=true;values.q="CONFIRMED-SKU";
 const older=events.input();await new Promise(setImmediate);
 const release=h.fixture.releaseHistoryPage;assert.equal(typeof release,"function");
 values.q="READY-SKU";await events.input();
 assert.match(count.textContent,/Showing 1–10 of 13 matching orders/);
 const ready=[...records].filter(o=>o.status==="Ready").sort((a,b)=>b.id-a.id);
 assert.deepEqual(queueActionIds(results.innerHTML),ready.slice(0,10).map(o=>o.id).sort((a,b)=>a-b));
 release();await older;
 assert.deepEqual(queueActionIds(results.innerHTML),ready.slice(0,10).map(o=>o.id).sort((a,b)=>a-b),"Obsolete filter response cannot replace current result");
 h.fixture.historyFailure=true;await clickPage("next");
 assert.match(results.innerHTML,/data-ou-history-retry/);assert.deepEqual(queueActionIds(results.innerHTML),[]);
 const failed={...h.requests.filter(r=>r.endpoint==="/orders/history").at(-1).query};assert.equal(failed.page,"2");
 delete h.fixture.historyFailure;await resultEvents.click({target:{closest:s=>s==="[data-ou-history-retry]"?{}:null}});
 assert.deepEqual(h.requests.filter(r=>r.endpoint==="/orders/history").at(-1).query,failed);
 assert.deepEqual(queueActionIds(results.innerHTML),ready.slice(10).map(o=>o.id).sort((a,b)=>a-b));
 assert.match(count.textContent,/Showing 11–13 of 13 matching orders/);assert.equal(count.focused,true);
 const before=h.requests.length;values.from="2026-12-20";values.to="2026-12-19";await events.input();
 assert.equal(h.requests.length,before);assert.equal(count.textContent,"Invalid date range");assert.deepEqual(queueActionIds(results.innerHTML),[]);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("store queue filter races, failed-page retries and retained tracking use only latest bounded result",async()=>{
 const h=await harness("manager"),records=Array.from({length:26},(_,i)=>orderFixture(2000+i,{
  status:i%2?"Ready":"Confirmed",line:{sku:i%2?"READY-SKU":"CONFIRMED-SKU"}
 }));
 h.fixture.dashboardOrders=records;await h.render("Orders");
 const values={q:"",status:"",fulfillment:"",payment:"",from:"",to:""};
 const controls=Object.keys(values).map(name=>({name,get value(){return values[name]},set value(v){values[name]=v}}));
 for(const c of controls)controls[c.name]=c;
 const events={},resultEvents={},filters=node(),results=node(),count=node(),error=node(),tracking=node();
 filters.elements=controls;Object.defineProperty(filters,"_values",{get:()=>values});
 filters.addEventListener=(type,fn)=>{events[type]=fn};filters.querySelector=()=>error;
 results.addEventListener=(type,fn)=>{resultEvents[type]=fn};
 count.focus=()=>{count.focused=true};
 const shortcuts=["","Submitted","Confirmed","Ready","Completed","Cancelled"].map(status=>{
  const n=node();n.dataset.ouStatus=status;n.strong=node();n.querySelector=()=>n.strong;
  n.setAttribute=(_name,value)=>{n.pressed=value};n.addEventListener=(type,fn)=>{n[type]=fn};return n;
 });
 const fallback=h.context.document.querySelector,all=h.context.document.querySelectorAll;
 h.context.document.querySelector=s=>s==="#ou-operation-form"?null:({"#ou-filters":filters,"#ou-results":results,"#ou-results-count":count,"#ou-tracking":tracking}[s]||fallback(s));
 h.context.document.querySelectorAll=s=>s==="[data-ou-status]"?shortcuts:all(s);
 h.run("orderBind()");
 const clickPage=which=>resultEvents.click({target:{closest:s=>s==="[data-ou-page]"?{dataset:{ouPage:which},disabled:false}:null}});
 h.fixture.holdQueuePage=true;values.q="CONFIRMED-SKU";
 const older=events.input();await new Promise(setImmediate);
 assert.match(results.innerHTML,/Loading orders/);assert.doesNotMatch(tracking.innerHTML,/ORD-/);
 const release=h.fixture.releaseQueuePage;assert.equal(typeof release,"function");
 values.q="READY-SKU";await events.input();
 assert.match(count.textContent,/Showing 1–10 of 13 matching orders/);
 const ready=[...records].filter(o=>o.status==="Ready").sort((a,b)=>b.id-a.id);
 assert.deepEqual(queueActionIds(results.innerHTML),ready.slice(0,10).map(o=>o.id).sort((a,b)=>a-b));
 assert.equal(h.run("orderUIState().trackingId"),ready[0].id);
 release();await older;
 assert.deepEqual(queueActionIds(results.innerHTML),ready.slice(0,10).map(o=>o.id).sort((a,b)=>a-b),"Obsolete filter response cannot replace current result");
 h.fixture.orderQueueFailure=true;await clickPage("next");
 assert.match(results.innerHTML,/data-ou-history-retry/);assert.deepEqual(queueActionIds(results.innerHTML),[]);
 assert.doesNotMatch(tracking.innerHTML,/ORD-/);
 const failed={...h.requests.filter(r=>r.endpoint==="/orders/queue").at(-1).query};assert.equal(failed.page,"2");
 delete h.fixture.orderQueueFailure;await resultEvents.click({target:{closest:s=>s==="[data-ou-history-retry]"?{}:null}});
 assert.deepEqual(h.requests.filter(r=>r.endpoint==="/orders/queue").at(-1).query,failed);
 assert.deepEqual(queueActionIds(results.innerHTML),ready.slice(10).map(o=>o.id).sort((a,b)=>a-b));
 assert.match(count.textContent,/Showing 11–13 of 13 matching orders/);assert.equal(count.focused,true);
 assert.equal(h.run("orderUIState().trackingId"),ready[10].id);
 const before=h.requests.length;values.from="2026-12-20";values.to="2026-12-19";await events.input();
 assert.equal(h.requests.length,before);assert.equal(count.textContent,"Invalid date range");assert.deepEqual(queueActionIds(results.innerHTML),[]);
 assert.ok(h.requests.every(r=>r.method==="GET"&&r.endpoint!=="/orders"));
});

test("store queue traverses bounded pages in task-priority order and retains store-wide counts",async()=>{
 const statuses=["Submitted","Confirmed","Ready","Completed","Cancelled"];
 for(const role of ["manager","staff"]){
  const h=await harness(role),records=Array.from({length:43},(_,i)=>orderFixture(3100+i,{
   status:statuses[i%5],completed_at:i%5===3?date:null,
   fulfillment:i%2?"Delivery":"Pickup",address:i%2?"Synthetic address":"",
   contact:"QA customer "+i,payment_status:i%4===1?"Paid":"Unpaid",
   line:{sku:"QA%_SKU-"+i}
  }));
  h.fixture.dashboardOrders=records;h.fixture.deliveryDay="2026-12-17";
  const sorted=[...records].sort((a,b)=>statuses.indexOf(a.status)-statuses.indexOf(b.status)||b.id-a.id),seen=[];
  const rows=markup=>[...markup.matchAll(/<tr(?:\s[^>]*)?>[\s\S]*?<\/tr>/g)].map(m=>m[0].match(/data-act="order:(\d+)"/)?.[1]).filter(Boolean).map(Number);
  for(let offset=0;offset<sorted.length;offset+=10){
   const requested=offset/10+1;h.run("orderUIState().historyPage="+requested);
   const html=await h.render("Orders"),ids=rows(html);
   assert.deepEqual(ids,sorted.slice(offset,offset+10).map(o=>o.id));seen.push(...ids);
   assert.match(html,/Order queue pages/);
   assert.match(html,new RegExp("Showing "+(offset+1)+"–"+Math.min(offset+10,43)+" of 43 matching orders · 43 total"));
   queueCard(html,"Submitted","Awaiting confirmation",9);
   queueCard(html,"Ready","Ready for handover",9);
   assert.equal(h.run("state.orders.length"),ids.length);
   assert.equal(h.run("orderUIState().trackingId"),ids[0]);
   assert.equal(h.requests.filter(r=>r.endpoint==="/orders/queue").at(-1).query.page,String(requested));
  }
  assert.equal(new Set(seen).size,43);
  queueFilters(h,{status:"Ready",q:"qa%_sku",fulfillment:"Delivery",payment:"Paid"});h.run("orderUIState().historyPage=99");
  const matching=records.filter(o=>o.status==="Ready"&&o.fulfillment==="Delivery"&&o.payment_status==="Paid");
  const html=await h.render("Orders");
  assert.deepEqual(queueActionIds(html),matching.map(o=>o.id).sort((a,b)=>a-b));
  assert.equal(h.run("orderUIState().historyPage"),1,"Server clamps requested page");
  queueCard(html,"Ready","Ready for handover",9);
  deliveryCard(html,"ready",records.filter(o=>o.status==="Ready"&&o.fulfillment==="Delivery").length);
  deliveryCard(html,"completed-today",records.filter(o=>o.status==="Completed"&&o.fulfillment==="Delivery").length);
  const last=h.requests.filter(r=>r.endpoint==="/orders/queue").at(-1);
  assert.deepEqual(last.query,{status:"Ready",search:"qa%_sku",start:"",end:"",fulfillment:"Delivery",payment:"Paid",page:"99"});
  assert.ok(h.requests.every(r=>r.method==="GET"&&r.endpoint!=="/orders"));
 }
});

test("store queue rejects wrong scope, malformed paging, priority, filter echoes and delivery metadata",async()=>{
 const h=await harness("manager");h.fixture.deliveryDay="2026-12-17";
 h.fixture.dashboardOrders=Array.from({length:23},(_,i)=>orderFixture(3200+i,{
  status:i<11?"Submitted":"Ready",fulfillment:"Delivery",address:"QA synthetic address"
 }));
 const malformed=[
  x=>({...x,store_id:2}),x=>({...x,total:99}),x=>({...x,count:-1}),
  x=>({...x,page:2}),x=>({...x,page_size:99}),x=>({...x,count:9}),
  x=>({...x,counts:{...x.counts,Submitted:99}}),
  x=>({...x,filters:{...x.filters,search:"unrequested"}}),
  x=>({...x,items:x.items.slice(1)}),
  x=>({...x,items:[...x.items].reverse()}),
  x=>({...x,items:[x.items[0],...x.items.slice(0,-1)]}),
  x=>({...x,items:[{...x.items[0],store_id:2},...x.items.slice(1)]}),
  x=>({...x,items:[{...x.items[0],status:"Ready"},...x.items.slice(1)]}),
  x=>({...x,delivery:{...x.delivery,ready:x.counts.Ready+1}}),
  x=>({...x,delivery:{...x.delivery,completed_today:1}}),
  x=>({...x,delivery:{...x.delivery,day:"2026-02-30"}}),
  x=>({...x,delivery:{...x.delivery,ready:-1}}),
  x=>({...x,delivery:{...x.delivery,other:0}}),
  x=>({...x,extra:"Synthetic private debug"})
 ];
 for(const transform of malformed){
  delete h.fixture.modifyQueuePage;
  assert.match(await h.render("Orders"),/Showing 1–10 of 23 matching orders/);
  h.fixture.modifyQueuePage=transform;
  await assert.rejects(h.render("Orders"),/unavailable|invalid/i);
  assert.ok(!h.run("state.orders")||h.run("state.orders.length")===0);
 }
 delete h.fixture.modifyQueuePage;
 queueFilters(h,{status:"Submitted",q:"synthetic contact"});
 h.fixture.modifyQueuePage=x=>({...x,items:[{...x.items[0],contact:"Wrong field",lines:x.items[0].lines.map(l=>({...l,name:"Other product",sku:"OTHER"}))},...x.items.slice(1)]});
 await assert.rejects(h.render("Orders"),/unavailable|invalid/i);
 delete h.fixture.modifyQueuePage;
 assert.equal(h.requests.filter(r=>r.endpoint==="/orders").length,0);
});

test("order tracking uses actual submitted/completed timestamps and never invents dispatch events",async()=>{
 const h=await harness("manager");
 const created="2026-12-19T15:55:00Z",completed_at="2026-12-19T18:00:00Z";
 const example=orderFixture(301,{status:"Completed",fulfillment:"Delivery",address:"QA address",created,updated:completed_at,completed_at});
 h.fixture.dashboardOrders=[example];
 const markup=await h.render("Orders");
 assert.match(markup,/Order tracking/i);
 assert.match(markup,/ORD-0301/);
 for(const t of [created,completed_at])assert.ok(markup.includes(h.run("orderUITime("+JSON.stringify(t)+")")),"Missing actual timestamp");
 assert.match(markup,/Time not recorded separately/i);
 assert.match(markup,/aria-current="step"[^>]*class="ou-current"|class="ou-current"[^>]*aria-current="step"/);
 // Unsupported delivery lifecycle must not appear as a completed step.
 assert.doesNotMatch(markup,/<strong>\s*(?:Dispatched|Out for delivery|Picked &amp; packed|Delivered)\s*<\/strong>/i);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("order reload discards invalid and failed snapshots, offers retry and restores only verified data",async()=>{
 const h=await harness("manager",{hash:"#/orders",bootstrapOnly:true,session:"fixture-existing"});
 h.run("farmerBind=orderBind=managementBind=biBind=procurementBind=commonBind=()=>{}");
 const main=()=>h.run('document.querySelector("#main").innerHTML');
 await h.run('action("reload")');
 assert.match(main(),/ORD-0201/);
 h.fixture.dashboardOrders=[{...order,store_id:9,contact:"Foreign private contact"}];
 await h.run('action("reload")');
 assert.match(main(),/order.*unavailable|invalid.*order/i);
 assert.match(main(),/data-act="reload"/);
 assert.doesNotMatch(main(),/ORD-0201|Foreign private contact|data-act="order:|No orders yet/);
 h.fixture.orderQueueFailure=true;
 await h.run('action("reload")');
 assert.match(main(),/unavailable/i);
 assert.doesNotMatch(main(),/ORD-0201|Foreign private contact|No orders yet/);
 h.fixture.orderQueueFailure=false;h.fixture.dashboardOrders=[order];
 await h.run('action("reload")');
 assert.match(main(),/ORD-0201/);
 assert.doesNotMatch(main(),/role="alert"[^>]*class="workspace-error"/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("order queue displays exact centavos at the supported maximum safe total",async()=>{
 const h=await harness("manager");
 const amount=Number.MAX_SAFE_INTEGER;
 const max=orderFixture(222,{total:amount,line:{qty:1,price:amount}});
 const adjacent=orderFixture(223,{total:amount-1,line:{qty:1,price:amount-1}});
 h.fixture.dashboardOrders=[max,adjacent];
 const markup=await h.render("Orders");
 assert.match(queueRow(markup,222),/₱90,071,992,547,409\.91/);
 assert.match(queueRow(markup,223),/₱90,071,992,547,409\.90/);
 assert.doesNotMatch(markup,/NaN|Infinity/);
});

test("order table prioritizes submitted then confirmed then ready, with newest same-status orders first",async()=>{
 const h=await harness("manager");
 h.fixture.dashboardOrders=[queueOrders[4],queueOrders[5],queueOrders[1],queueOrders[3],queueOrders[2],queueOrders[0]];
 const html=await h.render("Orders");
 const ids=[...html.matchAll(/<tr(?:\s[^>]*)?>[\s\S]*?<\/tr>/g)].map(m=>m[0].match(/data-act="order:(\d+)"/)?.[1]).filter(Boolean).map(Number);
 assert.deepEqual(ids,[212,211,213,214,215,216]);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("order status shortcuts and selected tracking synchronize with live filters and clear invalid previews",async()=>{
 const h=await harness("manager");h.fixture.dashboardOrders=queueOrders;
 await h.render("Orders");
 assert.equal(h.run("orderUIState().trackingId"),212);
 const events={},resultEvents={};
 const values={q:"",status:"",fulfillment:"",payment:"",from:"",to:""};
 const controls=Object.keys(values).map(name=>({name,get value(){return values[name]},set value(v){values[name]=v}}));
 for(const control of controls)controls[control.name]=control;
 const filters=node(),error=node(),result=node(),count=node(),tracking=node();
 filters.elements=controls;
 Object.defineProperty(filters,"_values",{get:()=>values});
 filters.querySelector=s=>s==="#ou-filter-error"?error:null;
 filters.addEventListener=(type,fn)=>{events[type]=fn};
 const shortcuts=["Submitted","Confirmed","Ready","Completed"].map(status=>{
  const el=node();el.dataset.ouStatus=status;
  el.addEventListener=(type,fn)=>{el[type]=fn};
  el.setAttribute=(name,v)=>{if(name==="aria-pressed")el.pressed=v};
  return el;
 });
 const tracks=queueOrders.map(o=>{
  const el=node();el.dataset.ouTrack=String(o.id);
  el.setAttribute=(name,v)=>{if(name==="aria-pressed")el.pressed=v};
  return el;
 });
 result.addEventListener=(type,fn)=>{resultEvents[type]=fn};
 result.querySelectorAll=s=>s==="[data-ou-track]"?tracks:[];
 const fallback=h.context.document.querySelector, allFallback=h.context.document.querySelectorAll;
 h.context.document.querySelector=s=>s==="#ou-operation-form"?null:({"#ou-filters":filters,"#ou-results":result,"#ou-results-count":count,"#ou-tracking":tracking}[s]||fallback(s));
 h.context.document.querySelectorAll=s=>s==="[data-ou-status]"?shortcuts:allFallback(s);
 // Bind the real event handlers to the VM fixtures. The CI browser tests
 // exercise the actual DOM, keyboard and responsive implementation separately.
 h.run("orderBind()");
 await events.input();
 assert.deepEqual(queueActionIds(result.innerHTML),[211,212,213,214,215,216]);
 assert.match(tracking.innerHTML,/ORD-0212/);
 await resultEvents.click({target:{closest:s=>s==="[data-ou-track]"?tracks[0]:null}});
 assert.match(tracking.innerHTML,/ORD-0211/);
 assert.equal(h.run("orderUIState().trackingId"),211);
 assert.equal(tracks[0].pressed,"true");assert.equal(tracks[1].pressed,"false");
 values.fulfillment="Delivery";await events.input();
 assert.deepEqual(queueActionIds(result.innerHTML),[213,214]);
 assert.match(tracking.innerHTML,/ORD-0213/);
 assert.match(tracking.innerHTML,/Dispatch and in-transit tracking are not available/);
 await shortcuts[2].click();
 assert.equal(values.status,"Ready");assert.equal(values.fulfillment,"Delivery");
 assert.equal(shortcuts[2].pressed,"true");
 assert.deepEqual(queueActionIds(result.innerHTML),[214]);
 assert.match(tracking.innerHTML,/ORD-0214/);
 // The previously selected row is not visible: a stale track click cannot
 // restore its details while filters are active.
 await resultEvents.click({target:{closest:s=>s==="[data-ou-track]"?tracks[0]:null}});
 assert.match(tracking.innerHTML,/ORD-0214/);
 await shortcuts[2].click();
 assert.equal(values.status,"");assert.equal(values.fulfillment,"Delivery");
 assert.equal(shortcuts[2].pressed,"false");
 assert.deepEqual(queueActionIds(result.innerHTML),[213,214]);
 assert.match(tracking.innerHTML,/ORD-0214/,"Keep selected order if still visible");
 values.from="2026-12-20";values.to="2026-12-19";await events.input();
 assert.match(error.textContent,/Start date must not be after end date/);
 assert.match(count.textContent,/Invalid date range/);
 assert.deepEqual(queueActionIds(result.innerHTML),[]);
 assert.match(tracking.innerHTML,/No order selected/);
 assert.doesNotMatch(tracking.innerHTML,/ORD-0214/);
 assert.equal(h.run("orderUIState().trackingId"),null);
 values.from="";values.to="";await events.input();
 assert.equal(error.textContent,"");
 assert.match(count.textContent,/Showing 1–2 of 2 matching orders · 6 total/);
 assert.match(tracking.innerHTML,/ORD-0213/);
 values.q="missing";await events.input();
 assert.match(result.innerHTML,/No orders match your filters/);
 assert.match(tracking.innerHTML,/No order selected/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("only local demo pickup rows permit legacy null contact/address without inventing customer details",async()=>{
 const local=await harness("manager");
 const production=await harness("manager",{demo:false});
 assert.equal(local.run("config.demo"),true);
 assert.equal(production.run("config.demo"),false);
 const legacy={...completed,contact:null,address:null};
 for(const status of ["Submitted","Confirmed","Ready","Completed","Cancelled"]){
  const seed={...legacy,status,completed_at:status==="Completed"?date:null};
  local.fixture.dashboardOrders=[seed];
  const queue=await local.render("Orders");
  assert.match(queue,/ORD-0202/);
  assert.match(queue,/Farmer #2/);
  assert.doesNotMatch(queue,/\bnull\b|Synthetic contact/);
  const detail=await local.action("order:202");
  assert.match(detail,/Not recorded/);
  production.fixture.dashboardOrders=[seed];
  await assert.rejects(production.render("Orders"),/Order data unavailable/i);
 }
 for(const payload of [
  [{...legacy,fulfillment:"Delivery"}],
  [{...legacy,fulfillment:"Delivery",contact:"QA contact",address:""}],
  [{...order,contact:" "}],[{...order,address:42}]
 ]){
  local.fixture.dashboardOrders=payload;
  await assert.rejects(local.render("Orders"),/Order data unavailable/i);
  production.fixture.dashboardOrders=payload;
  await assert.rejects(production.render("Orders"),/Order data unavailable/i);
 }
 production.fixture.dashboardOrders=[order];
 assert.match(await production.render("Orders"),/ORD-0201/,"Canonical pickup address is an empty string");
});

// S18: supported manual delivery is a scoped order presentation. These
// records exercise the real order schema; no independent dispatch entities
// or status fields are invented for the missing optional delivery API.
const deliveryFixture=(id,fields={})=>orderFixture(id,{
 fulfillment:"Delivery",contact:"QA private contact <unsafe>",address:"QA private address <unsafe>",
 ...fields
});
const deliveryBoundaryOrders=[
 deliveryFixture(501,{status:"Ready"}),
 deliveryFixture(502,{status:"Ready",payment_status:"Paid"}),
 deliveryFixture(503,{status:"Confirmed"}),
 deliveryFixture(504,{status:"Completed",completed_at:"2030-04-08T15:59:59Z",updated:"2030-04-08T15:59:59Z"}),
 deliveryFixture(505,{status:"Completed",completed_at:"2030-04-08T16:00:00Z",updated:"2030-04-08T16:00:00Z"}),
 deliveryFixture(506,{status:"Completed",completed_at:"2030-04-09T15:59:59Z",updated:"2030-04-09T15:59:59Z"}),
 deliveryFixture(507,{status:"Completed",completed_at:"2030-04-09T16:00:00Z",updated:"2030-04-09T16:00:00Z"}),
 deliveryFixture(508,{status:"Cancelled"}),
 orderFixture(509,{status:"Ready"}),
 orderFixture(510,{status:"Completed",completed_at:"2030-04-08T16:00:00Z",updated:"2030-04-08T16:00:00Z"})
];
function deliveryCard(markup,key,value){
 const start=markup.indexOf('data-ou-delivery-metric="'+key+'"');
 assert.ok(start>=0,"Missing delivery metric "+key);
 const next=markup.indexOf('data-ou-delivery-metric=',start+25);
 const card=markup.slice(start,next<0?undefined:next);
 assert.match(card,new RegExp(">\\s*"+value+"\\s*<","i"),"Incorrect delivery metric "+key);
}
const deliverySummaryVisible=markup=>{
 const section=markup.match(/<[^>]*\bid="ou-delivery-summary"[^>]*>/i)?.[0];
 return !!section&&!/\bhidden\b|display\s*:\s*none|aria-hidden="true"/i.test(section)&&markup.includes('data-ou-delivery-metric=');
};
const deliveryShortcut=markup=>markup.match(/<button\b[^>]*\bdata-ou-delivery(?:[=\s>])[^>]*>[\s\S]*?<\/button>/i)?.[0]||"";

test("manual delivery cards use actual delivery-only ready and completion counts across Manila midnight",async()=>{
 const h=await harness("manager");
 h.fixture.dashboardOrders=deliveryBoundaryOrders;
 queueFilters(h,{fulfillment:"Delivery"});
 const html=await h.render("Orders");
 assert.equal(deliverySummaryVisible(html),true);
 const shortcut=deliveryShortcut(html);
 assert.match(shortcut,/Delivery orders/i);
 assert.match(shortcut,/aria-pressed="true"/);
 assert.deepEqual(queueActionIds(html),[501,502,503,504,505,506,507,508]);

 // Explicit calendar boundary: April 9 in Manila is April 8 16:00 UTC
 // through April 9 15:59:59 UTC. Completion date, not creation, is used.

 for(const [day,count] of [["2030-04-08",1],["2030-04-09",2],["2030-04-10",1]]){
  h.fixture.deliveryDay=day;
  const result=await h.render("Orders");
  deliveryCard(result,"ready",2);
  deliveryCard(result,"completed-today",count);
  deliveryCard(result,"transit","Unavailable");
  deliveryCard(result,"delayed","Unavailable");
 }
 // The delivery summary is store-wide, independent of the query filters.
 h.fixture.deliveryDay="2030-04-09";
 queueFilters(h,{fulfillment:"Delivery",q:"not an order",status:"Cancelled",payment:"Unpaid",from:"2040-01-01",to:"2040-01-02"});
 const filteredSummary=await h.render("Orders");
 deliveryCard(filteredSummary,"ready",2);
 deliveryCard(filteredSummary,"completed-today",2);
 h.fixture.dashboardOrders=[];queueFilters(h,{fulfillment:"Delivery"});
 const empty=await h.render("Orders");
 deliveryCard(empty,"ready",0);
 deliveryCard(empty,"completed-today",0);
 deliveryCard(empty,"transit","Unavailable");
 deliveryCard(empty,"delayed","Unavailable");
 for(const id of [504,505,506,507]){
  const completedOrder=deliveryBoundaryOrders.find(o=>o.id===id);
  assert.ok(queueRow(html,id).includes(h.run("orderUITime("+JSON.stringify(completedOrder.completed_at)+")")),"Missing real handover timestamp in row "+id);
 }
 assert.doesNotMatch(html,/QA private contact|QA private address|data-act=".*(?:dispatch|driver|assign-vehicle)/i);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("manual delivery presentation preserves store scope and ordinary pickup filters, with no new module route",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role,{demo:false});
  h.fixture.dashboardOrders=deliveryBoundaryOrders;
  for(const fulfillment of ["","Pickup","Delivery"]){
   queueFilters(h,{fulfillment});
   const html=await h.render("Orders");
   assert.match(deliveryShortcut(html),new RegExp('aria-pressed="'+String(fulfillment==="Delivery")+'"'));
   assert.equal(deliverySummaryVisible(html),fulfillment==="Delivery");
   if(fulfillment==="Pickup")assert.deepEqual(queueActionIds(html),[509,510]);
   if(fulfillment==="Delivery")assert.deepEqual(queueActionIds(html),[501,502,503,504,505,506,507,508]);
  }
  queueFilters(h,{fulfillment:"Delivery",q:"does not match"});
  const noMatches=await h.render("Orders");
  deliveryCard(noMatches,"ready",2);
  assert.match(noMatches,/No orders match your filters/i);
  assert.deepEqual(queueActionIds(noMatches),[]);
  h.fixture.dashboardOrders=[deliveryFixture(511,{store_id:2})];
  queueFilters(h,{fulfillment:"Delivery"});
  await assert.rejects(h.render("Orders"),/Order data unavailable/i);
  assert.equal(h.run("state.orders"),null);
  assert.equal(h.run('applyRoute("#/delivery")'),false);
  assert.ok(h.requests.every(r=>r.method==="GET"));
 }
 const farmer=await harness("farmer");
 farmer.fixture.dashboardOrders=deliveryBoundaryOrders;
 queueFilters(farmer,{fulfillment:"Delivery"});
 const history=await farmer.render("Orders");
 assert.equal(deliveryShortcut(history),"");
 assert.doesNotMatch(history,/data-ou-delivery-metric|data-act="transition:\d+:handover/);
 const detail=await farmer.action("order:501");
 assert.doesNotMatch(detail,/data-act="transition:\d+:handover|data-ou-delivery-metric/);
 const denied=await farmer.action("transition:501:handover");
 assert.match(denied,/Action no longer available/i);
 assert.doesNotMatch(denied,/name="confirm_handover"/);
 assert.equal(farmer.run('applyRoute("#/delivery")'),false);
 const admin=await harness("admin");
 assert.equal(admin.run('applyRoute("#/delivery")'),false);
 await assert.rejects(admin.render("Orders"),/unavailable for your role/i);
 assert.ok(admin.requests.every(r=>r.endpoint!=="/orders"));
});

test("manual delivery shortcut toggles the fulfillment filter without losing live query criteria",async()=>{
 const h=await harness("manager");h.fixture.dashboardOrders=deliveryBoundaryOrders;
 await h.render("Orders");
 const events={},deliveryEvents={},resultEvents={};
 const values={q:"",status:"Ready",fulfillment:"Pickup",payment:"Paid",from:"",to:""};
 const controls=Object.keys(values).map(name=>({name,get value(){return values[name]},set value(v){values[name]=v}}));
 for(const control of controls)controls[control.name]=control;
 const filters=node(),error=node(),result=node(),count=node(),tracking=node(),delivery=node(),summary=node();
 filters.elements=controls;
 Object.defineProperty(filters,"_values",{get:()=>values});
 filters.querySelector=s=>s==="#ou-filter-error"?error:null;
 filters.addEventListener=(type,fn)=>{events[type]=fn};
 delivery.dataset.ouDelivery="";
 delivery.addEventListener=(type,fn)=>{deliveryEvents[type]=fn};
 delivery.setAttribute=(name,v)=>{if(name==="aria-pressed")delivery.pressed=v};
 result.addEventListener=(type,fn)=>{resultEvents[type]=fn};
 const fallback=h.context.document.querySelector, allFallback=h.context.document.querySelectorAll;
 h.context.document.querySelector=s=>s==="#ou-operation-form"?null:({
  "#ou-filters":filters,"#ou-results":result,"#ou-results-count":count,"#ou-tracking":tracking,
  "#ou-delivery-summary":summary,"[data-ou-delivery]":delivery
 })[s]||fallback(s);
 h.context.document.querySelectorAll=s=>s==="[data-ou-delivery]"?[delivery]:allFallback(s);
 h.run("orderBind()");
 await events.input();
 assert.equal(delivery.pressed,"false");
 assert.deepEqual(queueActionIds(result.innerHTML),[]);
 assert.equal(typeof deliveryEvents.click,"function");
 await deliveryEvents.click();
 assert.equal(values.fulfillment,"Delivery");
 assert.equal(values.status,"Ready");
 assert.equal(values.payment,"Paid");
 assert.equal(delivery.pressed,"true");
 assert.deepEqual(queueActionIds(result.innerHTML),[502]);
 assert.match(tracking.innerHTML,/ORD-0502/);
 deliveryCard(summary.innerHTML,"ready",2);
 values.fulfillment="Pickup";await events.input();
 assert.equal(delivery.pressed,"false");
 assert.deepEqual(queueActionIds(result.innerHTML),[]);
 values.status="";values.payment="";values.q="";await deliveryEvents.click();
 assert.deepEqual(queueActionIds(result.innerHTML),[501,502,503,504,505,506,507,508]);
 await deliveryEvents.click();
 assert.equal(values.fulfillment,"");
 assert.equal(delivery.pressed,"false");
 assert.deepEqual(queueActionIds(result.innerHTML),deliveryBoundaryOrders.map(o=>o.id).sort((a,b)=>a-b));
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("delivery handover review distinguishes actual issue from dispatch and requires a fresh acknowledgement only",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role);
  const ready=deliveryFixture(501,{status:"Ready"});
  const completedDelivery={...ready,status:"Completed",completed_at:date};
  h.fixture.dashboardOrders=[ready,orderFixture(509,{status:"Ready"})];
  const detail=await h.action("order:501");
  assert.ok(detail.includes("QA private address &lt;unsafe&gt;"));
  assert.ok(detail.includes("QA private contact &lt;unsafe&gt;"));
  assert.match(detail,/manual (?:delivery|handover)|dispatch/i);
  assert.doesNotMatch(detail,/data-act=".*(?:dispatch|assign-driver)/i);
  const review=await h.action("transition:501:handover");
  const checkbox=review.match(/<input\b[^>]*\bname="confirm_handover"[^>]*>/i)?.[0]||"";
  assert.match(checkbox,/type="checkbox"/);
  assert.match(checkbox,/\brequired\b/);
  assert.match(checkbox,/value="yes"/);
  assert.match(review,/manual (?:delivery|handover)|dispatch/i);
  assert.match(review,/issue|handed over/i);
  assert.match(review,/stock|reservation/i);
  assert.doesNotMatch(await h.action("transition:509:handover"),/name="confirm_handover"/);
  h.fixture.dashboardOrders=[completedDelivery];
  const finished=await h.action("order:501");
  assert.ok(finished.includes(h.run("orderUITime("+JSON.stringify(date)+")")));
  assert.doesNotMatch(finished,/data-act="transition:501:handover/);
  assert.match(finished,/manual (?:delivery|handover)|dispatch/i);
  // Only the pending same-key recovery mode can expose a retry on a
  // completed order; a new completion confirmation must not be shown.
  h.run('orderUIState().pending["501:handover:"]={orderId:501,operation:"handover",lineId:null,payload:{notes:"Original handover"},key:"fixture-original",before:'+JSON.stringify(ready)+'}');
  const recover=await h.action("transition:501:handover");
  assert.match(recover,/Retry same request/);
  assert.doesNotMatch(recover,/name="confirm_handover"/);
  assert.ok(h.requests.every(r=>r.method==="GET"));
 }
});

function bindDeliveryOperation(h,values){
 const events={},error=node(),submit=node(),ack=node(),notes=node(),operation=form(values);
 submit.textContent="Complete handover";
 ack.checked=values.confirm_handover==="yes";ack.value="yes";ack.name="confirm_handover";
 notes.value=values.notes;notes.name="notes";
 operation.elements=[notes,ack,submit];operation.elements.confirm_handover=ack;operation.elements.notes=notes;
 operation.isConnected=true;
 operation.addEventListener=(type,fn)=>{events[type]=fn};
 operation.querySelector=s=>({
  "#ou-operation-error":error,'[type="submit"]':submit,'button[type="submit"]':submit,
  '[name="confirm_handover"]':ack,'input[name="confirm_handover"]':ack
 })[s]||null;
 const fallback=h.context.document.querySelector;
 h.context.document.querySelector=s=>s==="#ou-operation-form"?operation:s==="#ou-filters"?null:fallback(s);
 h.run("orderBind()");
 assert.equal(typeof events.submit,"function");
 return {send:()=>events.submit({preventDefault(){}}),error,operation,ack,submit};
}

test("delivery handover cannot POST without explicit review; same-key retry keeps original payload",async()=>{
 const h=await harness("manager");
 const ready=deliveryFixture(501,{status:"Ready"});
 h.fixture.dashboardOrders=[ready];
 await h.action("transition:501:handover");
 const values={notes:"QA manual handover"};
 const ui=bindDeliveryOperation(h,values);
 // Deliberately bypass browser native required validation to exercise the
 // explicit JavaScript guard: a hidden or crafted form cannot skip review.
 await ui.send();
 assert.match(ui.error.textContent,/confirm|acknowledge/i);
 assert.equal(h.requests.filter(r=>r.method==="POST").length,0);
 assert.equal(h.run('Object.keys(orderUIState().pending).length'),0);
 values.confirm_handover="no";
 await ui.send();
 assert.equal(h.requests.filter(r=>r.method==="POST").length,0);
 values.confirm_handover="yes";ui.ack.checked=true;
 await ui.send();
 const writes=()=>h.requests.filter(r=>r.method==="POST");
 assert.equal(writes().length,1);
 assert.equal(writes()[0].endpoint,"/orders/501/handover");
 assert.deepEqual(JSON.parse(writes()[0].body),{notes:"QA manual handover"});
 const key=writes()[0].headers["Idempotency-Key"];
 assert.ok(key);
 // The fixture intentionally throws unexpected mutations. The first POST
 // remains uncertain; simulate a refresh that sees a completed order.
 assert.equal(h.run('Object.keys(orderUIState().pending).length'),1);
 h.fixture.dashboardOrders=[{...ready,status:"Completed",completed_at:date}];
 const recovery=await h.action("transition:501:handover");
 assert.match(recovery,/Retry same request/);
 assert.doesNotMatch(recovery,/name="confirm_handover"/);
 const retry=bindDeliveryOperation(h,{notes:"Do not replace original"});
 await retry.send();
 assert.equal(writes().length,2);
 assert.equal(writes()[1].endpoint,writes()[0].endpoint);
 assert.equal(writes()[1].headers["Idempotency-Key"],key);
 assert.equal(writes()[1].body,writes()[0].body);
 // The existing pickup flow still reaches its original API without the new
 // delivery-specific confirmation field.
 const pickup=await harness("staff");
 pickup.fixture.dashboardOrders=[orderFixture(509,{status:"Ready"})];
 await pickup.action("transition:509:handover");
 await bindDeliveryOperation(pickup,{notes:"Pickup handover"}).send();
 const pickupWrites=pickup.requests.filter(r=>r.method==="POST");
 assert.equal(pickupWrites.length,1);
 assert.equal(pickupWrites[0].endpoint,"/orders/509/handover");
 assert.deepEqual(JSON.parse(pickupWrites[0].body),{notes:"Pickup handover"});
});

// Reports & Analytics: local contract fixtures only. Production data remains
// read through the existing scoped report endpoint; unsupported measurements
// must not be manufactured by the redesigned summary.
function biCardMarkup(markup,heading){
 const cards=[...markup.matchAll(/<article\b[^>]*class="[^"]*\bbi-metric\b[^"]*"[^>]*>[\s\S]*?<\/article>/g)].map(x=>x[0]);
 const card=cards.find(x=>x.includes(heading));
 assert.ok(card,"Missing metric card: "+heading);
 return card;
}
const reportMoney=cents=>"₱"+new Intl.NumberFormat("en-PH").format(BigInt(cents)/100n)+"."+String(BigInt(cents)%100n).padStart(2,"0");

test("report landing cards reconcile the scoped source counts and show unavailable supplier or forecast values",async()=>{
 const h=await harness("manager");
 const markup=await h.render("Reports");
 assert.match(markup,/Business intelligence/);
 assert.match(markup,/bi-report-metrics/);
 assert.match(markup,/bi-report-overview/);
 assert.match(biCardMarkup(markup,"Inventory report"),/<strong>1<\/strong>/);
 assert.match(biCardMarkup(markup,"Inventory report"),/current|active/i);
 assert.match(biCardMarkup(markup,"Net sales"),/<strong>₱250\.00<\/strong>/);
 assert.match(biCardMarkup(markup,"Procurement report"),/<strong>1<\/strong>/);
 assert.match(biCardMarkup(markup,"Procurement report"),/purchase order|PO/i);
 assert.match(biCardMarkup(markup,"Supplier performance"),/Unavailable/i);
 assert.doesNotMatch(biCardMarkup(markup,"Supplier performance"),/<strong>\s*\d|\d+(?:\.\d+)?%/);
 assert.match(markup,/Monthly net sales/i);
 assert.match(markup,/Seasonal demand outlook/i);
 assert.match(markup,/procurement[\s\S]{0,250}unavailable|unavailable[\s\S]{0,250}procurement/i);
 assert.match(markup,/Seasonal demand outlook[\s\S]{0,450}(?:unavailable|not available)/i);
 assert.match(markup,/data-act="bi-open:inventory"/);
 assert.match(markup,/data-act="bi-open:purchasing"/);
 assert.match(markup,/data-act="export"/);
 assert.doesNotMatch(markup,/Export PDF|\b92%\b|₱3\.2M|₱1\.9M/);
 assert.equal(h.requests.filter(r=>r.endpoint==="/reports").length,1);
 assert.equal(h.requests.some(r=>/supplier|forecast/.test(r.endpoint)),false);

 const admin=await harness("admin");
 const aggregate=await admin.render("Reports");
 assert.match(aggregate,/All stores \(aggregate\)/);
 assert.match(aggregate,/name="store_id"/);
 assert.match(biCardMarkup(aggregate,"Supplier performance"),/Unavailable/i);
 const overview=await admin.render("Overview");
 assert.doesNotMatch(overview,/bi-report-metrics|bi-report-overview/);
 assert.match(overview,/Platform overview/);
 for(const role of ["farmer","staff"]){
  const blocked=await harness(role);
  await assert.rejects(blocked.action("bi-open:sales"),/unavailable for your role/);
  assert.equal(blocked.requests.some(r=>r.endpoint==="/reports"),false);
 }
});

test("monthly net sales groups exact daily centavos by recorded UTC month, without inventing absent months",async()=>{
 const h=await harness("manager");
 const trend=[
  {date:"2025-01-31",sales:101,units:1},
  {date:"2025-03-01",sales:199,units:2},
  {date:"2025-03-31",sales:302,units:3},
  {date:"2025-04-01",sales:0,units:0},
  {date:"2025-06-30",sales:125,units:1},
  {date:"2025-07-01",sales:25000,units:4},
  {date:"2025-09-30",sales:525,units:5},
  {date:"2025-12-01",sales:3456,units:6},
 ];
 h.fixture.dashboardReport={trend,sales:trend.reduce((sum,r)=>sum+r.sales,0)};
 const markup=await h.render("Reports");
 const months=JSON.parse(h.run("JSON.stringify(biMonthlySales(state.report))"));
 assert.deepEqual(months,[
  {month:"2025-01",sales:101,units:1},
  {month:"2025-03",sales:501,units:5},
  {month:"2025-04",sales:0,units:0},
  {month:"2025-06",sales:125,units:1},
  {month:"2025-07",sales:25000,units:4},
  {month:"2025-09",sales:525,units:5},
  {month:"2025-12",sales:3456,units:6},
 ]);
 assert.equal(months.reduce((sum,x)=>sum+x.sales,0),h.fixture.dashboardReport.sales);
 assert.equal(months.reduce((sum,x)=>sum+x.units,0),trend.reduce((sum,x)=>sum+x.units,0));
 const chartAt=markup.indexOf("bi-month-chart"),tableAt=markup.indexOf("bi-month-table");
 assert.ok(chartAt>=0&&tableAt>chartAt,"Monthly chart and complete source table must be present");
 const chart=markup.slice(chartAt,tableAt),table=markup.slice(tableAt);
 // A chart discloses only the six latest activity months; the data
 // alternative still contains all seven source month groups.
 assert.doesNotMatch(chart,/2025-01/);
 for(const {month,sales} of months){
  if(month!=="2025-01")assert.ok(chart.includes(month),"Latest chart month missing: "+month);
  assert.ok(table.includes(month),"Monthly data table missing: "+month);
  assert.ok(table.includes(reportMoney(sales)),"Monthly data table missing exact PHP amount for "+month);
 }
 assert.doesNotMatch(chart,/2025-02|2025-05|2025-08|2025-10|2025-11/);
 assert.doesNotMatch(table,/2025-02|2025-05|2025-08|2025-10|2025-11/);
 assert.ok(biCardMarkup(markup,"Net sales").includes(reportMoney(h.fixture.dashboardReport.sales)));
});

test("report distinguishes no completed records from a recorded zero and formats safe large centavos exactly",async()=>{
 const h=await harness("manager");
 h.fixture.dashboardReport={sales:0,trend:[],inventory:[],orders:[],procurement:[],low_stock:0};
 const empty=await h.render("Reports");
 assert.match(biCardMarkup(empty,"Net sales"),/<strong>₱0\.00<\/strong>/);
 assert.match(empty,/No completed sales data/i);
 assert.deepEqual(JSON.parse(h.run("JSON.stringify(biMonthlySales(state.report))")),[]);
 assert.equal(h.run("biReportReady()"),true);
 h.fixture.dashboardReport={...h.fixture.dashboardReport,trend:[{date:"2026-12-17",sales:0,units:0}]};
 const zero=await h.render("Reports");
 assert.doesNotMatch(zero,/No completed sales data/i);
 assert.deepEqual(JSON.parse(h.run("JSON.stringify(biMonthlySales(state.report))")),[{month:"2026-12",sales:0,units:0}]);
 assert.match(zero,/bi-month-chart/);
 assert.match(zero,/bi-month-table/);
 const maximum=Number.MAX_SAFE_INTEGER;
 h.fixture.dashboardReport={...h.fixture.dashboardReport,sales:maximum,trend:[{date:"2026-12-17",sales:maximum,units:2}]};
 const large=await h.render("Reports");
 assert.equal(reportMoney(maximum),"₱90,071,992,547,409.91");
 assert.ok(biCardMarkup(large,"Net sales").includes(reportMoney(maximum)));
 assert.ok(large.slice(large.indexOf("bi-month-table")).includes(reportMoney(maximum)));
 assert.ok(large.slice(large.indexOf('id="biBreakdown"')).includes(reportMoney(maximum)));
});

test("unreconciled or malformed report core fails closed without allowing stale exports",async()=>{
 const h=await harness("manager");
 const malformed=[
  ["missing trend",{trend:null}],
  ["non-safe sales",{sales:Number.MAX_SAFE_INTEGER+1}],
  ["negative sales",{sales:-1}],
  ["string money",{sales:"25000"}],
  ["unreconciled sales total",{sales:25001}],
  ["duplicate trend dates",{trend:[{...report.trend[0],sales:12500},{...report.trend[0],sales:12500}]}],
  ["impossible date",{trend:[{...report.trend[0],date:"2026-02-30"}]}],
  ["negative trend units",{trend:[{...report.trend[0],units:-1}]}],
  ["missing inventory",{inventory:null}],
  ["duplicate listing identifiers",{inventory:[product,product],low_stock:2}],
  ["invalid stock arithmetic",{inventory:[{...product,available:4}]}],
  ["misstated low stock",{low_stock:0}],
  ["negative threshold",{inventory:[{...product,threshold:-1}],low_stock:0}],
  ["unknown order status",{orders:[{status:"Unknown",count:1}]}],
  ["duplicate order status",{orders:[{status:"Ready",count:1},{status:"Ready",count:2}]}],
  ["invalid order count",{orders:[{status:"Ready",count:0}]}],
  ["duplicate procurement status",{procurement:[report.procurement[0],report.procurement[0]]}],
  ["excess procurement receipt",{procurement:[{...report.procurement[0],received:6}]}],
  ["invalid PO count",{procurement:[{...report.procurement[0],count:0}]}],
  ["invalid received PO quantity",{procurement:[{status:"Received",count:1,ordered:5,received:2}]}],
  ["invalid unreceived PO quantity",{procurement:[{status:"Partial",count:1,ordered:5,received:5}]}],
  ["PO quantity smaller than count",{procurement:[{status:"Draft",count:5,ordered:4,received:0}]}],
 ];
 for(const [label,patch] of malformed){
  h.fixture.dashboardReport={};
  await h.render("Reports");
  assert.equal(h.run("biReportReady()"),true,label);
  h.fixture.dashboardReport=patch;
  await assert.rejects(h.render("Reports"),/invalid or unreconciled totals/i,label);
  assert.equal(h.run("biReportReady()"),false,label);
  await assert.rejects(h.run("biExport()"),/current authorized report/,label);
 }
 h.run('state.biRequestedFilters={start:"2026-12-01",end:"2026-12-31",category:"Seeds"}');
 for(const patch of [
  {trend:[{...report.trend[0],date:"2026-11-30"}]},
  {trend:[{...report.trend[0],date:"2027-01-01"}]},
  {inventory:[{...product,category:"Tools"}]},
 ]){
  h.fixture.dashboardReport=patch;
  await assert.rejects(h.render("Reports"),/invalid or unreconciled totals/i);
  assert.equal(h.run("biReportReady()"),false);
 }
 assert.equal(h.requests.filter(r=>r.endpoint.startsWith("/reports/export")).length,0);
 // A missing movement aggregate is independently unavailable, and does not
 // invalidate the core sales/inventory/order/procurement totals.
 h.fixture.dashboardReport={};
 h.fixture.movementMissing=true;
 await h.render("Reports");
 assert.equal(h.run("biReportReady()"),true);
 await h.action("bi-tab:movements");
 assert.match(h.run('document.querySelector("#biBreakdown").innerHTML'),/Movement data unavailable/i);
 await assert.rejects(h.run('biExport("movements")'),/valid movement data/i);
 await h.run("biExport()");
 assert.deepEqual(h.downloads,["agrigrow-sales.csv"]);
});

test("monthly summary and existing CSV remain bound to applied scope while draft filters and drilldowns change",async()=>{
 const h=await harness("admin");
 h.fixture.stores=[store,{id:2,name:"Other store",location:"QA",active:1}];
 h.run('state.biRequestedFilters={start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:2}');
 const markup=await h.render("Reports");
 assert.match(markup,/Store · Other store \(#2\)/);
 assert.match(biCardMarkup(markup,"Net sales"),/₱250\.00/);
 const saved=h.run("JSON.stringify(biMonthlySales(state.report))");
 const query={start:"2026-12-01",end:"2026-12-31",category:"Seeds",store_id:"2"};
 assert.deepEqual(h.requests.filter(r=>r.endpoint==="/reports").at(-1).query,query);
 h.run('document.querySelector("#biReportFilters [name=category]").value="Tools";document.querySelector("#biReportFilters [name=store_id]").value="1"');
 await h.action("bi-open:inventory");
 assert.equal(h.run("state.biTab"),"inventory");
 assert.equal(h.run("state.filters.store_id"),2);
 assert.equal(h.run("state.filters.category"),"Seeds");
 assert.equal(h.run('document.querySelector("#biReportFilters [name=category]").value'),"Tools");
 assert.equal(h.run('document.querySelector("#biReportFilters [name=store_id]").value'),"1");
 assert.equal(h.run("JSON.stringify(biMonthlySales(state.report))"),saved);
 assert.equal(h.requests.filter(r=>r.endpoint==="/reports").length,1);
 await h.run("biExport()");
 assert.deepEqual(h.requests.filter(r=>r.endpoint==="/reports/export").at(-1).query,query);
 assert.deepEqual(h.downloads,["agrigrow-sales.csv"]);
});

const accountRows=[
 {...account,name:"QA Staff <unsafe>"},
 {...account,id:17,name:"Disabled staff",email:"retired@example.invalid",active:0},
 {id:1,name:"QA Manager",email:"manager@example.invalid",role:"manager",store_id:1,active:1},
 {id:18,name:"Other manager",email:"other@example.invalid",role:"manager",store_id:2,active:1},
 {id:2,name:"QA Farmer",email:"farmer@example.invalid",role:"farmer",store_id:null,active:1},
 {id:4,name:"QA Admin",email:"admin@example.invalid",role:"admin",store_id:null,active:1}
];
const accountIds=html=>[...html.matchAll(/data-act="mg-account:(\d+)"/g)].map(m=>Number(m[1])).sort((a,b)=>a-b);
const accountRow=(html,id)=>[...html.matchAll(/<tr(?:\s[^>]*)?>[\s\S]*?<\/tr>/g)].map(m=>m[0]).find(row=>row.includes('data-act="mg-account:'+id+'"'));
function accountFilters(h,kind,filters){
 h.context.accountFilterFixture=filters;
 h.run('managementState().filters.'+kind+'={...accountFilterFixture}');
}
function accountShortcutPressed(html,status){
 const button=[...html.matchAll(/<button\b[^>]*>/g)].map(m=>m[0]).find(button=>button.includes('data-act="mg-account-filter:'+status+'"'));
 assert.ok(button,status+" status shortcut missing");
 assert.match(button,/aria-pressed="true"/);
}

test("admin account overview reconciles actual counts, store and unassigned filters without inventing data",async()=>{
 const h=await harness("admin");
 h.fixture.adminAccounts=accountRows;
 h.fixture.stores=[store,{id:2,name:"Other store <unsafe>",location:"ILO",active:0}];
 const initial=await h.render("Users");
 assert.match(initial,/mg-account-overview/);
 assert.match(initial,/QA Staff &lt;unsafe&gt;/);
 assert.match(initial,/Other store &lt;unsafe&gt;/);
 assert.deepEqual(accountIds(initial),[1,2,3,4,17,18]);
 for(const [label,value] of [["Total accounts",6],["Active accounts",5],["Roles represented",4],["Disabled accounts",1]])catalogMetric(initial,label,value);
 assert.match(initial,/<details\b[^>]*class="[^"]*mg-account-permissions[^"]*"/);
 assert.match(initial,/<summary[^>]*>\s*Role permissions\s*<\/summary>/);
 assert.doesNotMatch(initial,/<th[^>]*>\s*(?:Last login|Modules)\s*<\/th>/i);
 assert.match(accountRow(initial,4),/Current account/);
 assert.doesNotMatch(accountRow(initial,4),/data-act="userstatus:4"/);
 assert.match(accountRow(initial,17),/data-act="userstatus:17"/);
 assert.match(accountRow(initial,17),/Activate/);
 accountShortcutPressed(initial,"all");
 await h.action("mg-account-filter:0");
 assert.equal(h.run('mgFilter("users").status'),"0");
 let filtered=await h.render("Users");
 assert.deepEqual(accountIds(filtered),[17]);
 accountShortcutPressed(filtered,"0");
 for(const [label,value] of [["Total accounts",6],["Active accounts",5],["Roles represented",4],["Disabled accounts",1]])catalogMetric(filtered,label,value);
 await h.action("mg-account-filter:1");
 filtered=await h.render("Users");
 assert.deepEqual(accountIds(filtered),[1,2,3,4,18]);
 accountShortcutPressed(filtered,"1");
 await h.action("mg-account-filter:all");
 assert.equal(h.run('mgFilter("users").status')||"","");
 for(const [filters,expected] of [
  [{role:"manager"},[1,18]],[{store:"2"},[18]],[{store:"unassigned"},[2,4]],
  [{role:"staff",status:"0",store:"1"},[17]],[{q:"RETIRED@EXAMPLE.INVALID"},[17]],
  [{q:"#17"},[17]],[{q:"17"},[17]]
 ]){
  accountFilters(h,"users",filters);
  assert.deepEqual(accountIds(await h.render("Users")),expected,JSON.stringify(filters));
 }
 accountFilters(h,"users",{q:"does not exist"});
 assert.match(await h.render("Users"),/No matching accounts/i);
 await h.action("mg-clear:users");
 assert.deepEqual(accountIds(await h.render("Users")),[1,2,3,4,17,18]);
 h.fixture.adminAccounts=[];
 const empty=await h.render("Users");
 for(const label of ["Total accounts","Active accounts","Roles represented","Disabled accounts"])catalogMetric(empty,label,0);
 assert.match(empty,/No accounts/i);
 assert.doesNotMatch(empty,/No matching accounts/i);
 assert.ok(h.requests.every(r=>r.method==="GET"));
 assert.ok(h.requests.every(r=>r.endpoint!=="/staff"));
});

test("manager account overview uses only current store staff and manager records, never permissions escalation",async()=>{
 const h=await harness("manager");
 // The live /staff endpoint does not expose store_id; it scopes in SQL.
 h.fixture.staffAccounts=[...accountRows.slice(0,3),{...accountRows[2],id:19,name:"Peer manager",email:"peer@example.invalid"}].map(({store_id,...row})=>row);
 const overview=await h.render("Staff");
 for(const [label,value] of [["Total accounts",4],["Active accounts",3],["Roles represented",2],["Disabled accounts",1]])catalogMetric(overview,label,value);
 assert.deepEqual(accountIds(overview),[1,3,17,19]);
 assert.doesNotMatch(overview,/name="store"|data-act="userstatus:(?:1|19)"/);
 assert.match(accountRow(overview,1),/Current account/);
 assert.match(accountRow(overview,3),/data-act="userstatus:3"/);
 await h.action("mg-account-filter:0");
 assert.deepEqual(accountIds(await h.render("Staff")),[17]);
 await h.action("mg-account-filter:all");
 assert.deepEqual(accountIds(await h.render("Staff")),[1,3,17,19]);
 const detail=await h.action("mg-account:3");
 assert.match(detail,/QA Staff &lt;unsafe&gt;/);
 assert.match(detail,/staff@example.invalid/);
 assert.match(detail,/QA Store/);
 await assert.rejects(h.action("userstatus:1"),/cannot be managed/i);
 await assert.rejects(h.action("userstatus:19"),/cannot be managed/i);
 assert.match(await h.action("newuser"),/Create staff account/);
 assert.doesNotMatch(h.context.lastMarkup,/name="role"|name="store_id"/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
 assert.ok(h.requests.every(r=>!r.endpoint.startsWith("/admin/")));
 for(const role of ["staff","farmer"]){
  const other=await harness(role);
  assert.equal(other.run('applyRoute("#/staff")'),false);
  assert.equal(other.run('applyRoute("#/account-detail/3")'),false);
  await assert.rejects(other.action("mg-account:3"),/access is required/i);
  await assert.rejects(other.action("newuser"),/access is required/i);
  assert.ok(other.requests.every(r=>!["/staff","/admin/users","/admin/stores"].includes(r.endpoint)));
 }
});

test("account snapshots fail closed on malformed roles, IDs, fields or foreign membership in lists and direct actions",async()=>{
 const h=await harness("manager");
 const invalid=[
  null,{},[null],[account,{...account,name:"Duplicate private record"}],[account,{...account,id:8,email:account.email.toUpperCase()}],
  [{...account,id:0}],[{...account,id:"3"}],[{...account,active:2}],[{...account,active:"1"}],
  [{...account,name:" "}],[{...account,email:null}],[{...account,email:""}],
  [{...account,role:"admin"}],[{...account,role:"farmer"}],[{...account,role:"unknown"}],
  [{...account,store_id:2,name:"Foreign private record"}]
 ];
 const rejected=/Account records could not be verified/i;
 for(const payload of invalid){
  h.fixture.staffAccounts=payload;
  await assert.rejects(h.render("Staff"),rejected);
  await assert.rejects(h.action("mg-account:3"),rejected);
  await assert.rejects(h.action("userstatus:3"),rejected);
  await assert.rejects(h.action("newuser"),rejected);
 }
 h.fixture.staffAccounts=[account];
 assert.match(await h.render("Staff"),/QA Staff/);
 h.fixture.accountListFailure=true;
 await assert.rejects(h.render("Staff"),/Accounts unavailable/i);
 h.fixture.accountListFailure=false;
 assert.match(await h.render("Staff"),/QA Staff/);
 const admin=await harness("admin");
 for(const payload of [
  [{...account,store_id:null}],[{...account,store_id:999}],[{...account,store_id:"1"}],
  [{...account,store_id:undefined}],[{...account,role:"farmer"}],[{...account,role:"admin"}],
  [{...account,role:"custom"}],[account,{...account,id:3,role:"manager"}]
 ]){
  admin.fixture.adminAccounts=payload;
  await assert.rejects(admin.render("Users"),/verified/i);
  await assert.rejects(admin.action("mg-account:3"),/verified/i);
 }
 admin.fixture.adminAccounts=[account];
 for(const stores of [null,{},[store,{...store,name:"Duplicate store"}],[{...store,id:0}],[{...store,active:3}],[{...store,name:null}]]){
  admin.fixture.stores=stores;
  await assert.rejects(admin.render("Users"),/verified/i);
  await assert.rejects(admin.action("mg-account:3"),/verified/i);
 }
 admin.fixture.stores=[store];
 assert.match(await admin.render("Users"),/QA Staff/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
 assert.ok(admin.requests.every(r=>r.method==="GET"));
});

test("account workspace discards a stale snapshot when navigation changes during the read",async()=>{
 const h=await harness("manager");
 h.fixture.staffAccounts=[{...account,name:"Delayed private fixture"}];
 h.fixture.holdAccounts=true;
 h.run('page="Staff"');
 const late=h.run('mgAccounts()');
 await new Promise(setImmediate);
 assert.ok(h.fixture.releaseAccounts);
 h.fixture.staffAccounts=[account];
 const fresh=await h.render("Staff");
 assert.match(fresh,/QA Staff/);
 h.fixture.releaseAccounts();
 assert.equal(await late,null);
 assert.equal(h.run("state.accounts[0].name"),"QA Staff");
 assert.doesNotMatch(h.context.lastMarkup,/Delayed private fixture/);
});

const browseProducts=[
 product,
 {...product,id:102,name:"Garden tools",sku:"TOOL-2",category:"Tools",unit:"pc",available:0},
 {...product,id:103,name:"Other-store seed",sku:"SEED-3",store_id:2,store_name:"Other store <unsafe>",available:4}
];
const farmerCardIds=html=>[...html.matchAll(/data-act="productdetail:(\d+)"/g)].map(m=>Number(m[1])).sort((a,b)=>a-b);
test("farmer browse filters verified public listings by name or SKU, category, store and stock",async()=>{
 const h=await harness("farmer");h.fixture.browseListings=browseProducts;
 const initial=await h.render("Browse");
 assert.deepEqual(farmerCardIds(initial),[101,102,103]);
 assert.deepEqual(JSON.parse(h.run('JSON.stringify(Object.keys(state.products[0]).sort())')),["available","category","id","name","price","sku","store_id","store_name","unit"]);
 assert.match(initial,/Other store &lt;unsafe&gt;/);
 assert.match(initial,/Out of stock/);
 assert.match(initial,/data-act="add:102"[^>]*disabled/);
 if(initial.includes('value="out"')){
  h.run('farmerState().filters.stock="out"');assert.deepEqual(farmerCardIds(await h.render("Browse")),[102]);
 }
 for(const [filters,expected] of [
  [{query:"seed-1"},[101]],[{query:"GARDEN"},[102]],[{category:"Tools"},[102]],
  [{store:"2"},[103]],[{stock:"in"},[101,103]],
  [{category:"Seeds",store:"2",stock:"in"},[103]],[{query:"not listed"},[]]
 ]){
  h.context.browseFilter={query:"",category:"",store:"",stock:"all",...filters};
  h.run("farmerState().filters=browseFilter");
  assert.deepEqual(farmerCardIds(await h.render("Browse")),expected,JSON.stringify(filters));
 }
 h.context.browseFilter={query:"",category:"",store:"",stock:"all"};
 await h.action("farmer-clear-filters");
 assert.deepEqual(farmerCardIds(h.context.lastMarkup),[101,102,103]);
 await h.action("add:101");assert.match(h.context.lastMarkup,/1 in cart/);
 const detail=await h.action("productdetail:101");
 assert.match(detail,/SEED-1/); assert.match(detail,/bag/); assert.match(detail,/QA Store/);
 h.fixture.browseListings=[];
 assert.match(await h.render("Product detail"),/Product unavailable/);
 assert.doesNotMatch(h.context.lastMarkup,/farmer-detail-add/);
});

test("farmer product snapshots reject malformed fields, duplicate listing IDs, and contradictory store metadata",async()=>{
 const h=await harness("farmer");
 for(const payload of [
  null,{},[null],[product,{...product,name:"Duplicate fixture"}],
  [{...product,id:0}],[{...product,id:"101"}],[{...product,id:2147483648}],
  [{...product,store_id:0}],[{...product,store_id:"1"}],[{...product,store_id:2147483648}],
  [{...product,name:" "}],[{...product,sku:null}],[{...product,category:""}],
  [{...product,unit:5}],[{...product,store_name:" "}],[{...product,price:-1}],
  [{...product,price:0.5}],[{...product,price:Number.MAX_SAFE_INTEGER+1}],
  [{...product,available:-1}],[{...product,available:"3"}],[{...product,available:Number.MAX_SAFE_INTEGER+1}],
  [{...product,active:0}],[{...product,active:"1"}],
  [product,{...product,id:102,store_name:"Contradictory store"}]
 ]){
  h.fixture.browseListings=[product];await h.render("Browse");
  h.fixture.browseListings=payload;
  await assert.rejects(h.render("Browse"),/Product data could not be verified/i);
  assert.equal(h.run("state.products"),null);
  await assert.rejects(h.action("add:101"),/product|catalog|stock|listing/i);
  assert.equal(h.run("cart.length"),0);
 }
 h.fixture.browseListings=[product];await h.render("Browse");
 h.fixture.listingsFailure=true;
 await assert.rejects(h.render("Browse"),/Product catalog unavailable|product data/i);
 assert.equal(h.run("state.products"),null);
 h.fixture.listingsFailure=false;
 assert.match(await h.render("Browse"),/Rice &lt;unsafe&gt;/);
 assert.ok(h.requests.every(x=>x.method==="GET"));
});

test("farmer browse ignores a stale listing response rather than overwriting a newer snapshot",async()=>{
 const h=await harness("farmer");
 h.fixture.browseListings=[{...product,name:"Delayed fixture"}];h.fixture.holdListings=true;
 const late=h.run("farmerLoadListings()");
 await new Promise(setImmediate);
 assert.ok(h.fixture.releaseListings);
 h.fixture.browseListings=[product];
 assert.match(await h.render("Browse"),/Rice &lt;unsafe&gt;/);
 h.fixture.releaseListings();
 assert.equal(await late,false);
 assert.equal(h.run("state.products[0].name"),product.name);
});

test("farmer cart keeps exact centavo totals and never silently proceeds with unavailable or repriced stock",async()=>{
 const h=await harness("farmer");
 const expensive={...product,price:Number.MAX_SAFE_INTEGER-1,available:3};
 h.fixture.browseListings=[expensive];await h.render("Browse");await h.action("add:101");
 const cartMarkup=await h.render("Cart");
 assert.match(cartMarkup,/₱90,071,992,547,409\.90/);
 h.fixture.browseListings=[{...expensive,price:expensive.price-1}];
 const repriced=await h.render("Cart");
 assert.match(repriced,/Current price: ₱90,071,992,547,409\.89/);
 assert.match(repriced,/data-act="checkout"[^>]*disabled/);
 await h.action("farmer-accept-price:101");
 assert.equal(h.run("cart[0].price"),expensive.price-1);
 h.fixture.browseListings=[];const unavailable=await h.render("Cart");
 assert.match(unavailable,/no longer available/i);
 assert.match(unavailable,/data-act="checkout"[^>]*disabled/);
 assert.ok(h.requests.every(x=>x.method==="GET"));
});

test("farmer checkout retains the exact request and cart when a confirmation cannot be verified",async()=>{
 const invalid=[
  o=>({...o,farmer_id:999}),o=>({...o,store_id:999}),o=>({...o,status:"Ready"}),
  o=>({...o,payment_status:"Paid"}),o=>({...o,fulfillment:"Delivery",address:"Wrong address"}),
  o=>({...o,payment_method:"Bank transfer"}),o=>({...o,contact:"Wrong contact"}),
  o=>({...o,address:"Wrong address"}),o=>({...o,total:o.total+1}),
  o=>({...o,lines:o.lines.map(x=>({...x,listing_id:999}))}),
  o=>({...o,lines:o.lines.map(x=>({...x,qty:x.qty+1})),total:o.total*2}),
  o=>({...o,lines:o.lines.map(x=>({...x,price:x.price-1})),total:o.total-1}),
  o=>({...o,lines:o.lines.map(x=>({...x,name:"Different snapshot name"}))}),
  o=>({...o,lines:o.lines.map(x=>({...x,sku:"NOT-SAME"}))}),
  o=>({...o,lines:o.lines.map(x=>({...x,unit:"different"}))}),
  o=>({...o,updated:"2025-12-17T01:00:00Z"}),
  o=>({...o,lines:[]}),o=>({...o,id:0}),o=>({...o,id:2147483648,lines:o.lines.map(l=>({...l,order_id:2147483648}))}),
  o=>({...o,unexpected:"Additional private value"}),
  o=>({...o,lines:o.lines.map(l=>({...l,unexpected:"Private line value"}))}),
  o=>Object.fromEntries(Object.entries(o).filter(([k])=>k!=="notes"))
 ];
 const h=await harness("farmer");
 await h.render("Browse");await h.action("add:101");await h.action("checkout");
 const payload={fulfillment:"Pickup",payment_method:"Cash",contact:"Private checkout contact",address:""};
 for(const modify of invalid){
  h.fixture.modifyCheckoutResponse=modify;
  await bindCheckout(h,payload).send();
  assert.equal(h.run("page"),"Checkout");
  assert.equal(h.run("cart.length"),1);
  assert.ok(h.run("!!farmerState().pending"));
  assert.doesNotMatch(h.context.lastMarkup,/Order submitted/);
  const persisted=h.storage.get("agri_pending_checkout:2");
  assert.ok(persisted);assert.doesNotMatch(persisted,/Private checkout contact|contact|address/);
 }
 delete h.fixture.modifyCheckoutResponse;
 await bindCheckout(h,payload).send();
 assert.equal(h.run("page"),"Order confirmation");
 assert.match(h.context.lastMarkup,/ORD-0203/);
 assert.equal(h.run("cart.length"),0);
 assert.equal(h.storage.has("agri_pending_checkout:2"),false);
 const attempts=h.requests.filter(x=>x.endpoint==="/orders"&&x.method==="POST");
 assert.equal(attempts.length,invalid.length+1);
 assert.equal(new Set(attempts.map(x=>x.headers["Idempotency-Key"])).size,1);
 assert.equal(new Set(attempts.map(x=>x.body)).size,1);
});

// F04/F05: a success acknowledgement is necessary but not sufficient. Never
// announce confirmation until a separately obtained role-scoped order proves it.
const checkoutPosts=h=>h.requests.filter(r=>r.endpoint==="/orders"&&r.method==="POST");
const checkoutReads=h=>h.requests.filter(r=>/^\/orders\/\d+$/.test(r.endpoint)&&r.method==="GET");
const fullOrderReads=h=>h.requests.filter(r=>r.endpoint==="/orders"&&r.method==="GET");
const checkoutToast=h=>h.run('document.querySelector("#toast").textContent');
const checkoutValues={fulfillment:"Delivery",payment_method:"Cash",contact:"Private fixture phone",address:"Private fixture address"};
const checkoutSuccess=/submitted successfully|order submitted|acknowledged/i;
const checkoutPending=h=>h.run("farmerState().pending");
async function openCheckout(h){
 await h.render("Browse");await h.action("add:101");await h.action("checkout");
}
function bindCheckout(h,values=checkoutValues){
 const submitted=form({...values}),events={},submit=node(),error=node();
 submitted.isConnected=true;submit.disabled=false;
 submitted.elements=Object.fromEntries(Object.entries(values).map(([k,v])=>[k,{...node(),value:v}]));
 submitted.addEventListener=(type,fn)=>{events[type]=fn;};
 submitted.querySelector=s=>s==="#farmerCheckoutError"?error:submit;
 submitted.querySelectorAll=()=>[...Object.values(submitted.elements),submit];
 const original=h.context.document.querySelector.bind(h.context.document);
 h.context.document.querySelector=s=>s==="#farmerCheckoutForm"?submitted:original(s);
 h.run("farmerBind()");
 assert.equal(typeof events.submit,"function");
 return {submitted,send:()=>events.submit({preventDefault(){},currentTarget:submitted})};
}
function assertCheckoutUnresolved(h){
 assert.ok(checkoutPending(h));
 assert.equal(checkoutPending(h).inFlight,false);
 assert.equal(h.run("cart.length"),1);
 assert.equal(h.run("page"),"Checkout");
 assert.doesNotMatch(checkoutToast(h),checkoutSuccess);
 assert.doesNotMatch(h.context.lastMarkup,/Order submitted/);
 const stored=h.storage.get("agri_pending_checkout:2");assert.ok(stored);
 assert.doesNotMatch(stored,/Private fixture|contact|address/);
}
test("checkout awaits independent read and suppresses duplicate submission before verified confirmation",async()=>{
 const h=await harness("farmer");await openCheckout(h);
 h.fixture.holdCheckoutRead=true;h.fixture.orderQueueFailure=true;
 const ui=bindCheckout(h),sending=ui.send();await new Promise(setImmediate);
 assert.equal(checkoutPosts(h).length,1);
 assert.equal(checkoutReads(h).length,1);
 assert.equal(typeof h.fixture.releaseCheckoutRead,"function");
 assert.ok(checkoutPending(h));assert.equal(checkoutPending(h).inFlight,true);
 assert.equal(h.run("cart.length"),1);assert.equal(h.run("page"),"Checkout");
 assert.doesNotMatch(checkoutToast(h),checkoutSuccess);
 await ui.send();assert.equal(checkoutPosts(h).length,1);
 // A fresh form opened while the response is pending cannot retry either.
 await h.render("Checkout");await bindCheckout(h).send();
 assert.equal(checkoutPosts(h).length,1);
 h.fixture.releaseCheckoutRead();await sending;
 assert.equal(h.run("page"),"Order confirmation");assert.equal(h.run("cart.length"),0);
 assert.ok(!checkoutPending(h));assert.equal(h.storage.has("agri_pending_checkout:2"),false);
 assert.match(h.context.lastMarkup,/ORD-0203/);assert.match(checkoutToast(h),checkoutSuccess);
 const io=h.requests.filter(r=>r.endpoint==="/orders"||r.endpoint.startsWith("/orders/"));
 assert.deepEqual(io.map(r=>[r.method,r.endpoint]),[["POST","/orders"],["GET","/orders/203"]]);
 assert.equal(io[1].headers.Authorization,io[0].headers.Authorization);
 assert.equal(fullOrderReads(h).length,0);
 assert.deepEqual(io[1].query,{});
});
test("checkout retains original key, payload and cart for missing, malformed, foreign or inconsistent independent snapshots",async()=>{
 const h=await harness("farmer");await openCheckout(h);
 const invalid=[
  ()=>undefined,()=>null,
  o=>[o],o=>({items:[o]}),
  o=>({...o,id:209,lines:o.lines.map(l=>({...l,order_id:209}))}),
  o=>({...o,unexpected:"Extra private field"}),
  o=>({...o,lines:o.lines.map(l=>({...l,unexpected:"Extra private line field"}))}),
  o=>Object.fromEntries(Object.entries(o).filter(([k])=>k!=="notes")),
  o=>({...o,farmer_id:999}),
  o=>({...o,store_id:999}),
  o=>({...o,contact:"Different fixture contact"}),
  o=>({...o,lines:o.lines.map(l=>({...l,id:999}))}),
  o=>({...o,lines:o.lines.map(l=>({...l,name:"Changed snapshot product"}))}),
  o=>({...o,total:o.total+1}),
  o=>({...o,created:"2026-12-17T00:00:00Z"}),
  o=>({...o,updated:"2026-12-17T00:00:00Z"}),
  o=>({...o,lines:o.lines.map(l=>({...l,returned:1}))})
 ];
 for(const modify of invalid){
  h.fixture.modifyCheckoutRead=modify;
  await bindCheckout(h).send();assertCheckoutUnresolved(h);
 }
 delete h.fixture.modifyCheckoutRead;
 // A failed GET, even one returning a definitive-looking 404, cannot prove
 // the earlier POST did not write. A rejection during replay cannot either.
 h.fixture.selectedOrderFailure=true;h.fixture.selectedOrderFailureStatus=404;
 await bindCheckout(h).send();assertCheckoutUnresolved(h);
 delete h.fixture.selectedOrderFailure;
 h.fixture.checkoutReject={status:409,detail:"Insufficient available stock"};
 await bindCheckout(h,{...checkoutValues,contact:"Changed form value"}).send();assertCheckoutUnresolved(h);
 delete h.fixture.checkoutReject;
 await bindCheckout(h).send();
 assert.ok(!checkoutPending(h));assert.equal(h.run("cart.length"),0);assert.match(checkoutToast(h),checkoutSuccess);
 const attempts=checkoutPosts(h);
 assert.equal(attempts.length,invalid.length+3);assert.equal(new Set(attempts.map(x=>x.body)).size,1);
 assert.equal(new Set(attempts.map(x=>x.headers["Idempotency-Key"])).size,1);
 assert.equal(checkoutReads(h).length,invalid.length+2);
 assert.ok(checkoutReads(h).every(r=>r.endpoint==="/orders/203"&&Object.keys(r.query).length===0));
 assert.equal(fullOrderReads(h).length,0);
});
test("a valid first acknowledgement pins order identity across rejected recovery reads and contradictory replay acknowledgements",async()=>{
 const h=await harness("farmer");await openCheckout(h);
 h.fixture.modifyCheckoutRead=()=>undefined;
 await bindCheckout(h).send();assertCheckoutUnresolved(h);
 assert.equal(checkoutReads(h).length,1);
 delete h.fixture.modifyCheckoutRead;
 for(const inconsistent of [
  o=>({...o,id:209,lines:o.lines.map(l=>({...l,id:609,order_id:209}))}),
  o=>({...o,lines:o.lines.map(l=>({...l,id:609}))}),
  o=>({...o,created:"2026-12-16T01:00:00Z"})
 ]){
  h.fixture.modifyCheckoutResponse=inconsistent;
  await bindCheckout(h).send();assertCheckoutUnresolved(h);
  assert.equal(checkoutReads(h).length,1,"contradictory acknowledgement must fail before read");
 }
 delete h.fixture.modifyCheckoutResponse;
 await bindCheckout(h).send();
 const posts=checkoutPosts(h);assert.equal(posts.length,5);
 assert.equal(new Set(posts.map(r=>r.body)).size,1);
 assert.equal(new Set(posts.map(r=>r.headers["Idempotency-Key"])).size,1);
 assert.equal(checkoutReads(h).length,2);
 assert.equal(h.run("farmerState().confirmation.id"),203);
 assert.ok(!checkoutPending(h));
});
test("initial definitive checkout rejection allows correction, but ambiguous replay rejection retains the attempt",async()=>{
 const h=await harness("farmer");await openCheckout(h);
 h.fixture.checkoutReject={status:409,detail:"Price changed; review cart"};
 await bindCheckout(h).send();assert.equal(h.run("cart.length"),1);assert.ok(!checkoutPending(h));
 assert.equal(h.storage.has("agri_pending_checkout:2"),false);assert.equal(checkoutReads(h).length,0);
 delete h.fixture.checkoutReject;h.fixture.timeoutCheckout=true;
 const corrected={...checkoutValues,contact:"Private fixture corrected"};
 await bindCheckout(h,corrected).send();assertCheckoutUnresolved(h);
 h.fixture.checkoutReject={status:422,detail:"Synthetic validation error"};
 await bindCheckout(h,corrected).send();assertCheckoutUnresolved(h);
 delete h.fixture.checkoutReject;await bindCheckout(h,corrected).send();
 const [first,uncertain,rejected,retried]=checkoutPosts(h);
 assert.notEqual(first.headers["Idempotency-Key"],uncertain.headers["Idempotency-Key"]);
 for(const attempt of [rejected,retried]){
  assert.equal(attempt.headers["Idempotency-Key"],uncertain.headers["Idempotency-Key"]);
  assert.equal(attempt.body,uncertain.body);
 }
 assert.ok(!checkoutPending(h));assert.equal(h.run("cart.length"),0);
});
test("checkout accepts an independent snapshot with legitimate concurrent forward progression",async()=>{
 for(const status of ["Confirmed","Ready","Completed","Cancelled"]){
  const h=await harness("farmer");await openCheckout(h);
  const later="2026-12-17T03:00:00Z";
  h.fixture.modifyCheckoutRead=o=>({...o,status,updated:later,
   completed_at:status==="Completed"?later:null,payment_status:status==="Completed"?"Paid":"Unpaid"});
  await bindCheckout(h).send();
  assert.ok(!checkoutPending(h),status);assert.equal(h.run("cart.length"),0);
  assert.equal(h.run("page"),"Order confirmation");assert.match(h.context.lastMarkup,new RegExp(status));
  assert.match(checkoutToast(h),checkoutSuccess);
 }
});
test("detached and stale checkout form events cannot start another order",async()=>{
 const h=await harness("farmer");await openCheckout(h);
 const detached=bindCheckout(h);detached.submitted.isConnected=false;await detached.send();
 const stale=bindCheckout(h);await h.render("Checkout");await stale.send();
 assert.equal(checkoutPosts(h).length,0);assert.ok(!checkoutPending(h));assert.equal(h.run("cart.length"),1);
});
test("checkout rejects in-place cart changes after binding and invalid form values before a reservation",async()=>{
 const h=await harness("farmer");await openCheckout(h);
 const stale=bindCheckout(h);h.run("cart[0].qty++");
 await stale.send();assert.equal(checkoutPosts(h).length,0);
 await h.render("Checkout");
 for(const values of [
  {...checkoutValues,fulfillment:"Shipping"},
  {...checkoutValues,payment_method:"Credit card"},
  {...checkoutValues,contact:"   "},
  {...checkoutValues,contact:"\u0085"},
  {...checkoutValues,contact:"x".repeat(501)},
  {...checkoutValues,address:" "}
 ]){
  await bindCheckout(h,values).send();
  assert.equal(checkoutPosts(h).length,0,JSON.stringify(values).slice(0,80));
  assert.ok(!checkoutPending(h));
 }
});
test("checkout mismatched idempotency response cannot unlock an original in-tab payload",async()=>{
 const h=await harness("farmer");await openCheckout(h);
 h.fixture.timeoutCheckout=true;await bindCheckout(h).send();assertCheckoutUnresolved(h);
 h.fixture.checkoutReject={status:409,detail:"Idempotency key already used for different data"};
 await bindCheckout(h,{...checkoutValues,contact:"Changed fixture phone"}).send();assertCheckoutUnresolved(h);
 assert.equal(checkoutPending(h).payload.contact,checkoutValues.contact);
 delete h.fixture.checkoutReject;await bindCheckout(h,{...checkoutValues,contact:"Another fixture phone"}).send();
 const attempts=checkoutPosts(h);
 assert.equal(attempts.length,3);assert.equal(new Set(attempts.map(x=>x.body)).size,1);
 assert.equal(new Set(attempts.map(x=>x.headers["Idempotency-Key"])).size,1);
 assert.ok(!checkoutPending(h));
});
test("reloaded checkout permits correcting mismatched private re-entry without changing the original key",async()=>{
 const h=await harness("farmer");await openCheckout(h);
 h.fixture.timeoutCheckout=true;await bindCheckout(h).send();assertCheckoutUnresolved(h);
 const original=checkoutPosts(h)[0],persisted=h.storage.get("agri_pending_checkout:2");
 h.run("state={};cart=[];");await h.render("Checkout");
 h.fixture.checkoutReject={status:409,detail:"Idempotency key already used for different data"};
 await bindCheckout(h,{...checkoutValues,contact:"Mistyped fixture contact"}).send();assertCheckoutUnresolved(h);
 assert.ok(!checkoutPending(h).payload,"restored attempt allows private correction");
 assert.equal(h.storage.get("agri_pending_checkout:2"),persisted);
 delete h.fixture.checkoutReject;await bindCheckout(h).send();
 const attempts=checkoutPosts(h);
 assert.equal(attempts.length,3);assert.notEqual(attempts[1].body,original.body);
 assert.equal(attempts[2].body,original.body);
 assert.equal(new Set(attempts.map(x=>x.headers["Idempotency-Key"])).size,1);
 assert.ok(!checkoutPending(h));
});
test("checkout completion after navigating away does not hijack the selected workspace",async()=>{
 const h=await harness("farmer");await openCheckout(h);h.fixture.holdCheckoutPost=true;
 const ui=bindCheckout(h),sending=ui.send();await new Promise(setImmediate);
 assert.equal(checkoutPosts(h).length,1);assert.equal(typeof h.fixture.releaseCheckoutPost,"function");
 await h.render("Orders");const previousPage=h.run("page");
 h.fixture.releaseCheckoutPost();await sending;
 assert.equal(h.run("page"),previousPage);assert.equal(h.run("cart.length"),0);assert.ok(!checkoutPending(h));
});
test("checkout responses cannot change a replacement session or leak submitted contact after reload",async()=>{
 for(const held of ["Post","Read"]){
  const h=await harness("farmer");await openCheckout(h);
  h.fixture["holdCheckout"+held]=true;
  const sending=bindCheckout(h).send();await new Promise(setImmediate);
  assert.equal(typeof h.fixture["releaseCheckout"+held],"function");
  const metadata=h.storage.get("agri_pending_checkout:2");assert.ok(metadata);assert.doesNotMatch(metadata,/Private fixture|contact|address/);
  h.run('user={...user,id:999};token="replacement-session";state={};cart=[{id:999}];++renderId;');
  h.fixture["releaseCheckout"+held]();await sending;
  assert.deepEqual(Object.keys(h.run("state")),[]);assert.equal(h.run("cart[0].id"),999);
  assert.equal(h.storage.get("agri_pending_checkout:2"),metadata);
  assert.doesNotMatch(checkoutToast(h),checkoutSuccess);
 }
});
test("farmer orderable quantity and cart limits match the API without rounding or allowing a write",async()=>{
 const h=await harness("farmer");
 h.fixture.browseListings=[{...product,available:Number.MAX_SAFE_INTEGER,price:1}];
 await h.render("Browse");
 const detail=await h.action("productdetail:101");
 assert.match(detail,/max="2147483647"/);
 await assert.rejects(h.run('farmerAdd(101,2147483648)'),/quantity|limit/i);
 assert.equal(h.run("cart.length"),0);
 await h.run('farmerAdd(101,2147483647)');
 assert.equal(h.run("cart[0].qty"),2147483647);
 await assert.rejects(h.action("increment:101"),/quantity|stock|limit/i);
 // Construct a maximally full valid cart without making 100 redundant page renders.
 h.fixture.browseListings=Array.from({length:101},(_,i)=>({...product,id:i+1,sku:"QA-"+(i+1)}));
 await h.render("Browse");
 h.run("cart=state.products.slice(0,100).map(x=>({...x,qty:1}))");
 await assert.rejects(h.action("add:101"),/cart|line|product|100|limit/i);
 assert.equal(h.run("cart.length"),100);
 // A single line fits safely, two units exceed JS/API integer total range.
 h.fixture.browseListings=[{...product,price:Number.MAX_SAFE_INTEGER,available:3}];
 h.run("cart=[]");await h.render("Browse");await h.action("add:101");
 await assert.rejects(h.action("increment:101"),/total|limit|range/i);
 assert.equal(h.run("cart[0].qty"),1);
 assert.ok(h.requests.every(x=>x.method==="GET"));
});

test("farmer submission from a stale or invalidated checkout cannot reserve stock",async()=>{
 const h=await harness("farmer");
 await h.render("Browse");await h.action("add:101");await h.action("checkout");
 const prior=bindCheckout(h,{fulfillment:"Pickup",payment_method:"Cash",contact:"Synthetic checkout contact",address:""});
 // A checkout DOM is no longer current once a later render navigates away.
 await h.render("Browse");
 await prior.send();
 assert.equal(checkoutPosts(h).length,0);
 await h.action("checkout");
 const invalidated=bindCheckout(h);
 h.fixture.browseListings=[{...product,price:-1}];
 await assert.rejects(h.render("Checkout"),/Product data could not be verified/i);
 // A stale submit must be ignored, rather than trying to render again
 // or sending an order against an unavailable catalog snapshot.
 await invalidated.send();
 assert.equal(h.requests.filter(x=>x.endpoint==="/orders"&&x.method==="POST").length,0);
 assert.equal(h.run("cart.length"),1);
 assert.equal(h.run("!!farmerState().pending"),false);
});

test("farmer reload restores an outstanding attempt and can retry while catalog is unavailable",async()=>{
 const h=await harness("farmer");
 await h.render("Browse");await h.action("add:101");await h.action("checkout");
 const payload={fulfillment:"Delivery",payment_method:"Bank transfer",contact:"Private fixture phone",address:"Private fixture delivery address"};
 h.fixture.timeoutCheckout=true;await bindCheckout(h,payload).send();
 const stored=h.storage.get("agri_pending_checkout:2");
 assert.ok(stored);assert.doesNotMatch(stored,/Private fixture|contact|address/);
 h.run("state={};cart=[]");
 h.fixture.listingsFailure=true;
 const reads=h.requests.filter(r=>r.endpoint==="/listings").length;
 const frozenCart=await h.render("Cart");
 assert.match(frozenCart,/Original submitted cart/);assert.match(frozenCart,/Recover order/);
 assert.doesNotMatch(frozenCart,/This listing is no longer available/);
 const recovery=await h.action("checkout");
 assert.match(recovery,/Recover your order/);
 assert.match(recovery,/Re-enter the same contact and delivery address/);
 assert.equal(h.requests.filter(r=>r.endpoint==="/listings").length,reads);
 assert.equal(h.run("farmerState().pending.restored"),true);
 await bindCheckout(h,payload).send();
 assert.equal(h.run("page"),"Order confirmation");
 assert.equal(h.storage.has("agri_pending_checkout:2"),false);
 const posted=h.requests.filter(r=>r.endpoint==="/orders"&&r.method==="POST");
 assert.equal(posted.length,2);
 assert.equal(posted[0].headers["Idempotency-Key"],posted[1].headers["Idempotency-Key"]);
 assert.equal(posted[0].body,posted[1].body);
});

test("farmer only clears confirmed API rejections and compares server-normalized contact text",async()=>{
 const h=await harness("farmer");
 assert.equal(h.run('farmerDefinitiveRejection({status:503,message:"Insufficient available stock"})'),false);
 assert.equal(h.run('farmerDefinitiveRejection({message:"Record not found"})'),false);
 assert.equal(h.run('farmerDefinitiveRejection({status:409,message:"Price changed; review cart"})'),true);
 assert.equal(h.run('farmerDefinitiveRejection({status:422,message:"Idempotency-Key required"})'),false);
 assert.equal(h.run('farmerDefinitiveRejection({status:404,message:"Record not found"})'),true);
 assert.equal(h.run('farmerServerText("\u0085\u001c contact \u0085")'),"contact");
});

const directoryStores=[
 store,
 {id:8,name:"Harvest <unsafe>",location:"Kabankalan",active:0},
 {id:19,name:"Farm essentials",location:"San Carlos",active:1}
];
const directoryIds=markup=>[...markup.matchAll(/data-act="mg-store:(\d+)"/g)].map(m=>Number(m[1])).sort((a,b)=>a-b);
const directoryStoreRow=(markup,id)=>[...markup.matchAll(/<tr(?:\s[^>]*)?>[\s\S]*?<\/tr>/g)].map(m=>m[0]).find(row=>row.includes('data-act="mg-store:'+id+'"'));
const setDirectoryFilters=(h,filters)=>{
 h.context.directoryFilterFixture=filters;
 h.run('managementState().filters.stores={...directoryFilterFixture}');
};
function directoryShortcutPressed(markup,status){
 const button=[...markup.matchAll(/<button\b[^>]*>/g)].map(m=>m[0]).find(m=>m.includes('data-act="mg-store-filter:'+status+'"'));
 assert.ok(button,status+" store status shortcut missing");
 assert.match(button,/aria-pressed="true"/);
}

test("platform store directory status cards reconcile validated records and preserve scoped filters",async()=>{
 const h=await harness("admin");h.fixture.stores=directoryStores;
 const initial=await h.render("Stores");
 const metrics=[["Total stores",3],["Active stores",2],["Inactive stores",1]];
 for(const [label,count] of metrics)catalogMetric(initial,label,count);
 assert.deepEqual(directoryIds(initial),[1,8,19]);
 assert.match(initial,/Harvest &lt;unsafe&gt;/);
 assert.match(directoryStoreRow(initial,8),/data-act="storestatus:8"/);
 assert.match(directoryStoreRow(initial,8),/Activate/);
 assert.doesNotMatch(directoryStoreRow(initial,8),/Deactivate/);
 assert.match(directoryStoreRow(initial,19),/Deactivate/);
 directoryShortcutPressed(initial,"all");
 await h.action("mg-store-filter:0");
 assert.equal(h.run('mgFilter("stores").status'),"0");
 const filtered=await h.render("Stores");
 assert.deepEqual(directoryIds(filtered),[8]);
 directoryShortcutPressed(filtered,"0");
 for(const [label,count] of metrics)catalogMetric(filtered,label,count);
 await h.action("mg-store-filter:1");
 assert.deepEqual(directoryIds(await h.render("Stores")),[1,19]);
 await h.action("mg-store-filter:all");
 assert.equal(h.run('mgFilter("stores").status')||"","");
 for(const [filters,expected] of [
  [{q:"kabankalan"},[8]],[{q:"HARVEST"},[8]],[{q:"19"},[19]],
  [{q:"farm",status:"1"},[19]],[{q:"farm",status:"0"},[]]
 ]){
  setDirectoryFilters(h,filters);
  assert.deepEqual(directoryIds(await h.render("Stores")),expected,JSON.stringify(filters));
 }
 setDirectoryFilters(h,{q:"not in directory"});
 const noMatch=await h.render("Stores");
 assert.match(noMatch,/No matching stores/i);
 assert.deepEqual(directoryIds(noMatch),[]);
 await h.action("mg-clear:stores");
 assert.deepEqual(directoryIds(await h.render("Stores")),[1,8,19]);
 h.fixture.stores=[];
 const empty=await h.render("Stores");
 for(const label of metrics.map(([label])=>label))catalogMetric(empty,label,0);
 assert.match(empty,/No stores found/i);
 assert.doesNotMatch(empty,/No matching stores/i);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("platform store workspace rejects unreliable directory snapshots, including direct actions and pending review",async()=>{
 const h=await harness("admin");
 // A prior successful directory must not survive an unreliable refresh.
 await h.render("Stores");
 for(const payload of [
  null,{},[null],[store,{...store,name:"Duplicate fixture"}],
  [{...store,id:0}],[{...store,id:-1}],[{...store,id:1.5}],[{...store,id:"1"}],[{...store,id:9007199254740992}],
  [{...store,name:" "}],[{...store,name:null}],[{...store,location:" "}],[{...store,location:null}],[{...store,location:5}],
  [{...store,active:2}],[{...store,active:"0"}],[{...store,active:true}]
 ]){
  h.fixture.stores=payload;
  for(const navigate of [()=>h.render("Stores"),()=>h.action("mg-store:1"),()=>h.action("storestatus:1"),()=>h.action("newstore")]){
   await assert.rejects(navigate(),/store.*(?:verified|invalid|unavailable)|(?:verified|invalid|unavailable).*store/i,JSON.stringify(payload));
   assert.equal(h.run("state.stores"),null);
  }
 }
 h.fixture.stores=[store];
 assert.match(await h.render("Stores"),/QA Store/);
 h.fixture.storeListFailure=true;
 await assert.rejects(h.render("Stores"),/unavailable/i);
 assert.equal(h.run("state.stores"),null);
 h.run('managementState().adminWrites={store:{id:1,name:"QA Store",location:"Bacolod",active:0,before:{id:1,name:"QA Store",location:"Bacolod",active:1},inFlight:false,actor:user,actorId:user.id,actorRole:user.role,actorStore:user.store_id,session:token}}');
 await assert.rejects(h.action("mg-admin-reviewed:store"),/review|valid/i);
 assert.ok(h.run('mgAdminPending("store")'));
 h.fixture.storeListFailure=false;
 assert.match(await h.render("Stores"),/Administration change not confirmed/);
 await h.action("mg-admin-reviewed:store");
 assert.ok(!h.run('mgAdminPending("store")'));
 for(const role of ["farmer","staff","manager"]){
  const other=await harness(role);
  for(const op of ["mg-store:1","storestatus:1","newstore"])await assert.rejects(other.action(op),/access is required/i);
  assert.ok(other.requests.every(r=>r.endpoint!=="/admin/stores"));
 }
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("delayed store snapshots cannot replace the latest directory after navigation",async()=>{
 const h=await harness("admin");
 await h.render("Stores");
 h.fixture.stores=[{...store,name:"Delayed store fixture"}];
 h.fixture.holdStores=true;
 const delayed=h.run('mgStores()');
 await new Promise(setImmediate);
 assert.ok(h.fixture.releaseStores);
 assert.equal(h.run("state.stores"),null);
 h.fixture.stores=directoryStores;
 const fresh=await h.render("Stores");
 assert.deepEqual(directoryIds(fresh),[1,8,19]);
 h.fixture.releaseStores();
 assert.equal(await delayed,null);
 assert.equal(h.run("state.stores.length"),3);
 assert.equal(h.run("state.stores[0].name"),store.name);
 assert.doesNotMatch(h.context.lastMarkup,/Delayed store fixture/);
});

test("verified store detail keeps profile and activation separate from assigned account retrieval",async()=>{
 const h=await harness("admin");h.fixture.stores=directoryStores;
 const assigned=[{...account,name:"Assigned & private fixture"},{...account,id:101,name:"Other store account",email:"other@example.invalid",store_id:8}];
 h.fixture.adminAccounts=assigned;
 await h.render("Stores");
 const detail=await h.action("mg-store:1");
 assert.match(detail,/QA Store/);
 assert.match(detail,/Bacolod/);
 assert.match(detail,/Assigned &amp; private fixture/);
 assert.doesNotMatch(detail,/Other store account/);
 assert.match(detail,/data-act="storestatus:1"/);
 assert.match(detail,/not supported|unavailable/i); // owner/contact/profile edit remains explicit.
 for(const invalid of [null,[{...account,store_id:994}], [account,{...account,id:3,name:"Duplicate person"}]]){
  h.fixture.adminAccounts=invalid;
  const partial=await h.action("mg-store:1");
  assert.match(partial,/QA Store/);
  assert.match(partial,/Assigned accounts unavailable/i);
  assert.match(partial,/Retry assigned accounts/i);
  assert.match(partial,/data-act="storestatus:1"/);
  assert.doesNotMatch(partial,/Duplicate person|Assigned &amp; private fixture/);
  assert.equal(h.run("state.accounts"),null);
 }
 h.fixture.adminAccounts=assigned;h.fixture.accountListFailure=true;
 const unavailable=await h.action("mg-store:1");
 assert.match(unavailable,/Assigned accounts unavailable/i);
 assert.match(unavailable,/Bacolod/);
 assert.match(unavailable,/data-act="storestatus:1"/);
 h.fixture.accountListFailure=false;
 assert.match(await h.action("mg-store:1"),/Assigned &amp; private fixture/);
 h.fixture.adminAccounts=[];
 const emptyDetail=await h.action("mg-store:1");
 assert.doesNotMatch(emptyDetail,/Assigned accounts unavailable/i);
 assert.match(emptyDetail,/No (?:assigned accounts|accounts|records)/i);
 // A stale or malformed store response cannot become a confirmation screen.
 h.fixture.stores=[{...store,active:"0"}];
 await assert.rejects(h.action("storestatus:1"),/store.*(?:verified|invalid|unavailable)/i);
 h.fixture.stores=[store];
 assert.match(await h.action("storestatus:1"),/Deactivate QA Store/);
 h.fixture.stores=[{...store,active:0}];
 assert.match(await h.action("storestatus:1"),/Activate QA Store/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

function bindStoreAdmin(h,values,id=null){
 const submitted=form(values),events={},error=node(),button=node();
 submitted.isConnected=true;
 submitted.dataset={kind:"store",id:id===null?"":String(id)};
 button.disabled=false;submitted.elements=[button];
 for(const [k,value] of Object.entries(values)){const control=node();control.value=value;control.name=k;control.disabled=false;submitted.elements.push(control);submitted.elements[k]=control;}
 submitted.addEventListener=(type,fn)=>{events[type]=fn};
 submitted.querySelector=selector=>({"[data-mg-error]":error,'button[type="submit"]':button})[selector]||null;
 // Bind only the actual administration submit handler, not a fake click
 // dispatched through an unparsed VM document.
 h.context.storeFormFixture={querySelector:s=>s==="#mg-admin-form"?submitted:null};
 h.run("mgAdminBind(storeFormFixture)");
 assert.equal(typeof events.submit,"function");
 return {send:()=>events.submit({preventDefault(){}}),error,button,submitted};
}

test("store write confirmation requires an authoritative matching response and uncertain writes retain review",async()=>{
 const h=await harness("admin");
 await h.render("Stores");
 // Actual PATCH response is {id, active}. Wrong-target or wrong-status
 // success responses cannot clear an uncertain write or claim success.
 for(const ack of [{id:19,active:0},{id:1,active:1},{id:1,active:"0"},null,{}]){
  h.fixture.stores=[store];
  await h.action("storestatus:1");
  h.fixture.storeWrite=()=>ack;
  await bindStoreAdmin(h,{active:"0"},1).send();
  assert.ok(h.run('mgAdminPending("store")'),JSON.stringify(ack));
  assert.equal(h.run('mgAdminPending("store").inFlight'),false);
  assert.match(h.context.lastMarkup,/Administration change not confirmed/);
  assert.doesNotMatch(h.context.lastMarkup,/data-act="newstore"/);
  await h.action("mg-admin-reviewed:store");
 }
 // A valid acknowledgment still navigates to the actual refreshed detail.
 h.fixture.stores=[store];
 h.fixture.storeWrite=({endpoint,method,payload})=>{
  assert.equal(endpoint,"/admin/stores/1");assert.equal(method,"PATCH");assert.equal(payload.active,0);
  h.fixture.stores=[{...store,active:0}];
  return {id:1,active:0};
 };
 await h.action("storestatus:1");
 await bindStoreAdmin(h,{active:"0"},1).send();
 assert.equal(h.run("page"),"Store detail");
 assert.match(h.context.lastMarkup,/Inactive/);
 assert.ok(!h.run('mgAdminPending("store")'));
 // Actual POST response is {id}; the created row must exist and agree
 // with the submitted profile before reporting a confirmed outcome.
 const creation={name:"New agriculture store",location:"Bago"};
 for(const [ack,rows] of [
  [{id:"8"},[{...store,id:8,...creation}]], // invalid response ID
  [{id:8},[store]],                       // missing from fresh directory
  [{id:8},[store,{id:8,...creation,location:"Unrelated",active:1}]]
 ]){
  h.fixture.stores=[store];
  await h.action("newstore");
  h.fixture.storeWrite=()=>{h.fixture.stores=rows;return ack};
  await bindStoreAdmin(h,creation).send();
  assert.ok(h.run('mgAdminPending("store")'),JSON.stringify(ack));
  assert.equal(h.run('mgAdminPending("store").inFlight'),false);
  assert.match(h.context.lastMarkup,/Administration change not confirmed/);
  await h.action("mg-admin-reviewed:store");
 }
 h.fixture.stores=[store];
 await h.action("newstore");
 h.fixture.storeWrite=({method,payload})=>{
  assert.equal(method,"POST");assert.deepEqual(payload,creation);
  h.fixture.stores=[store,{id:8,...creation,active:1}];
  return {id:8};
 };
 await bindStoreAdmin(h,creation).send();
 assert.ok(!h.run('mgAdminPending("store")'));
 assert.equal(h.run("page"),"Store detail");
 assert.match(h.context.lastMarkup,/New agriculture store/);
 assert.match(h.context.lastMarkup,/Bago/);
 assert.equal(h.requests.filter(r=>r.method==="PATCH").length,6);
 assert.equal(h.requests.filter(r=>r.method==="POST").length,4);
});

// S07 exercises the real audit query contract, not a client-side slice of
// the recent-300 endpoint. The fixture is in-process and cannot write.
const adjustmentQuery={limit:"50",entity:"Inventory",action:"Adjusted"};
const adjustmentHistoryRequest=h=>h.requests.filter(r=>r.endpoint==="/audit/history").at(-1);
const adjustmentLinks=html=>[...html.matchAll(/data-act="mg-adjustment-ledger:(\d+)"/g)].map(m=>Number(m[1]));
const adjustmentOnlyRead=h=>assert.ok(h.requests.every(r=>r.method==="GET"&&r.endpoint!=="/audit"));
function adjustmentFixture(h){
 h.fixture.audits=[
  {...audit,reason:"Historical %_ <unsafe>",created:"2026-12-16T16:30:00Z"},
  ...Array.from({length:51},(_,i)=>({...audit,id:800+i,ref:i===0?999:101,reason:i===0?"No current listing":"Posted reason "+i})),
  ...Array.from({length:301},(_,i)=>({...audit,id:1000+i,entity:"Order",action:"Confirmed",reason:"Nonadjustment event"})),
  {...audit,id:1401,store_id:2,actor:"Foreign tenant marker"},
  {...audit,id:1402,action:"Reserved",reason:"Nonadjustment inventory event"},
 ];
}
test("adjustment review reads full manager-scoped posted history, pages with fixed filters and preserves ledger context",async()=>{
 const h=await harness("manager");adjustmentFixture(h);
 let markup=await h.render("Adjustment review");
 assert.match(markup,/Pending approvals/);
 assert.match(markup,/Not available yet/);
 assert.match(markup,/Page 1 · 50 records on this page/);
 assert.match(markup,/data-mg-table="adjustment-review"/);
 assert.match(markup,/data-act="mg-adjustment-older"/);
 assert.doesNotMatch(markup,/Nonadjustment|Foreign tenant marker|data-act="(?:approve|reject):|name="store_id"|name="entity"|name="action"/);
 assert.equal(adjustmentLinks(markup).length,50);
 assert.deepEqual([...new Set(adjustmentLinks(markup))],[101]);
 assert.deepEqual(adjustmentHistoryRequest(h).query,adjustmentQuery);
 markup=await h.action("mg-adjustment-older");
 assert.match(markup,/Page 2 · 2 records on this page/);
 assert.match(markup,/Historical %_ &lt;unsafe&gt;/);
 assert.match(markup,/#999/);
 assert.deepEqual(adjustmentLinks(markup),[101],"Historic orphaned listing must not become a ledger link");
 assert.doesNotMatch(markup,/data-act="mg-adjustment-older"|Posted reason 50/);
 assert.deepEqual(adjustmentHistoryRequest(h).query,{...adjustmentQuery,before_id:"801"});
 h.run('managementState().selected=101;mgFilter("movements").q="Previous unrelated filter"');
 assert.equal(h.run('mgFilter("movements").q'),"Previous unrelated filter");
 const ledger=await h.action("mg-adjustment-ledger:101");
 assert.match(ledger,/Stock movement ledger/);
 assert.match(ledger,/data-act="mg-back:Adjustment review"/);
 assert.equal(h.run("navParent()"),"Adjustment review");
 assert.equal(h.run("routePath()"),"#/adjustment-ledger/101");
 assert.equal(h.run('mgFilter("movements").q'),undefined);
 assert.equal(h.requests.filter(r=>r.endpoint==="/inventory/101/movements").length,1);
 assert.equal(h.run('applyRoute("#/adjustment-ledger/101")'),true);
 assert.equal(h.run("navParent()"),"Adjustment review");
 assert.match(await h.render("Inventory detail"),/Stock movement ledger/);
 markup=await h.action("mg-back:Adjustment review");
 assert.match(markup,/Page 2 · 2 records on this page/);
 assert.deepEqual(adjustmentHistoryRequest(h).query,{...adjustmentQuery,before_id:"801"});
 await h.action("mg-adjustment-newer");
 assert.deepEqual(adjustmentHistoryRequest(h).query,adjustmentQuery);
 await h.action("mg-adjustment-older");
 await h.action("mg-adjustment-refresh");
 assert.deepEqual(adjustmentHistoryRequest(h).query,adjustmentQuery);
 adjustmentOnlyRead(h);
});

test("adjustment review applies literal search and UTC date filters with independent audit state",async()=>{
 const h=await harness("manager");adjustmentFixture(h);
 await h.render("Audit");
 await h.run('mgAuditApply({entity:"Order",action:"Confirmed",q:"Nonadjustment"})');
 const general=JSON.parse(h.run("JSON.stringify(mgAuditState().filters)"));
 await h.render("Adjustment review");
 await h.action("mg-adjustment-older");
 // Scope selectors in a tampered form must never override the fixed lens.
 await h.run('mgAdjustmentReviewApply({q:"  Historical %_  ",start:"2026-12-16",end:"2026-12-16",entity:"Order",action:"Confirmed",store_id:"2"})');
 let markup=h.context.lastMarkup;
 assert.match(markup,/Page 1 · 1 record on this page/);
 assert.match(markup,/Historical %_ &lt;unsafe&gt;/);
 assert.match(markup,/UTC/);
 assert.match(markup,/PHT/);
 assert.doesNotMatch(markup,/Posted reason|data-act="mg-adjustment-older"|data-act="mg-adjustment-newer"/);
 assert.deepEqual(adjustmentHistoryRequest(h).query,{...adjustmentQuery,q:"Historical %_",start:"2026-12-16",end:"2026-12-16"});
 const requests=h.requests.length;
 await assert.rejects(h.run('mgAdjustmentReviewApply({start:"2026-12-18",end:"2026-12-16"})'),/date|filter/i);
 assert.equal(h.requests.length,requests,"Invalid date range should be rejected before network access");
 for(const invalid of [{start:"2026-02-30"},{end:"01/01/2026"},{q:"bad\nquery"},{q:"x".repeat(201)}]){
  h.context.invalidFilter=invalid;
  await assert.rejects(h.run("mgAdjustmentReviewApply(invalidFilter)"),/date|filter/i);
  assert.equal(h.requests.length,requests);
 }
 await h.run('mgAdjustmentReviewApply({q:"not-a-posted-reason"})');
 markup=h.context.lastMarkup;
 assert.match(markup,/No matching posted adjustments/i);
 assert.match(markup,/Page 1 · 0 records on this page/);
 assert.doesNotMatch(markup,/Ledger links unavailable|data-act="mg-adjustment-ledger:/);
 await h.action("mg-clear:adjustment-review");
 assert.deepEqual(adjustmentHistoryRequest(h).query,adjustmentQuery);
 await h.render("Audit");
 assert.deepEqual(JSON.parse(h.run("JSON.stringify(mgAuditState().filters)")),general);
 assert.deepEqual(adjustmentHistoryRequest(h).query,{limit:"50",entity:general.entity,action:general.action,q:general.q});
 adjustmentOnlyRead(h);
});

test("adjustment review rejects malformed, stale-filter, foreign or nonadjustment audit pages before showing links",async()=>{
 const h=await harness("manager");adjustmentFixture(h);
 await h.render("Adjustment review");
 const invalid=[
  page=>({...page,items:[{...page.items[0],store_id:2,actor:"Foreign leaked event"},...page.items.slice(1)]}),
  page=>({...page,items:[{...page.items[0],entity:"Listing",reason:"Wrong entity marker"},...page.items.slice(1)]}),
  page=>({...page,items:[{...page.items[0],action:"Reserved",reason:"Wrong action marker"},...page.items.slice(1)]}),
  page=>({...page,filters:{...page.filters,action:""}}),
  page=>({...page,filters:{...page.filters,store_id:"2"}}),
  page=>({...page,items:[page.items[0],page.items[0],...page.items.slice(2)]}),
  page=>({...page,next_before_id:page.items[0].id}),
  page=>({...page,items:[{...page.items[0],created:"invalid-time"},...page.items.slice(1)]}),
  page=>({...page,items:[{...page.items[0],ref:0},...page.items.slice(1)]}),
  page=>({...page,items:null}),
 ];
 for(const modify of invalid){
  h.fixture.modifyAuditResponse=modify;
  const markup=await h.render("Adjustment review");
  assert.match(markup,/Retry history/);
  assert.doesNotMatch(markup,/Foreign leaked event|Wrong entity marker|Wrong action marker|No matching posted adjustments|Page 1 · 50 records|data-act="mg-adjustment-ledger:|data-act="mg-adjustment-older"/);
 }
 delete h.fixture.modifyAuditResponse;
 await h.action("mg-adjustment-retry");
 assert.match(h.context.lastMarkup,/Page 1 · 50 records/);
 // A server that echoes the query while returning a wrong reason must
 // not show a row that contradicts a verifiable literal ASCII search.
 h.fixture.modifyAuditResponse=page=>({...page,items:[{...audit,id:701,reason:"Wrong literal result"}],next_before_id:null});
 await h.run('mgAdjustmentReviewApply({q:"needle"})');
 assert.match(h.context.lastMarkup,/Retry history/);
 assert.doesNotMatch(h.context.lastMarkup,/Wrong literal result/);
 delete h.fixture.modifyAuditResponse;
 await h.action("mg-clear:adjustment-review");
 await h.action("mg-adjustment-older");
 h.fixture.failAudit=true;
 const failed=await h.render("Adjustment review");
 assert.match(failed,/Retry history/);
 assert.doesNotMatch(failed,/No matching posted adjustments|Historical %_|data-act="mg-adjustment-ledger:/);
 h.fixture.failAudit=false;
 const recovered=await h.action("mg-adjustment-retry");
 assert.match(recovered,/Page 2 · 2 records/);
 assert.deepEqual(adjustmentHistoryRequest(h).query,{...adjustmentQuery,before_id:"801"});
 adjustmentOnlyRead(h);
});

test("adjustment review keeps posted audit rows when independent current listing verification fails",async()=>{
 const h=await harness("manager");
 h.fixture.audits=[audit,{...audit,id:702,ref:102,reason:"Historic listing absent"}];
 h.fixture.inventoryFailure=true;
 let markup=await h.render("Adjustment review");
 assert.match(markup,/Page 1 · 2 records/);
 assert.match(markup,/Ledger links unavailable/);
 assert.match(markup,/QA reason/);
 assert.match(markup,/Historic listing absent/);
 assert.equal(adjustmentLinks(markup).length,0);
 h.fixture.inventoryFailure=false;
 h.fixture.dashboardInventory=[product,{...product,id:102,store_id:2,name:"Foreign listing marker"}];
 markup=await h.action("mg-adjustment-links-retry");
 assert.match(markup,/Ledger links unavailable/);
 assert.equal(adjustmentLinks(markup).length,0);
 assert.doesNotMatch(markup,/Foreign listing marker/);
 h.fixture.dashboardInventory=[product,{...product,id:101}]; // duplicate ID invalidates the snapshot
 markup=await h.action("mg-adjustment-links-retry");
 assert.match(markup,/Ledger links unavailable/);
 assert.equal(adjustmentLinks(markup).length,0);
 h.fixture.dashboardInventory=[{...product,active:0}]; // inactive is still a valid historical listing
 markup=await h.action("mg-adjustment-links-retry");
 assert.deepEqual(adjustmentLinks(markup),[101]);
 assert.doesNotMatch(markup,/Ledger links unavailable/);
 const movementReads=h.requests.filter(r=>r.endpoint.endsWith("/movements")).length;
 // Synthetic stale/tampered target must not navigate or issue a ledger fetch.
 try{await h.action("mg-adjustment-ledger:102");}catch(err){assert.match(err.message,/listing|ledger|record|verified/i);}
 assert.equal(h.run("page"),"Adjustment review");
 assert.equal(h.requests.filter(r=>r.endpoint.endsWith("/movements")).length,movementReads);
 adjustmentOnlyRead(h);
});

test("adjustment review discards obsolete history and listing requests and is manager-only",async()=>{
 const h=await harness("manager");adjustmentFixture(h);
 await h.render("Adjustment review");
 h.fixture.holdAudit=true;
 const oldHistory=h.run('mgAdjustmentReviewApply({q:"Historical"})');
 await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseAudit,"function");
 await h.run('mgAdjustmentReviewApply({q:"Posted reason 50"})');
 const current=JSON.parse(h.run("JSON.stringify(mgAdjustmentReviewState())"));
 h.fixture.releaseAudit();await oldHistory;
 assert.deepEqual(JSON.parse(h.run("JSON.stringify(mgAdjustmentReviewState())")),current);
 h.fixture.holdInventory=true;
 const oldListing=h.run('mgAdjustmentReviewApply({q:"Posted reason 1"})');
 await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseInventory,"function");
 h.fixture.dashboardInventory=[];
 await h.run('mgAdjustmentReviewApply({q:"Posted reason 50"})');
 const active=JSON.parse(h.run("JSON.stringify(mgAdjustmentReviewState())"));
 h.fixture.releaseInventory();await oldListing;
 assert.deepEqual(JSON.parse(h.run("JSON.stringify(mgAdjustmentReviewState())")),active);
 const verified=await h.render("Adjustment review");
 assert.match(verified,/Posted reason 50/);
 assert.equal(adjustmentLinks(verified).length,0);
 for(const role of ["staff","farmer","admin"]){
  const other=await harness(role);
  assert.equal(other.run('applyRoute("#/adjustment-review")'),false);
  assert.equal(other.run('applyRoute("#/adjustment-ledger/101")'),false);
  await assert.rejects(other.render("Adjustment review"),/manager/i);
  assert.equal(other.requests.filter(r=>r.endpoint.startsWith("/audit")||r.endpoint==="/inventory").length,0);
 }
 adjustmentOnlyRead(h);
});

test("adjustment ledger drill-through verifies the actual movement listing and rejects invalid rows",async()=>{
 const h=await harness("manager");
 const movement={id:11,listing_id:101,created:date,kind:"Adjustment",delta:1,source:"Manual",actor:"QA manager",reason:"Verified movement"};
 for(const value of [
  [{...movement,listing_id:202,reason:"Foreign ledger marker"}],
  [{...movement,id:0}],
  [{...movement,delta:1.5}],
  [{...movement,created:"not-time"}],
  [{...movement},{...movement}],
  null
 ]){
  await h.render("Adjustment review");
  h.fixture.ledgerMovements=value;
  const failed=await h.action("mg-adjustment-ledger:101");
  assert.match(failed,/Movement history unavailable/i);
  assert.match(failed,/data-act="mg-ledger-retry"/);
  assert.match(failed,/On hand/);
  assert.match(failed,/Rice &lt;unsafe&gt;/);
  assert.doesNotMatch(failed,/Foreign ledger marker|Verified movement|data-mg-table="movements"|data-mg-filter="movements"/);
 }
 await h.render("Adjustment review");
 h.fixture.ledgerMovements=[movement];
 const markup=await h.action("mg-adjustment-ledger:101");
 assert.match(markup,/Stock movement ledger/);
 assert.match(markup,/Verified movement/);
 assert.doesNotMatch(markup,/Foreign ledger marker/);
 adjustmentOnlyRead(h);
});

// S05: the stock snapshot and movement response are independent read boundaries.
// All data below is VM-local and the harness rejects unexpected writes.
const ledgerRowsForStock=[
 {id:54,listing_id:101,created:"2026-12-17T16:30:00Z",kind:"Receipt",delta:4,source:"PO-202 <unsafe>",actor:"QA receiver",reason:"New bags"},
 {id:53,listing_id:101,created:"2026-12-17T15:59:59Z",kind:"Issue",delta:-2,source:"ORD-201",actor:"QA release",reason:"Released harvest"},
 {id:52,listing_id:101,created:"2026-12-16T16:01:00Z",kind:"Adjustment",delta:-1,source:"Manual",actor:"QA manager",reason:"Damage count"},
 {id:51,listing_id:101,created:"2026-12-15T16:00:00Z",kind:"Return",delta:1,source:"ORD-200",actor:"QA return",reason:"Returned bag"},
 {id:50,listing_id:101,created:"2026-12-15T01:00:00Z",kind:"Opening",delta:3,source:"Opening",actor:"QA manager",reason:""}
];
const stockLedgerReads=h=>h.requests.filter(r=>/\/inventory\/\d+\/movements$/.test(r.endpoint));
const stockSnapshotReads=h=>h.requests.filter(r=>r.endpoint==="/inventory");
const stockLedgerOnlyRead=h=>assert.ok(h.requests.every(r=>r.method==="GET"));
const stockLedgerDirect=async(h,id=101)=>{
 assert.equal(h.run('applyRoute("#/inventory-detail/'+id+'")'),true);
 return await h.render("Inventory detail");
};
function assertVerifiedStock(markup,counts=[5,2,3,4]){
 for(const [i,heading] of ["On hand","Reserved","Available","Low-stock threshold"].entries()){
  assert.ok(markup.includes(`<span>${heading}</span><strong>${counts[i]}</strong><small>bag</small>`),heading+" verified balance missing");
 }
 assert.match(markup,/Rice &lt;unsafe&gt;/);
 assert.match(markup,/bag/);
 assert.match(markup,/Refresh inventory/);
 assert.match(markup,/Receipt lot and expiry history/);
 assert.match(markup,/Lot balances, remaining expired stock, allocation and expiry enforcement are not available/);
}
function assertUnavailableLedger(markup){
 assertVerifiedStock(markup);
 assert.match(markup,/Movement history unavailable/i);
 assert.match(markup,/Retry ledger/);
 assert.match(markup,/data-act="mg-ledger-retry"/);
 assert.doesNotMatch(markup,/data-mg-table="movements"|data-mg-filter="movements"|No recorded movements\.|No matching movements\.|foreign row marker|Damage count|Released harvest|New bags/);
}
test("inventory detail uses current scoped balances and actual verified movement rows for manager and staff",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role);
  h.fixture.ledgerMovements=ledgerRowsForStock;
  await h.render("Inventory");
  let markup=await h.action("mg-stock:101");
  assertVerifiedStock(markup);
  assert.match(markup,/Stock movement ledger/);
  assert.match(markup,/Timestamp \(PHT\)/);
  assert.match(markup,/Quantity change/);
  assert.match(markup,/PO-202 &lt;unsafe&gt;/);
  assert.match(markup,/\+4/);
  assert.match(markup,/-2/);
  const displayedOrder=["New bags","Released harvest","Damage count","Returned bag"].map(text=>markup.indexOf(text));
  assert.ok(displayedOrder.every((v,i)=>v>=0&&(i===0||v>displayedOrder[i-1])),"Server descending movement order should be preserved");
  if(role==="manager")assert.match(markup,/data-act="adjust:101"/);
  else assert.doesNotMatch(markup,/data-act="adjust:|data-act="edit:/);
  // Direct route must perform the same fresh independent GETs, not read a
  // previous listing's cached balance/history or upgrade a staff account.
  const readsBefore=[stockSnapshotReads(h).length,stockLedgerReads(h).length];
  markup=await stockLedgerDirect(h);
  assertVerifiedStock(markup);
  assert.match(markup,/Released harvest/);
  assert.equal(stockSnapshotReads(h).length,readsBefore[0]+1);
  assert.equal(stockLedgerReads(h).length,readsBefore[1]+1);
  h.fixture.dashboardInventory=[{...product,on_hand:9,reserved:2,available:7}];
  h.fixture.ledgerMovements=[{...ledgerRowsForStock[0],id:55,reason:"Fresh verified receipt"}];
  markup=await h.action("reload");
  assertVerifiedStock(markup,[9,2,7,4]);
  assert.match(markup,/Fresh verified receipt/);
  assert.doesNotMatch(markup,/Released harvest/);
  assert.equal(stockSnapshotReads(h).length,readsBefore[0]+2);
  assert.equal(stockLedgerReads(h).length,readsBefore[1]+2);
  stockLedgerOnlyRead(h);
 }
 for(const role of ["farmer","admin"]){
  const h=await harness(role);
  assert.equal(h.run('applyRoute("#/inventory-detail/101")'),false);
  assert.equal(h.run('applyRoute("#/adjustment-ledger/101")'),false);
  assert.equal(stockLedgerReads(h).length,0);
 }
});

test("inventory detail rejects malformed current inventory before requesting a ledger",async()=>{
 const h=await harness("manager");
 await stockLedgerDirect(h);
 const before=stockLedgerReads(h).length;
 for(const bad of [null,[],[{...product,store_id:2}], [product,{...product}], [{...product,available:6}], [{...product,id:"101"}]]){
  h.fixture.dashboardInventory=bad;
  await assert.rejects(stockLedgerDirect(h),/inventory|listing/i);
  assert.equal(stockLedgerReads(h).length,before,"Unverified or absent listing must not request its movements");
 }
 delete h.fixture.dashboardInventory;
 h.fixture.inventoryFailure=true;
 await assert.rejects(stockLedgerDirect(h),/inventory|request|unavailable/i);
 assert.equal(stockLedgerReads(h).length,before);
 stockLedgerOnlyRead(h);
});

test("inventory detail retains independent verified balances when ledger transport or shape fails",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role);
  const row=ledgerRowsForStock[0];
  h.fixture.ledgerMovements=ledgerRowsForStock;await stockLedgerDirect(h);
  for(const value of [
   null,{},[null],[{...row,listing_id:102,reason:"foreign row marker"}],
   [{...row,id:0}],[{...row,id:1.5}],[{...row,id:"54"}],
   [row,{...row}],[ledgerRowsForStock[1],row],
   [{...row,kind:"Reserved"}],[{...row,kind:"Issue",delta:4}],[{...row,kind:"Receipt",delta:-4}],
   [{...row,delta:0}],[{...row,delta:0.5}],
   [{...row,delta:Number.MAX_SAFE_INTEGER+1}],[{...row,delta:"4"}],
   [{...row,created:"invalid"}],[{...row,created:"2026-02-30T01:00:00Z"}],
   [{...row,created:"2026-12-17T16:00:00+08:00"}],
   [{...row,source:null}],[{...row,actor:null}],[{...row,reason:null}]
  ]){
   h.fixture.ledgerMovements=value;
   assertUnavailableLedger(await stockLedgerDirect(h));
  }
  h.fixture.ledgerFailure=true;
  assertUnavailableLedger(await h.action("mg-ledger-retry"));
  h.fixture.ledgerFailure=false;
  h.fixture.ledgerMovements=ledgerRowsForStock;
  const before=[stockSnapshotReads(h).length,stockLedgerReads(h).length];
  const recovered=await h.action("mg-ledger-retry");
  assert.match(recovered,/Damage count/);
  assert.doesNotMatch(recovered,/Movement history unavailable/);
  assert.equal(stockSnapshotReads(h).length,before[0]+1);
  assert.equal(stockLedgerReads(h).length,before[1]+1);
  stockLedgerOnlyRead(h);
 }
});

test("inventory movement filters combine literal matching and Philippine calendar dates without fabricating rows",async()=>{
 const h=await harness("manager");
 h.fixture.ledgerMovements=ledgerRowsForStock;
 await stockLedgerDirect(h);
 // 15:59 UTC still Dec 17 PHT; 16:30 UTC is already Dec 18 PHT.
 h.run('Object.assign(mgFilter("movements"),{start:"2026-12-17",end:"2026-12-17"})');
 let markup=await h.render("Inventory detail");
 assert.match(markup,/Released harvest/);
 assert.match(markup,/Damage count/);
 assert.doesNotMatch(markup,/New bags|Returned bag/);
 h.run('Object.assign(mgFilter("movements"),{q:"  QA RELEASE  ",kind:"Issue"})');
 markup=await h.render("Inventory detail");
 assert.match(markup,/Released harvest/);
 assert.doesNotMatch(markup,/Damage count|New bags|Returned bag/);
 h.run('Object.assign(mgFilter("movements"),{q:"not-a-real-source"})');
 markup=await h.render("Inventory detail");
 assert.match(markup,/No matching movements\./);
 assert.doesNotMatch(markup,/No recorded movements\.|Movement history unavailable/);
 h.run('Object.assign(mgFilter("movements"),{q:"",kind:"",start:"2026-12-18",end:"2026-12-16"})');
 markup=await h.render("Inventory detail");
 assert.match(markup,/Check the movement filters and date range\./);
 assert.doesNotMatch(markup,/Released harvest|New bags|No matching movements\.|No recorded movements\./);
 h.run('Object.assign(mgFilter("movements"),{start:"2026-02-30",end:""})');
 markup=await h.render("Inventory detail");
 assert.match(markup,/Check the movement filters and date range\./);
 await h.action("mg-clear:movements");
 markup=await h.render("Inventory detail");
 assert.match(markup,/Released harvest/);
 assert.match(markup,/New bags/);
 h.fixture.ledgerMovements=[];
 markup=await h.render("Inventory detail");
 assert.match(markup,/No recorded movements\./);
 assert.doesNotMatch(markup,/No matching movements\.|Movement history unavailable/);
 stockLedgerOnlyRead(h);
});

test("inventory movement filters are retained per listing and across retry, never shared with another listing",async()=>{
 const h=await harness("manager");
 h.fixture.dashboardInventory=[product,{...product,id:102,name:"Other own listing",sku:"SEED-2"}];
 h.fixture.ledgerByListing={101:ledgerRowsForStock,102:[{...ledgerRowsForStock[0],id:60,listing_id:102,reason:"Other listing receipt"}]};
 await stockLedgerDirect(h);
 h.run('Object.assign(mgFilter("movements"),{q:"Damage",kind:"Adjustment"})');
 let markup=await h.render("Inventory detail");
 assert.match(markup,/Damage count/);
 assert.doesNotMatch(markup,/New bags/);
 h.fixture.ledgerFailure=true;
 assertUnavailableLedger(await h.render("Inventory detail"));
 h.fixture.ledgerFailure=false;
 markup=await h.action("mg-ledger-retry");
 assert.match(markup,/Damage count/);
 assert.doesNotMatch(markup,/New bags/);
 markup=await h.action("mg-stock:102");
 assert.match(markup,/Other listing receipt/);
 assert.doesNotMatch(markup,/Damage count|No matching movements\./);
 h.run('mgFilter("movements").q="not present"');
 markup=await h.render("Inventory detail");
 assert.match(markup,/No matching movements\./);
 markup=await h.action("mg-stock:101");
 assert.match(markup,/Damage count/);
 assert.doesNotMatch(markup,/New bags|Other listing receipt|No matching movements\./);
 stockLedgerOnlyRead(h);
});

test("inventory detail discards obsolete balance and movement fetches across listing navigation",async()=>{
 const h=await harness("manager");
 h.fixture.dashboardInventory=[product,{...product,id:102,name:"Other own listing",sku:"SEED-2"}];
 h.fixture.ledgerByListing={101:ledgerRowsForStock,102:[{...ledgerRowsForStock[0],id:60,listing_id:102,reason:"New listing ledger marker"}]};
 await stockLedgerDirect(h);
 h.fixture.holdLedger=true;
 const staleMovement=h.run('managementState().selected=101;page="Inventory detail";render()');
 await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseLedger,"function");
 let active=await h.action("mg-stock:102");
 assert.match(active,/New listing ledger marker/);
 h.fixture.releaseLedger();await staleMovement;
 assert.equal(h.run("managementState().selected"),102);
 // A client filter re-render uses the active verified cached listing, so
 // releasing a stale request cannot substitute another listing's rows.
 h.run('mgRefresh("movements")');
 const renderedRows=h.run('document.querySelector(\'[data-mg-table="movements"]\').innerHTML');
 assert.match(renderedRows,/New listing ledger marker/);
 assert.doesNotMatch(renderedRows,/Damage count|New bags/);
 h.fixture.holdInventory=true;
 const staleBalance=h.run('managementState().selected=101;page="Inventory detail";render()');
 await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseInventory,"function");
 const before=stockLedgerReads(h).length;
 active=await h.action("mg-stock:102");
 assert.match(active,/New listing ledger marker/);
 h.fixture.releaseInventory();await staleBalance;
 assert.equal(stockLedgerReads(h).length,before+1,"Stale inventory result must not trigger an obsolete ledger request");
 h.run('mgRefresh("movements")');
 assert.match(h.run('document.querySelector(\'[data-mg-table="movements"]\').innerHTML'),/New listing ledger marker/);
 stockLedgerOnlyRead(h);
});


const settingsReads=h=>h.requests.filter(r=>r.endpoint==="/me");
const settingsMarkup=h=>h.context.lastMarkup;
function assertStoreSettingsUnavailable(markup){
 assert.match(markup,/class="[^"]*mg-settings-error[^"]*"/);
 assert.match(markup,/role="alert"/);
 assert.match(markup,/data-act="mg-settings-refresh"[^>]*>Retry verification</);
 assert.doesNotMatch(markup,/mg-settings-identity|>Verified<|QA Store|data-act="nav:(?:Catalog|Stock alerts|Staff)"|<input|<form/);
}
function assertStoreSettingsVerified(markup,storeName="QA Store"){
 assert.match(markup,/class="[^"]*mg-settings-identity[^"]*"/);
 assert.match(markup,/>Verified</);
 assert.match(markup,/Store name/);
 assert.ok(markup.includes(storeName),"Verified store name missing");
 assert.match(markup,/Store ID/);
 assert.match(markup,/Store manager/);
 assert.match(markup,/data-act="mg-settings-refresh"[^>]*>Refresh identity</);
 for(const dest of ["Catalog","Stock alerts","Staff"])assert.ok(markup.includes('data-act="nav:'+dest+'"'),"Missing existing settings shortcut to "+dest);
 for(const subject of [/contact/i,/hours/i,/pickup/i,/delivery/i,/policy|policies/i,/threshold/i,/unavailable|not available/i])assert.match(markup,subject);
 assert.doesNotMatch(markup,/<input|<form|data-act="(?:save|write|update|edit|new-store)/i,"Unavailable configuration cannot expose pretend editing");
}

test("store settings shows a freshly verified manager identity and existing scoped configuration destinations",async()=>{
 const h=await harness("manager");
 assert.equal(h.run('applyRoute("#/store-settings")'),true);
 assert.equal(h.run("page"),"Store settings");
 const before=settingsReads(h).length;
 let markup=await h.render("Store settings");
 assertStoreSettingsVerified(markup);
 assert.equal(settingsReads(h).length,before+1);
 assert.ok(settingsReads(h).every(r=>r.method==="GET"&&r.headers.Authorization==="Bearer test-only"));
 // Escaping is checked on a valid identity, not just a rejected response.
 h.run('user={...user,store_name:"Verified & <unsafe>"}');
 h.fixture.meResponse={...h.context.fixtureUser,store_name:"Verified & <unsafe>"};
 markup=await h.action("mg-settings-refresh");
 assertStoreSettingsVerified(markup,"Verified &amp; &lt;unsafe&gt;");
 assert.equal(settingsReads(h).length,before+2);
 for(const dest of ["Catalog","Stock alerts","Staff"]){
  await h.action("nav:"+dest);
  assert.equal(h.run("page"),dest);
  assertStoreSettingsVerified(await h.action("nav:Store settings"),"Verified &amp; &lt;unsafe&gt;");
 }
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("store settings is excluded from nonmanager navigation, direct routes, reads and refresh",async()=>{
 for(const role of ["staff","admin","farmer"]){
  const h=await harness(role);
  const before=settingsReads(h).length;
  assert.equal(h.run('navs().flatMap(x=>x[1]).includes("Store settings")'),false);
  assert.equal(h.run('applyRoute("#/store-settings")'),false);
  await assert.rejects(h.action("nav:Store settings"),/unavailable|access|required|denied/i);
  h.run('page="Store settings"');
  await assert.rejects(h.run("mgSettings()"),/manager|access|required|denied/i);
  await assert.rejects(h.action("mg-settings-refresh"),/manager|access|required|denied|unavailable/i);
  assert.equal(settingsReads(h).length,before,"Role exclusion must precede the identity read");
 }
 const h=await harness("manager");
 const before=settingsReads(h).length;
 h.run('page="Overview"');
 await assert.rejects(h.action("mg-settings-refresh"),/settings|manager|access|required|denied|unavailable/i);
 assert.equal(settingsReads(h).length,before);
});

test("store settings fails closed on malformed or mismatched identity without exposing stale or foreign fields",async()=>{
 const h=await harness("manager");
 assertStoreSettingsVerified(await h.render("Store settings"));
 const valid=h.context.fixtureUser;
 for(const malformed of [
  null,{},[],[valid],{...valid,id:null},{...valid,id:"1"},{...valid,id:0},
  {...valid,id:1.25},{...valid,id:Number.MAX_SAFE_INTEGER+1},{...valid,id:987},
  {...valid,store_id:0},{...valid,store_id:"1"},{...valid,store_id:1.1},{...valid,store_id:Number.MAX_SAFE_INTEGER+1},{...valid,store_id:2,store_name:"Foreign <unsafe>"},
  {...valid,role:"staff"},{...valid,role:"admin"},{...valid,role:"Manager"},{...valid,role:null},{...valid,active:0},{...valid,active:"1"},{...valid,active:null},{...valid,active:undefined},
  {...valid,store_name:null},{...valid,store_name:12},{...valid,store_name:"   "},{...valid,store_name:"Different store <unsafe>"}
 ]){
  h.fixture.meResponse=malformed;
  const before=settingsReads(h).length;
  const markup=await h.action("mg-settings-refresh");
  assertStoreSettingsUnavailable(markup);
  assert.doesNotMatch(markup,/Foreign|Different store|&lt;unsafe&gt;/);
  assert.equal(settingsReads(h).length,before+1);
 }
 // Matching a corrupt signed-in snapshot is still not verification:
 // the two identities must independently satisfy the API contract.
 for(const invalidActor of [
  {...valid,id:0},{...valid,id:"1"},{...valid,id:Number.MAX_SAFE_INTEGER+1},
  {...valid,store_id:0},{...valid,store_id:"1"},{...valid,store_id:Number.MAX_SAFE_INTEGER+1},
  {...valid,store_name:" "},{...valid,active:0},{...valid,active:"1"}
 ]){
  h.context.invalidSettingsActor=invalidActor;
  h.run("user=invalidSettingsActor");
  h.fixture.meResponse=invalidActor;
  assertStoreSettingsUnavailable(await h.action("mg-settings-refresh"));
 }
 h.run("user=fixtureUser");
 delete h.fixture.meResponse;
 assertStoreSettingsVerified(await h.action("mg-settings-refresh"));
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("store settings separates transient verification failure from recovery and revoked session",async()=>{
 const h=await harness("manager");
 assertStoreSettingsVerified(await h.render("Store settings"));
 h.fixture.meResponse={detail:"Untrusted upstream error <unsafe>"};
 h.fixture.meStatus=503;
 const failure=await h.action("mg-settings-refresh");
 assertStoreSettingsUnavailable(failure);
 assert.doesNotMatch(failure,/Untrusted upstream error|&lt;unsafe&gt;/);
 assert.equal(h.run("user.role"),"manager");
 assert.equal(h.run("token"),"test-only");
 delete h.fixture.meStatus;
 delete h.fixture.meResponse;
 assertStoreSettingsVerified(await h.action("mg-settings-refresh"));
 h.run('sessionStorage.setItem("agri_token",token)');
 h.fixture.meStatus=401;
 h.fixture.meResponse={detail:"Session revoked"};
 // Read directly: the application-wide API handler owns sign-out and the
 // protected route must not render a fallback identity after session loss.
 assert.equal(await h.run("mgSettings()"),null);
 assert.equal(h.run("user"),null);
 assert.equal(h.run("token"),null);
 assert.equal(h.storage.has("agri_token"),false);
 assert.match(h.run("app.innerHTML"),/Sign in/);
 assert.doesNotMatch(h.run("app.innerHTML"),/mg-settings-identity|QA Store/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("store settings discards stale verifications across refresh, navigation and actor change",async()=>{
 const h=await harness("manager");
 assertStoreSettingsVerified(await h.render("Store settings"));
 h.fixture.holdMe=true;
 h.fixture.meStatus=503;
 h.fixture.meResponse={detail:"Delayed failed verification"};
 const oldFailure=h.run("mgSettings()");
 await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseMe,"function");
 delete h.fixture.meResponse;delete h.fixture.meStatus;
 const active=await h.action("mg-settings-refresh");
 assertStoreSettingsVerified(active);
 h.fixture.releaseMe();
 assert.equal(await oldFailure,null);
 assert.equal(settingsMarkup(h),active);
 h.fixture.holdMe=true;
 const lateSuccess=h.run("mgSettings()");
 await new Promise(setImmediate);
 const otherPage=await h.action("nav:Catalog");
 h.fixture.releaseMe();
 assert.equal(await lateSuccess,null);
 assert.equal(settingsMarkup(h),otherPage);
 assert.equal(h.run("page"),"Catalog");
 h.run('page="Store settings"');
 h.fixture.holdMe=true;
 const latePriorActor=h.run("mgSettings()");
 await new Promise(setImmediate);
 h.run('user={...user,id:9};state={};token="replacement-session";++renderId;');
 h.fixture.releaseMe();
 assert.equal(await latePriorActor,null);
 assert.equal(h.run("user.id"),9);
 assert.equal(h.run("token"),"replacement-session");
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

// S14/S15: read the same scoped purchase order contract on list, detail,
// approval, receipt and confirmation routes. These tests use only the local
// fetch harness; a failed identity or ledger check must not unlock a write.
function poDetailFixture(role,overrides={}){
 const {cost,...publicRecord}={...po,...overrides};
 return role==="staff"?publicRecord:{...publicRecord,cost};
}
const poDetailReads=h=>h.requests.filter(r=>/^\/purchase-orders\/\d+$/.test(r.endpoint));
function assertPODetailError(markup){
 assert.match(markup,/procurement-detail-error/);
 assert.match(markup,/Purchase order unavailable/i);
 assert.match(markup,/role="alert"/);
 assert.match(markup,/data-act="po-detail-refresh"[^>]*>Retry detail</);
 assert.doesNotMatch(markup,/procurement-summary|procurement-history|data-act="(?:receive|approve|ledger):|id="procurement(?:Approve|Receipt)"|Foreign private PO|Sensitive synthetic upstream detail|No (?:goods |recorded )?receipts|No records yet/);
}
function assertPODetailReconciled(markup){
 assert.match(markup,/procurement-summary/);
 assert.match(markup,/procurement-history/);
 assert.match(markup,/>Reconciled</);
 assert.match(markup,/data-act="po-detail-refresh"[^>]*>Refresh detail</);
 assert.doesNotMatch(markup,/procurement-detail-error|Unreconciled/);
}

test("purchase order detail verifies scoped manager and staff data, costs, receipts and empty history",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role);
  assert.equal(h.run('applyRoute("#/purchase-order-detail/401")'),true);
  assert.equal(h.run("page"),"Purchase order detail");
  const before=poDetailReads(h).length;
  let markup=await h.render("Purchase order detail");
  assertPODetailReconciled(markup);
  assert.match(markup,/PO-0401|Receipt/);
  assert.match(markup,/Rice &lt;unsafe&gt;/);
  assert.match(markup,/Supply &lt;unsafe&gt;/);
  assert.match(markup,/REC-601/);
  assert.match(markup,/QA reason/);
  assert.match(markup,/data-act="receive:401"/);
  assert.match(markup,/data-act="ledger:101"/);
  assert.equal(h.run("state.procurementRecord.id"),401);
  assert.equal(poDetailReads(h).length,before+1);
  if(role==="manager"){
   assert.match(markup,/Unit cost/);
   assert.match(markup,/Ordered cost/);
   assert.match(markup,/₱75\.00/);
  }else assert.doesNotMatch(markup,/Unit cost|Ordered cost|₱75\.00/);
  markup=await h.action("po-detail-refresh");
  assertPODetailReconciled(markup);
  assert.equal(poDetailReads(h).length,before+2);
  const large=poDetailFixture(role,{qty:2147483647,cost:2147483647,outstanding:2147483645,receipt_history:[{...po.receipt_history[0],reason:"Damaged <unsafe>"}]});
  h.fixture.poDetails={401:large};
  markup=await h.action("po-detail-refresh");
  assertPODetailReconciled(markup);
  assert.match(markup,/Damaged &lt;unsafe&gt;/);
  if(role==="manager")assert.match(markup,/₱46,116,860,141,324,206\.09/,"Ordered cost uses exact cents even above safe integer multiplication");
  else assert.doesNotMatch(markup,/46,116,860,141,324,206|Unit cost|Ordered cost/);
  markup=await h.action("po:402");
  assertPODetailReconciled(markup);
  assert.match(markup,/Draft/);
  assert.doesNotMatch(markup,/REC-601/);
  assert.match(markup,/No (?:goods |recorded )?receipts|No receipt records/i);
  if(role==="manager")assert.match(markup,/data-act="approve:402"/);
  else assert.doesNotMatch(markup,/data-act="approve:402"/);
  h.fixture.poDetails[401]=poDetailFixture(role,{received:0,outstanding:5,receipt_history:[{...po.receipt_history[0],accepted:0,rejected:1}]});
  markup=await h.action("po:401");
  assertPODetailReconciled(markup);
  assert.match(markup,/Partial/,"Rejected-only zero-accepted partial PO is valid");
  assert.ok(poDetailReads(h).every(r=>r.method==="GET"&&!Object.hasOwn(r.query,"store_id")));
  assert.ok(h.requests.every(r=>r.method==="GET"));
 }
});

test("purchase order detail fails closed on malformed, unscoped or inconsistent PO and receipt fields",async()=>{
 const h=await harness("manager");
 assertPODetailReconciled(await h.action("po:401"));
 const row=po.receipt_history[0];
 const invalid=[
  null,[],{}, {...po,id:402},{...po,id:"401"},{...po,id:0},{...po,id:Number.MAX_SAFE_INTEGER+1},
  {...po,store_id:2,product:"Foreign private PO"},{...po,store_id:"1"},
  {...po,supplier_id:0},{...po,listing_id:-1},{...po,product:" "},{...po,sku:null},{...po,supplier:4},
  {...po,qty:0},{...po,qty:"5"},{...po,received:-1},{...po,received:6},{...po,received:1.2},
  {...po,status:"In transit"},{...po,status:"Received"},{...po,status:"Draft"},{...po,status:"Approved"},
  {...po,outstanding:4},{...po,outstanding:"3"},{...po,cost:-1},{...po,cost:"1500"},{...po,cost:Number.MAX_SAFE_INTEGER+1},{...po,cost:undefined},
  {...po,eta:"2026-02-29"},{...po,created:"2026-12-17T01:00:00"},
  {...po,rejected_total:0},{...po,rejected_total:"1"},{...po,history_reconciled:"true"},
  {...po,history_reconciled:false},
  {...po,received:1,outstanding:4}, // accepted history sum disagrees with declared true flag
  {...po,receipt_history:null},{...po,receipt_history:{}},{...po,receipt_history:[null]},
  {...po,receipt_history:[{...row,id:0}]},{...po,receipt_history:[{...row,id:"601"}]},
  {...po,receipt_history:[{...row,id:Number.MAX_SAFE_INTEGER+1}]},
  {...po,receipt_history:[row,row],rejected_total:2,received:4,outstanding:1},
  {...po,receipt_history:[row,{...row,id:602}],rejected_total:2,received:4,outstanding:1},
  {...po,receipt_history:[{...row,accepted:-1}]},{...po,receipt_history:[{...row,rejected:-1}]},
  {...po,receipt_history:[{...row,accepted:0,rejected:0}],received:0,outstanding:5,rejected_total:0},
  {...po,receipt_history:[{...row,accepted:5,rejected:1}],received:5,outstanding:0,status:"Received"},
  {...po,receipt_history:[{...row,accepted:1.5}]},{...po,receipt_history:[{...row,rejected:"1"}]},
  {...po,receipt_history:[{...row,accepted:Number.MAX_SAFE_INTEGER+1}]},
  {...po,receipt_history:[{...row,created:"not-a-date"}]},
  {...po,receipt_history:[{...row,created:"2026-02-30T01:00:00Z"}]},
  {...po,receipt_history:[{...row,created:"2026-12-17T01:00:00"}]},
  {...po,receipt_history:[{...row,created:"2026-12-17T01:00:00+08:00"}]},
  {...po,receipt_history:[{...row,lot:4}]},{...po,receipt_history:[{...row,expiry:null}]},
  {...po,receipt_history:[{...row,expiry:"2027-02-29"}]},
  {...po,receipt_history:[{...row,reason:null}]},{...po,receipt_history:[{...row,reason:" "}]},
  {...po,received:4,outstanding:1,rejected_total:3,receipt_history:[{...row,id:602,accepted:3,rejected:2},{...row,accepted:1,rejected:1}]},
  {...po,status:"Approved",received:0,outstanding:5,rejected_total:1,receipt_history:[{...row,accepted:0}]},
  {...po,received:0,outstanding:5,rejected_total:0,receipt_history:[]},
  {...po,qty:Number.MAX_SAFE_INTEGER,received:0,outstanding:Number.MAX_SAFE_INTEGER,history_reconciled:true,rejected_total:Number.MAX_SAFE_INTEGER,
   receipt_history:[{...row,id:602,accepted:0,rejected:Number.MAX_SAFE_INTEGER},{...row,accepted:0,rejected:1}]},

 ];
 for(const payload of invalid){
  h.fixture.poDetails={401:payload};
  assertPODetailError(await h.action("po-detail-refresh"));
  assert.equal(h.run("state.procurementRecord==null"),true,"Invalid detail cannot remain in action cache");
 }
 h.fixture.poDetails={401:po};
 assertPODetailReconciled(await h.action("po-detail-refresh"));
 const staff=await harness("staff");
 assertPODetailReconciled(await staff.action("po:401"));
 staff.fixture.poDetails={401:po}; // the actual staff endpoint must omit cost entirely
 assertPODetailError(await staff.action("po-detail-refresh"));
 assert.equal(staff.run("state.procurementRecord==null"),true);
 staff.fixture.poDetails={401:poDetailFixture("staff")};
 assertPODetailReconciled(await staff.action("po-detail-refresh"));
 assert.ok([...h.requests,...staff.requests].every(r=>r.method==="GET"));
});

test("purchase order detail distinguishes structurally valid unreconciled history and retains but blocks pending writes",async()=>{
 const h=await harness("manager");
 h.run('state.procurementPendings={401:{id:401,payload:{accepted:3,rejected:0,lot:"",expiry:"",reason:""},idem:"fixture-po-key"}}');
 h.fixture.poDetails={401:{...po,received:1,outstanding:4,history_reconciled:false}};
 let markup=await h.action("po:401");
 assert.match(markup,/procurement-summary/);
 assert.match(markup,/procurement-history/);
 assert.match(markup,/Unreconciled/);
 assert.match(markup,/REC-601/);
 assert.match(markup,/role="alert"/);
 assert.doesNotMatch(markup,/procurement-detail-error|data-act="(?:receive|approve):|Retry same receipt/);
 assert.equal(h.run("state.procurementPendings[401].idem"),"fixture-po-key");
 const receipt=await h.action("receive:401");
 assert.doesNotMatch(receipt,/id="procurementReceipt"|Retry same receipt|>Post receipt</);
 assert.equal(h.run("state.procurementPendings[401].idem"),"fixture-po-key");
 h.fixture.poDetails={401:{...po,received:5,outstanding:0,status:"Received",rejected_total:1,history_reconciled:true,receipt_history:[{...po.receipt_history[0],id:602,accepted:3,rejected:0,reason:"Final"},po.receipt_history[0]]}};
 markup=await h.action("po:401");
 assertPODetailReconciled(markup);
 assert.match(markup,/REC-602/);
 assert.match(markup,/Recover receipt/);
 const recovering=await h.action("receive:401");
 assert.match(recovering,/Retry same receipt/);
 assert.match(recovering,/<fieldset disabled/);
 assert.equal(h.run("state.procurementPendings[401].idem"),"fixture-po-key");
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("purchase-order detail and write views verify PO snapshots on each visit and recover from failed reads",async()=>{
 const h=await harness("manager");
 assert.match(await h.action("approve:402"),/id="procurementApprove"/);
 h.fixture.poDetails={402:{...draft,store_id:2,product:"Foreign private PO"}};
 assertPODetailError(await h.action("approve:402"));
 assert.equal(h.run("state.procurementRecord==null"),true);
 h.fixture.poDetails={401:{...po,id:402}};
 assertPODetailError(await h.action("receive:401"));
 h.fixture.poDetails={401:po};
 assert.match(await h.action("receive:401"),/id="procurementReceipt"/);
 h.fixture.poDetailStatus=503;
 assertPODetailError(await h.action("po:401"));
 assert.equal(h.run("state.procurementRecord==null"),true);
 delete h.fixture.poDetailStatus;
 assertPODetailReconciled(await h.action("po-detail-refresh"));
 h.fixture.poDetails={401:{...po,received:1,outstanding:4,history_reconciled:true}};
 h.run('state.procurementId=401;page="Receipt confirmation"');
 assertPODetailError(await h.render("Receipt confirmation"));
 for(const role of ["farmer","admin"]){
  const outsider=await harness(role);
  assert.equal(outsider.run('applyRoute("#/purchase-order-detail/401")'),false);
  outsider.run('state.procurementId=401;page="Purchase order detail"');
  await assert.rejects(outsider.run("procurementScreen()"),/unavailable|role/i);
  assert.equal(poDetailReads(outsider).length,0);
 }
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("purchase order detail discards obsolete success and failure across refresh, selected record and session change",async()=>{
 const h=await harness("manager");
 assertPODetailReconciled(await h.action("po:401"));
 h.fixture.holdPoDetail=true;
 h.fixture.poDetails={401:{...po,product:"Obsolete prior record"}};
 const delayed=h.run("procurementScreen()");
 await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releasePoDetail,"function");
 const currentMarkup=await h.action("po:402");
 assertPODetailReconciled(currentMarkup);
 h.fixture.releasePoDetail();
 assert.equal(await delayed,null);
 assert.equal(h.run("state.procurementRecord.id"),402);
 assert.equal(h.context.lastMarkup,currentMarkup);
 h.fixture.holdPoDetail=true;
 h.fixture.poDetailStatus=503;
 const obsoleteFailure=h.run("procurementScreen()");
 await new Promise(setImmediate);
 delete h.fixture.poDetailStatus;
 const refreshed=await h.action("po-detail-refresh");
 assertPODetailReconciled(refreshed);
 h.fixture.releasePoDetail();
 assert.equal(await obsoleteFailure,null);
 assert.equal(h.run("state.procurementRecord.id"),402);
 h.fixture.holdPoDetail=true;
 const priorActor=h.run("procurementScreen()");
 await new Promise(setImmediate);
 h.run('user={...user,id:999};token="replacement-session";state={};++renderId;');
 h.fixture.releasePoDetail();
 assert.equal(await priorActor,null);
 assert.equal(h.run("state.procurementRecord==null"),true);
 assert.equal(h.run("user.id"),999);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("purchase order receipt confirmation requires a verified history reference and 401 clears the workspace",async()=>{
 const h=await harness("staff");
 h.run('state.procurementId=401;page="Receipt confirmation"');
 for(const acknowledgement of [null,{id:402,receipt_id:601},{id:401,receipt_id:999},{id:401,receipt_id:"601"},{id:401},{id:401,receipt_id:601}]){
  h.context.fixtureAcknowledgement=acknowledgement;
  h.run("state.procurementReceiptResult=fixtureAcknowledgement");
  const markup=await h.render("Receipt confirmation");
  assert.match(markup,/Receipt confirmation unavailable/);
  assert.match(markup,/REC-601/);
  assert.doesNotMatch(markup,/procurement-success|Goods receipt recorded|REC-999/);
 }
 const current=poDetailFixture("staff"),prior={...current,received:0,outstanding:5,status:"Approved",rejected_total:0,receipt_history:[]};
 const row=current.receipt_history[0],payload={accepted:row.accepted,rejected:row.rejected,lot:row.lot,expiry:row.expiry,reason:row.reason};
 h.context.verifiedReceiptResult={id:401,receipt_id:601,payload,before:prior,ack:mutationAck(current,{receipt_id:601,outstanding:3})};
 h.run("state.procurementReceiptResult=verifiedReceiptResult");
 const confirmed=await h.render("Receipt confirmation");
 assert.match(confirmed,/Goods receipt recorded/);
 assert.match(confirmed,/procurement-success/);
 assert.match(confirmed,/REC-601/);
 assert.doesNotMatch(confirmed,/Unit cost|Ordered cost/);
 h.fixture.poDetails={401:poDetailFixture("staff",{received:1,outstanding:4,history_reconciled:false})};
 const unreconciled=await h.render("Receipt confirmation");
 assert.match(unreconciled,/Unreconciled/);
 assert.doesNotMatch(unreconciled,/Goods receipt recorded|procurement-success/);
 h.fixture.poDetailStatus=401;
 h.run('sessionStorage.setItem("agri_token",token)');
 assert.equal(await h.run("procurementScreen()"),null);
 assert.equal(h.run("user"),null);
 assert.equal(h.run("token"),null);
 assert.equal(h.storage.has("agri_token"),false);
 assert.equal(h.run("state.procurementRecord==null"),true);
 assert.match(h.run("app.innerHTML"),/Sign in/);
 assert.doesNotMatch(h.run("app.innerHTML"),/REC-601|Sensitive synthetic upstream detail/);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

// S13 validates both dependency snapshots before exposing any selectable IDs,
// retains unresolved keyed writes for explicit same-key retry, and verifies the created record
// against fresh authenticated detail. All API fixtures stay in the Node VM.
const draftValues={supplier_id:"301",listing_id:"101",qty:"5",cost:"15.00",eta:"2026-12-28"};
const draftPayload={supplier_id:301,listing_id:101,qty:5,cost:1500,eta:"2026-12-28"};
const draftDependencyReads=h=>h.requests.filter(r=>["/suppliers","/inventory"].includes(r.endpoint));
const draftPosts=h=>h.requests.filter(r=>r.endpoint==="/purchase-orders"&&r.method==="POST");
function assertDraftDependencyError(markup){
 assert.match(markup,/procurement-draft-error/);
 assert.match(markup,/role="alert"/);
 assert.match(markup,/data-act="po-draft-refresh"/);
 assert.doesNotMatch(markup,/id="procurementDraft"|<option|Save draft|Foreign private|Sensitive synthetic/);
}
test("PO draft offers only verified active same-store dependency options and reloads both collections",async()=>{
 const h=await harness("manager");
 const retiredSupplier={...supplier,id:302,name:"Retired supplier",active:0};
 const retiredListing={...product,id:102,name:"Retired listing",active:0};
 h.fixture.suppliers=[supplier,retiredSupplier];
 h.fixture.dashboardInventory=[product,retiredListing];
 let markup=await h.action("newpo");
 assert.match(markup,/id="procurementDraft"/);
 assert.match(markup,/Supply &lt;unsafe&gt;/);
 assert.match(markup,/Rice &lt;unsafe&gt;[^<]*bag/);
 assert.doesNotMatch(markup,/Retired supplier|Retired listing/);
 assert.deepEqual(draftDependencyReads(h).map(r=>r.endpoint).sort(),["/inventory","/suppliers"]);
 assert.ok(draftDependencyReads(h).every(r=>r.method==="GET"&&!Object.hasOwn(r.query,"store_id")));
 // Both successful but inactive/empty is not malformed or unavailable.
 for(const [suppliers,inventory] of [[[retiredSupplier],[product]],[[supplier],[retiredListing]],[[],[]]]){
  h.fixture.suppliers=suppliers;h.fixture.dashboardInventory=inventory;
  markup=await h.action("po-draft-refresh");
  assert.doesNotMatch(markup,/procurement-draft-error|id="procurementDraft"|<option|Save draft/);
  assert.match(markup,/active supplier|active (?:product|listing)|Add a supplier/i);
 }
 h.fixture.suppliers=[{...supplier,name:"Fresh supplier"}];
 h.fixture.dashboardInventory=[{...product,name:"Fresh listing"}];
 markup=await h.action("po-draft-refresh");
 assert.match(markup,/Fresh supplier/);assert.match(markup,/Fresh listing/);
 assert.doesNotMatch(markup,/Supply &lt;unsafe&gt;|Rice &lt;unsafe&gt;/);
 assert.equal(draftDependencyReads(h).length,10);
 assert.equal(draftPosts(h).length,0);
});

test("PO draft dependency validation rejects malformed and foreign snapshots instead of stale or partial choices",async()=>{
 const h=await harness("manager");
 await h.action("newpo");
 const invalidSuppliers=[null,{},[null],[supplier,supplier],[{...supplier,id:"301"}],[{...supplier,id:0}],
  [{...supplier,active:"1"}],[{...supplier,name:" "}],[{...supplier,lead_days:-1}],
  [{...supplier,store_id:2,name:"Foreign private supplier"}]];
 const invalidInventory=[null,{},[null],[product,product],[{...product,id:"101"}],[{...product,active:true}],
  [{...product,unit:""}],[{...product,available:99}],[{...product,reserved:6}],
  [{...product,store_id:2,name:"Foreign private listing"}]];
 for(const value of invalidSuppliers){h.fixture.suppliers=value;assertDraftDependencyError(await h.action("po-draft-refresh"));}
 h.fixture.suppliers=[supplier];
 for(const value of invalidInventory){h.fixture.dashboardInventory=value;assertDraftDependencyError(await h.action("po-draft-refresh"));}
 h.fixture.dashboardInventory=[product];
 h.fixture.draftSupplierError=true;
 for(const failure of ["supplierFailure","inventoryFailure"]){
  h.fixture[failure]=true;
  assertDraftDependencyError(await h.action("po-draft-refresh"));
  h.fixture[failure]=false;
 }
 // A valid empty counterpart must not mask a dependency failure.
 h.fixture.suppliers=[];h.fixture.inventoryFailure=true;assertDraftDependencyError(await h.action("po-draft-refresh"));
 h.fixture.suppliers=[supplier];h.fixture.inventoryFailure=false;
 assert.match(await h.action("po-draft-refresh"),/id="procurementDraft"/);
 assert.equal(draftPosts(h).length,0);
});

test("PO draft discards obsolete dependency results across refresh and session; non-managers cannot access dependencies",async()=>{
 const h=await harness("manager");
 await h.action("newpo");
 for(const resource of ["Suppliers","Inventory"]){
  const held="hold"+resource,release="release"+resource;
  h.fixture.suppliers=[{...supplier,name:"Obsolete supplier"}];h.fixture.dashboardInventory=[{...product,name:"Obsolete product"}];
  h.fixture[held]=true;
  const old=h.run("procurementScreen()");
  await new Promise(setImmediate);
  assert.equal(typeof h.fixture[release],"function");
  h.fixture.suppliers=[{...supplier,name:"Current supplier"}];h.fixture.dashboardInventory=[{...product,name:"Current product"}];
  assert.match(await h.action("po-draft-refresh"),/Current supplier/);
  h.fixture[release]();
  assert.equal(await old,null);
  assert.doesNotMatch(h.context.lastMarkup,/Obsolete supplier|Obsolete product/);
 }
 h.fixture.holdInventory=true;const old=h.run("procurementScreen()");
 await new Promise(setImmediate);
 h.run('user={...user,id:999};token="replacement-session";state={};++renderId;');
 h.fixture.releaseInventory();assert.equal(await old,null);
 assert.equal(h.run("user.id"),999);
 assert.equal(h.run("Object.keys(state).length"),0);
 for(const role of ["staff","farmer","admin"]){
  const other=await harness(role);
  assert.equal(other.run('applyRoute("#/purchase-order-draft")'),false);
  await assert.rejects(other.run('page="Purchase order draft";procurementScreen()'),/manager|role|unavailable/i);
  assert.equal(draftDependencyReads(other).length,0);
 }
 assert.equal(draftPosts(h).length,0);
});

test("PO draft input parser requires exact active selections, bounded whole base units and decimal centavos",async()=>{
 const h=await harness("manager");
 h.context.validDraftValues=draftValues;
 h.context.draftSuppliers=[supplier,{...supplier,id:302,active:0}];
 h.context.draftListings=[product,{...product,id:102,active:0}];
 const parsed=values=>{
  h.context.draftInputs={...draftValues,...values};
  return JSON.parse(h.run("JSON.stringify(procurementDraftValues(draftInputs,draftSuppliers,draftListings))"));
 };
 assert.deepEqual(parsed({}).payload,draftPayload);
 assert.equal(parsed({cost:"0"}).payload.cost,0);
 assert.equal(parsed({cost:"0.01"}).payload.cost,1);
 assert.equal(parsed({cost:"19.9"}).payload.cost,1990);
 assert.equal(parsed({cost:"21474836.47",qty:"2147483647"}).payload.cost,2147483647);
 const invalid=[
  {supplier_id:"302"},{supplier_id:"0"},{supplier_id:"0301"},{supplier_id:"301.0"},{supplier_id:"301e0"},
  {supplier_id:301},{supplier_id:"999"},{listing_id:"102"},{listing_id:"101.0"},{listing_id:"999"},
  {qty:"0"},{qty:"-1"},{qty:"1.5"},{qty:"1e3"},{qty:"2147483648"},{qty:""},{qty:" 5"},
  {cost:""},{cost:"-0.01"},{cost:"0.009"},{cost:"1e2"},{cost:"1,000"},{cost:"21474836.48"},{cost:" 15"},
  {eta:""},{eta:"2026-02-29"},{eta:"2026-12-2"},{eta:"2026-13-01"}
 ];
 for(const fields of invalid)assert.equal(parsed(fields),null,JSON.stringify(fields));
 assert.ok(parsed({eta:"2028-02-29"}));
 assert.equal(draftPosts(h).length,0);
});

function bindProcurementDraft(h,values=draftValues){
 const submitted=form({...values}),events={},error=node(),button=node(),preview=node();
 submitted.isConnected=true;button.disabled=false;
 submitted.elements=[button];
 for(const [name,value] of Object.entries(values)){
  const control=node();control.name=name;control.value=value;control.valueAsNumber=Number(value);
  control.disabled=false;control.selectedOptions=[{textContent:name==="supplier_id"?supplier.name:product.name}];
  control.setCustomValidity=message=>{control.validationMessage=message};
  submitted.elements.push(control);submitted.elements[name]=control;
 }
 submitted.elements.namedItem=k=>submitted.elements[k]||null;
 const fields={supplier_id:submitted.elements.supplier_id,listing_id:submitted.elements.listing_id,qty:submitted.elements.qty,cost:submitted.elements.cost,eta:submitted.elements.eta};
 submitted.addEventListener=(type,fn)=>{events[type]=fn};
 submitted.querySelector=selector=>{
  if(selector.includes("submit"))return button;
  if(selector==="#procurementDraftError")return error;
  const fieldName=selector.match(/name=["']?([\w_]+)/)?.[1];
  return fields[fieldName]||null;
 };
 submitted.querySelectorAll=()=>submitted.elements;
 const original=h.context.document.querySelector.bind(h.context.document);
 h.context.document.querySelector=selector=>({
  "#procurementDraft":submitted,"#procurementDraftPreview":preview,"#procurementFilters":null,
  "#procurementApprove":null,"#procurementReceipt":null
 }[selector]??(selector==="#procurementFilters"||selector==="#procurementApprove"||selector==="#procurementReceipt"?null:original(selector)));
 h.run("procurementBind()");
 assert.equal(typeof events.submit,"function");
 return {send:()=>events.submit({preventDefault(){}}),input:()=>events.input?.({}),submitted,button,error,preview};
}
function draftCreated(changes={}){
 return {...draft,id:499,supplier_id:draftPayload.supplier_id,listing_id:draftPayload.listing_id,qty:draftPayload.qty,
  cost:draftPayload.cost,eta:draftPayload.eta,outstanding:draftPayload.qty,...changes};
}
test("PO draft exact preview uses integer centavos and rejects tampered or detached forms without posting",async()=>{
 const h=await harness("manager");
 await h.action("newpo");
 const large=bindProcurementDraft(h,{...draftValues,qty:"2147483647",cost:"21474836.47"});
 assert.match(large.preview.innerHTML,/₱46,116,860,141,324,206\.09/);
 assert.match(large.preview.innerHTML,/bag/i);
 for(const fields of [{qty:"0"},{cost:"1.001"},{listing_id:"999"},{supplier_id:"999"},{eta:"2026-02-29"}]){
  await h.action("newpo");
  const invalid=bindProcurementDraft(h,{...draftValues,...fields});
  assert.doesNotMatch(invalid.preview.innerHTML,/NaN|Infinity/);
  await invalid.send();
 }
 await h.action("newpo");
 const detached=bindProcurementDraft(h);
 detached.submitted.isConnected=false;await detached.send();
 await h.action("newpo");
 const obsolete=bindProcurementDraft(h);await h.action("po-draft-refresh");await obsolete.send();
 assert.equal(draftPosts(h).length,0);
 assert.equal(h.run("state.procurementDraftNotice==null"),true);
});

test("PO draft stale-source rejection requires explicit verified refresh and preserves only valid selections",async()=>{
 const h=await harness("manager"), values={...draftValues,qty:"17",cost:"15.07",eta:"2027-03-09"};
 const replacement={...product,id:105,name:"Replacement product",sku:"REPLACEMENT"};
 h.fixture.dashboardInventory=[product,replacement];
 const payload={...draftPayload,qty:17,cost:1507,eta:"2027-03-09"};
 await h.action("newpo");
 h.fixture.draftWrite=({payload:submitted})=>{assert.deepEqual(submitted,payload);return {detail:"Active supplier or product unavailable. Refresh draft data."};};
 h.fixture.draftWriteStatus=404;
 const stale=bindProcurementDraft(h,values), before=draftDependencyReads(h).length;
 await stale.send();
 assert.equal(draftPosts(h).length,1);
 assert.equal(draftDependencyReads(h).length,before,"definitive rejection must not silently refresh the sources");
 const blocked=h.context.lastMarkup;
 assert.match(blocked,/Draft selections need refresh/);
 assert.match(blocked,/data-act="po-draft-refresh"/);
 assert.doesNotMatch(blocked,/id="procurementDraft"|Save draft|<option/);
 assert.doesNotMatch(h.run('document.querySelector("#toast").textContent'),/draft created/i);
 // Detached or repeated submit events cannot make another request. The new-PO
 // action also cannot silently unlock an existing rejected draft.
 await stale.send();
 const stillBlocked=await h.render("Purchase order draft");
 assert.match(stillBlocked,/data-act="po-draft-refresh"/);
 assert.doesNotMatch(stillBlocked,/id="procurementDraft"|Save draft/);
 assert.equal(draftDependencyReads(h).length,before);
 assert.equal(draftPosts(h).length,1);

 // Refresh must verify both collections, not show the still-cached valid
 // supplier alongside a malformed/foreign replacement inventory.
 h.fixture.dashboardInventory=[{...replacement,store_id:2,name:"Foreign private listing"}];
 assertDraftDependencyError(await h.action("po-draft-refresh"));
 assert.equal(draftDependencyReads(h).length,before+2);
 assert.equal(draftPosts(h).length,1);
 h.fixture.dashboardInventory=[];
 const empty=await h.action("po-draft-refresh");
 assert.match(empty,/active (?:product|listing)/i);
 assert.doesNotMatch(empty,/id="procurementDraft"|Save draft|<option/);
 assert.equal(draftPosts(h).length,1);

 h.fixture.dashboardInventory=[{...product,active:0,name:"Retired original"},replacement];
 let markup=await h.action("po-draft-refresh");
 assert.match(markup,/id="procurementDraft"/);
 assert.match(markup,/<option value="301" selected>/);
 assert.match(markup,/name="listing_id"><option value="" selected>/);
 assert.match(markup,/<option value="105"/);
 assert.doesNotMatch(markup,/Retired original|<option value="101"/);
 for(const [field,value] of [["qty","17"],["cost","15.07"],["eta","2027-03-09"]]){
  assert.match(markup,new RegExp('name="'+field+'"[^>]*value="'+value.replaceAll(".","\\.")+'"'));
 }
 assert.equal(draftPosts(h).length,1,"refresh is read-only");
 const noProduct=bindProcurementDraft(h,{...values,listing_id:""});
 assert.equal(noProduct.button.disabled,true);
 await noProduct.send();assert.equal(draftPosts(h).length,1);

 // The later valid submission must be an explicit, new draft using the
 // active replacement ID and exactly the preserved quantity/cost/date.
 delete h.fixture.draftWriteStatus;
 const recovered=draftCreated({...payload,listing_id:105,product:replacement.name,sku:replacement.sku,outstanding:17});
 h.fixture.poDetails={499:recovered};
 h.fixture.draftWrite=({payload:submitted})=>{assert.deepEqual(submitted,{...payload,listing_id:105});return recovered;};
 await bindProcurementDraft(h,{...values,listing_id:"105"}).send();
 assert.equal(draftPosts(h).length,2);
 assert.ok(draftPosts(h).every(post=>post.headers["Idempotency-Key"]));
 assert.notEqual(draftPosts(h)[0].headers["Idempotency-Key"],draftPosts(h)[1].headers["Idempotency-Key"]);
 assert.equal(h.run("page"),"Purchase order detail");
 assert.match(h.context.lastMarkup,/PO-0499/);
 assert.match(h.run('document.querySelector("#toast").textContent'),/draft created/i);
});

test("PO draft stale-source rejection cannot lock a different screen or replacement session",async()=>{
 for(const change of ["navigation","session"]){
  const h=await harness("manager");
  await h.action("newpo");
  let release;
  h.fixture.draftWrite=()=>new Promise(resolve=>{release=()=>resolve({detail:"Active supplier or product unavailable. Refresh draft data."});});
  h.fixture.draftWriteStatus=404;
  const pending=bindProcurementDraft(h).send();
  await new Promise(setImmediate);
  assert.equal(typeof release,"function");
  if(change==="session")h.run('state={};user={...fixtureUser};token="replacement-session";');
  await h.render("Catalog");
  const before=draftDependencyReads(h).length,markup=h.context.lastMarkup;
  release();await pending;
  assert.equal(h.run("page"),"Catalog");
  assert.equal(h.context.lastMarkup,markup);
  assert.equal(draftDependencyReads(h).length,before);
  assert.equal(draftPosts(h).length,1);
  const next=await h.action("newpo");
  assert.match(next,/id="procurementDraft"/);
  assert.doesNotMatch(next,/Draft selections need refresh/);
 }
});

test("PO draft ambiguous POST acknowledgements or detail reads retain original key and require explicit verified recovery",async()=>{
 const scenarios=[
  [null,draftCreated()],
  [draftCreated({id:"499"}),draftCreated()],
  [draftCreated({store_id:2}),draftCreated()],
  [draftCreated({listing_id:999}),draftCreated()],
  [draftCreated({cost:1}),draftCreated()],
  [draftCreated({status:"Approved"}),draftCreated()],
  [draftCreated(),draftCreated({qty:4,outstanding:4})],
  [draftCreated(),draftCreated({created:"2026-12-18T01:00:00Z"})],
  [draftCreated(),draftCreated({history_reconciled:false})],
  [draftCreated(),draftCreated({receipt_history:[{...po.receipt_history[0],accepted:0,rejected:1}],rejected_total:1})],
  [draftCreated(),null]
 ];
 for(const [ack,detail] of scenarios){
  const h=await harness("manager");
  h.fixture.poDetails={499:detail};
  h.fixture.draftWrite=({payload})=>{assert.deepEqual(payload,draftPayload);return ack};
  h.fixture.dashboardPurchaseOrders=[draftCreated()];
  await h.action("newpo");
  await bindProcurementDraft(h).send();
  assert.equal(draftPosts(h).length,1);
  const first=draftPosts(h)[0], idem=first.headers["Idempotency-Key"];
  assert.ok(idem);
  assert.equal(h.run("state.procurementDraftNotice.idem"),idem);
  assert.equal(h.run("state.procurementDraftNotice.inFlight"),false);
  assert.match(h.run('document.querySelector("#toast").textContent'),/not confirmed/i);
  assert.match(h.context.lastMarkup,/Draft creation not confirmed/);
  assert.doesNotMatch(h.context.lastMarkup,/data-act="newpo"/);
  assert.match(await h.action("newpo"),/Review earlier draft/);
  assert.equal(draftPosts(h).length,1);
  if(ack===null){
   // A matching list is merely context, not successful write proof.
   // An unavailable/foreign list or obsolete snapshot cannot permit retries.
   h.fixture.dashboardPurchaseOrders=[draftCreated({store_id:2})];
   await assert.rejects(h.render("Purchase orders"),/Purchase order data unavailable/i);
   await assert.rejects(h.action("po-draft-retry"));
   assert.ok(h.run("state.procurementDraftNotice"));
   h.fixture.dashboardPurchaseOrders=[draftCreated()];
   await h.render("Purchase orders");
   h.run("++renderId");
   await assert.rejects(h.action("po-draft-retry"));
   assert.ok(h.run("state.procurementDraftNotice"));
  }
  await h.render("Catalog");
  await h.render("Purchase orders");
  assert.equal(draftPosts(h).length,1,"navigation and refresh cannot replay automatically");

  // An explicit retry uses the unchanged key/payload even after a rejection.
  h.fixture.draftWrite=()=>({detail:"Original request not available"});
  for(const status of [404,409,422,429,503]){
   h.fixture.draftWriteStatus=status;
   await h.action("po-draft-retry");
   assert.ok(h.run("state.procurementDraftNotice"));
   assert.equal(h.run("state.procurementDraftNotice.inFlight"),false);
   assert.match(h.context.lastMarkup,/Draft creation not confirmed/);
   assert.doesNotMatch(h.context.lastMarkup,/data-act="newpo"/);
   const retry=draftPosts(h).at(-1);
   assert.equal(retry.headers["Idempotency-Key"],idem);
   assert.equal(retry.body,first.body);
  }
  delete h.fixture.draftWriteStatus;
  // The server's original draft acknowledgement may be replayed even after
  // current state progressed. Fresh verified identity/history proves creation.
  h.fixture.draftWrite=()=>draftCreated();
  h.fixture.poDetails={499:draftCreated({status:"Partial",received:2,outstanding:3,
   rejected_total:1,receipt_history:po.receipt_history})};
  const readStart=h.requests.length;
  await h.action("po-draft-retry");
  const retry=draftPosts(h).at(-1);
  assert.equal(retry.body,first.body);
  assert.equal(retry.headers["Idempotency-Key"],idem);
  assert.ok(h.requests.slice(readStart).some(r=>r.method==="GET"&&r.endpoint==="/purchase-orders/499"));
  assert.equal(h.run("state.procurementDraftNotice==null"),true);
  assert.equal(h.run("page"),"Purchase order detail");
  assert.match(h.context.lastMarkup,/PO-0499/);
  assert.match(h.context.lastMarkup,/Partial/);
  assert.match(h.run('document.querySelector("#toast").textContent'),/creation confirmed/i);
 }
});

test("PO draft first definitive validation rejection is editable, and later distinct valid submission receives new key",async()=>{
 const h=await harness("manager");
 h.fixture.draftWrite=()=>({detail:"Invalid request"});h.fixture.draftWriteStatus=422;
 await h.action("newpo");
 const failed=bindProcurementDraft(h);
 await failed.send();
 assert.equal(h.run("state.procurementDraftNotice==null"),true);
 assert.equal(failed.button.disabled,false);
 delete h.fixture.draftWriteStatus;
 h.fixture.poDetails={499:draftCreated()};
 h.fixture.draftWrite=()=>draftCreated();
 await h.action("newpo");
 const readStart=h.requests.length;
 await bindProcurementDraft(h).send();
 assert.ok(h.requests.slice(readStart).some(r=>r.method==="GET"&&r.endpoint==="/purchase-orders/499"));
 assert.equal(h.run("state.procurementDraftNotice==null"),true);
 assert.equal(h.run("page"),"Purchase order detail");
 assert.match(h.context.lastMarkup,/PO-0499/);
 assert.match(h.run('document.querySelector("#toast").textContent'),/draft created/i);
 const [first,second]=draftPosts(h);
 assert.ok(first.headers["Idempotency-Key"]&&second.headers["Idempotency-Key"]);
 assert.notEqual(first.headers["Idempotency-Key"],second.headers["Idempotency-Key"]);
});

test("PO draft explicit retry locks duplicate clicks and cannot navigate or display success in an obsolete session",async()=>{
 for(const change of ["navigation","session"]){
  const h=await harness("manager");
  h.fixture.draftWrite=()=>{throw Error("Synthetic timeout")};
  h.fixture.dashboardPurchaseOrders=[draftCreated()];
  await h.action("newpo");
  await bindProcurementDraft(h).send();
  const first=draftPosts(h)[0];
  let release;
  h.fixture.draftWrite=()=>new Promise(resolve=>{release=()=>resolve(draftCreated());});
  h.fixture.poDetails={499:draftCreated()};
  const retry=h.action("po-draft-retry");
  await new Promise(setImmediate);
  assert.equal(typeof release,"function");
  assert.equal(h.run("state.procurementDraftNotice.inFlight"),true);
  await assert.rejects(h.action("po-draft-retry"));
  assert.equal(draftPosts(h).length,2);
  assert.equal(draftPosts(h)[1].headers["Idempotency-Key"],first.headers["Idempotency-Key"]);
  assert.equal(draftPosts(h)[1].body,first.body);
  if(change==="session")h.run('state={};user={...fixtureUser};token="replacement-session";');
  await h.render("Catalog");
  const markup=h.context.lastMarkup;
  release();await retry;
  assert.equal(h.run("page"),"Catalog");
  assert.equal(h.context.lastMarkup,markup);
  assert.equal(h.run("state.procurementDraftNotice==null"),true);
  if(change==="session")assert.doesNotMatch(h.run('document.querySelector("#toast").textContent'),/creation confirmed|draft created/i);
  assert.equal(draftPosts(h).length,2);
 }
});

// S14/S15 mutation tests use exact acknowledgement and fresh-detail fixtures.
// The only requests made are to the in-memory VM API, never to live data.
const mutationPosts=h=>h.requests.filter(r=>r.method==="POST"&&/^\/purchase-orders\/\d+\/(?:approve|receipts)$/.test(r.endpoint));
const mutationToast=h=>h.run('document.querySelector("#toast").textContent');
function mutationAck(detail,extra={}){
 const {receipt_history,rejected_total,history_reconciled,outstanding,...base}=detail;
 return {...base,...extra};
}
function receiptMutationFixture(role,finish=false){
 const before=poDetailFixture(role);
 const payload={accepted:1,rejected:1,lot:" QA-LOT-2 ",expiry:"2027-02-01",reason:" QA damaged "};
 const receipt={id:602,created:"2026-12-17T02:00:00Z",accepted:1,rejected:1,lot:"QA-LOT-2",expiry:"2027-02-01",reason:"QA damaged"};
 const after={...before,received:3,outstanding:2,status:"Partial",rejected_total:2,receipt_history:[receipt,...before.receipt_history]};
 const detail=finish?{...after,received:5,outstanding:0,status:"Received",receipt_history:[{...receipt,id:603,created:"2026-12-17T03:00:00Z",accepted:2,rejected:0,lot:"Other staff receipt",expiry:"",reason:""},...after.receipt_history]}:after;
 const ack=mutationAck(after,{receipt_id:602,outstanding:2});
 return {before,payload,receipt,detail,ack,request:{id:401,idem:"fixture-receipt-key",before,payload}};
}
function bindPOMutation(h,type,payload={}){
 const submitted=form({...payload}),events={},error=node(),button=node(),preview=node(),fieldset=node();
 submitted.isConnected=true;button.disabled=false;fieldset.disabled=false;
 submitted.elements=[button];
 for(const [name,value] of Object.entries(payload)){
  const control=node();control.name=name;control.value=String(value);control.valueAsNumber=typeof value==="number"?value:Number(value);
  control.disabled=false;control.required=false;control.setCustomValidity=message=>{control.validationMessage=message};
  submitted.elements.push(control);submitted.elements[name]=control;
 }
 submitted.elements.namedItem=k=>submitted.elements[k]||null;
 submitted.addEventListener=(type,fn)=>{events[type]=fn};
 submitted.querySelector=selector=>{
  if(selector.includes("submit"))return button;
  if(selector.includes("Error"))return error;
  if(selector==="fieldset")return fieldset;
  const fieldName=selector.match(/name=["']?([\w_]+)/)?.[1];
  return submitted.elements[fieldName]||null;
 };
 submitted.querySelectorAll=()=>submitted.elements;
 const original=h.context.document.querySelector.bind(h.context.document);
 const bindings={"#procurementApprove":type==="approval"?submitted:null,
  "#procurementReceipt":type==="receipt"?submitted:null,"#procurementFilters":null,
  "#procurementDraft":null,"#procurementReceiptPreview":preview};
 h.context.document.querySelector=selector=>Object.hasOwn(bindings,selector)?bindings[selector]:original(selector);
 h.run("procurementBind()");
 assert.equal(typeof events.submit,"function");
 return {send:()=>events.submit({preventDefault(){}}),input:()=>events.input?.({}),submitted,button,error,preview,fieldset};
}

test("PO mutation acknowledgements verify immutable selected identity, role cost, lifecycle and receipt quantity",async()=>{
 const manager=await harness("manager");
 manager.context.fixtureBefore=draft;
 manager.context.fixtureAck=mutationAck({...draft,status:"Approved"});
 assert.equal(manager.run("procurementApprovalAcknowledged(fixtureAck,fixtureBefore)"),true);
 const approvalBase=manager.context.fixtureAck;
 for(const override of [{id:999},{store_id:2},{supplier_id:302},{listing_id:102},{qty:4},{cost:1501},{eta:"2026-12-19"},{created:"not a date"},
  {status:"Draft"},{status:"Partial"},{status:"Received",received:5},{received:1},{received:"0"}]){
  manager.context.fixtureAck={...approvalBase,...override};
  assert.equal(manager.run("procurementApprovalAcknowledged(fixtureAck,fixtureBefore)"),false,JSON.stringify(override));
 }
 for(const role of ["manager","staff"]){
  const h=await harness(role),{ack,request}=receiptMutationFixture(role);
  h.context.fixtureRequest=request;h.context.fixtureAck=ack;
  assert.equal(h.run("procurementReceiptAcknowledged(fixtureAck,fixtureRequest)"),true);
  const invalid=[{id:402},{store_id:2},{supplier_id:302},{listing_id:102},{qty:6},{eta:"2026-12-19"},
   {created:"not-a-date"},{received:2,outstanding:3},{received:3,outstanding:1},{receipt_id:601},{receipt_id:0},{receipt_id:"602"},{receipt_id:1.2},
   {status:"Approved"},{status:"Draft"},{status:"Received",received:3,outstanding:2},role==="staff"?{cost:1500}:{cost:1501}];
  for(const fields of invalid){
   h.context.fixtureAck={...ack,...fields};
   assert.equal(h.run("procurementReceiptAcknowledged(fixtureAck,fixtureRequest)"),false,role+" "+JSON.stringify(fields));
  }
 }
});

test("receipt reconciliation verifies exact posted fields, prior history and cumulative accepted at acknowledged receipt ID",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role),{ack,request,detail,receipt,before}=receiptMutationFixture(role,true);
  h.context.fixtureRequest=request;h.context.fixtureAck=ack;h.context.fixtureDetail=detail;
  assert.equal(h.run("procurementReceiptVerified(fixtureDetail,fixtureAck,fixtureRequest)"),true);
  // Later distinct receipts are allowed, but the matching row and its prior history are immutable.
  const invalid=[
   {...detail,store_id:2},{...detail,history_reconciled:false},
   {...detail,receipt_history:[{...detail.receipt_history[0],accepted:3},before.receipt_history[0]],rejected_total:1},
   {...detail,receipt_history:[detail.receipt_history[0],{...receipt,id:604},before.receipt_history[0]].sort((a,b)=>b.id-a.id)},
   ...[{lot:"different"},{reason:"different"},{expiry:"2027-03-01"},{rejected:0}].map(fields=>({...detail,receipt_history:[detail.receipt_history[0],{...receipt,...fields},before.receipt_history[0]]})),
   {...detail,receipt_history:[...detail.receipt_history.slice(0,2),{...before.receipt_history[0],reason:"tampered prior history"}]}
  ];
  for(const candidate of invalid){
   h.context.fixtureDetail=candidate;assert.equal(h.run("procurementReceiptVerified(fixtureDetail,fixtureAck,fixtureRequest)"),false);
  }
  h.context.fixtureDetail=detail;
  h.context.fixtureAck={...ack,received:4,outstanding:1}; // both shape and current history valid, but ack does not match cumulative state
  assert.equal(h.run("procurementReceiptAcknowledged(fixtureAck,fixtureRequest)"),true);
  assert.equal(h.run("procurementReceiptVerified(fixtureDetail,fixtureAck,fixtureRequest)"),false);
 }
});

test("receipt payload validates whole quantities, outstanding, text and canonical expiry",async()=>{
 const h=await harness("manager"),{payload}=receiptMutationFixture("manager");
 h.context.fixturePayload=payload;assert.equal(h.run("procurementReceiptPayloadValid(fixturePayload,3)"),true);
 for(const override of [{accepted:0,rejected:0},{accepted:-1},{accepted:1.5},{accepted:"1"},{accepted:3,rejected:1},
  {lot:"x".repeat(501)},{lot:42},{expiry:"2027-02-29"},{reason:" "},{reason:"x".repeat(501)}]){
  h.context.fixturePayload={...payload,...override};
  assert.equal(h.run("procurementReceiptPayloadValid(fixturePayload,3)"),false,JSON.stringify(override));
 }
 h.context.fixturePayload={...payload,accepted:0,rejected:2};
 assert.equal(h.run("procurementReceiptPayloadValid(fixturePayload,3)"),true);
});

test("approval ambiguity retains original key and baseline until a matching acknowledgement and fresh reconciled detail",async()=>{
 const h=await harness("manager"),approved={...draft,status:"Approved"};
 await h.action("approve:402");
 h.fixture.poMutation=({endpoint})=>{
  assert.equal(endpoint,"/purchase-orders/402/approve");
  h.fixture.poDetails={402:draft};return mutationAck({...approved,store_id:2});
 };
 await bindPOMutation(h,"approval").send();
 const first=mutationPosts(h)[0];
 assert.ok(first.headers["Idempotency-Key"]);
 assert.equal(h.run("state.procurementApprovalNotices[402].inFlight"),false);
 const baseline=h.run("JSON.stringify(state.procurementApprovalNotices[402].before)");
 assert.equal(JSON.parse(baseline).status,"Draft");
 assert.doesNotMatch(mutationToast(h),/^Purchase order approved$/);
 assert.match(h.context.lastMarkup,/po-approval-retry:402/);
 assert.match(h.context.lastMarkup,/Retry original approval/);
 assert.doesNotMatch(h.context.lastMarkup,/id="procurementApprove"/);
 await h.action("po:402");
 const blocked=await h.action("approve:402");
 assert.doesNotMatch(blocked,/id="procurementApprove"/);
 assert.equal(mutationPosts(h).length,1);
 // Retry is not exposed or accepted when the refreshed identity/history cannot be verified.
 for(const bad of [{...draft,listing_id:999},{...draft,history_reconciled:false}]){
  h.fixture.poDetails={402:bad};
  assert.doesNotMatch(await h.action("po:402"),/Retry original approval/);
  await assert.rejects(h.action("po-approval-retry:402"));
  assert.ok(h.run("state.procurementApprovalNotices[402]"));
 }
 assert.equal(mutationPosts(h).length,1);
 // A rejected replay or an invalid acknowledgement/detail cannot clear uncertainty.
 for(const [ack,detail,status] of [
  [{detail:"Replay rejected"},draft,409],
  [{detail:"Invalid replay"},draft,422],
  [null,draft,200],
  [mutationAck(approved),draft,200],
  [mutationAck(approved),{...approved,id:499},200],
  [mutationAck(approved),{...approved,history_reconciled:false},200],
 ]){
  h.fixture.poDetails={402:draft};await h.action("po:402");
  h.fixture.poMutation=()=>{h.fixture.poDetails={402:detail};return ack;};
  h.fixture.poMutationStatus=status;
  await h.action("po-approval-retry:402");
  assert.equal(h.run("state.procurementApprovalNotices[402].inFlight"),false);
  assert.equal(h.run("JSON.stringify(state.procurementApprovalNotices[402].before)"),baseline);
  assert.doesNotMatch(mutationToast(h),/^Purchase order approved$/);
  const replay=mutationPosts(h).at(-1);
  assert.equal(replay.headers["Idempotency-Key"],first.headers["Idempotency-Key"]);
  assert.equal(replay.body,first.body);
 }
 delete h.fixture.poMutationStatus;
 const progressed={...draft,status:"Partial",received:1,outstanding:4,receipt_history:[{...po.receipt_history[0],id:602,accepted:1,rejected:0}],history_reconciled:true};
 h.fixture.poDetails={402:progressed};await h.action("po:402");
 assert.match(h.context.lastMarkup,/Retry original approval/);
 assert.equal(mutationPosts(h).length,7);
 h.fixture.poMutation=()=>mutationAck(approved);
 const readStart=h.requests.length;
 await h.action("po-approval-retry:402");
 assert.match(mutationToast(h),/Purchase order approved/);
 assert.equal(h.run("state.procurementApprovalNotices?.[402]==null"),true);
 assert.equal(h.run("page"),"Purchase order detail");
 assert.match(h.context.lastMarkup,/Partial/);
 assert.ok(h.requests.slice(readStart).some(r=>r.method==="GET"&&r.endpoint==="/purchase-orders/402"));
 const posts=mutationPosts(h);assert.equal(posts.length,8);
 for(const post of posts){assert.equal(post.body,first.body);assert.equal(post.headers["Idempotency-Key"],first.headers["Idempotency-Key"]);}
});

test("approval first definitive validation rejection clears pending and a later submission uses a new key",async()=>{
 const h=await harness("manager"),approved={...draft,status:"Approved"};
 await h.action("approve:402");
 h.fixture.poMutation=()=>({detail:"Invalid request"});h.fixture.poMutationStatus=422;
 await bindPOMutation(h,"approval").send();
 assert.equal(h.run("state.procurementApprovalNotices?.[402]==null"),true);
 assert.match(mutationToast(h),/rejected/i);
 delete h.fixture.poMutationStatus;
 await h.action("approve:402");
 h.fixture.poMutation=()=>{h.fixture.poDetails={402:approved};return mutationAck(approved);};
 const readStart=h.requests.length;
 await bindPOMutation(h,"approval").send();
 assert.match(mutationToast(h),/Purchase order approved/);
 assert.equal(h.run("state.procurementApprovalNotices?.[402]==null"),true);
 assert.equal(h.run("page"),"Purchase order detail");
 assert.ok(h.requests.slice(readStart).some(r=>r.method==="GET"&&r.endpoint==="/purchase-orders/402"));
 const [first,second]=mutationPosts(h);
 assert.ok(first.headers["Idempotency-Key"]&&second.headers["Idempotency-Key"]);
 assert.notEqual(first.headers["Idempotency-Key"],second.headers["Idempotency-Key"]);
});

test("approval explicit retry locks duplicate clicks and cannot replace navigation or acknowledge a stale session",async()=>{
 for(const change of ["navigation","session","token"]){
  const h=await harness("manager"),approved={...draft,status:"Approved"};
  h.fixture.poMutation=()=>{throw Error("Synthetic lost acknowledgement");};
  await h.action("approve:402");await bindPOMutation(h,"approval").send();
  const first=mutationPosts(h)[0];let release;
  h.fixture.poMutation=()=>new Promise(resolve=>{release=()=>resolve(mutationAck(approved));});
  h.fixture.poDetails={402:approved};await h.action("po:402");
  const retry=h.action("po-approval-retry:402");await new Promise(setImmediate);
  assert.equal(typeof release,"function");
  assert.equal(h.run("state.procurementApprovalNotices[402].inFlight"),true);
  await assert.rejects(h.action("po-approval-retry:402"));
  assert.equal(mutationPosts(h).length,2);
  assert.equal(mutationPosts(h)[1].headers["Idempotency-Key"],first.headers["Idempotency-Key"]);
  assert.equal(mutationPosts(h)[1].body,first.body);
  if(change==="session")h.run('state={};user={...fixtureUser};token="replacement-session";');
  if(change==="token")h.run('token="replacement-session"');
  await h.render("Catalog");const markup=h.context.lastMarkup;
  release();await retry;
  assert.equal(h.run("page"),"Catalog");
  assert.equal(h.context.lastMarkup,markup);
  if(change==="token")await h.action("po:402");
  assert.equal(h.run("state.procurementApprovalNotices?.[402]==null"),true);
  if(change!=="navigation")assert.doesNotMatch(mutationToast(h),/Purchase order approved/);
  assert.equal(mutationPosts(h).length,2);
 }
});

test("receipt ambiguity retains exact request even after fully received and definite replay rejection",async()=>{
 const h=await harness("staff"),{ack,payload,detail}=receiptMutationFixture("staff",true);
 await h.action("receive:401");
 h.fixture.poMutation=({payload:posted})=>{
  assert.equal(posted.accepted,payload.accepted);assert.equal(posted.rejected,payload.rejected);
  h.fixture.poDetails={401:detail};
  return {...ack,receipt_id:"602"}; // 2xx malformed response from completed transaction
 };
 await bindPOMutation(h,"receipt",payload).send();
 assert.equal(h.run("state.procurementPendings[401].inFlight"),false);
 assert.equal(h.run("state.procurementReceiptResult==null"),true);
 assert.doesNotMatch(mutationToast(h),/^Receipt recorded$/);
 assert.match(h.context.lastMarkup,/Recover receipt/);
 const first=mutationPosts(h)[0];
 assert.ok(first.headers["Idempotency-Key"]);
 const snapshot=h.run("JSON.stringify(state.procurementPendings[401].before)");
 assert.equal(JSON.parse(snapshot).received,2);
 await h.action("receive:401");
 h.fixture.poMutation=()=>({detail:"Replay rejected"});h.fixture.poMutationStatus=409;
 await bindPOMutation(h,"receipt",payload).send();
 assert.equal(h.run("state.procurementPendings[401].inFlight"),false);
 assert.equal(h.run("JSON.stringify(state.procurementPendings[401].before)"),snapshot);
 assert.equal(h.run("state.procurementReceiptResult==null"),true);
 assert.match(h.context.lastMarkup,/Recover receipt/);
 delete h.fixture.poMutationStatus;
 await h.action("receive:401");
 h.fixture.poMutation=()=>ack;
 await bindPOMutation(h,"receipt",payload).send();
 const posts=mutationPosts(h);
 assert.equal(posts.length,3);
 for(const post of posts){assert.equal(post.body,first.body);assert.equal(post.headers["Idempotency-Key"],first.headers["Idempotency-Key"]);}
 assert.equal(h.run("state.procurementPendings?.[401]==null"),true);
 assert.match(mutationToast(h),/Receipt recorded/);
 assert.equal(h.run("page"),"Receipt confirmation");
 assert.match(h.context.lastMarkup,/Goods receipt recorded/);
 assert.match(h.context.lastMarkup,/REC-602/);
 assert.doesNotMatch(h.context.lastMarkup,/Unit cost|Ordered cost/);
});

test("receipt response needs a fresh exact history: failure and mismatch remain uncertain; first definite rejection clears",async()=>{
 const h=await harness("manager"),{ack,payload,detail,before}=receiptMutationFixture("manager");
 // Rejection of the first request is not an uncertain replay.
 await h.action("receive:401");
 h.fixture.poMutation=()=>({detail:"Invalid receipt"});h.fixture.poMutationStatus=422;
 await bindPOMutation(h,"receipt",payload).send();
 assert.equal(h.run("state.procurementPendings?.[401]==null"),true);
 delete h.fixture.poMutationStatus;
 await h.action("receive:401");
 h.fixture.poMutation=()=>{h.fixture.poDetailStatus=503;return ack;};
 await bindPOMutation(h,"receipt",payload).send();
 assert.ok(h.run("state.procurementPendings[401]"));
 assert.doesNotMatch(mutationToast(h),/^Receipt recorded$/);
 delete h.fixture.poDetailStatus;
 h.fixture.poDetails={401:before};await h.action("receive:401");
 h.fixture.poMutation=()=>{h.fixture.poDetails={401:{...detail,receipt_history:[{...detail.receipt_history[0],lot:"Wrong lot"},...detail.receipt_history.slice(1)]}};return ack;};
 await bindPOMutation(h,"receipt",payload).send();
 assert.ok(h.run("state.procurementPendings[401]"));
 assert.doesNotMatch(mutationToast(h),/^Receipt recorded$/);
 h.fixture.poDetails={401:detail};await h.action("receive:401");
 h.fixture.poMutation=()=>ack;
 const start=h.requests.length;
 await bindPOMutation(h,"receipt",payload).send();
 assert.equal(h.run("state.procurementPendings?.[401]==null"),true);
 assert.match(h.context.lastMarkup,/Goods receipt recorded/);
 assert.ok(h.requests.slice(start).some(r=>r.endpoint==="/purchase-orders/401"&&r.method==="GET"));
 // A subsequent read which changes the exact posted receipt must not display old success.
 h.fixture.poDetails={401:{...detail,receipt_history:[{...detail.receipt_history[0],lot:"Wrong lot"},...detail.receipt_history.slice(1)]}};
 assert.doesNotMatch(await h.render("Receipt confirmation"),/procurement-success|Goods receipt recorded/);
});

test("PO mutation handlers reject detached and obsolete forms and discard old-session acknowledgements",async()=>{
 const manager=await harness("manager");
 await manager.action("approve:402");
 const detached=bindPOMutation(manager,"approval");detached.submitted.isConnected=false;await detached.send();
 await manager.action("approve:402");
 const obsolete=bindPOMutation(manager,"approval");await manager.action("po:402");await obsolete.send();
 assert.equal(mutationPosts(manager).length,0);
 // In-flight response from a previous actor cannot alter replacement-session state or toast.
 await manager.action("approve:402");
 manager.fixture.poMutation=()=>new Promise(resolve=>manager.fixture.releaseMutation=()=>resolve(mutationAck({...draft,status:"Approved"})));
 const posting=bindPOMutation(manager,"approval").send();
 await new Promise(setImmediate);
 assert.equal(typeof manager.fixture.releaseMutation,"function");
 manager.run('user={...user,id:999};token="replacement-session";state={};++renderId;');
 manager.fixture.releaseMutation();await posting;
 assert.equal(manager.run("Object.keys(state).length"),0);
 assert.doesNotMatch(mutationToast(manager),/Purchase order approved/);
 const staff=await harness("staff");
 const {payload}=receiptMutationFixture("staff");
 await staff.action("receive:401");
 const stale=bindPOMutation(staff,"receipt",payload);await staff.action("po:401");await stale.send();
 assert.equal(mutationPosts(staff).length,0);
});

// S06: true form submit binding over a deliberately non-validating VM form.
// Fixture writes remain completely local; browser acceptance checks real
// database effects separately.
const adjustPosts=h=>h.requests.filter(r=>r.method==="POST"&&/^\/inventory\/\d+\/adjust$/.test(r.endpoint));
const adjustToast=h=>h.run('document.querySelector("#toast").textContent');
const adjustPending=h=>h.run("managementState().adjustments?.[101]");
const adjustBefore={...product};
const adjustPrior={id:61,listing_id:101,created:date,kind:"Opening",delta:5,source:"Opening",actor:"QA manager",reason:""};
const adjustPayload={delta:2,reason:"  QA recount <unsafe>  "};
const adjustAck={...product,on_hand:7,available:5};
const adjustMove={id:62,listing_id:101,created:"2026-12-17T02:00:00Z",kind:"Adjustment",delta:2,source:"Manual",actor:"QA manager",reason:"QA recount <unsafe>"};
const adjustConcurrent={id:63,listing_id:101,created:"2026-12-17T03:00:00Z",kind:"Receipt",delta:3,source:"PO-403",actor:"QA staff",reason:"Concurrent receipt"};
const adjustCurrent={...product,on_hand:10,reserved:4,available:6};
async function adjustFixture(h){
 h.fixture.dashboardInventory=[adjustBefore];
 h.fixture.ledgerMovements=[adjustPrior];
 const markup=await h.action("adjust:101");
 assert.match(markup,/id="mg-adjust-form"/);
 return markup;
}
function bindAdjustment(h,values={direction:"1",qty:"2",reason:adjustPayload.reason}){
 const submitted=form({...values}),events={},button=node(),error=node(),preview=node(),fieldset=node();
 submitted.isConnected=true;button.disabled=false;fieldset.disabled=false;
 submitted.elements=[button];
 for(const [name,value] of Object.entries(values)){
  const control=node();control.name=name;control.value=String(value);control.valueAsNumber=Number(value);
  control.setCustomValidity=message=>{control.validationMessage=message};control.disabled=false;
  submitted.elements.push(control);submitted.elements[name]=control;
 }
 submitted.elements.namedItem=k=>submitted.elements[k]||null;
 submitted.addEventListener=(type,fn)=>{events[type]=fn};
 submitted.querySelector=selector=>({
  "button[type=\"submit\"]":button,"button[type=submit]":button,"[type=\"submit\"]":button,"[data-mg-error]":error,
  "#mg-adjust-preview":preview,"fieldset":fieldset
 })[selector]||null;
 const main={querySelector:s=>s==="#mg-adjust-form"?submitted:null,querySelectorAll:()=>[]};
 const original=h.context.document.querySelector.bind(h.context.document);
 h.context.document.querySelector=s=>s==="#main"?main:original(s);
 h.run("managementBind()");
 assert.equal(typeof events.submit,"function");
 return {send:()=>events.submit({preventDefault(){}}),input:()=>events.input?.({}),submitted,button,preview,error,fieldset};
}
function setAdjusted(h,inventory=adjustCurrent,movements=[adjustConcurrent,adjustMove,adjustPrior]){
 h.fixture.dashboardInventory=[inventory];
 h.fixture.ledgerMovements=movements;
}

test("adjustment form requires fresh store listing and its independent verified ledger",async()=>{
 const h=await harness("manager");
 await adjustFixture(h);
 const count=stockLedgerReads(h).length;
 for(const rows of [null,[],[{...product,store_id:2}],[{...product,available:4}]]){
  h.fixture.dashboardInventory=rows;
  let markup="";
  try{markup=await h.action("adjust:101");}catch(err){assert.match(err.message,/inventory|listing|adjust/i);}
  assert.doesNotMatch(markup,/id="mg-adjust-form"/);
  assert.equal(stockLedgerReads(h).length,count,"Unverified listing must not fetch its ledger");
 }
 h.fixture.dashboardInventory=[adjustBefore];
 for(const ledger of [null,{},[{...adjustPrior,listing_id:102}],[adjustPrior,adjustPrior]]){
  h.fixture.ledgerMovements=ledger;
  const markup=await h.action("adjust:101");
  assert.doesNotMatch(markup,/id="mg-adjust-form"/);
  assert.match(markup,/Retry|unavailable/i);
 }
 h.fixture.ledgerFailure=true;
 assert.doesNotMatch(await h.action("adjust:101"),/id="mg-adjust-form"/);
 delete h.fixture.ledgerFailure;h.fixture.ledgerMovements=[];
 assert.match(await h.action("adjust:101"),/id="mg-adjust-form"/,"A verified empty ledger is legitimate");
 assert.equal(adjustPosts(h).length,0);
 const staff=await harness("staff");
 await assert.rejects(staff.action("adjust:101"),/manager/i);
 assert.equal(adjustPosts(staff).length,0);
});

test("adjustment explicit submit guard rejects invalid quantities, direction and reason",async()=>{
 const h=await harness("manager");
 for(const values of [
  {direction:"-1",qty:"4",reason:"Reserved units would be removed"},
  {direction:"1",qty:"1.5",reason:"Fractional stock"},
  {direction:"1",qty:"2147483647",reason:"Would overflow PostgreSQL integer"},
  {direction:"2",qty:"1",reason:"Invalid adjustment direction"},
  {direction:"1",qty:"0",reason:"Zero movement"},
  {direction:"1",qty:"2",reason:" \t "},
  {direction:"1",qty:"2",reason:"x".repeat(501)}
 ]){
  await adjustFixture(h);
  await bindAdjustment(h,values).send();
  assert.equal(adjustPosts(h).length,0,JSON.stringify(values).slice(0,120));
  assert.ok(!adjustPending(h));
 }
});

test("adjustment accepts selected listing acknowledgement only after fresh inventory and matching new ledger history",async()=>{
 const h=await harness("manager");
 await adjustFixture(h);
 h.fixture.adjustmentMutation=({endpoint,payload})=>{
  assert.equal(endpoint,"/inventory/101/adjust");assert.deepEqual(payload,adjustPayload);
  setAdjusted(h);
  return adjustAck;
 };
 const start=h.requests.length;
 await bindAdjustment(h).send();
 const calls=h.requests.slice(start);
 assert.equal(calls[0].method,"POST");
 assert.ok(calls.some(r=>r.endpoint==="/inventory"&&r.method==="GET"));
 assert.ok(calls.some(r=>r.endpoint==="/inventory/101/movements"&&r.method==="GET"));
 assert.equal(adjustPosts(h).length,1);
 assert.ok(!adjustPending(h));
 assert.match(adjustToast(h),/acknowledged/i);
 assert.equal(h.run("page"),"Inventory detail");
 assert.match(h.context.lastMarkup,/QA recount &lt;unsafe&gt;/);
 assert.match(h.context.lastMarkup,/Concurrent receipt/);
 assert.doesNotMatch(h.context.lastMarkup,/Recover adjustment/);
});

test("adjustment malformed acknowledgement, rejected replay, and discrepant ledger retain byte-identical request",async()=>{
 const h=await harness("manager");
 await adjustFixture(h);
 h.fixture.adjustmentMutation=()=>{setAdjusted(h);return {...adjustAck,id:999};};
 await bindAdjustment(h).send();
 assert.ok(adjustPending(h));assert.equal(adjustPending(h).inFlight,false);
 assert.match(h.context.lastMarkup,/Recover adjustment/);
 assert.doesNotMatch(adjustToast(h),/acknowledged/i);
 const first=adjustPosts(h)[0];
 assert.ok(first.headers["Idempotency-Key"]);
 assert.deepEqual(JSON.parse(first.body),adjustPayload);
 assert.match(await h.action("adjust:101"),/Retry same adjustment/);
 h.fixture.adjustmentMutation=()=>({detail:"Synthetic replay conflict"});
 h.fixture.adjustmentMutationStatus=409;
 // The disabled recovery fields can differ in a fixture; the handler must
 // still send only the saved, original request rather than reading the form.
 await bindAdjustment(h,{direction:"-1",qty:"1",reason:"Changed during recovery"}).send();
 assert.ok(adjustPending(h));assert.equal(adjustPending(h).inFlight,false);
 assert.match(h.context.lastMarkup,/Recover adjustment/);
 assert.doesNotMatch(adjustToast(h),/acknowledged/i);
 delete h.fixture.adjustmentMutationStatus;
 await h.action("adjust:101");
 h.fixture.adjustmentMutation=()=>{setAdjusted(h,adjustCurrent,[adjustConcurrent,adjustMove,{...adjustPrior,reason:"Tampered baseline"}]);return adjustAck;};
 await bindAdjustment(h).send();
 assert.ok(adjustPending(h),"Old history must remain immutable across retry");
 assert.doesNotMatch(adjustToast(h),/acknowledged/i);
 setAdjusted(h);await h.action("adjust:101");
 h.fixture.adjustmentMutation=()=>adjustAck;
 await bindAdjustment(h).send();
 assert.ok(!adjustPending(h));assert.match(adjustToast(h),/acknowledged/i);
 assert.equal(adjustPosts(h).length,4);
 for(const request of adjustPosts(h)){
  assert.equal(request.body,first.body);
  assert.equal(request.headers["Idempotency-Key"],first.headers["Idempotency-Key"]);
 }
 assert.doesNotMatch(h.context.lastMarkup,/Recover adjustment/);
});

test("adjustment cannot infer its own acknowledgement from unrelated movements or a foreign listing",async()=>{
 for(const [ack,inventory,ledger] of [
  [null,adjustCurrent,[adjustConcurrent,adjustMove,adjustPrior]],
  [{...adjustAck,store_id:2},adjustCurrent,[adjustConcurrent,adjustMove,adjustPrior]],
  [{...adjustAck,unit:"box"},adjustCurrent,[adjustConcurrent,adjustMove,adjustPrior]],
  [{...adjustAck,available:6},adjustCurrent,[adjustConcurrent,adjustMove,adjustPrior]],
  [{...adjustAck,on_hand:Number.MAX_SAFE_INTEGER+1,available:Number.MAX_SAFE_INTEGER-1},adjustCurrent,[adjustMove,adjustPrior]],
  [adjustAck,{...adjustCurrent,store_id:2},[adjustMove,adjustPrior]],
  [adjustAck,adjustCurrent,[adjustConcurrent,adjustPrior]],
  [adjustAck,adjustCurrent,[{...adjustMove,actor:"QA staff"},adjustPrior]],
  [adjustAck,adjustCurrent,[{...adjustMove,source:"Unknown"},adjustPrior]],
  [adjustAck,adjustCurrent,[{...adjustMove,delta:3},adjustPrior]],
  [adjustAck,adjustCurrent,[{...adjustMove,reason:"Wrong reason"},adjustPrior]],
  [adjustAck,adjustCurrent,[adjustMove]],
  [adjustAck,adjustCurrent,null]
 ]){
  const h=await harness("manager");
  await adjustFixture(h);
  h.fixture.adjustmentMutation=()=>{setAdjusted(h,inventory,ledger);return ack;};
  try{await bindAdjustment(h).send();}catch(err){assert.match(err.message,/inventory|listing|adjust|ledger/i);}
  assert.equal(adjustPosts(h).length,1);
  assert.ok(adjustPending(h),"Uncorroborated write must remain pending: "+JSON.stringify({ack,inventory,ledger}).slice(0,100));
  assert.equal(adjustPending(h).inFlight,false);
  assert.doesNotMatch(adjustToast(h),/acknowledged/i);
 }
});

test("adjustment only clears initial definitive rejection and ignores detached or old-session forms",async()=>{
 const h=await harness("manager");
 await adjustFixture(h);
 const detached=bindAdjustment(h);detached.submitted.isConnected=false;await detached.send();
 await adjustFixture(h);
 const stale=bindAdjustment(h);await h.action("mg-stock:101");await stale.send();
 assert.equal(adjustPosts(h).length,0);
 await adjustFixture(h);
 h.fixture.adjustmentMutation=()=>({detail:"Invalid adjustment"});h.fixture.adjustmentMutationStatus=422;
 await bindAdjustment(h).send();
 assert.ok(!adjustPending(h));
 assert.equal(adjustPosts(h).length,1);
 delete h.fixture.adjustmentMutationStatus;
 await adjustFixture(h);
 h.fixture.adjustmentMutation=()=>new Promise(resolve=>{h.fixture.releaseAdjustment=()=>resolve(adjustAck)});
 const sending=bindAdjustment(h).send();
 await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseAdjustment,"function");
 h.run('user={...user,id:999};token="replacement-session";state={};++renderId;');
 h.fixture.releaseAdjustment();await sending;
 assert.deepEqual(Object.keys(h.run("state")),[]);
 assert.doesNotMatch(adjustToast(h),/acknowledged/i);
});

test("adjustment's fresh-read HTTP failures do not convert a successful but ambiguous POST into a definite rejection",async()=>{
 for(const endpoint of ["inventory","ledger"]){
  const h=await harness("manager");await adjustFixture(h);
  h.fixture.adjustmentMutation=()=>{setAdjusted(h);h.fixture[endpoint+"Failure"]=true;h.fixture[endpoint+"FailureStatus"]=404;return adjustAck;};
  try{await bindAdjustment(h).send();}catch(err){assert.match(err.message,/unavailable|inventory|ledger/i);}
  assert.equal(adjustPosts(h).length,1);
  assert.ok(adjustPending(h),"A failed independent read is not a rejection of the earlier POST");
  assert.equal(adjustPending(h).inFlight,false);
  assert.doesNotMatch(adjustToast(h),/acknowledged/i);
  delete h.fixture[endpoint+"Failure"];delete h.fixture[endpoint+"FailureStatus"];
  await h.action("adjust:101");
  h.fixture.adjustmentMutation=()=>adjustAck;
  await bindAdjustment(h).send();
  assert.ok(!adjustPending(h));assert.match(adjustToast(h),/acknowledged/i);
  assert.equal(adjustPosts(h).length,2);
  assert.equal(adjustPosts(h)[0].body,adjustPosts(h)[1].body);
  assert.equal(adjustPosts(h)[0].headers["Idempotency-Key"],adjustPosts(h)[1].headers["Idempotency-Key"]);
 }
});

// F06/F07 and S17–S20: exercise actual orderBind handlers, using the API's
// complete order response and a separately controlled read of the selected order.
const orderPosts=h=>h.requests.filter(r=>r.method==="POST"&&/^\/orders\/\d+\//.test(r.endpoint));
const orderPending=h=>JSON.parse(h.run("JSON.stringify(Object.values(orderUIState().pending))"));
const orderAckToast=h=>h.run('document.querySelector("#toast").textContent');
const orderMutationDate="2026-12-17T02:00:00Z";
const orderFreshDate="2026-12-17T03:00:00Z";
const changeOrder=(base,changes={},lineChanges={})=>({...base,...changes,lines:base.lines.map((l,i)=>i===0?{...l,...lineChanges}:{...l})});
const changedOrder=(base,changes={},lineChanges={})=>changeOrder(base,{updated:orderMutationDate,...changes},lineChanges);
const openMutation=(h,before,op)=>h.action(op==="return"?"return:"+before.id+":"+before.lines[0].id:"transition:"+before.id+":"+op);
async function loadOrderMutation(h,before,op){
 h.fixture.dashboardOrders=[before];
 const markup=await openMutation(h,before,op);
 assert.match(markup,/id="ou-operation-form"/);
}
function bindOrderOperation(h,values={}){
 const events={},error=node(),submit=node(),submitted=form({...values});
 submitted.isConnected=true;submit.textContent="Submit action";submit.disabled=false;
 const controls=[submit];
 for(const [name,value] of Object.entries(values)){
  const control=node();control.name=name;control.value=String(value);control.valueAsNumber=Number(value);
  control.checked=value==="yes";control.setCustomValidity=message=>{control.validationMessage=message};
  controls.push(control);controls[name]=control;
 }
 controls.namedItem=k=>controls[k]||null;submitted.elements=controls;
 const preview=Object.hasOwn(values,"qty")?node():null;
 if(preview){preview.dataset.max="6";preview.dataset.unit="bag";}
 submitted.addEventListener=(type,fn)=>{events[type]=fn;};
 submitted.querySelector=s=>({
  "#ou-operation-error":error,"#ou-return-preview":preview,'[type="submit"]':submit,'button[type="submit"]':submit,
  "button[type=submit]":submit,'[name="confirm_handover"]':controls.confirm_handover,'input[name="confirm_handover"]':controls.confirm_handover,
  "fieldset":null
 })[s]||null;
 const original=h.context.document.querySelector.bind(h.context.document);
 h.context.document.querySelector=s=>s==="#ou-operation-form"?submitted:s==="#ou-filters"?null:original(s);
 h.run("orderBind()");
 assert.equal(typeof events.submit,"function");
 return {send:()=>events.submit({preventDefault(){}}),error,submitted,submit};
}
function completeAck(h,ack,fresh=ack){
 h.fixture.orderMutation=()=>{h.fixture.dashboardOrders=[fresh];return ack;};
}
const submittedOrder=changeOrder(order,{status:"Submitted"});
const confirmedOrder=changeOrder(order,{status:"Confirmed"});
const returnedBefore=changeOrder(completed,{total:6*product.price},{qty:6,returned:1});
const returnedAck=changedOrder(returnedBefore,{}, {returned:3});
const returnValues={qty:"2",reason:"  QA inspected <unsafe>  "};
const orderCases=[
 ["manager",submittedOrder,"confirm",{}, { },changedOrder(submittedOrder,{status:"Confirmed"})],
 ["staff",confirmedOrder,"prepare",{}, { },changedOrder(confirmedOrder,{status:"Ready"})],
 ["manager",order,"handover",{notes:"  Handover <unsafe> "},{notes:"  Handover <unsafe> "},changedOrder(order,{status:"Completed",completed_at:orderMutationDate,notes:"  Handover <unsafe> "})],
 ["staff",order,"payment",{}, {payment_status:"Paid"},changedOrder(order,{payment_status:"Paid"})],
 ["farmer",order,"cancel",{reason:"QA cancel"}, {reason:"QA cancel"},changedOrder(order,{status:"Cancelled"})],
 ["manager",returnedBefore,"return",returnValues,{line_id:501,qty:2,reason:returnValues.reason},returnedAck]
];
test("order operations confirm only a matching acknowledgement plus an independent fresh scoped snapshot",async()=>{
 for(const [role,before,op,values,payload,ack] of orderCases){
  const h=await harness(role);await loadOrderMutation(h,before,op);
  completeAck(h,ack);h.fixture.orderQueueFailure=true;
  const start=h.requests.length;await bindOrderOperation(h,values).send();
  const calls=h.requests.slice(start);
  assert.equal(calls[0].method,"POST",op);
  assert.equal(calls[0].endpoint,"/orders/"+before.id+"/"+op);
  assert.deepEqual(JSON.parse(calls[0].body),payload);
  assert.ok(calls[0].headers["Idempotency-Key"]);
  const reads=calls.filter(r=>r.method==="GET"&&r.endpoint.startsWith("/orders"));
  assert.deepEqual(reads.map(r=>r.endpoint),["/orders/"+before.id,"/orders/"+before.id]);
  assert.ok(reads.every(r=>r.headers.Authorization===calls[0].headers.Authorization&&Object.keys(r.query).length===0));
  assert.equal(fullOrderReads(h).length,0);
  assert.equal(orderPending(h).length,0,op);
  assert.equal(h.run("page"),"Order detail");
  assert.match(orderAckToast(h),/acknowledged/i);
  assert.doesNotMatch(h.context.lastMarkup,/Unconfirmed order request/);
 }
});

test("order acknowledgements cannot substitute another order, immutable fields, target state, or requested outcome",async()=>{
 const [,before,op,values]=orderCases[2],ack=orderCases[2][5];
 const cases=[
  [before,op,values,null],
  [before,op,values,[ack]],
  [before,op,values,{...ack,unexpected:"Additional private value"}],
  [before,op,values,Object.fromEntries(Object.entries(ack).filter(([k])=>k!=="notes"))],
  [before,op,values,changeOrder(ack,{}, {unexpected:"Additional private line field"})],
  [before,op,values,changeOrder(ack,{store_id:2})],
  [before,op,values,changeOrder(ack,{farmer_id:3})],
  [before,op,values,changeOrder(ack,{contact:"Other contact"})],
  [before,op,values,changeOrder(ack,{payment_method:"Bank transfer"})],
  [before,op,values,changeOrder(ack,{id:999},{order_id:999})],
  [before,op,values,changeOrder(ack,{total:37500},{qty:3})],
  [before,op,values,changeOrder(ack,{}, {id:999})],
  [before,op,values,changeOrder(ack,{}, {listing_id:999})],
  [before,op,values,changeOrder(ack,{}, {sku:"OTHER-1"})],
  [before,op,values,changeOrder(ack,{notes:"Changed handover"})],
  [before,op,values,changeOrder(ack,{completed_at:null})],
  [before,op,values,changeOrder(ack,{completed_at:orderFreshDate})],
  [before,op,values,changeOrder(ack,{}, {returned:1})],
  [submittedOrder,"confirm",{},changedOrder(submittedOrder,{status:"Ready"})],
  [submittedOrder,"confirm",{},changedOrder(submittedOrder,{status:"Confirmed"},{returned:1})],
  [confirmedOrder,"prepare",{},changedOrder(confirmedOrder,{status:"Cancelled"})],
  [order,"cancel",{reason:"Cancel"},changedOrder(order)],
  [order,"payment",{},changedOrder(order)],
  [returnedBefore,"return",returnValues,changedOrder(returnedBefore,{}, {returned:2})]
 ];
 for(const [baseline,operation,fields,invalid] of cases){
  const h=await harness("manager");await loadOrderMutation(h,baseline,operation);
  const correct=operation==="handover"?ack:orderCases.find(row=>row[2]===operation)[5];
  completeAck(h,invalid,correct);
  const start=h.requests.length;await bindOrderOperation(h,fields).send();
  // Invalid acknowledgements still refresh the selected view; they must
  // not independently verify the mutation or read the complete queue.
  const reads=h.requests.slice(start).filter(r=>r.method==="GET"&&r.endpoint.startsWith("/orders"));
  assert.deepEqual(reads.map(r=>r.endpoint),["/orders/"+baseline.id]);
  assert.equal(orderPosts(h).length,1);
  assert.equal(orderPending(h).length,1,operation+": "+JSON.stringify(invalid).slice(0,160));
  assert.equal(orderPending(h)[0].inFlight,false);
  assert.doesNotMatch(orderAckToast(h),/acknowledged/i);
 }
});

test("valid order POST still remains unconfirmed when the independent read contradicts it",async()=>{
 const handover=orderCases[2][5],confirmed=orderCases[0][5],paid=orderCases[3][5];
 for(const [before,op,values,ack,read] of [
  [order,"handover",orderCases[2][3],handover,undefined],
  [order,"handover",orderCases[2][3],handover,null],
  [order,"handover",orderCases[2][3],handover,[handover]],
  [order,"handover",orderCases[2][3],handover,changeOrder(handover,{id:999},{order_id:999})],
  [order,"handover",orderCases[2][3],handover,changeOrder(handover,{unexpected:"Extra private field"})],
  [order,"handover",orderCases[2][3],handover,changeOrder(handover,{}, {unexpected:"Extra private line field"})],
  [order,"handover",orderCases[2][3],handover,Object.fromEntries(Object.entries(handover).filter(([k])=>k!=="notes"))],
  [order,"handover",orderCases[2][3],handover,changeOrder(handover,{store_id:2})],
  [order,"handover",orderCases[2][3],handover,changeOrder(handover,{notes:"Tampered handover"})],
  [order,"handover",orderCases[2][3],handover,changeOrder(handover,{completed_at:orderFreshDate})],
  [order,"handover",orderCases[2][3],handover,changeOrder(handover,{status:"Cancelled",completed_at:null})],
  [submittedOrder,"confirm",{},confirmed,submittedOrder],
  [order,"payment",{},paid,order],
  [returnedBefore,"return",returnValues,returnedAck,changedOrder(returnedBefore,{}, {returned:2})],
  [returnedBefore,"return",returnValues,returnedAck,changeOrder(returnedAck,{total:5*product.price},{qty:5})]
 ]){
  const h=await harness("manager");await loadOrderMutation(h,before,op);
  h.fixture.orderMutation=()=>{
   h.fixture.dashboardOrders=[ack];h.fixture.modifySelectedOrder=()=>{delete h.fixture.modifySelectedOrder;return read;};return ack;
  };
  await bindOrderOperation(h,values).send();
  assert.equal(fullOrderReads(h).length,0);
  assert.match(h.context.lastMarkup,/Unconfirmed order request/);
  assert.equal(orderPosts(h).length,1);
  assert.equal(orderPending(h).length,1,op+": "+String(JSON.stringify(read)).slice(0,160));
  assert.equal(orderPending(h)[0].inFlight,false);
  assert.doesNotMatch(orderAckToast(h),/acknowledged/i);
 }
});

test("order acknowledgement recovery retains original key/body and baseline through rejection and mismatched GET",async()=>{
 const h=await harness("manager");await loadOrderMutation(h,returnedBefore,"return");
 completeAck(h,null,returnedAck);
 await bindOrderOperation(h,returnValues).send();
 const first=orderPosts(h)[0];
 assert.equal(orderPending(h).length,1);
 assert.match(await openMutation(h,returnedBefore,"return"),/Retry same request/);
 h.fixture.orderMutation=()=>({detail:"Synthetic conflict"});h.fixture.orderMutationStatus=409;
 await bindOrderOperation(h,{qty:"1",reason:"Changed during recovery"}).send();
 assert.equal(orderPending(h).length,1);assert.doesNotMatch(orderAckToast(h),/acknowledged/i);
 delete h.fixture.orderMutationStatus;
 await openMutation(h,returnedBefore,"return");
 completeAck(h,returnedAck,changedOrder(returnedAck,{updated:orderFreshDate},{returned:2}));
 await bindOrderOperation(h).send();
 assert.equal(orderPending(h).length,1);
 await openMutation(h,returnedBefore,"return");
 // Legitimate concurrent accepted stock after our POST can increase the
 // cumulative count. No claim about a particular movement is made here.
 completeAck(h,returnedAck,changedOrder(returnedAck,{updated:orderFreshDate},{returned:6}));
 await bindOrderOperation(h).send();
 assert.equal(orderPending(h).length,0);assert.match(orderAckToast(h),/acknowledged/i);
 assert.equal(orderPosts(h).length,4);
 for(const post of orderPosts(h)){
  assert.equal(post.body,first.body);assert.equal(post.headers["Idempotency-Key"],first.headers["Idempotency-Key"]);
 }
});

test("order fresh snapshot permits concurrent forward progression and cancellation, not stale status",async()=>{
 for(const [before,op,ack,read] of [
  [submittedOrder,"confirm",orderCases[0][5],changedOrder(submittedOrder,{status:"Ready",updated:orderFreshDate,payment_status:"Paid"})],
  [submittedOrder,"confirm",orderCases[0][5],changedOrder(submittedOrder,{status:"Cancelled",updated:orderFreshDate})],
  [confirmedOrder,"prepare",orderCases[1][5],changedOrder(confirmedOrder,{status:"Cancelled",updated:orderFreshDate})],
  [order,"payment",orderCases[3][5],changedOrder(order,{status:"Completed",payment_status:"Paid",completed_at:orderFreshDate,updated:orderFreshDate,notes:"Concurrent issue"})],
  [returnedBefore,"return",changedOrder(returnedBefore,{}, {returned:4}),changedOrder(returnedBefore,{updated:orderFreshDate},{returned:6})]
 ]){
  const h=await harness("manager");await loadOrderMutation(h,before,op);
  completeAck(h,ack,read);await bindOrderOperation(h,op==="return"?returnValues:{}).send();
  assert.equal(orderPending(h).length,0,op);assert.match(orderAckToast(h),/acknowledged/i);
 }
});

test("order submit guard rejects crafted fields, unauthorized operations, and stale or detached forms",async()=>{
 const h=await harness("manager");
 for(const val of [
  {qty:"0",reason:"QA"},
  {qty:"1.5",reason:"QA"},
  {qty:"6",reason:"QA"},
  {qty:"2147483648",reason:"QA"},
  {qty:"1",reason:"  "},
  {qty:"1",reason:"x".repeat(501)}
 ]){
  await loadOrderMutation(h,returnedBefore,"return");await bindOrderOperation(h,val).send();
  assert.equal(orderPosts(h).length,0,JSON.stringify(val).slice(0,80));
 }
 for(const reason of ["","   ","x".repeat(501)]){
  await loadOrderMutation(h,order,"cancel");await bindOrderOperation(h,{reason}).send();
  assert.equal(orderPosts(h).length,0);
 }
 await loadOrderMutation(h,order,"handover");await bindOrderOperation(h,{notes:"x".repeat(501)}).send();
 assert.equal(orderPosts(h).length,0);
 await loadOrderMutation(h,submittedOrder,"confirm");
 const detached=bindOrderOperation(h);detached.submitted.isConnected=false;await detached.send();
 await loadOrderMutation(h,submittedOrder,"confirm");
 const stale=bindOrderOperation(h);await h.action("order:"+submittedOrder.id);await stale.send();
 assert.equal(orderPosts(h).length,0);
 const unauthorized=await harness("staff");
 unauthorized.fixture.dashboardOrders=[returnedBefore];
 assert.doesNotMatch(await openMutation(unauthorized,returnedBefore,"return"),/id="ou-operation-form"/);
 await bindOrderOperation(unauthorized,returnValues).send();
 assert.equal(orderPosts(unauthorized).length,0);
});

test("first definitive order rejection allows correction, but a failed fresh read does not clear POST uncertainty",async()=>{
 const h=await harness("manager");await loadOrderMutation(h,order,"cancel");
 h.fixture.orderMutation=()=>({detail:"Synthetic invalid reason"});h.fixture.orderMutationStatus=422;
 const invalid=bindOrderOperation(h,{reason:"QA original"});await invalid.send();
 assert.equal(orderPending(h).length,0);assert.equal(invalid.submit.disabled,false);
 const first=orderPosts(h)[0];delete h.fixture.orderMutationStatus;
 h.fixture.orderMutation=()=>{h.fixture.selectedOrderFailure=true;h.fixture.selectedOrderFailureStatus=404;return orderCases[4][5];};
 try{await bindOrderOperation(h,{reason:"QA corrected"}).send();}catch(err){assert.match(err.message,/order|queue|unavailable/i);}
 assert.equal(orderPending(h).length,1);
 assert.doesNotMatch(orderAckToast(h),/acknowledged/i);
 assert.notEqual(orderPosts(h)[1].headers["Idempotency-Key"],first.headers["Idempotency-Key"]);
 delete h.fixture.selectedOrderFailure;
 h.fixture.dashboardOrders=[orderCases[4][5]];await openMutation(h,order,"cancel");
 completeAck(h,orderCases[4][5]);await bindOrderOperation(h).send();
 assert.equal(orderPending(h).length,0);assert.match(orderAckToast(h),/acknowledged/i);
 assert.equal(orderPosts(h)[1].headers["Idempotency-Key"],orderPosts(h)[2].headers["Idempotency-Key"]);
 assert.equal(orderPosts(h)[1].body,orderPosts(h)[2].body);
 assert.equal(fullOrderReads(h).length,0);
});

test("old-session order responses cannot populate current state or show a success acknowledgement",async()=>{
 const h=await harness("manager");await loadOrderMutation(h,submittedOrder,"confirm");
 h.fixture.orderMutation=()=>new Promise(resolve=>{h.fixture.releaseOrder=()=>resolve(orderCases[0][5])});
 const sending=bindOrderOperation(h).send();await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseOrder,"function");
 h.run('user={...user,id:999};token="replacement-session";state={};++renderId;');
 h.fixture.releaseOrder();await sending;
 assert.deepEqual(Object.keys(h.run("state")),[]);
 assert.doesNotMatch(orderAckToast(h),/acknowledged/i);
});

test("order actions await independent selected proof, reject duplicate submission and ignore proof after session replacement",async()=>{
 for(const replaceSession of [false,true]){
  const h=await harness("manager");await loadOrderMutation(h,submittedOrder,"confirm");
  const ack=orderCases[0][5];
  h.fixture.orderMutation=()=>{
   h.fixture.dashboardOrders=[ack];h.fixture.holdSelectedOrder=true;h.fixture.orderQueueFailure=true;return ack;
  };
  const start=h.requests.length,ui=bindOrderOperation(h),sending=ui.send();await new Promise(setImmediate);
  assert.equal(typeof h.fixture.releaseSelectedOrder,"function");
  assert.equal(orderPosts(h).length,1);
  assert.equal(orderPending(h)[0].inFlight,true);
  assert.doesNotMatch(orderAckToast(h),/acknowledged/i);
  assert.deepEqual(h.requests.slice(start).filter(r=>r.endpoint.startsWith("/orders")).map(r=>[r.method,r.endpoint]),
   [["POST","/orders/201/confirm"],["GET","/orders/201"]]);
  await ui.send();assert.equal(orderPosts(h).length,1);
  if(replaceSession)h.run('user={...user,id:999};token="replacement-session";state={};++renderId;');
  h.fixture.releaseSelectedOrder();await sending;
  assert.equal(fullOrderReads(h).length,0);
  if(replaceSession){
   assert.deepEqual(Object.keys(h.run("state")),[]);
   assert.doesNotMatch(orderAckToast(h),/acknowledged/i);
  }else{
   assert.equal(orderPending(h).length,0);
   assert.match(orderAckToast(h),/acknowledged/i);
  }
 }
});

test("order action suppresses concurrent duplicate submits and leaves an unrelated selected order in place",async()=>{
 const h=await harness("manager");await loadOrderMutation(h,submittedOrder,"confirm");
 h.fixture.orderMutation=()=>new Promise(resolve=>{h.fixture.releaseConfirm=()=>resolve(orderCases[0][5])});
 const ui=bindOrderOperation(h);const first=ui.send();await new Promise(setImmediate);
 assert.equal(orderPosts(h).length,1);assert.equal(orderPending(h)[0].inFlight,true);
 await ui.send();assert.equal(orderPosts(h).length,1);
 h.fixture.dashboardOrders=[orderCases[0][5],completed];
 await h.action("order:202");
 h.fixture.releaseConfirm();await first;
 assert.equal(orderPending(h).length,0);assert.match(orderAckToast(h),/acknowledged/i);
 assert.equal(h.run("page"),"Order detail");assert.equal(h.run("orderUIState().orderId"),202);
 assert.equal(orderPosts(h).length,1);
});

test("unresolved return blocks all new actions when the refreshed line identity changes",async()=>{
 const h=await harness("manager");await loadOrderMutation(h,returnedBefore,"return");
 completeAck(h,null,returnedAck);await bindOrderOperation(h,returnValues).send();
 h.fixture.dashboardOrders=[changeOrder(returnedAck,{}, {id:999})];
 const detail=await h.action("order:"+returnedBefore.id);
 assert.match(detail,/Recovery unavailable/);
 assert.doesNotMatch(detail,/data-act="return:/);
 assert.doesNotMatch(await h.action("return:"+returnedBefore.id+":999"),/id="ou-operation-form"/);
 assert.equal(orderPending(h).length,1);
 assert.equal(orderPosts(h).length,1);
});

// S02/S03: a listing write has no idempotency endpoint. A matching 2xx
// acknowledgement is necessary but insufficient: only a fresh scoped
// inventory read with the intended listing establishes a confirmed outcome.
const listingWrites=h=>h.requests.filter(r=>["POST","PATCH"].includes(r.method)&&/^\/listings(?:\/\d+)?$/.test(r.endpoint));
const listingPending=h=>h.run("mgListingPending()");
const listingToast=h=>h.run('document.querySelector("#toast").textContent');
const listingCreateValues={name:"  New QA product <unsafe> ",sku:"  NEW-QA-1  ",category:"Seeds",unit:" bag ",price:"12.34",threshold:"5"};
const listingCreatePayload={name:"New QA product <unsafe>",sku:"NEW-QA-1",category:"Seeds",unit:"bag",price:1234,threshold:5};
const listingCreated={...listingCreatePayload,id:106,store_id:1,active:1,on_hand:0,reserved:0,available:0};
const listingEditValues={name:product.name,sku:product.sku,category:product.category,unit:product.unit,price:"126.01",threshold:"7",active:"0",confirm_inactive:"yes"};
const listingEdited={...product,price:12601,threshold:7,active:0};
const listingEditPayload={price:12601,threshold:7,active:0,expected:{price:product.price,threshold:product.threshold,active:product.active}};
const listingSuccess=/Listing (?:created|updated|.*acknowledged)|Acknowledg(?:ed|ement)/i;
async function openListingWrite(h,edit){
 h.fixture.dashboardInventory=[{...product}];
 assert.match(await h.action(edit?"edit:101":"newlisting"),/id="mg-listing-form"/);
}
function bindListingOperation(h,values){
 const events={},selectionEvents={},submitted=form({...values}),submit=node(),error=node(),selection=node(),confirmation=node(),checkbox=node();
 submitted.isConnected=true;submit.disabled=false;submit.textContent="Save listing";
 selection.value=String(values.active??"");selection.name="active";selection.addEventListener=(type,fn)=>{selectionEvents[type]=fn;};
 checkbox.checked=values.confirm_inactive==="yes";checkbox.value="yes";checkbox.name="confirm_inactive";checkbox.disabled=true;
 confirmation.hidden=true;confirmation.querySelector=s=>s==='[name="confirm_inactive"]'?checkbox:null;
 const controls=[submit],fieldNodes={active:selection,confirm_inactive:checkbox};
 for(const [name,value] of Object.entries(values)){
  const control=fieldNodes[name]||node();control.name=name;control.value=String(value);
  control.valueAsNumber=Number(value);fieldNodes[name]=control;controls.push(control);controls[name]=control;
 }
 controls.namedItem=k=>fieldNodes[k]||null;submitted.elements=controls;
 submitted.addEventListener=(type,fn)=>{events[type]=fn;};
 submitted.querySelector=s=>({
  "#mg-inactive-confirmation":Object.hasOwn(values,"active")?confirmation:null,
  'button[type="submit"]':submit,'[type="submit"]':submit,'button[type=submit]':submit,
  "[data-mg-error]":error
 })[s]||(s.match(/^\[name="([^"]+)"\]$/)?fieldNodes[s.match(/^\[name="([^"]+)"\]$/)[1]]:null);
 const main={querySelector:s=>s==="#mg-listing-form"?submitted:null,querySelectorAll:()=>[]};
 const original=h.context.document.querySelector.bind(h.context.document);
 h.context.document.querySelector=s=>s==="#main"?main:original(s);
 h.run("managementBind()");
 assert.equal(typeof events.submit,"function");
 return {send:()=>events.submit({preventDefault(){}}),submitted,submit,error,checkbox};
}
function listingAck(h,ack,fresh){
 h.fixture.listingWrite=()=>{h.fixture.dashboardInventory=fresh;return ack;};
}
async function sendListing(h,values){
 const ui=bindListingOperation(h,values);
 try{await ui.send();}catch(err){assert.match(err.message,/inventory|unavailable|listing/i);}
 return ui;
}
test("listing create, edit and deactivation confirm only exact acknowledgement and independent scoped inventory",async()=>{
 for(const [edit,values,expected,ack,fresh] of [
  [false,listingCreateValues,listingCreatePayload,listingCreated,[product,{...listingCreated,on_hand:10,reserved:1,available:9}]],
  [true,listingEditValues,listingEditPayload,listingEdited,[{...listingEdited,on_hand:6,reserved:3,available:3}]],
  [true,{...listingEditValues,active:"1",confirm_inactive:undefined},{...listingEditPayload,active:1},{...listingEdited,active:1},[{...listingEdited,active:1}]]
 ]){
  const h=await harness("manager");await openListingWrite(h,edit);
  listingAck(h,ack,fresh);
  const start=h.requests.length;
  await sendListing(h,values);
  const calls=h.requests.slice(start),write=calls.find(r=>r.method!=="GET");
  assert.equal(write.endpoint,edit?"/listings/101":"/listings");
  assert.equal(write.method,edit?"PATCH":"POST");
  assert.deepEqual(JSON.parse(write.body),expected);
  if(edit)assert.equal(write.headers["Idempotency-Key"],undefined);else assert.ok(write.headers["Idempotency-Key"]);
  assert.ok(calls.slice(calls.indexOf(write)+1).some(r=>r.method==="GET"&&r.endpoint==="/inventory"),"an independent inventory GET is mandatory");
  assert.ok(!listingPending(h));assert.match(listingToast(h),listingSuccess);
  assert.equal(h.run("page"),"Listing detail");assert.equal(h.run("managementState().selected"),ack.id);
  assert.doesNotMatch(h.context.lastMarkup,/Listing change not confirmed/);
 }
});

test("listing acknowledgement rejects malformed, foreign, reused identity, immutable metadata and requested values",async()=>{
 const cases=[
  [false,null],[false,{id:106}],[false,{...listingCreated,id:101}],[false,{...listingCreated,id:"106"}],
  [false,{...listingCreated,store_id:2}],[false,{...listingCreated,sku:"WRONG"}],[false,{...listingCreated,name:"Other product"}],
  [false,{...listingCreated,category:"Tools"}],[false,{...listingCreated,unit:"kg"}],
  [false,{...listingCreated,price:1235}],[false,{...listingCreated,threshold:6}],[false,{...listingCreated,active:0}],
  [false,{...listingCreated,on_hand:1,available:1}],[false,{...listingCreated,available:1}],
  [true,null],[true,{...listingEdited,id:106}],[true,{...listingEdited,store_id:2}],[true,{...listingEdited,sku:"DIFFERENT"}],
  [true,{...listingEdited,name:"Different name"}],[true,{...listingEdited,category:"Other"}],[true,{...listingEdited,unit:"piece"}],
  [true,{...listingEdited,price:12600}],[true,{...listingEdited,threshold:8}],[true,{...listingEdited,active:1}],
  [true,{...listingEdited,on_hand:1,reserved:2,available:-1}]
 ];
 for(const [edit,invalid] of cases){
  const h=await harness("manager");await openListingWrite(h,edit);
  listingAck(h,invalid,edit?[listingEdited]:[product,listingCreated]);
  await sendListing(h,edit?listingEditValues:listingCreateValues);
  assert.equal(listingWrites(h).length,1);
  assert.ok(listingPending(h),JSON.stringify(invalid));
  assert.equal(listingPending(h).inFlight,false);
  assert.doesNotMatch(listingToast(h),listingSuccess);
 }
});

test("listing success acknowledgement stays uncertain when fresh inventory omits or contradicts the acknowledged record",async()=>{
 for(const [edit,rows] of [
  [false,[product]],[false,[product,{...listingCreated,store_id:2}]],
  [false,[product,{...listingCreated,id:107}]],[false,[product,{...listingCreated,active:0}]],
  [false,[product,{...listingCreated,price:1000}]],[false,[product,listingCreated,listingCreated]],
  [false,[product,listingCreated,{...listingCreated,id:107}]],[false,null],
  [true,[]],[true,[product]],[true,[{...listingEdited,sku:"REPLACED"}]],
  [true,[{...listingEdited,price:13000}]],[true,[{...listingEdited,active:1}]],
  [true,[listingEdited,{...listingCreated,store_id:2}]]
 ]){
  const h=await harness("manager");await openListingWrite(h,edit);
  listingAck(h,edit?listingEdited:listingCreated,rows);
  await sendListing(h,edit?listingEditValues:listingCreateValues);
  assert.equal(listingWrites(h).length,1);
  assert.ok(listingPending(h),JSON.stringify(rows));assert.equal(listingPending(h).inFlight,false);
  assert.doesNotMatch(listingToast(h),listingSuccess);
 }
});

test("listing initial definitive rejection releases the form, but 408/429/5xx and independent GET failures require review",async()=>{
 for(const status of [400,403,409,422,408,429,503]){
  const h=await harness("manager");await openListingWrite(h,false);
  h.fixture.listingWrite=()=>({detail:"Synthetic listing rejection"});h.fixture.listingWriteStatus=status;
  const ui=await sendListing(h,listingCreateValues);
  assert.equal(listingWrites(h).length,1);
  if([400,403,422].includes(status)){
   assert.ok(!listingPending(h),String(status));
   assert.equal(ui.submit.disabled,false);
  }else{
   assert.ok(listingPending(h),String(status));assert.equal(listingPending(h).inFlight,false);
  }
  assert.doesNotMatch(listingToast(h),listingSuccess);
 }
 for(const status of [404,503]){
  const h=await harness("manager");await openListingWrite(h,false);
  h.fixture.listingWrite=()=>{h.fixture.inventoryFailure=true;h.fixture.inventoryFailureStatus=status;return listingCreated;};
  await sendListing(h,listingCreateValues);
  assert.equal(listingWrites(h).length,1);assert.ok(listingPending(h));
  assert.equal(listingPending(h).inFlight,false);
  assert.doesNotMatch(listingToast(h),listingSuccess);
 }
});

test("unconfirmed listing creation never retries automatically on matching current SKU",async()=>{
 const h=await harness("manager");await openListingWrite(h,false);
 listingAck(h,null,[product,listingCreated]);
 const ui=await sendListing(h,listingCreateValues);
 assert.ok(listingPending(h));assert.match(h.context.lastMarkup,/Listing change not confirmed/);
 assert.match(h.context.lastMarkup,/matching SKU or values does not prove|does not prove/i);
 assert.match(h.context.lastMarkup,/Do not resubmit automatically/i);
 assert.doesNotMatch(h.context.lastMarkup,/data-act="newlisting"/);
 assert.match(h.context.lastMarkup,/Retry original listing creation/);
 await ui.send();assert.equal(listingWrites(h).length,1);
 assert.match(await h.action("newlisting"),/Review listing changes/);
 assert.equal(listingWrites(h).length,1);
 const review=await h.render("Catalog");assert.match(review,/mg-listing-reviewed/);
 await h.action("mg-listing-reviewed");
 assert.ok(!listingPending(h));assert.equal(listingWrites(h).length,1);
 assert.match(h.context.lastMarkup,/data-act="newlisting"/);
 assert.doesNotMatch(listingToast(h),listingSuccess);
});

test("listing form rejects invalid native-bypassed values, forged readonly identity and detached or stale form",async()=>{
 const h=await harness("manager");
 for(const values of [
  {...listingCreateValues,name:"   "},{...listingCreateValues,sku:""},{...listingCreateValues,name:"x".repeat(501)},
  {...listingCreateValues,unit:" "},{...listingCreateValues,category:""},
  {...listingCreateValues,price:""},{...listingCreateValues,price:"12.345"},{...listingCreateValues,price:"-1"},
  {...listingCreateValues,price:"21474836.48"},{...listingCreateValues,threshold:""},
  {...listingCreateValues,threshold:"1.5"},{...listingCreateValues,threshold:"-1"},{...listingCreateValues,threshold:"2147483648"}
 ]){
  await openListingWrite(h,false);await sendListing(h,values);
  assert.equal(listingWrites(h).length,0,JSON.stringify(values).slice(0,160));
 }
 await openListingWrite(h,true);await sendListing(h,{...listingEditValues,sku:"ATTEMPTED-REPLACEMENT"});
 assert.equal(listingWrites(h).length,0);
 await openListingWrite(h,false);const detached=bindListingOperation(h,listingCreateValues);detached.submitted.isConnected=false;await detached.send();
 assert.equal(listingWrites(h).length,0);
 await openListingWrite(h,false);const stale=bindListingOperation(h,listingCreateValues);await h.action("newlisting");await stale.send();
 assert.equal(listingWrites(h).length,0);
 await openListingWrite(h,true);const revoked=bindListingOperation(h,listingEditValues);h.run('user={...user,role:"staff"};');await revoked.send();
 assert.equal(listingWrites(h).length,0);
});

test("listing duplicate submits are blocked and late acknowledgement does not hijack a different workspace",async()=>{
 const h=await harness("manager");await openListingWrite(h,false);
 h.fixture.listingWrite=()=>new Promise(resolve=>{h.fixture.releaseListing=()=>resolve(listingCreated);});
 const ui=bindListingOperation(h,listingCreateValues),first=ui.send();
 await new Promise(setImmediate);assert.equal(listingWrites(h).length,1);
 assert.equal(listingPending(h).inFlight,true);
 await ui.send();assert.equal(listingWrites(h).length,1);
 h.fixture.dashboardInventory=[product,listingCreated];
 await h.action("mg-listing:101");
 h.fixture.releaseListing();await first;
 assert.ok(!listingPending(h));assert.match(listingToast(h),listingSuccess);
 assert.equal(h.run("page"),"Listing detail");assert.equal(h.run("managementState().selected"),101);
});

test("old-session listing acknowledgement cannot populate the replacement session or show success",async()=>{
 const h=await harness("manager");await openListingWrite(h,true);
 h.fixture.listingWrite=()=>new Promise(resolve=>{h.fixture.releaseListing=()=>resolve(listingEdited);});
 const sending=bindListingOperation(h,listingEditValues).send();
 await new Promise(setImmediate);assert.equal(listingWrites(h).length,1);
 h.run('user={...user,id:999};token="replacement-session";state={};++renderId;');
 h.fixture.releaseListing();await sending;
 assert.deepEqual(Object.keys(h.run("state")),[]);
 assert.doesNotMatch(listingToast(h),listingSuccess);
});

test("listing acknowledgement cannot clear pending or report success while the independent read is in flight",async()=>{
 const h=await harness("manager");await openListingWrite(h,false);
 h.fixture.listingWrite=()=>{h.fixture.dashboardInventory=[product,listingCreated];h.fixture.holdInventory=true;return listingCreated;};
 const ui=bindListingOperation(h,listingCreateValues),pending=ui.send();
 await new Promise(setImmediate);
 assert.equal(listingWrites(h).length,1);
 assert.equal(typeof h.fixture.releaseInventory,"function");
 assert.ok(listingPending(h));assert.equal(listingPending(h).inFlight,true);
 assert.doesNotMatch(listingToast(h),listingSuccess);
 await ui.send();assert.equal(listingWrites(h).length,1);
 h.fixture.releaseInventory();await pending;
 assert.ok(!listingPending(h));assert.match(listingToast(h),listingSuccess);
});

test("listing recovery cannot be cleared against an unavailable or unverified catalog",async()=>{
 const h=await harness("manager");await openListingWrite(h,false);
 listingAck(h,null,[product,listingCreated]);
 await sendListing(h,listingCreateValues);
 assert.ok(listingPending(h));
 h.fixture.dashboardInventory=[{...product,store_id:2}];
 await assert.rejects(h.render("Catalog"),/inventory.*unavailable/i);
 await assert.rejects(h.action("mg-listing-reviewed"),/review|verif|catalog/i);
 assert.ok(listingPending(h));assert.equal(listingWrites(h).length,1);
 h.fixture.dashboardInventory=[product,listingCreated];
 await h.render("Catalog");await h.action("mg-listing-reviewed");
 assert.ok(!listingPending(h));assert.equal(listingWrites(h).length,1);
});

test("create listing cannot submit a SKU already present in the verified snapshot",async()=>{
 const h=await harness("manager");await openListingWrite(h,false);
 const ui=await sendListing(h,{...listingCreateValues,sku:" "+product.sku+" "});
 assert.equal(listingWrites(h).length,0);assert.ok(!listingPending(h));
 assert.match(ui.error.textContent,/SKU|already/i);
});

// S11: keyed create acknowledges a newly allocated ID and original request
// key; PATCH returns the complete record. Both need independent scoped GET;
// a creation retry is explicit and preserves the original request.
const supplierWrites=h=>h.requests.filter(r=>["POST","PATCH"].includes(r.method)&&/^\/suppliers(?:\/\d+)?$/.test(r.endpoint));
const supplierReads=h=>h.requests.filter(r=>r.endpoint==="/suppliers"&&r.method==="GET");
const supplierPending=h=>h.run("mgSupplierPending()");
const supplierToast=h=>h.run('document.querySelector("#toast").textContent');
const supplierSuccess=/Supplier (?:created|updated|.*acknowledged)|Acknowledg(?:ed|ement)/i;
const supplierCreateValues={name:"  New QA supplier <unsafe> ",contact:"  New synthetic contact  ",lead_days:"5"};
const supplierCreatePayload={name:"New QA supplier <unsafe>",contact:"New synthetic contact",lead_days:5};
const supplierCreated={...supplierCreatePayload,id:304,store_id:1,active:1};
const supplierEditValues={name:"  Revised supplier  ",contact:"  Revised synthetic contact ",lead_days:"7",active:"0"};
const supplierEditFields={name:"Revised supplier",contact:"Revised synthetic contact",lead_days:7,active:0};
const supplierSnapshot={name:supplier.name,contact:supplier.contact,lead_days:supplier.lead_days,active:supplier.active};
const supplierEditPayload={...supplierEditFields,expected:supplierSnapshot};
const supplierEdited={...supplier,...supplierEditFields};
async function openSupplierWrite(h,edit){
 h.fixture.suppliers=[{...supplier}];
 assert.match(await h.action(edit?"editsupplier:301":"newsupplier"),/id="mg-supplier-form"/);
}
function bindSupplierOperation(h,values){
 const events={},submitted=form({...values}),submit=node(),error=node(),controls=[submit],fieldNodes={};
 submitted.isConnected=true;submit.disabled=false;submit.textContent="Save supplier";
 for(const [name,value] of Object.entries(values)){
  const control=node();control.name=name;control.value=value;
  control.disabled=false;control.valueAsNumber=Number(value);fieldNodes[name]=control;
  controls.push(control);controls[name]=control;
 }
 controls.namedItem=k=>fieldNodes[k]||null;submitted.elements=controls;
 submitted.addEventListener=(type,fn)=>{events[type]=fn;};
 submitted.querySelector=s=>({
  'button[type="submit"]':submit,'[type="submit"]':submit,'button[type=submit]':submit,
  "[data-mg-error]":error
 })[s]||(s.match(/^\[name="([^"]+)"\]$/)?fieldNodes[s.match(/^\[name="([^"]+)"\]$/)[1]]:null);
 submitted.querySelectorAll=()=>controls;const main={querySelector:s=>s==="#mg-supplier-form"?submitted:null,querySelectorAll:()=>[]};
 const original=h.context.document.querySelector.bind(h.context.document);
 h.context.document.querySelector=s=>s==="#main"?main:original(s);
 h.run("managementBind()");assert.equal(typeof events.submit,"function");
 return {send:()=>events.submit({preventDefault(){},currentTarget:submitted}),submitted,submit,error,fieldNodes};
}
function supplierAck(h,ack,fresh){
 h.fixture.supplierWrite=()=>{h.fixture.suppliers=fresh;return ack;};
}
async function sendSupplier(h,values){
 const ui=bindSupplierOperation(h,values);
 try{await ui.send();}catch(err){assert.match(err.message,/supplier|unavailable/i);}
 return ui;
}

test("supplier create, edit and deactivation require matching acknowledgement and independent complete directory",async()=>{
 for(const [edit,values,expected,ack,fresh] of [
  [false,supplierCreateValues,supplierCreatePayload,{id:supplierCreated.id},[supplier,supplierCreated]],
  [false,{name:"No contact supplier",contact:"",lead_days:"0"},{name:"No contact supplier",contact:"",lead_days:0},{id:304},
   [supplier,{...supplierCreated,name:"No contact supplier",contact:"",lead_days:0}]],
  [true,supplierEditValues,supplierEditPayload,supplierEdited,[supplierEdited]],
  [true,{...supplierEditValues,active:"1"},{...supplierEditPayload,active:1},{...supplierEdited,active:1},[{...supplierEdited,active:1}]]
 ]){
  const h=await harness("manager");await openSupplierWrite(h,edit);
  assert.ok(supplierReads(h).length>0,"both editors require initial directory snapshot");
  supplierAck(h,ack,fresh);
  const start=h.requests.length;
  await sendSupplier(h,values);
  const calls=h.requests.slice(start),write=calls.find(r=>r.method!=="GET");
  assert.equal(write.endpoint,edit?"/suppliers/301":"/suppliers");
  assert.equal(write.method,edit?"PATCH":"POST");
  assert.deepEqual(JSON.parse(write.body),expected);
  if(edit)assert.equal(write.headers["Idempotency-Key"],undefined);else assert.ok(write.headers["Idempotency-Key"]);
  assert.ok(calls.slice(calls.indexOf(write)+1).some(r=>r.method==="GET"&&r.endpoint==="/suppliers"),"independent supplier GET mandatory");
  assert.ok(!supplierPending(h));assert.match(supplierToast(h),supplierSuccess);
  assert.equal(h.run("page"),"Supplier detail");assert.equal(h.run("managementState().selected"),ack.id);
  assert.doesNotMatch(h.context.lastMarkup,/Supplier change not confirmed/);
 }
});

test("supplier creation recovery replays the exact keyed request after ambiguous or rejected responses",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,false);
 h.fixture.rawSupplierAck=true;
 h.fixture.supplierWrite=()=>{h.fixture.suppliers=[supplier,supplierCreated];return {id:304};}; // committed but missing correlation
 const ui=await sendSupplier(h,supplierCreateValues),initial=supplierWrites(h)[0],idem=initial.headers["Idempotency-Key"];
 assert.ok(idem);assert.equal(supplierPending(h).idem,idem);assert.equal(h.run("Object.isFrozen(mgSupplierPending().payload)"),true);
 assert.match(h.context.lastMarkup,/Retry original supplier creation/);
 assert.doesNotMatch(h.context.lastMarkup,/data-act="mg-supplier-reviewed"|data-act="newsupplier"/);
 await assert.rejects(h.action("mg-supplier-reviewed"),/Review supplier records first/);
 await ui.send();assert.equal(supplierWrites(h).length,1);
 h.fixture.supplierWrite=()=>({detail:"Synthetic unavailable"});h.fixture.supplierWriteStatus=403;
 await h.action("mg-supplier-retry");assert.ok(supplierPending(h));assert.equal(supplierPending(h).inFlight,false);
 assert.doesNotMatch(supplierToast(h),supplierSuccess);
 h.fixture.supplierWriteStatus=200;
 h.fixture.supplierWrite=()=>({id:304,request_key:"wrong-key"});
 await h.action("mg-supplier-retry");assert.ok(supplierPending(h));assert.doesNotMatch(h.context.lastMarkup,/mg-supplier-reviewed/);
 h.fixture.supplierWrite=()=>({id:304,request_key:idem});
 await h.action("mg-supplier-retry");
 assert.equal(supplierWrites(h).length,4);
 for(const r of supplierWrites(h)){assert.equal(r.headers["Idempotency-Key"],idem);assert.equal(r.body,initial.body);}
 assert.ok(!supplierPending(h));assert.equal(h.run("page"),"Supplier detail");assert.equal(h.run("managementState().selected"),304);
 assert.match(supplierToast(h),supplierSuccess);
});
test("supplier keyed retry requires current scope and verified directory and never confirms a changed record",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,false);
 h.fixture.rawSupplierAck=true;
 h.fixture.supplierWrite=()=>({id:304,request_key:"incorrect"});
 await sendSupplier(h,supplierCreateValues);
 const idem=supplierPending(h).idem;
 h.fixture.suppliers=[{...supplier,store_id:2}];
 await assert.rejects(h.render("Suppliers"),/supplier.*unavailable/i);
 await assert.rejects(h.action("mg-supplier-retry"),/Review supplier records first/);
 assert.equal(supplierWrites(h).length,1);
 h.fixture.suppliers=[supplier,{...supplierCreated,contact:"Concurrent edit"}];
 await h.render("Suppliers");
 h.fixture.supplierWrite=()=>({id:304,request_key:idem});
 await h.action("mg-supplier-retry");
 assert.ok(supplierPending(h));assert.equal(supplierPending(h).ackId,304);
 assert.match(h.context.lastMarkup,/current details may differ/);
 assert.doesNotMatch(supplierToast(h),supplierSuccess);
 h.run('user={...user,id:999};token="replacement-session";++renderId;');
 await h.render("Suppliers");
 assert.doesNotMatch(h.context.lastMarkup,/mg-supplier-retry|Submitted contact/);
 await assert.rejects(h.action("mg-supplier-retry"),/Review supplier records first/);
 assert.equal(supplierWrites(h).length,2);
});

test("supplier recovery locks concurrent retries and suppresses obsolete-session acknowledgement",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,false);
 h.fixture.supplierWrite=()=>{throw Error("Synthetic lost response");};
 await sendSupplier(h,supplierCreateValues);
 const idem=supplierPending(h).idem;
 h.fixture.rawSupplierAck=true;
 h.fixture.supplierWrite=()=>new Promise(resolve=>{h.fixture.releaseSupplierWrite=()=>resolve({id:304,request_key:idem});});
 const retry=h.action("mg-supplier-retry");await new Promise(setImmediate);
 assert.equal(supplierWrites(h).length,2);assert.equal(supplierPending(h).inFlight,true);
 await assert.rejects(h.action("mg-supplier-retry"),/Review supplier records first/);
 assert.equal(supplierWrites(h).length,2);
 h.run('user={...user,id:999};token="replacement-session";state={};++renderId;');
 h.fixture.releaseSupplierWrite();await retry;
 assert.deepEqual(Object.keys(h.run("state")),[]);
 assert.doesNotMatch(supplierToast(h),supplierSuccess);
});

test("supplier PATCH carries the exact prior raw snapshot, not normalized prior values",async()=>{
 const h=await harness("manager"),previous={...supplier,name:"  Legacy supplier ",contact:"  Raw old contact  "};
 h.fixture.suppliers=[previous];
 assert.match(await h.action("editsupplier:301"),/id="mg-supplier-form"/);
 supplierAck(h,supplierEdited,[supplierEdited]);
 await sendSupplier(h,supplierEditValues);
 assert.equal(supplierWrites(h).length,1);
 const expected=JSON.parse(supplierWrites(h)[0].body).expected;
 assert.deepEqual(expected,{...supplierSnapshot,name:previous.name,contact:previous.contact});
 assert.ok(!supplierPending(h));assert.match(supplierToast(h),supplierSuccess);
});

test("supplier acknowledgement rejects malformed IDs, reused create ID, wrong edit identity and mismatched requested fields",async()=>{
 const cases=[
  [false,null],[false,{}],[false,{id:301}],[false,{id:"304"}],[false,{id:0}],
  [false,{id:304.5}],[false,{id:2147483648}],[false,{id:Number.MAX_SAFE_INTEGER+1}],[false,{id:999}],[false,{id:304,store_id:2}],
  [true,null],[true,{id:301}],[true,{...supplierEdited,id:304}],[true,{...supplierEdited,store_id:2}],
  [true,{...supplierEdited,name:"Different supplier"}],[true,{...supplierEdited,contact:"Different contact"}],
  [true,{...supplierEdited,lead_days:8}],[true,{...supplierEdited,active:1}],
  [true,{...supplierEdited,lead_days:"7"}],[true,{...supplierEdited,active:"0"}]
 ];
 for(const [edit,invalid] of cases){
  const h=await harness("manager");await openSupplierWrite(h,edit);
  supplierAck(h,invalid,edit?[supplierEdited]:[supplier,supplierCreated]);
  await sendSupplier(h,edit?supplierEditValues:supplierCreateValues);
  assert.equal(supplierWrites(h).length,1);
  assert.ok(supplierPending(h),JSON.stringify(invalid));
  assert.equal(supplierPending(h).inFlight,false);
  assert.doesNotMatch(supplierToast(h),supplierSuccess);
 }
});

test("supplier acknowledgement remains uncertain when independent directory is missing, foreign, duplicate or contradictory",async()=>{
 for(const [edit,rows] of [
  [false,[supplier]],[false,[supplier,{...supplierCreated,store_id:2}]],
  [false,[supplier,{...supplierCreated,id:305}]],[false,[supplier,{...supplierCreated,name:"Changed name"}]],
  [false,[supplier,{...supplierCreated,contact:"Different contact"}]],[false,[supplier,{...supplierCreated,active:0}]],
  [false,[supplier,{...supplierCreated,lead_days:6}]],[false,[supplier,supplierCreated,supplierCreated]],[false,null],
  [true,[]],[true,[supplier]],[true,[{...supplierEdited,contact:"Different contact"}]],
  [true,[{...supplierEdited,active:1}]],[true,[{...supplierEdited,lead_days:8}]],
  [true,[supplierEdited,{...supplierCreated,store_id:2}]],[true,[supplierEdited,supplierEdited]]
 ]){
  const h=await harness("manager");await openSupplierWrite(h,edit);
  supplierAck(h,edit?supplierEdited:{id:304},rows);
  await sendSupplier(h,edit?supplierEditValues:supplierCreateValues);
  assert.equal(supplierWrites(h).length,1);
  assert.ok(supplierPending(h),JSON.stringify(rows));assert.equal(supplierPending(h).inFlight,false);
  assert.doesNotMatch(supplierToast(h),supplierSuccess);
 }
});

test("supplier request remains pending until independent directory verification completes; suppresses duplicate submits",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,false);
 h.fixture.supplierWrite=()=>{h.fixture.suppliers=[supplier,supplierCreated];h.fixture.holdSuppliers=true;return {id:304};};
 const ui=bindSupplierOperation(h,supplierCreateValues),pending=ui.send();
 await new Promise(setImmediate);
 assert.equal(supplierWrites(h).length,1);
 assert.equal(typeof h.fixture.releaseSuppliers,"function");
 assert.ok(supplierPending(h));assert.equal(supplierPending(h).inFlight,true);
 assert.doesNotMatch(supplierToast(h),supplierSuccess);
 await ui.send();assert.equal(supplierWrites(h).length,1);
 h.fixture.releaseSuppliers();await pending;
 assert.ok(!supplierPending(h));assert.match(supplierToast(h),supplierSuccess);
});

test("supplier definitive mutation rejection permits correction, but transport failures and GET errors require review",async()=>{
 for(const status of [400,403,404,422,408,429,503]){
  const h=await harness("manager");await openSupplierWrite(h,false);
  h.fixture.supplierWrite=()=>({detail:"Synthetic request rejected"});h.fixture.supplierWriteStatus=status;
  const ui=await sendSupplier(h,supplierCreateValues);
  assert.equal(supplierWrites(h).length,1);
  if([400,403,404,422].includes(status)){
   assert.ok(!supplierPending(h),String(status));assert.equal(ui.submit.disabled,false);
  }else{
   assert.ok(supplierPending(h),String(status));assert.equal(supplierPending(h).inFlight,false);
  }
  assert.doesNotMatch(supplierToast(h),supplierSuccess);
 }
 for(const status of [404,409,422,503]){
  const h=await harness("manager");await openSupplierWrite(h,true);
  h.fixture.supplierWrite=()=>{h.fixture.supplierFailure=true;h.fixture.supplierFailureStatus=status;return supplierEdited;};
  await sendSupplier(h,supplierEditValues);
  assert.equal(supplierWrites(h).length,1);assert.ok(supplierPending(h));assert.equal(supplierPending(h).inFlight,false);
  assert.doesNotMatch(supplierToast(h),supplierSuccess);
 }
 const h=await harness("manager");await openSupplierWrite(h,false);
 h.fixture.supplierWrite=()=>{throw Error("Synthetic disconnected transport");};
 await sendSupplier(h,supplierCreateValues);assert.ok(supplierPending(h));assert.equal(supplierWrites(h).length,1);
});

test("supplier conflict and ambiguous writes require explicit fresh directory review without automatic retry or inferred success",async()=>{
 for(const status of [409,200]){
  const h=await harness("manager");await openSupplierWrite(h,true);
  const changed={...supplier,name:"Another editor's value"};
  supplierAck(h,status===409?{detail:"Supplier changed since you opened the form. Review the current supplier before editing again."}:null,[status===409?changed:supplierEdited]);
  h.fixture.supplierWriteStatus=status;
  const ui=await sendSupplier(h,supplierEditValues);
  assert.ok(supplierPending(h));assert.equal(supplierPending(h).inFlight,false);
  assert.match(h.context.lastMarkup,status===409?/Supplier changed since editing/:/Supplier change not confirmed/);
  if(status!==409)assert.match(h.context.lastMarkup,/Matching values alone do not prove/i);
  assert.doesNotMatch(h.context.lastMarkup,/data-act="newsupplier"|data-act="editsupplier:/);
  await ui.send();assert.equal(supplierWrites(h).length,1);
  assert.match(await h.action("editsupplier:301"),/Review supplier changes/);
  assert.equal(supplierWrites(h).length,1);
  h.fixture.suppliers=[{...supplier,store_id:2}];
  await assert.rejects(h.render("Suppliers"),/supplier.*unavailable/i);
  await assert.rejects(h.action("mg-supplier-reviewed"),/review|verif|supplier/i);
  assert.ok(supplierPending(h));assert.equal(supplierWrites(h).length,1);
  h.fixture.suppliers=[status===409?changed:supplierEdited];
  const review=await h.render("Suppliers");assert.match(review,/mg-supplier-reviewed/);
  await h.action("mg-supplier-reviewed");
  assert.ok(!supplierPending(h));assert.equal(supplierWrites(h).length,1);
  assert.match(h.context.lastMarkup,/data-act="newsupplier"/);
  assert.doesNotMatch(supplierToast(h),supplierSuccess);
 }
});

test("supplier forms reject malformed native-bypassed inputs and detached, stale, or revoked form events",async()=>{
 const h=await harness("manager");
 for(const values of [
  {...supplierCreateValues,name:"   "},{...supplierCreateValues,name:"x".repeat(501)},
  {...supplierCreateValues,contact:"x".repeat(501)},{...supplierCreateValues,lead_days:""},
  {...supplierCreateValues,lead_days:"1.5"},{...supplierCreateValues,lead_days:"-1"},{...supplierCreateValues,lead_days:"2147483648"},
  {...supplierCreateValues,lead_days:"2e3"},{...supplierCreateValues,lead_days:"0x5"},{...supplierCreateValues,lead_days:" 5"}
 ]){
  await openSupplierWrite(h,false);await sendSupplier(h,values);
  assert.equal(supplierWrites(h).length,0,JSON.stringify(values).slice(0,160));
 }
 await openSupplierWrite(h,true);await sendSupplier(h,{...supplierEditValues,active:""});
 assert.equal(supplierWrites(h).length,0);
 await openSupplierWrite(h,false);const detached=bindSupplierOperation(h,supplierCreateValues);detached.submitted.isConnected=false;await detached.send();
 assert.equal(supplierWrites(h).length,0);
 await openSupplierWrite(h,false);const stale=bindSupplierOperation(h,supplierCreateValues);await h.action("newsupplier");await stale.send();
 assert.equal(supplierWrites(h).length,0);
 await openSupplierWrite(h,true);const revoked=bindSupplierOperation(h,supplierEditValues);h.run('user={...user,role:"staff"};');await revoked.send();
 assert.equal(supplierWrites(h).length,0);
});

test("supplier form cannot write after its verified store snapshot is replaced, and failed create snapshot does not expose a form",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,true);
 const ui=bindSupplierOperation(h,supplierEditValues);
 h.run('state.suppliers=[{...state.suppliers[0],name:"Newer snapshot"}]');
 await ui.send();assert.equal(supplierWrites(h).length,0);
 h.fixture.suppliers=[{...supplier,store_id:2}];
 await assert.rejects(h.action("newsupplier"),/supplier.*unavailable/i);
 assert.equal(supplierWrites(h).length,0);
});

test("supplier late acknowledgement cannot navigate away from another selected supplier",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,false);
 h.fixture.supplierWrite=()=>new Promise(resolve=>{h.fixture.releaseSupplierWrite=()=>resolve({id:304});});
 const ui=bindSupplierOperation(h,supplierCreateValues),first=ui.send();
 await new Promise(setImmediate);assert.equal(supplierWrites(h).length,1);
 assert.equal(supplierPending(h).inFlight,true);
 await ui.send();assert.equal(supplierWrites(h).length,1);
 h.fixture.suppliers=[supplier,supplierCreated];await h.action("mg-supplier:301");
 h.fixture.releaseSupplierWrite();await first;
 assert.ok(!supplierPending(h));assert.match(supplierToast(h),supplierSuccess);
 assert.equal(h.run("page"),"Supplier detail");assert.equal(h.run("managementState().selected"),301);
});

test("old-session supplier write or independent-read responses cannot populate replacement session or announce success",async()=>{
 for(const held of ["Write","Read"]){
  const h=await harness("manager");await openSupplierWrite(h,true);
  if(held==="Write")h.fixture.supplierWrite=()=>new Promise(resolve=>{h.fixture.releaseSupplierWrite=()=>resolve(supplierEdited);});
  else h.fixture.supplierWrite=()=>{h.fixture.suppliers=[supplierEdited];h.fixture.holdSuppliers=true;return supplierEdited;};
  const sending=bindSupplierOperation(h,supplierEditValues).send();await new Promise(setImmediate);
  const release=held==="Write"?h.fixture.releaseSupplierWrite:h.fixture.releaseSuppliers;
  assert.equal(typeof release,"function");assert.equal(supplierWrites(h).length,1);
  h.run('user={...user,id:999};token="replacement-session";state={};++renderId;');
  release();await sending;
  assert.deepEqual(Object.keys(h.run("state")),[]);
  assert.doesNotMatch(supplierToast(h),supplierSuccess);
 }
});

test("supplier same-name records may coexist; only the fresh newly acknowledged ID proves a matching create",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,false);
 const values={...supplierCreateValues,name:supplier.name},created={...supplierCreated,name:supplier.name};
 supplierAck(h,{id:304},[supplier,created]);
 await sendSupplier(h,values);
 assert.equal(supplierWrites(h).length,1);assert.ok(!supplierPending(h));assert.match(supplierToast(h),supplierSuccess);
 assert.equal(h.run("managementState().selected"),304);
});

test("supplier legacy null contact can be repaired to a normalized string or blank using the exact raw snapshot",async()=>{
 for(const [value,normalized] of [["  Revised synthetic contact  ","Revised synthetic contact"],["  ",""]]){
  const h=await harness("manager");h.fixture.suppliers=[{...supplier,contact:null}];
  const markup=await h.action("editsupplier:301");
  assert.match(markup,/id="mg-supplier-form"/);
  assert.match(markup,/name="contact" type="text" value=""/);
  assert.match(markup,/contact not recorded/i);
  assert.match(markup,/blank/i);
  assert.equal(supplierWrites(h).length,0,"opening the form must not repair records implicitly");
  const fields={...supplierEditFields,contact:normalized},ack={...supplier,...fields};
  supplierAck(h,ack,[ack]);
  const start=h.requests.length;
  await sendSupplier(h,{...supplierEditValues,contact:value});
  const calls=h.requests.slice(start),write=calls.find(r=>r.method==="PATCH");
  assert.equal(supplierWrites(h).length,1);
  assert.deepEqual(JSON.parse(write.body),{...fields,expected:{...supplierSnapshot,contact:null}});
  assert.ok(calls.slice(calls.indexOf(write)+1).some(r=>r.method==="GET"&&r.endpoint==="/suppliers"));
  assert.ok(!supplierPending(h));assert.match(supplierToast(h),supplierSuccess);
  assert.equal(h.run("page"),"Supplier detail");
 }
});

test("supplier stale null contact does not equal blank and acknowledgement retaining null never confirms repair",async()=>{
 for(const variant of ["conflict","ack","fresh"]){
  const h=await harness("manager"),legacy={...supplier,contact:null};
  h.fixture.suppliers=[legacy];
  assert.match(await h.action("editsupplier:301"),/id="mg-supplier-form"/);
  const fields={...supplierEditFields,contact:""},ack={...supplier,...fields};
  if(variant==="conflict"){
   supplierAck(h,{detail:"Supplier changed since you opened the form. Review the current supplier before editing again."},[{...legacy,contact:""}]);
   h.fixture.supplierWriteStatus=409;
  }else supplierAck(h,variant==="ack"?{...ack,contact:null}:ack,[variant==="fresh"?{...ack,contact:null}:ack]);
  const ui=await sendSupplier(h,{...supplierEditValues,contact:""});
  assert.equal(supplierWrites(h).length,1);
  assert.equal(JSON.parse(supplierWrites(h)[0].body).expected.contact,null);
  assert.equal(JSON.parse(supplierWrites(h)[0].body).contact,"");
  assert.ok(supplierPending(h));assert.equal(supplierPending(h).inFlight,false);
  assert.doesNotMatch(supplierToast(h),supplierSuccess);
  assert.match(h.context.lastMarkup,variant==="conflict"?/Supplier changed since editing/:/Supplier change not confirmed/);
  await ui.send();assert.equal(supplierWrites(h).length,1);
  if(variant==="conflict"){
   await h.action("mg-supplier-reviewed");
   const markup=await h.action("editsupplier:301");
   assert.match(markup,/name="contact" type="text" value=""/);
   assert.doesNotMatch(markup,/contact not recorded/i);
   assert.equal(h.run("managementState().supplierExpected.contact"),"");
  }
 }
});

test("supplier create cannot claim an existing ID even when the fresh record matches the attempted fields",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,false);
 supplierAck(h,{id:301},[{...supplierCreated,id:301}]);
 await sendSupplier(h,supplierCreateValues);
 assert.ok(supplierPending(h));assert.equal(supplierPending(h).inFlight,false);
 assert.equal(supplierWrites(h).length,1);assert.doesNotMatch(supplierToast(h),supplierSuccess);
});

test("unrecognized supplier PATCH conflict is uncertain, not proof that the attempted change did not write",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,true);
 supplierAck(h,{detail:"Synthetic unexpected conflict"},[supplierEdited]);h.fixture.supplierWriteStatus=409;
 await sendSupplier(h,supplierEditValues);
 assert.ok(supplierPending(h));assert.equal(supplierPending(h).inFlight,false);
 assert.match(h.context.lastMarkup,/Supplier change not confirmed/i);
 assert.doesNotMatch(h.context.lastMarkup,/Your attempted change was not applied/i);
 assert.doesNotMatch(supplierToast(h),supplierSuccess);
});

test("supplier form applies API-compatible whitespace normalization for editable fields",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,false);
 const values={name:"\u0085 New QA supplier <unsafe> \u0085",contact:"\u0085 New synthetic contact \u0085",lead_days:"5"};
 supplierAck(h,{id:304},[supplier,supplierCreated]);
 await sendSupplier(h,values);
 assert.equal(supplierWrites(h).length,1);
 assert.deepEqual(JSON.parse(supplierWrites(h)[0].body),supplierCreatePayload);
 assert.ok(!supplierPending(h));assert.match(supplierToast(h),supplierSuccess);
});

test("supplier review cannot resolve a missing original edit target or re-used session state",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,true);
 supplierAck(h,null,[]);
 await sendSupplier(h,supplierEditValues);
 assert.ok(supplierPending(h));assert.match(h.context.lastMarkup,/original supplier reference is missing/i);
 assert.doesNotMatch(h.context.lastMarkup,/data-act="mg-supplier-reviewed"/);
 await assert.rejects(h.action("mg-supplier-reviewed"),/Review supplier records first/);
 h.fixture.suppliers=[supplier];assert.match(await h.render("Suppliers"),/data-act="mg-supplier-reviewed"/);
 h.run('user={...user,id:987};token="replacement-fixture-session";++renderId;');
 const replaced=await h.render("Suppliers");
 assert.match(replaced,/different account or store session/);
 assert.doesNotMatch(replaced,/Submitted contact|data-act="mg-supplier-reviewed"/);
 await assert.rejects(h.action("mg-supplier-reviewed"),/Review supplier records first/);
 assert.equal(supplierWrites(h).length,1);
});

// S10/A03: account provisioning returns a full user record, status PATCH
// returns {id,active}; both must reconcile against an independent scoped read.
// These synthetic permissions and credentials never reach a real API.
const accountWrites=h=>h.requests.filter(r=>["POST","PATCH"].includes(r.method)&&/^\/(?:staff|admin\/users)(?:\/\d+)?$/.test(r.endpoint));
const accountPending=h=>h.run('mgAdminPending("account")');
const accountToast=h=>h.run('document.querySelector("#toast").textContent');
const accountSuccess=/Administration change saved|Account (?:created|updated|.*acknowledged|.*saved|.*verified)/i;
const accountCreateValues={name:"  New QA <unsafe> staff ",email:" New.QA@EXAMPLE.INVALID ",password:"Synthetic-QA-only!42"};
const accountCreatePayload={name:"New QA <unsafe> staff",email:"new.qa@example.invalid",password:accountCreateValues.password};
const accountCreated={id:37,name:accountCreatePayload.name,email:accountCreatePayload.email,role:"staff",store_id:1,active:1};
const accountProjection=(h,row)=>h.run('user.role')==="manager"?Object.fromEntries(Object.entries(row).filter(([k])=>k!=="store_id")):row;
const accountDirectory=(h,rows)=>{h.fixture[h.run('user.role')==="manager"?"staffAccounts":"adminAccounts"]=rows===null?null:rows.map(x=>accountProjection(h,x));};
async function accountOpen(h,id=null,rows=[account]){
 accountDirectory(h,rows);
 assert.match(await h.action(id===null?"newuser":"userstatus:"+id),/id="mg-admin-form"/);
}
function bindAccountAdmin(h,values,id=null){
 const submitted=form(values),events={},error=node(),button=node(),fields={};
 submitted.isConnected=true;submitted.dataset={kind:"account",id:id===null?"":String(id)};
 button.disabled=false;submitted.elements=[button];
 for(const [k,value] of Object.entries(values)){
  const control=node(),label=node();control.value=value;control.name=k;control.disabled=false;control.closest=()=>label;
  fields[k]=control;submitted.elements.push(control);submitted.elements[k]=control;
 }
 submitted.elements.namedItem=k=>fields[k]||null;
 // Stubs preserve native FormData's enabled-control behavior and current value.
 Object.defineProperty(submitted,"_values",{get:()=>Object.fromEntries(Object.entries(fields).filter(([,c])=>!c.disabled).map(([k,c])=>[k,c.value]))});
 submitted.addEventListener=(type,fn)=>{events[type]=fn;};
 submitted.querySelector=s=>({"[data-mg-error]":error,'button[type="submit"]':button})[s]||fields[s.match(/^\[name="([^"]+)"\]$/)?.[1]]||null;
 submitted.querySelectorAll=()=>submitted.elements;
 const main={querySelector:s=>s==="#mg-admin-form"?submitted:null,querySelectorAll:()=>[]};
 const original=h.context.document.querySelector.bind(h.context.document);
 h.context.document.querySelector=s=>s==="#main"?main:original(s);
 h.context.accountFormFixture=main;
 h.run("mgAdminBind(accountFormFixture)");assert.equal(typeof events.submit,"function");
 return {send:()=>events.submit({preventDefault(){},currentTarget:submitted}),submitted,error,button,fields};
}
function accountMutate(h,ack,rows){h.fixture.accountWrite=()=>{accountDirectory(h,rows);return ack;};}
async function sendAccount(h,values,id=null){
 const ui=bindAccountAdmin(h,values,id);
 try{await ui.send();}catch(err){assert.match(err.message,/account|records|store|unavailable|review|verif/i);}
 return ui;
}
function assertAccountAmbiguous(h){
 assert.ok(accountPending(h));assert.equal(accountPending(h).inFlight,false);
 assert.doesNotMatch(accountToast(h),accountSuccess);
 assert.doesNotMatch(h.run("JSON.stringify(state)"),/Synthetic-QA-only!/);
}
function assertAccountConfirmed(h,id){
 assert.ok(!accountPending(h));assert.match(accountToast(h),accountSuccess);
 assert.equal(h.run("page"),"Account detail");assert.equal(h.run("managementState().selected"),id);
 assert.doesNotMatch(h.run("JSON.stringify(state)"),/Synthetic-QA-only!/);
}

test("account create requires complete acknowledged membership and separately verified scoped directory before success",async()=>{
 for(const [role,targetRole,sid] of [["manager","staff",1],["admin","staff",1],["admin","manager",2],["admin","farmer",null],["admin","admin",null]]){
  const h=await harness(role);h.fixture.stores=[store,{id:2,name:"Other QA store",location:"QA",active:1}];
  await accountOpen(h);
  const values=role==="manager"?accountCreateValues:{...accountCreateValues,role:targetRole,store_id:sid===null?"":String(sid)};
  const expected=role==="manager"?accountCreatePayload:{...accountCreatePayload,role:targetRole,store_id:sid};
  const created={...accountCreated,role:targetRole,store_id:sid};
  h.fixture.accountWrite=({endpoint,method,payload})=>{
   assert.equal(endpoint,role==="manager"?"/staff":"/admin/users");assert.equal(method,"POST");
   assert.deepEqual(payload,expected);
   accountDirectory(h,[account,created]);return created;
  };
  const start=h.requests.length;
  const ui=await sendAccount(h,values);
  assert.equal(accountWrites(h).length,1);
  const calls=h.requests.slice(start);
  assert.equal(calls[0].method,"POST");
  assert.ok(calls.slice(1).some(r=>r.method==="GET"&&r.endpoint===(role==="manager"?"/staff":"/admin/users")),"independent GET required");
  if(role==="admin")assert.ok(calls.slice(1).some(r=>r.method==="GET"&&r.endpoint==="/admin/stores"));
  else assert.ok(h.requests.every(r=>!r.endpoint.startsWith("/admin/")));
  assert.equal(ui.fields.password.value,"");
  assertAccountConfirmed(h,created.id);
  assert.match(h.context.lastMarkup,/new\.qa@example\.invalid/);
  assert.match(h.context.lastMarkup,/New QA &lt;unsafe&gt; staff/);
  assert.doesNotMatch(h.context.lastMarkup,/Synthetic-QA-only!/);
 }
});
test("account activation and deactivation require exactly the requested ID and active value plus preserved verified identity",async()=>{
 for(const [role,before] of [["manager",account],["manager",{...account,active:0}],["admin",account],["admin",{...account,id:22,store_id:null,role:"farmer",active:0}]]){
  const h=await harness(role);await accountOpen(h,before.id,[before]);
  const active=1-before.active;
  h.fixture.accountWrite=({endpoint,method,payload})=>{
   assert.equal(endpoint,(role==="manager"?"/staff/":"/admin/users/")+before.id);
   assert.equal(method,"PATCH");assert.deepEqual(payload,{active});
   accountDirectory(h,[{...before,active}]);return {id:before.id,active};
  };
  const start=h.requests.length;
  await sendAccount(h,{active:String(active)},before.id);
  assert.equal(accountWrites(h).length,1);assertAccountConfirmed(h,before.id);
  assert.match(h.context.lastMarkup,active?/Active/:/Inactive/);
  const calls=h.requests.slice(start);
  assert.equal(calls[0].method,"PATCH");
  assert.ok(calls.slice(1).some(r=>r.method==="GET"&&r.endpoint===(role==="manager"?"/staff":"/admin/users")));
 }
});

test("account creation rejects incomplete, reused, malformed and contradictory acknowledgement records",async()=>{
 for(const ack of [null,{}, {id:37},{...accountCreated,id:"37"},{...accountCreated,id:0},{...accountCreated,id:2147483648},{...accountCreated,id:3},
  {...accountCreated,name:"Wrong name"},{...accountCreated,email:"wrong@example.invalid"},{...accountCreated,role:"manager"},
  {...accountCreated,store_id:2},{...accountCreated,active:0},{...accountCreated,active:"1"}]){
  const h=await harness("manager");await accountOpen(h);
  accountMutate(h,ack,[account,accountCreated]);
  const ui=await sendAccount(h,accountCreateValues);
  assert.equal(accountWrites(h).length,1);assert.equal(ui.fields.password.value,"");
  assertAccountAmbiguous(h);
  assert.match(h.context.lastMarkup,/Administration change not confirmed/);
  assert.doesNotMatch(h.context.lastMarkup,/data-act="newuser"/);
 }
});
test("account status rejects malformed and wrong-target or wrong-status acknowledgements",async()=>{
 for(const ack of [null,{}, {id:3}, {id:"3",active:0},{id:4,active:0},{id:3,active:1},{id:3,active:"0"}]){
  const h=await harness("admin");await accountOpen(h,3);
  accountMutate(h,ack,[{...account,active:0}]);
  await sendAccount(h,{active:"0"},3);
  assert.equal(accountWrites(h).length,1);assertAccountAmbiguous(h);
 }
});
test("account acknowledgements remain uncertain when independent data is missing, duplicate, stale or contradictory",async()=>{
 const cases=[
  [null,[account]],[null,null],[null,[account,{...accountCreated,id:38}]],
  [null,[account,{...accountCreated,name:"Wrong name"}]],[null,[account,{...accountCreated,email:"wrong@example.invalid"}]],
  [null,[account,{...accountCreated,role:"manager"}]],[null,[account,{...accountCreated,store_id:2}]],
  [null,[account,{...accountCreated,active:0}]],[null,[account,accountCreated,accountCreated]],
  [null,[account,accountCreated,{...accountCreated,id:38,email:accountCreated.email.toUpperCase()}]],
  [3,[]],[3,[account]],[3,[{...account,active:0,name:"Different identity"}]],
  [3,[{...account,active:0,email:"different@example.invalid"}]],[3,[{...account,active:0,role:"manager"}]],
  [3,[{...account,active:0,store_id:2}]],[3,[{...account,active:0},{...account,active:0}]]
 ];
 for(const [id,rows] of cases){
  const h=await harness("admin");h.fixture.stores=[store,{id:2,name:"Other store",location:"QA",active:1}];await accountOpen(h,id);
  accountMutate(h,id===null?accountCreated:{id:3,active:0},rows);
  await sendAccount(h,id===null?{...accountCreateValues,role:"staff",store_id:"1"}:{active:"0"},id);
  assert.equal(accountWrites(h).length,1);assertAccountAmbiguous(h);
 }
 // A manager's live projection omits the store field. It still cannot
 // reconcile a create whose returned membership does not match the scope.
 const h=await harness("manager");await accountOpen(h);
 h.fixture.accountWrite=()=>{h.fixture.staffAccounts=[accountProjection(h,account),{...accountCreated,store_id:2}];return accountCreated;};
 await sendAccount(h,accountCreateValues);assertAccountAmbiguous(h);
});

test("account write stays pending while independent verification is held and prevents duplicate submissions",async()=>{
 const h=await harness("manager");await accountOpen(h);
 h.fixture.accountWrite=()=>{accountDirectory(h,[account,accountCreated]);h.fixture.holdAccounts=true;return accountCreated;};
 const ui=bindAccountAdmin(h,accountCreateValues);const pending=ui.send();await new Promise(setImmediate);
 assert.equal(accountWrites(h).length,1);assert.equal(typeof h.fixture.releaseAccounts,"function");
 assert.equal(accountPending(h).inFlight,true);assert.doesNotMatch(accountToast(h),accountSuccess);
 assert.equal(ui.fields.password.value,"");assert.doesNotMatch(h.run("JSON.stringify(state)"),/Synthetic-QA-only!/);
 await ui.send();assert.equal(accountWrites(h).length,1);
 h.fixture.releaseAccounts();await pending;
 assertAccountConfirmed(h,37);
});

test("account post-ack read rejection is uncertain even on 4xx and never echoes credentials",async()=>{
 for(const status of [403,404,422,503]){
  for(const kind of ["account","store"]){
   const h=await harness("admin");await accountOpen(h);
   h.fixture.accountWrite=()=>{
    accountDirectory(h,[account,accountCreated]);
    if(kind==="account"){h.fixture.accountListFailure=true;h.fixture.accountListFailureStatus=status;}
    else{h.fixture.storeListFailure=true;h.fixture.storeListFailureStatus=status;}
    return accountCreated;
   };
   const ui=await sendAccount(h,{...accountCreateValues,role:"staff",store_id:"1"});
   assert.equal(accountWrites(h).length,1);assert.equal(ui.fields.password.value,"");assertAccountAmbiguous(h);
  }
 }
 const h=await harness("manager");await accountOpen(h);
 h.fixture.accountWrite=()=>({detail:accountCreateValues.password});h.fixture.accountWriteStatus=422;
 const ui=await sendAccount(h,accountCreateValues);
 assert.equal(accountWrites(h).length,1);assert.ok(!accountPending(h));assert.equal(ui.button.disabled,false);
 assert.equal(ui.fields.password.value,"");
 assert.doesNotMatch(ui.error.textContent,/Synthetic-QA-only!/);assert.doesNotMatch(accountToast(h),/Synthetic-QA-only!/);
});

test("ambiguous account changes require current verified review and cannot infer success from matching values",async()=>{
 const h=await harness("manager");await accountOpen(h);
 accountMutate(h,null,[account,accountCreated]);
 const ui=await sendAccount(h,accountCreateValues);
 assertAccountAmbiguous(h);assert.match(h.context.lastMarkup,/matching record or status is not proof/i);
 assert.doesNotMatch(h.context.lastMarkup,/data-act="newuser"/);
 await ui.send();assert.equal(accountWrites(h).length,1);
 await h.render("Overview");await assert.rejects(h.action("mg-admin-reviewed:account"),/review|verif/i);
 await h.render("Staff");
 h.fixture.accountListFailure=true;await assert.rejects(h.render("Staff"),/account|unavailable/i);
 await assert.rejects(h.action("mg-admin-reviewed:account"),/review|verif/i);
 assertAccountAmbiguous(h);
 h.fixture.accountListFailure=false;
 assert.match(await h.render("Staff"),/mg-admin-reviewed:account/);
 await h.action("mg-admin-reviewed:account");
 assert.ok(!accountPending(h));assert.equal(accountWrites(h).length,1);assert.doesNotMatch(accountToast(h),accountSuccess);
 assert.match(h.context.lastMarkup,/data-act="newuser"/);
 // Status review must reconcile the original identity, not merely a fresh
 // list whose target is missing or whose ID represents another account.
 const status=await harness("admin");await accountOpen(status,3);
 accountMutate(status,null,[{...account,active:0}]);await sendAccount(status,{active:"0"},3);
 assertAccountAmbiguous(status);
 for(const rows of [[],[{...account,active:0,email:"different@example.invalid"}]]){
  accountDirectory(status,rows);
  assert.doesNotMatch(await status.render("Users"),/data-act="mg-admin-reviewed:account"/);
  await assert.rejects(status.action("mg-admin-reviewed:account"),/review|verif/i);
  assertAccountAmbiguous(status);
 }
 accountDirectory(status,[{...account,active:0}]);
 assert.match(await status.render("Users"),/data-act="mg-admin-reviewed:account"/);
 await status.action("mg-admin-reviewed:account");
 assert.ok(!accountPending(status));assert.equal(accountWrites(status).length,1);
});
 
test("account forms reject stale, detached, revoked and native-validation-bypassed invalid submissions",async()=>{
 const h=await harness("manager");
 for(const values of [
  {...accountCreateValues,name:"   "},{...accountCreateValues,email:"invalid"},
  {...accountCreateValues,email:"qa@@example.invalid"},{...accountCreateValues,email:"a@b"},
  {...accountCreateValues,password:"short"},{...accountCreateValues,password:"a".repeat(257)}
 ]){
  await accountOpen(h);await sendAccount(h,values);assert.equal(accountWrites(h).length,0);
 }
 for(const active of ["","1","00","0x0","false"]){
  await accountOpen(h,3);await sendAccount(h,{active},3);assert.equal(accountWrites(h).length,0);
 }
 await accountOpen(h);const detached=bindAccountAdmin(h,accountCreateValues);detached.submitted.isConnected=false;await detached.send();
 assert.equal(accountWrites(h).length,0);
 await accountOpen(h);const stale=bindAccountAdmin(h,accountCreateValues);await h.render("Staff");await stale.send();
 assert.equal(accountWrites(h).length,0);
 await accountOpen(h,3);const replaced=bindAccountAdmin(h,{active:"0"},3);
 h.run('state.accounts=[{...state.accounts[0],active:0}]');await replaced.send();assert.equal(accountWrites(h).length,0);
 await accountOpen(h);const revoked=bindAccountAdmin(h,accountCreateValues);h.run('user={...user,role:"staff"}');await revoked.send();
 assert.equal(accountWrites(h).length,0);
 const admin=await harness("admin");admin.fixture.stores=[store,{id:2,name:"Inactive",location:"QA",active:0}];
 for(const roleStore of [{role:"staff",store_id:""},{role:"manager",store_id:"2"},{role:"staff",store_id:"999"},{role:"staff",store_id:"1e0"},{role:"unsupported",store_id:""}]){
  await accountOpen(admin);await sendAccount(admin,{...accountCreateValues,...roleStore});assert.equal(accountWrites(admin).length,0);
 }
});

test("late account write/verification cannot navigate a different selection or populate a replacement session",async()=>{
 const h=await harness("manager");await accountOpen(h);
 h.fixture.accountWrite=()=>new Promise(resolve=>{h.fixture.releaseAccountWrite=()=>resolve(accountCreated);});
 const ui=bindAccountAdmin(h,accountCreateValues),sending=ui.send();await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseAccountWrite,"function");
 accountDirectory(h,[account,accountCreated]);await h.action("mg-account:3");
 h.fixture.releaseAccountWrite();await sending;
 assert.ok(!accountPending(h));assert.match(accountToast(h),accountSuccess);
 assert.equal(h.run("page"),"Account detail");assert.equal(h.run("managementState().selected"),3);
 for(const held of ["Write","Read"]){
  const old=await harness("manager");await accountOpen(old);
  if(held==="Write")old.fixture.accountWrite=()=>new Promise(resolve=>{old.fixture.releaseAccountWrite=()=>resolve(accountCreated);});
  else old.fixture.accountWrite=()=>{accountDirectory(old,[account,accountCreated]);old.fixture.holdAccounts=true;return accountCreated;};
  const pending=bindAccountAdmin(old,accountCreateValues).send();await new Promise(setImmediate);
  const release=held==="Write"?old.fixture.releaseAccountWrite:old.fixture.releaseAccounts;
  assert.equal(typeof release,"function");assert.equal(accountWrites(old).length,1);
  old.run('user={...user,id:999};token="replacement-session";state={};++renderId;');
  release();await pending;assert.deepEqual(Object.keys(old.run("state")),[]);
  assert.doesNotMatch(accountToast(old),accountSuccess);
 }
});

// A02: platform store administration mutates only the scoped existing API.
// Exact acknowledgements and independent directory evidence are distinct.
const storeWrites=h=>h.requests.filter(r=>["POST","PATCH"].includes(r.method)&&/^\/admin\/stores(?:\/\d+)?$/.test(r.endpoint));
const storePending=h=>h.run('mgAdminPending("store")');
const storeToast=h=>h.run('document.querySelector("#toast").textContent');
const storeSuccess=/Administration change saved|Store (?:created|updated|.*acknowledged|.*saved|.*verified)/i;
const storeCreateValues={name:" \u0085New QA <unsafe> store\u001f ",location:"\u0085Bago <unsafe>\u00a0"};
const storeCreatePayload={name:"New QA <unsafe> store",location:"Bago <unsafe>"};
const storeCreated={id:37,...storeCreatePayload,active:1};
async function storeOpen(h,id=null,rows=[store]){
 h.fixture.stores=rows;
 assert.match(await h.action(id===null?"newstore":"storestatus:"+id),/id="mg-admin-form"/);
}
function storeMutate(h,ack,rows){h.fixture.storeWrite=()=>{h.fixture.stores=rows;return ack;};}
async function sendStore(h,values,id=null){
 const ui=bindStoreAdmin(h,values,id);
 try{await ui.send();}catch(err){assert.match(err.message,/store|records|unavailable|review|verif/i);}
 return ui;
}
function assertStoreAmbiguous(h){
 assert.ok(storePending(h));assert.equal(storePending(h).inFlight,false);
 assert.doesNotMatch(storeToast(h),storeSuccess);
}
function assertStoreConfirmed(h,id){
 assert.ok(!storePending(h));assert.match(storeToast(h),storeSuccess);
 assert.equal(h.run("page"),"Store detail");assert.equal(h.run("managementState().selected"),id);
}

test("store onboarding preserves canonical server text and proves a new exact acknowledgement with an independent read",async()=>{
 const h=await harness("admin");await storeOpen(h);
 h.fixture.storeWrite=({endpoint,method,payload})=>{
  assert.equal(endpoint,"/admin/stores");assert.equal(method,"POST");
  assert.deepEqual(payload,storeCreatePayload);
  h.fixture.stores=[store,storeCreated];return {id:storeCreated.id};
 };
 const start=h.requests.length;await sendStore(h,storeCreateValues);
 assert.equal(storeWrites(h).length,1);assertStoreConfirmed(h,storeCreated.id);
 const calls=h.requests.slice(start);
 assert.equal(calls[0].method,"POST");
 assert.ok(calls.slice(1).some(r=>r.method==="GET"&&r.endpoint==="/admin/stores"),"independent GET required");
 assert.match(h.context.lastMarkup,/New QA &lt;unsafe&gt; store/);
 assert.match(h.context.lastMarkup,/Bago &lt;unsafe&gt;/);
 // The current API supports non-unique store names. A repeated profile by
 // itself is NOT acknowledgement; the new ID and its independent row are.
 const duplicate=await harness("admin");
 await storeOpen(duplicate,null,[store,{...storeCreated,id:12}]);
 storeMutate(duplicate,{id:37},[store,{...storeCreated,id:12},storeCreated]);
 await sendStore(duplicate,storeCreateValues);
 assertStoreConfirmed(duplicate,37);
});

test("store onboarding rejects malformed, reused and extra-field acknowledgements despite matching live rows",async()=>{
 for(const ack of [null,{},[],{id:"37"},{id:0},{id:1},{id:37.5},{id:2147483648},{id:37,active:1},{id:37,name:storeCreated.name}]){
  const h=await harness("admin");await storeOpen(h);
  storeMutate(h,ack,[store,storeCreated]);await sendStore(h,storeCreateValues);
  assert.equal(storeWrites(h).length,1);assertStoreAmbiguous(h);
  assert.match(h.context.lastMarkup,/Administration change not confirmed/);
  assert.doesNotMatch(h.context.lastMarkup,/data-act="newstore"/);
 }
});

test("store status confirms only the requested transition, exact id and active acknowledgement and preserved fresh store identity",async()=>{
 for(const before of [store,{...store,id:9,active:0}]){
  const h=await harness("admin");await storeOpen(h,before.id,[before]);
  const active=1-before.active;h.fixture.storeWrite=({endpoint,method,payload})=>{
   assert.equal(endpoint,"/admin/stores/"+before.id);assert.equal(method,"PATCH");assert.deepEqual(payload,{active});
   h.fixture.stores=[{...before,active}];return {id:before.id,active};
  };
  const start=h.requests.length;await sendStore(h,{active:String(active)},before.id);
  assert.equal(storeWrites(h).length,1);assertStoreConfirmed(h,before.id);
  const calls=h.requests.slice(start);assert.equal(calls[0].method,"PATCH");
  assert.ok(calls.slice(1).some(r=>r.method==="GET"&&r.endpoint==="/admin/stores"));
 }
 for(const ack of [{id:1,active:0,location:store.location},{id:1,active:0,name:store.name},{id:1,active:false},{id:"1",active:0},{id:1}]){
  const h=await harness("admin");await storeOpen(h,1);
  storeMutate(h,ack,[{...store,active:0}]);await sendStore(h,{active:"0"},1);
  assert.equal(storeWrites(h).length,1);assertStoreAmbiguous(h);
 }
});

test("store acknowledgements remain uncertain on missing, duplicate, stale or contradictory independent records",async()=>{
 for(const [id,rows] of [
  [null,null],[null,[]],[null,[store]],[null,[store,{...storeCreated,id:38}]],
  [null,[store,{...storeCreated,name:"Different name"}]],[null,[store,{...storeCreated,location:"Different location"}]],
  [null,[store,{...storeCreated,active:0}]],[null,[store,storeCreated,storeCreated]],
  [1,[]],[1,[store]],[1,[{...store,active:0,name:"Different identity"}]],[1,[{...store,active:0,location:"Different identity"}]],
  [1,[{...store,active:"0"}]],[1,[{...store,active:0},{...store,active:0}]]
 ]){
  const h=await harness("admin");await storeOpen(h,id);
  storeMutate(h,id===null?{id:37}:{id,active:0},rows);
  await sendStore(h,id===null?storeCreateValues:{active:"0"},id);
  assert.equal(storeWrites(h).length,1);assertStoreAmbiguous(h);
 }
});

test("store change stays pending during independent directory verification and blocks repeated submissions",async()=>{
 const h=await harness("admin");await storeOpen(h);
 h.fixture.storeWrite=()=>{h.fixture.stores=[store,storeCreated];h.fixture.holdStores=true;return {id:37};};
 const ui=bindStoreAdmin(h,storeCreateValues),pending=ui.send();await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseStores,"function");assert.equal(storeWrites(h).length,1);
 assert.equal(storePending(h).inFlight,true);assert.doesNotMatch(storeToast(h),storeSuccess);
 assert.equal(ui.button.disabled,true);
 await ui.send();assert.equal(storeWrites(h).length,1);
 h.fixture.releaseStores();await pending;assertStoreConfirmed(h,37);
});

test("failed store verification GET is uncertain on 4xx/5xx; only explicit original mutation rejection permits retry",async()=>{
 for(const status of [403,404,422,503]){
  const h=await harness("admin");await storeOpen(h);
  h.fixture.storeWrite=()=>{h.fixture.stores=[store,storeCreated];h.fixture.storeListFailure=true;h.fixture.storeListFailureStatus=status;return {id:37};};
  await sendStore(h,storeCreateValues);
  assert.equal(storeWrites(h).length,1);assertStoreAmbiguous(h);
  await assert.rejects(h.action("mg-admin-reviewed:store"),/review|verif/i);
 }
 for(const status of [400,403,404,409,422,408,429,500]){
  const h=await harness("admin");await storeOpen(h);
  h.fixture.storeWrite=()=>({detail:"Synthetic rejected write"});h.fixture.storeWriteStatus=status;
  const ui=await sendStore(h,storeCreateValues);assert.equal(storeWrites(h).length,1);
  if([400,403,404,409,422].includes(status)){
   assert.ok(!storePending(h));assert.equal(ui.button.disabled,false);
   assert.doesNotMatch(storeToast(h),storeSuccess);
  }else assertStoreAmbiguous(h);
 }
});

test("store uncertain recovery is bound to a freshly verified view; original status identity must still exist",async()=>{
 const h=await harness("admin");await storeOpen(h,1);
 storeMutate(h,null,[{...store,active:0}]);
 const ui=await sendStore(h,{active:"0"},1);
 assertStoreAmbiguous(h);assert.match(h.context.lastMarkup,/matching record or status is not proof/i);
 await ui.send();assert.equal(storeWrites(h).length,1);
 await h.render("Overview");
 await assert.rejects(h.action("mg-admin-reviewed:store"),/review|verif/i);
 for(const rows of [[],[{...store,active:0,name:"Renamed identity"}],[{...store,active:0,location:"Different location"}]]){
  h.fixture.stores=rows;
  assert.doesNotMatch(await h.render("Stores"),/data-act="mg-admin-reviewed:store"/);
  await assert.rejects(h.action("mg-admin-reviewed:store"),/review|verif/i);
  assertStoreAmbiguous(h);
 }
 h.fixture.stores=[{...store,active:0}];
 assert.match(await h.render("Stores"),/data-act="mg-admin-reviewed:store"/);
 // A copied baseline must prevent in-place or replacement mutation of the
 // directory between explicit rendered review and the review action.
 h.run('state.stores[0].name="Unreviewed change"');
 await assert.rejects(h.action("mg-admin-reviewed:store"),/review|verif/i);
 assertStoreAmbiguous(h);
 assert.match(await h.render("Stores"),/data-act="mg-admin-reviewed:store"/);
 await h.action("mg-admin-reviewed:store");assert.ok(!storePending(h));
 assert.equal(storeWrites(h).length,1);assert.doesNotMatch(storeToast(h),storeSuccess);
});

test("store form rejects invalid raw text/status, detached or stale snapshot, selection and role/session drift",async()=>{
 const h=await harness("admin");
 for(const values of [
  {...storeCreateValues,name:"\u0085\u001f"},{...storeCreateValues,location:" "},{...storeCreateValues,name:"x".repeat(501)},
  {...storeCreateValues,location:"x".repeat(501)},{...storeCreateValues,name:null},{...storeCreateValues,location:undefined}
 ]){
  await storeOpen(h);await sendStore(h,values);assert.equal(storeWrites(h).length,0);
 }
 for(const active of ["","1","00","0x0","false"]){
  await storeOpen(h,1);await sendStore(h,{active},1);assert.equal(storeWrites(h).length,0);
 }
 await storeOpen(h);
 const detached=bindStoreAdmin(h,storeCreateValues);detached.submitted.isConnected=false;
 await detached.send();assert.equal(storeWrites(h).length,0);
 await storeOpen(h);const stale=bindStoreAdmin(h,storeCreateValues);await h.render("Stores");
 await stale.send();assert.equal(storeWrites(h).length,0);
 await storeOpen(h,1);const replaced=bindStoreAdmin(h,{active:"0"},1);h.run("state.stores=state.stores.map(x=>({...x}))");await replaced.send();
 assert.equal(storeWrites(h).length,0);
 await storeOpen(h,1);const changed=bindStoreAdmin(h,{active:"0"},1);h.run('state.stores[0].name="Unreviewed change"');await changed.send();
 assert.equal(storeWrites(h).length,0);
 await storeOpen(h,1);const selection=bindStoreAdmin(h,{active:"0"},1);h.run("managementState().selected=37");await selection.send();
 assert.equal(storeWrites(h).length,0);
 await storeOpen(h);const session=bindStoreAdmin(h,storeCreateValues);h.run('token="replacement fixture"');await session.send();
 assert.equal(storeWrites(h).length,0);
 await storeOpen(h);const revoked=bindStoreAdmin(h,storeCreateValues);h.run('user={...user,role:"manager"}');await revoked.send();
 assert.equal(storeWrites(h).length,0);
});

test("late store writes cannot navigate away from a different selection or update a replacement session",async()=>{
 const h=await harness("admin");await storeOpen(h);
 h.fixture.storeWrite=()=>new Promise(resolve=>{h.fixture.releaseStoreWrite=()=>resolve({id:37});});
 const ui=bindStoreAdmin(h,storeCreateValues),sending=ui.send();await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseStoreWrite,"function");
 h.fixture.stores=[store,storeCreated];await h.action("mg-store:1");
 h.fixture.releaseStoreWrite();await sending;
 assert.ok(!storePending(h));assert.match(storeToast(h),storeSuccess);
 assert.equal(h.run("page"),"Store detail");assert.equal(h.run("managementState().selected"),1);
 for(const held of ["Write","Read"]){
  const old=await harness("admin");await storeOpen(old);
  if(held==="Write")old.fixture.storeWrite=()=>new Promise(resolve=>{old.fixture.releaseStoreWrite=()=>resolve({id:37});});
  else old.fixture.storeWrite=()=>{old.fixture.stores=[store,storeCreated];old.fixture.holdStores=true;return {id:37};};
  const pending=bindStoreAdmin(old,storeCreateValues).send();await new Promise(setImmediate);
  const release=held==="Write"?old.fixture.releaseStoreWrite:old.fixture.releaseStores;
  assert.equal(typeof release,"function");assert.equal(storeWrites(old).length,1);
  old.run('user={...user,id:999};token="replacement fixture";state={};++renderId;');
  release();await pending;assert.deepEqual(Object.keys(old.run("state")),[]);
  assert.doesNotMatch(storeToast(old),storeSuccess);
 }
 // Recovery details from an old actor or session cannot be resolved, even
 // if another platform administrator loads the same store directory.
 const review=await harness("admin");await storeOpen(review);
 storeMutate(review,null,[store,storeCreated]);await sendStore(review,storeCreateValues);
 assertStoreAmbiguous(review);
 review.run('user={...user,id:999};token="replacement fixture";++renderId;');
 const markup=await review.render("Stores");
 assert.match(markup,/different account|different.*session/i);
 assert.doesNotMatch(markup,/data-act="mg-admin-reviewed:store"/);
 await assert.rejects(review.action("mg-admin-reviewed:store"),/review|verif/i);
 assert.equal(storeWrites(review).length,1);
});

// S14 external supplier handoff is a manager-only print preview of an
// existing authorized, approved single-line PO; fixtures never leave the VM.
const poDocumentMarkup=/id="procurementDocument"/;
const poDocumentPrint=/data-act="po-document-print:401"/;
const poDocumentOpen=/data-act="po-document:401"/;
function poDocumentContext(h){
 const prints=[];
 h.context.print=()=>prints.push("print");
 return prints;
}
async function poDocumentOpenCurrent(h){
 await h.action("po:401");
 return h.action("po-document:401");
}
test("approved purchase order document renders an escaped exact-cost preview, rechecks and prints only on explicit manager action",async()=>{
 const h=await harness("manager"),prints=poDocumentContext(h);
 const large={...po,qty:2147483647,cost:2147483647,outstanding:2147483645,sku:"SKU <unsafe>",receipt_history:[{...po.receipt_history[0],reason:"Internal receipt note <unsafe>",lot:"Private lot <unsafe>"}]};
 h.fixture.poDetails={401:large};
 let markup=await h.action("po:401");
 assert.match(markup,poDocumentOpen);
 const before=poDetailReads(h).length;
 markup=await h.action("po-document:401");
 assert.equal(poDetailReads(h).length,before+1);
 assert.equal(h.run("page"),"Purchase order document");
 assert.equal(h.run("routePath()"),"#/purchase-order-document/401");
 assert.equal(h.run("navParent()"),"Purchase orders");
 assert.match(markup,poDocumentMarkup);
 assert.match(markup,poDocumentPrint);
 assert.match(markup,/PO-0401/);
 assert.match(markup,/Rice &lt;unsafe&gt;/);
 assert.match(markup,/Supply &lt;unsafe&gt;/);
 assert.match(markup,/SKU &lt;unsafe&gt;/);
 assert.match(markup,/46,116,860,141,324,206\.09/);
 assert.match(markup,/2026-12-18|Dec(?:ember)?\s+18,?\s+2026/);
 assert.doesNotMatch(markup,/Private lot|Internal receipt note|REC-601|manager@example\.invalid|<unsafe>/);
 assert.equal(prints.length,0);
 const previewReads=poDetailReads(h).length;
 await h.action("po-document-print:401");
 assert.equal(poDetailReads(h).length,previewReads+1);
 assert.equal(prints.length,1);
 assert.ok(h.requests.every(r=>r.method==="GET"));
 assert.ok(poDetailReads(h).every(r=>!Object.hasOwn(r.query,"store_id")));
});

test("purchase order document is role-, lifecycle-, scope- and reconciliation-limited, including direct routes",async()=>{
 for(const role of ["manager","staff","farmer","admin"]){
  const h=await harness(role);
  const direct=h.run('applyRoute("#/purchase-order-document/401")');
  assert.equal(direct,role==="manager");
  if(role==="manager"){
   assert.match(await h.render("Purchase order document"),poDocumentMarkup);
   assert.equal(poDetailReads(h).length,1);
   continue;
  }
  if(role==="staff")assert.doesNotMatch(await h.action("po:401"),poDocumentOpen);
  const reads=poDetailReads(h).length;
  await assert.rejects(h.action("po-document:401"));
  assert.equal(poDetailReads(h).length,reads);
  assert.ok(h.requests.every(r=>r.method==="GET"));
 }
 const h=await harness("manager");
 const approved={...po,status:"Approved",received:0,outstanding:5,rejected_total:0,receipt_history:[]};
 const received={...po,status:"Received",received:5,outstanding:0,receipt_history:[{...po.receipt_history[0],id:602,accepted:3,rejected:0},...po.receipt_history]};
 for(const record of [approved,po,received]){
  h.fixture.poDetails={401:record};
  assert.match(await h.action("po:401"),poDocumentOpen);
  assert.match(await h.action("po-document:401"),poDocumentMarkup);
 }
 for(const record of [{...draft,id:401},{...po,store_id:2,product:"Foreign private order"},{...po,id:402},{...po,received:1,outstanding:4,history_reconciled:false}]){
  h.fixture.poDetails={401:record};
  assert.doesNotMatch(await h.action("po:401"),poDocumentOpen);
  h.run('applyRoute("#/purchase-order-document/401")');
  const denied=await h.render("Purchase order document");
  assert.doesNotMatch(denied,poDocumentMarkup);
  assert.doesNotMatch(denied,poDocumentPrint);
  assert.doesNotMatch(denied,/Foreign private order/);
 }
 h.fixture.poDetails={401:approved};
 h.context.fixtureBefore=draft;
 h.run('state.procurementApprovalNotices={401:{id:401,actor:user,actorId:user.id,storeId:user.store_id,session:token,before:{...fixtureBefore,id:401},idem:"test-only-key",inFlight:false}}');
 // A server-applied approval with a current-session unresolved acknowledgement
 // must be reviewed before producing a supplier document.
 assert.doesNotMatch(await h.action("po:401"),poDocumentOpen);
 h.run('applyRoute("#/purchase-order-document/401")');
 assert.doesNotMatch(await h.render("Purchase order document"),poDocumentMarkup);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("purchase order print invalidates stale, changed, or failed verification and requires an explicit refresh",async()=>{
 const h=await harness("manager"),prints=poDocumentContext(h);
 for(const record of [{...po,cost:1501},{...po,product:"Changed product"},{...po,store_id:2,product:"Foreign private order"},{...po,id:402},null,"failure"]){
  h.fixture.poDetails={401:po};
  assert.match(await poDocumentOpenCurrent(h),poDocumentMarkup);
  if(record==="failure")h.fixture.poDetailStatus=503;else h.fixture.poDetails={401:record};
  const count=poDetailReads(h).length;
  // Reject the stale snapshot and show only the generic unavailable view.
  // The next print without an explicit refresh must not start a new read.
  const unavailable=await h.action("po-document-print:401");
  assert.equal(poDetailReads(h).length,count+1);
  assert.equal(prints.length,0);
  assert.match(unavailable,/role="alert"/);
  assert.match(unavailable,/data-act="po-document-refresh"/);
  assert.match(unavailable,/could not be reverified or has changed/);
  assert.doesNotMatch(unavailable,/id="procurementDocument"|data-act="po-document-print:401"|Foreign private order|Changed product|Sensitive synthetic upstream detail/);
  assert.equal(h.run("state.procurementDocument==null"),true);
  delete h.fixture.poDetailStatus;
  h.fixture.poDetails={401:po};
  await h.action("po-document-print:401").catch(()=>{});
  assert.equal(poDetailReads(h).length,count+1);
  assert.equal(prints.length,0);
  assert.match(await h.action("po-document-refresh"),poDocumentMarkup);
  assert.equal(poDetailReads(h).length,count+2);
 }
 await h.action("po-document-print:401");
 assert.equal(prints.length,1);
 assert.ok(h.requests.every(r=>r.method==="GET"));
});

test("delayed purchase order print cannot cross navigation, role, session or selection changes",async()=>{
 for(const change of ["route","selection","session","same actor token","same actor store","role","duplicate"]){
  const h=await harness("manager"),prints=poDocumentContext(h);
  assert.match(await poDocumentOpenCurrent(h),poDocumentMarkup);
  h.fixture.holdPoDetail=true;
  const pending=h.action("po-document-print:401");
  await new Promise(setImmediate);
  assert.equal(typeof h.fixture.releasePoDetail,"function");
  if(change==="route")await h.action("po:402");
  if(change==="selection")h.run('state.procurementId=402');
  if(change==="session")h.run('user={...user,id:999};token="replacement-session";state={};++renderId');
  if(change==="same actor token")h.run('token="replacement-session"');
  if(change==="same actor store")h.run('user.store_id=2');
  if(change==="role")h.run('user.role="staff"');
  if(change==="duplicate"){
   const count=poDetailReads(h).length;
   await h.action("po-document-print:401").catch(()=>{});
   assert.equal(poDetailReads(h).length,count);
  }
  h.fixture.releasePoDetail();
  await pending.catch(()=>{});
  assert.equal(prints.length,change==="duplicate"?1:0,change);
  if(change==="route")assert.equal(h.run("page"),"Purchase order detail");
  assert.ok(h.requests.every(r=>r.method==="GET"));
 }
});

test("purchase order document does not carry a delayed preview into a newer route or session",async()=>{
 for(const change of ["route","selection","session","same actor token","same actor store","role"]){
  const h=await harness("manager"),prints=poDocumentContext(h);
  h.run('applyRoute("#/purchase-order-document/401")');
  h.fixture.holdPoDetail=true;
  h.fixture.poDetails={401:{...po,product:"Obsolete private document"}};
  const pending=h.run("procurementScreen()");
  await new Promise(setImmediate);
  assert.equal(typeof h.fixture.releasePoDetail,"function");
  if(change==="route")await h.action("po:402");
  if(change==="selection")h.run('state.procurementId=402');
  if(change==="session")h.run('user={...user,id:999};token="replacement-session";state={};++renderId');
  if(change==="same actor token")h.run('token="replacement-session"');
  if(change==="same actor store")h.run('user.store_id=2');
  if(change==="role")h.run('user.role="staff"');
  h.fixture.releasePoDetail();
  assert.doesNotMatch(String(await pending),/Obsolete private document|id="procurementDocument"/,change);
  assert.equal(prints.length,0);
  assert.ok(h.requests.every(r=>r.method==="GET"));
 }
});

test("purchase order print command rejects wrong or unverified selection and obsolete preview before its fresh read",async()=>{
 const cases=["wrong id","other screen","old token","old actor","old store","role","pending approval"];
 for(const change of cases){
  const h=await harness("manager"),prints=poDocumentContext(h);
  assert.match(await poDocumentOpenCurrent(h),poDocumentMarkup);
  let action="po-document-print:401";
  if(change==="wrong id")action="po-document-print:402";
  if(change==="other screen")await h.action("po:401");
  if(change==="old token")h.run('token="replacement-session"');
  if(change==="old actor")h.run('user={...user,id:99}');
  if(change==="old store")h.run('user.store_id=2');
  if(change==="role")h.run('user.role="staff"');
  if(change==="pending approval"){
   h.context.fixtureBefore={...draft,id:401};
   h.run('state.procurementApprovalNotices={401:{id:401,actor:user,actorId:user.id,storeId:user.store_id,session:token,before:fixtureBefore,idem:"test-only-key",inFlight:false}}');
  }
  const count=poDetailReads(h).length;
  await h.action(action).catch(()=>{});
  assert.equal(poDetailReads(h).length,count,change);
  assert.equal(prints.length,0,change);
 }
});

test("stock notices render only for the verified store and never infer orders from stock text",async()=>{
 for(const role of ["manager","staff","farmer","admin"]){
  const h=await harness(role),valid={...h.fixture.notifications[0],message:"Stock alert: ORD-0201 <unsafe> low",kind:"stock_alert",store_id:1};
  h.fixture.notifications=[valid];
  const markup=await h.render("Notifications");
  if(["manager","staff"].includes(role)){
   assert.match(markup,/Stock alert: ORD-0201 &lt;unsafe&gt; low/);
   assert.match(markup,/data-act="nav:Stock alerts"/);
   assert.doesNotMatch(markup,/data-act="order:201"/);
   assert.equal(h.run("state.notifications[0].kind"),"stock_alert");
   for(const bad of [{...valid,store_id:2},{...valid,kind:"unknown"},{...valid,store_id:undefined}]){
    h.fixture.notifications=[bad];
    const rejected=await h.render("Notifications");
    assert.match(rejected,/Inbox unavailable/);
    assert.doesNotMatch(rejected,/Stock alert:|data-act="nav:Stock alerts"/);
   }
  }else{
   assert.match(markup,/Inbox unavailable/);
   assert.doesNotMatch(markup,/Stock alert:|data-act="nav:Stock alerts"/);
  }
 }
});

test("listing creation retries exactly the same request and validates its receipt",async()=>{
 const h=await harness("manager");await openListingWrite(h,false);
 h.fixture.rawListingAck=true;listingAck(h,listingCreated,[product,listingCreated]);
 const ui=await sendListing(h,listingCreateValues),first=listingWrites(h)[0],idem=first.headers["Idempotency-Key"];
 assert.ok(idem);assert.equal(listingPending(h).idem,idem);assert.equal(h.run("Object.isFrozen(mgListingPending().payload)"),true);
 assert.match(h.context.lastMarkup,/Retry original listing creation/);
 assert.doesNotMatch(listingToast(h),listingSuccess);
 await ui.send();assert.equal(listingWrites(h).length,1);
 for(const ack of [{...listingCreated,request_key:"different"},null,{...listingCreated,id:101,request_key:idem}]){
  listingAck(h,ack,[product,listingCreated]);
  await h.action("mg-listing-retry");
  assert.ok(listingPending(h));assert.doesNotMatch(listingToast(h),listingSuccess);
 }
 h.fixture.listingWriteStatus=409;
 listingAck(h,{detail:"SKU already exists"},[product,listingCreated]);
 await h.action("mg-listing-retry");
 assert.ok(listingPending(h));assert.doesNotMatch(listingToast(h),listingSuccess);
 h.fixture.listingWriteStatus=200;
 listingAck(h,{...listingCreated,request_key:idem},[product,listingCreated]);
 await h.action("mg-listing-retry");
 assert.ok(!listingPending(h));assert.match(listingToast(h),listingSuccess);assert.equal(h.run("managementState().selected"),106);
 for(const req of listingWrites(h)){assert.equal(req.body,first.body);assert.equal(req.headers["Idempotency-Key"],idem);}
});
test("listing creation recovery with absent SKU requires retry and invalid scope blocks retry",async()=>{
 const h=await harness("manager");await openListingWrite(h,false);
 listingAck(h,null,[product]);await sendListing(h,listingCreateValues);
 assert.match(h.context.lastMarkup,/mg-listing-retry/);assert.doesNotMatch(h.context.lastMarkup,/mg-listing-reviewed/);
 await assert.rejects(h.action("mg-listing-reviewed"),/Review the catalog first/);
 h.run('state.inventory[0].price+=1');
 await assert.rejects(h.action("mg-listing-retry"),/Review the catalog first/);
 assert.equal(listingWrites(h).length,1);
 await h.render("Catalog");h.run('token="different-session"');
 await assert.rejects(h.action("mg-listing-retry"),/Review the catalog first/);
 assert.equal(listingWrites(h).length,1);
});
test("listing retry cannot accept a different ID once receipt correlation was established",async()=>{
 const h=await harness("manager");await openListingWrite(h,false);
 listingAck(h,listingCreated,[product]);await sendListing(h,listingCreateValues);
 assert.equal(listingPending(h).ackId,106);
 listingAck(h,{...listingCreated,id:107},[product,{...listingCreated,id:107}]);
 await h.action("mg-listing-retry");assert.equal(listingPending(h).ackId,106);assert.doesNotMatch(listingToast(h),listingSuccess);
 await assert.rejects(h.action("mg-listing-reviewed"),/Review the catalog first/);
 listingAck(h,listingCreated,[product,listingCreated]);
 await h.action("mg-listing-retry");assert.ok(!listingPending(h));
});

test("listing stale edit requires explicit review and a newly bound snapshot",async()=>{
 const h=await harness("manager");await openListingWrite(h,true);
 const newer={...product,price:13000};
 h.fixture.listingWriteStatus=409;
 listingAck(h,{detail:"Listing changed since you opened the form. Review the current listing before editing again."},[newer]);
 await sendListing(h,listingEditValues);
 assert.equal(listingWrites(h).length,1);
 assert.deepEqual(JSON.parse(listingWrites(h)[0].body),listingEditPayload);
 assert.match(h.context.lastMarkup,/Listing changed since editing/);
 assert.match(h.context.lastMarkup,/attempted edit was not applied/);
 assert.doesNotMatch(listingToast(h),listingSuccess);
 assert.ok(listingPending(h));assert.match(h.context.lastMarkup,/mg-listing-reviewed/);
 await h.action("mg-listing-reviewed");assert.ok(!listingPending(h));
 await h.action("edit:101");
 assert.equal(h.run("managementState().listingFormView.before.price"),13000);
 h.run("state.inventory[0].price=14000");
 await sendListing(h,listingEditValues);
 assert.equal(listingWrites(h).length,1);
});

test("keyed listing creation restores only exact nonsecret metadata and requires explicit retry after reload",async()=>{
 const h=await harness("manager");await openListingWrite(h,false);
 listingAck(h,listingCreated,[product]); // valid receipt, independent catalog mismatch
 await sendListing(h,listingCreateValues);
 const first=listingWrites(h)[0], saved=JSON.parse(h.storage.get("agri_pending_listing_create"));
 assert.deepEqual(Object.keys(saved).sort(),["version","actorId","storeId","idem","payload","existingIds","ackId"].sort());
 assert.equal(saved.ackId,106);assert.equal(saved.actorId,1);assert.equal(saved.storeId,1);
 assert.equal(saved.idem,first.headers["Idempotency-Key"]);
 assert.deepEqual(saved.payload,JSON.parse(first.body));assert.deepEqual(saved.existingIds,[101]);
 assert.doesNotMatch(JSON.stringify(saved),/test-only|fixture-new-session|example.invalid/);
 // Emulate new JS workspace and validated account identity after reload.
 h.run('state={};user={...user};++renderId');
 h.fixture.dashboardInventory=[product,listingCreated];
 assert.match(await h.render("Catalog"),/Creation recovery is available after reload/);
 assert.equal(listingWrites(h).length,1);assert.equal(listingPending(h).inFlight,false);
 assert.equal(listingPending(h).ackId,106);assert.ok(h.run("Object.isFrozen(mgListingPending().payload)"));
 listingAck(h,{...listingCreated,id:107},[product,{...listingCreated,id:107}]);
 await h.action("mg-listing-retry");
 assert.ok(listingPending(h));assert.equal(listingPending(h).ackId,106);
 listingAck(h,listingCreated,[product,listingCreated]);
 await h.action("mg-listing-retry");
 assert.ok(!listingPending(h));assert.ok(!h.storage.has("agri_pending_listing_create"));
 for(const write of listingWrites(h)){assert.equal(write.body,first.body);assert.equal(write.headers["Idempotency-Key"],saved.idem);}
});

test("listing recovery rejects malformed or foreign metadata and clears on sign-out or explicit review",async()=>{
 const h=await harness("manager");await openListingWrite(h,false);
 listingAck(h,null,[product,listingCreated]);await sendListing(h,listingCreateValues);
 const key="agri_pending_listing_create",valid=JSON.parse(h.storage.get(key));
 for(const invalid of [{...valid,actorId:99},{...valid,storeId:2},{...valid,payload:{...valid.payload,price:true}},{...valid,existingIds:[101,101]},{...valid,ackId:101}]){
  h.storage.set(key,JSON.stringify(invalid));h.run("state={};++renderId");
  assert.ok(!listingPending(h));assert.ok(!h.storage.has(key));
 }
 h.storage.set(key,"not-json");h.run("state={};++renderId");
 assert.match(await h.render("Catalog"),/Saved listing creation recovery could not be restored/);
 assert.equal(listingWrites(h).length,1);
 h.storage.set(key,JSON.stringify(valid));h.run("state={};++renderId");
 await h.render("Catalog");await h.action("mg-listing-reviewed");
 assert.ok(!h.storage.has(key));assert.ok(!listingPending(h));
 h.storage.set(key,JSON.stringify(valid));h.run("clearSession()");
 assert.ok(!h.storage.has(key));assert.equal(h.run("user"),null);
});

test("listing storage failure keeps current tab recovery and never automatically retries",async()=>{
 const h=await harness("manager");await openListingWrite(h,false);
 h.run('sessionStorage.setItem=()=>{throw Error("storage unavailable")}');
 listingAck(h,null,[product]);await sendListing(h,listingCreateValues);
 assert.equal(listingWrites(h).length,1);assert.ok(listingPending(h));
 assert.match(h.context.lastMarkup,/Recovery could not be saved; keep this page open/);
 assert.match(h.context.lastMarkup,/Retry original listing creation/);
 assert.ok(!h.storage.has("agri_pending_listing_create"));
 const e=await harness("manager");await openListingWrite(e,true);
 listingAck(e,null,[product]);await sendListing(e,listingEditValues);
 assert.ok(!e.storage.has("agri_pending_listing_create"));
});

test("supplier creation reload preserves only scoped recovery metadata and requires explicit original details",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,false);
 h.fixture.rawSupplierAck=true;supplierAck(h,{id:304},[supplier,supplierCreated]);
 await sendSupplier(h,supplierCreateValues);
 const first=supplierWrites(h)[0],key="agri_pending_supplier_create",saved=JSON.parse(h.storage.get(key));
 assert.deepEqual(Object.keys(saved).sort(),["version","actorId","storeId","idem","existingIds"].sort());
 assert.equal(saved.idem,first.headers["Idempotency-Key"]);assert.deepEqual(saved.existingIds,[301]);
 assert.doesNotMatch(JSON.stringify(saved),/New QA supplier|New synthetic contact|test-only/);
 h.run('state={};user={...user};++renderId');
 assert.match(await h.render("Suppliers"),/Re-enter supplier details/);
 assert.doesNotMatch(h.context.lastMarkup,/Submitted contact/);
 assert.equal(supplierWrites(h).length,1);
 await assert.rejects(h.action("mg-supplier-retry"),/Review supplier records first/);
 assert.match(await h.action("mg-supplier-reenter"),/Recover supplier creation/);
 h.fixture.supplierWriteStatus=409;
 supplierAck(h,{detail:"Idempotency key already used for different data"},[supplier,supplierCreated]);
 await sendSupplier(h,{...supplierCreateValues,contact:"Incorrect"});
 assert.equal(supplierPending(h).payload,null);assert.equal(supplierPending(h).idem,saved.idem);
 assert.doesNotMatch(supplierToast(h),supplierSuccess);
 await h.action("mg-supplier-reenter");h.fixture.supplierWriteStatus=200;
 supplierAck(h,{id:304,request_key:saved.idem},[supplier,supplierCreated]);
 await sendSupplier(h,supplierCreateValues);
 const writes=supplierWrites(h);assert.equal(writes.length,3);
 assert.ok(writes.every(w=>w.headers["Idempotency-Key"]===saved.idem));
 assert.equal(writes[2].body,first.body);
 assert.ok(!supplierPending(h));assert.ok(!h.storage.has(key));assert.match(supplierToast(h),supplierSuccess);
});

test("supplier reload ignores malformed or foreign records and clears recovery on review and sign-out",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,false);
 supplierAck(h,{id:304},[supplier]);await sendSupplier(h,supplierCreateValues);
 const key="agri_pending_supplier_create",valid=JSON.parse(h.storage.get(key));
 assert.equal(valid.ackId,304);assert.ok(!("payload" in valid));
 for(const invalid of [{...valid,actorId:99},{...valid,storeId:2},{...valid,existingIds:[301,301]},{...valid,ackId:301}]){
  h.storage.set(key,JSON.stringify(invalid));h.run("state={};++renderId");
  assert.ok(!supplierPending(h));assert.ok(!h.storage.has(key));
 }
 h.storage.set(key,"not-json");h.run("state={};++renderId");
 assert.match(await h.render("Suppliers"),/Saved supplier creation recovery could not be restored/);
 h.storage.set(key,JSON.stringify(valid));h.run("state={};++renderId");
 h.fixture.suppliers=[supplier,supplierCreated];
 await h.render("Suppliers");
 await assert.rejects(h.action("mg-supplier-reviewed"),/Review supplier records first/);
 h.fixture.supplierLookup={id:304,request_key:valid.idem};h.fixture.supplierLookupStatus=200;
 await h.action("mg-supplier-receipt");await h.action("mg-supplier-reviewed");
 assert.ok(!h.storage.has(key));assert.ok(!supplierPending(h));
 assert.equal(supplierWrites(h).length,1);assert.doesNotMatch(supplierToast(h),supplierSuccess);
 h.storage.set(key,JSON.stringify(valid));h.run("clearSession()");
 assert.ok(!h.storage.has(key));assert.equal(h.run("user"),null);
});

test("supplier storage failure retains only in-memory recovery and edits never persist",async()=>{
 const h=await harness("manager");await openSupplierWrite(h,false);
 h.run('sessionStorage.setItem=()=>{throw Error("storage unavailable")}');
 supplierAck(h,null,[supplier]);await sendSupplier(h,supplierCreateValues);
 assert.equal(supplierWrites(h).length,1);assert.ok(supplierPending(h));
 assert.match(h.context.lastMarkup,/Recovery could not be saved; keep this page open/);
 assert.match(h.context.lastMarkup,/Retry original supplier creation/);
 assert.ok(!h.storage.has("agri_pending_supplier_create"));
 const e=await harness("manager");await openSupplierWrite(e,true);
 supplierAck(e,null,[supplier]);await sendSupplier(e,supplierEditValues);
 assert.ok(!e.storage.has("agri_pending_supplier_create"));
});

const salesDetailLine={order_id:201,store_id:1,date:"2026-12-17",line_id:501,listing_id:101,name:"Rice <unsafe>",sku:"RICE-1",unit:"bag",category:"Seeds",qty:3,returned:1,price:12500};
const salesDetailFixture={date:"2026-12-17",category:"Seeds",store_id:1,count:1,sales:25000,units:2,limit:25,before_id:null,items:[salesDetailLine],next_before_id:null};
const salesDetailReads=h=>h.requests.filter(r=>r.endpoint==="/reports/sales-detail-page");
const salesDetailMarkup=h=>h.run('document.querySelector("#biSalesDetail").innerHTML');
async function openSalesDetail(h){
 h.run('state.biRequestedFilters={start:"2026-12-01",end:"2026-12-31",category:"Seeds"}');
 return h.render("Reports");
}
test("manager sales detail uses applied filters, reconciles exact net line totals and can close",async()=>{
 const h=await harness("manager");
 assert.match(await openSalesDetail(h),/View sales lines for 2026-12-17/);
 assert.equal(salesDetailReads(h).length,0);
 h.fixture.salesDetail=salesDetailFixture;
 h.run('document.querySelector("#biReportFilters [name=category]").value="Tools"');
 await h.action("bi-sales-detail:2026-12-17");
 assert.deepEqual(salesDetailReads(h)[0].query,{date:"2026-12-17",category:"Seeds",limit:"25"});
 assert.equal(salesDetailReads(h)[0].method,"GET");
 const markup=salesDetailMarkup(h);
 assert.match(markup,/ORD-0201/);assert.match(markup,/Rice &lt;unsafe&gt;/);assert.match(markup,/₱125\.00/);assert.match(markup,/₱250\.00/);
 assert.match(markup,/Reconciled to selected daily total/);
 assert.doesNotMatch(markup,/<unsafe>|NaN/);
 await h.action("bi-sales-close");assert.equal(salesDetailMarkup(h),"");
 await assert.rejects(h.action("bi-sales-detail:2026-12-18"),/Select a completion date/);
 assert.equal(salesDetailReads(h).length,1);
 for(const role of ["admin","staff","farmer"]){
  const a=await harness(role);
  if(role==="admin")assert.doesNotMatch(await openSalesDetail(a),/bi-sales-detail:/);
  await assert.rejects(a.action("bi-sales-detail:2026-12-17"),/unavailable for your role|current verified Sales report/);
  assert.equal(salesDetailReads(a).length,0);
 }
});

test("sales detail rejects wrong scope, duplicate, stale totals, unsafe shape and private fields",async()=>{
 const h=await harness("manager");await openSalesDetail(h);
 for(const [label,fixture] of [
  ["scope",{...salesDetailFixture,store_id:2}],
  ["category",{...salesDetailFixture,category:"Tools"}],
  ["date",{...salesDetailFixture,date:"2026-12-18"}],
  ["wrong filter scope",{...salesDetailFixture,limit:50}],
  ["wrong initial cursor",{...salesDetailFixture,before_id:501}],
  ["invalid next cursor",{...salesDetailFixture,next_before_id:501}],
  ["zero count",{...salesDetailFixture,count:0}],
  ["changed daily sales",{...salesDetailFixture,sales:25001}],
  ["changed daily units",{...salesDetailFixture,units:3}],
  ["private envelope field",{...salesDetailFixture,contact:"private contact"}],
  ["wrong line store",{...salesDetailFixture,items:[{...salesDetailLine,store_id:2}]}],
  ["wrong line day",{...salesDetailFixture,items:[{...salesDetailLine,date:"2026-12-18"}]}],
  ["wrong line category",{...salesDetailFixture,items:[{...salesDetailLine,category:"Tools"}]}],
  ["duplicate",{...salesDetailFixture,items:[salesDetailLine,salesDetailLine]}],
  ["unreconciled",{...salesDetailFixture,items:[{...salesDetailLine,returned:2}]}],
  ["invalid return",{...salesDetailFixture,items:[{...salesDetailLine,returned:4}]}],
  ["private extra field",{...salesDetailFixture,items:[{...salesDetailLine,contact:"private contact"}]}],
  ["unsafe price",{...salesDetailFixture,items:[{...salesDetailLine,price:Number.MAX_SAFE_INTEGER+1}]}],
  ["missing rows",{...salesDetailFixture,items:[]}]
 ]){
  h.fixture.salesDetail=fixture;await h.action("bi-sales-detail:2026-12-17");
  assert.match(salesDetailMarkup(h),/Sales detail unavailable/,label);
  assert.doesNotMatch(salesDetailMarkup(h),/ORD-0201|Reconciled to selected daily total|private contact/,label);
 }
 h.fixture.salesDetailStatus=503;h.fixture.salesDetail={detail:"Unavailable"};await h.action("bi-sales-detail:2026-12-17");
 assert.match(salesDetailMarkup(h),/Retry sales detail/);
 h.fixture.salesDetailStatus=200;h.fixture.salesDetail=salesDetailFixture;
 await h.action("bi-sales-retry");assert.match(salesDetailMarkup(h),/Reconciled/);
});

test("sales detail ignores duplicate clicks and obsoleted responses across close, tabs, refresh and session change",async()=>{
 const h=await harness("manager");await openSalesDetail(h);h.fixture.salesDetail=salesDetailFixture;
 for(const change of [()=>h.action("bi-sales-close"),()=>h.action("bi-tab:orders"),()=>h.render("Reports"),()=>h.run('token="new-session"')]){
  h.run('token="test-only";state.biTab="sales"');await openSalesDetail(h);
  h.fixture.holdSalesDetail=true;
  const before=salesDetailReads(h).length,flight=h.action("bi-sales-detail:2026-12-17");
  await new Promise(setImmediate);
  await h.action("bi-sales-detail:2026-12-17");
  assert.equal(salesDetailReads(h).length,before+1);
  await change();const markup=salesDetailMarkup(h);
  h.fixture.releaseSalesDetail();await flight;
  assert.equal(salesDetailMarkup(h),markup);assert.doesNotMatch(markup,/Reconciled/);
 }
});

// More than the legacy 500-line cap, including fully returned test rows;
// verify exact descending cursors and row/page/cumulative sums.
const highVolumeSalesLines=Array.from({length:526},(_,i)=>({...salesDetailLine,order_id:1001+i,line_id:2001+i,listing_id:3001+i,
 name:"Sales item "+i+(i===525?" <unsafe>":""),sku:"SALE-"+String(i).padStart(3,"0"),qty:3,returned:i%4,price:1200+i}));
async function openHighVolumeSales(h,rows=highVolumeSalesLines){
 h.fixture.salesDetail=null;h.fixture.salesDetailRows=rows;
 const sales=rows.reduce((n,x)=>n+(x.qty-x.returned)*x.price,0),units=rows.reduce((n,x)=>n+x.qty-x.returned,0);
 h.fixture.dashboardReport={sales,trend:[{date:"2026-12-17",sales,units}]};
 h.run('state.biTab="sales"');
 return openSalesDetail(h);
}
test("sales detail supports over 500 lines with exact applied filters and bounded descending pages",async()=>{
 const h=await harness("manager");await openHighVolumeSales(h);
 h.run('document.querySelector("#biReportFilters [name=category]").value="Tools"');
 await h.action("bi-sales-detail:2026-12-17");
 const q={date:"2026-12-17",category:"Seeds",limit:"25"};
 assert.deepEqual(salesDetailReads(h).at(-1).query,q);
 assert.match(salesDetailMarkup(h),/25 lines on this page · 526 current matching lines/);
 assert.match(salesDetailMarkup(h),/SALE-525/);assert.match(salesDetailMarkup(h),/Sales item 525 &lt;unsafe&gt;/);
 assert.doesNotMatch(salesDetailMarkup(h),/SALE-500|<unsafe>|Reconciled to selected daily total/);
 assert.match(salesDetailMarkup(h),/Current matching daily total/);
 for(let page=1;page<=21;page++){
  if(page===21){
   h.fixture.modifySalesDetail=p=>({...p,items:[{...p.items[0],price:p.items[0].price-1}]});
   await h.action("bi-sales-older");assert.match(salesDetailMarkup(h),/Sales detail unavailable/);assert.doesNotMatch(salesDetailMarkup(h),/SALE-000/);
   h.fixture.modifySalesDetail=null;await h.action("bi-sales-retry");
  }else await h.action("bi-sales-older");
  assert.deepEqual(salesDetailReads(h).at(-1).query,{...q,before_id:String(2527-page*25)});
  assert.match(salesDetailMarkup(h),new RegExp(page===21?"1 lines? on this page · 526 current matching lines":"25 lines on this page · 526 current matching lines"));
  if(page<21){assert.match(salesDetailMarkup(h),/Current matching daily total/);assert.doesNotMatch(salesDetailMarkup(h),/Visited pages reconcile/);}
 }
 assert.match(salesDetailMarkup(h),/Visited pages reconcile to selected daily total/);
 assert.match(salesDetailMarkup(h),/SALE-000/);
 assert.doesNotMatch(salesDetailMarkup(h),/SALE-525|data-act="bi-sales-older"/);
 await h.action("bi-sales-newest");assert.deepEqual(salesDetailReads(h).at(-1).query,q);assert.match(salesDetailMarkup(h),/SALE-525/);
 await h.action("bi-sales-close");assert.equal(salesDetailMarkup(h),"");
 assert.ok(salesDetailReads(h).every(r=>r.method==="GET"));
});
test("paged sales detail rejects malformed partial pages and preserves exact retry cursor and prior scope",async()=>{
 const h=await harness("manager");await openHighVolumeSales(h);
 for(const modify of [p=>({...p,next_before_id:999}),p=>({...p,next_before_id:null}),p=>({...p,count:2}),
  p=>({...p,items:p.items.slice(1)}),p=>({...p,items:[p.items[0],...p.items.slice(0,24)]}),
  p=>({...p,items:[{...p.items[0],qty:100000},...p.items.slice(1)]}),
  p=>({...p,items:[{...p.items[0],price:1000000000},...p.items.slice(1)]}),
  p=>({...p,items:[{...p.items[0],order_id:p.items[1].order_id,listing_id:p.items[1].listing_id},...p.items.slice(1)]}),
  p=>({...p,items:[...p.items].reverse()})]){
  h.fixture.modifySalesDetail=modify;await h.action("bi-sales-detail:2026-12-17");
  assert.match(salesDetailMarkup(h),/Sales detail unavailable/);assert.doesNotMatch(salesDetailMarkup(h),/SALE-525|Current matching daily total/);
 }
 h.fixture.modifySalesDetail=null;await h.action("bi-sales-retry");assert.match(salesDetailMarkup(h),/SALE-525/);
 h.fixture.salesDetailStatus=503;await h.action("bi-sales-older");assert.match(salesDetailMarkup(h),/Retry sales detail/);
 h.fixture.salesDetailStatus=200;await h.action("bi-sales-retry");assert.equal(salesDetailReads(h).at(-1).query.before_id,"2502");assert.match(salesDetailMarkup(h),/SALE-500/);
 h.fixture.modifySalesDetail=p=>({...p,count:p.count+1});
 await h.action("bi-sales-older");assert.match(salesDetailMarkup(h),/Sales detail unavailable/);assert.doesNotMatch(salesDetailMarkup(h),/SALE-475/);
 h.fixture.modifySalesDetail=null;await h.action("bi-sales-retry");assert.equal(salesDetailReads(h).at(-1).query.before_id,"2477");assert.match(salesDetailMarkup(h),/SALE-475/);
});
test("pending older sales pages cannot load into closed, rerendered, replaced-session or switched section detail",async()=>{
 const h=await harness("manager");
 for(const change of [()=>h.action("bi-sales-close"),()=>h.action("bi-tab:orders"),()=>h.render("Reports"),()=>h.run('token="new-session"')]){
  h.run('token="test-only"');await openHighVolumeSales(h);await h.action("bi-sales-detail:2026-12-17");
  const n=salesDetailReads(h).length;h.fixture.holdSalesDetail=true;const flight=h.action("bi-sales-older");
  await new Promise(setImmediate);await h.action("bi-sales-older");assert.equal(salesDetailReads(h).length,n+1);
  await change();const html=salesDetailMarkup(h);h.fixture.releaseSalesDetail();await flight;
  assert.equal(salesDetailMarkup(h),html);assert.doesNotMatch(html,/SALE-500/);
 }
});

const supplierLookupReads=h=>h.requests.filter(r=>r.endpoint==="/suppliers/creation-receipt");
async function uncertainSupplierAfterReload(h){
 await openSupplierWrite(h,false);
 h.fixture.rawSupplierAck=true;supplierAck(h,{id:304},[supplier,supplierCreated]);
 await sendSupplier(h,supplierCreateValues);
 const saved=JSON.parse(h.storage.get("agri_pending_supplier_create"));
 h.run('state={};user={...user};++renderId');await h.render("Suppliers");return saved;
}
test("supplier receipt resolves a lost creation response without re-entering private details or posting again",async()=>{
 const h=await harness("manager"),saved=await uncertainSupplierAfterReload(h);
 assert.match(h.context.lastMarkup,/Check creation receipt/);
 assert.equal(supplierLookupReads(h).length,0);
 assert.equal(supplierWrites(h).length,1);
 h.fixture.supplierLookup={id:304,request_key:saved.idem};h.fixture.supplierLookupStatus=200;
 const before=h.requests.length;
 await h.action("mg-supplier-receipt");
 const req=supplierLookupReads(h)[0];
 assert.equal(req.method,"GET");assert.deepEqual(req.query,{});assert.equal(req.body,undefined);assert.equal(req.headers["Idempotency-Key"],saved.idem);
 assert.ok(h.requests.slice(before).findIndex(x=>x.endpoint==="/suppliers")>h.requests.slice(before).findIndex(x=>x.endpoint==="/suppliers/creation-receipt"));
 assert.match(h.context.lastMarkup,/Original creation receipt verified against a fresh store directory/);
 assert.match(h.context.lastMarkup,/original submitted values have not been verified/);
 assert.equal(supplierPending(h).payload,null);assert.equal(supplierPending(h).ackId,304);
 assert.match(h.context.lastMarkup,/I reviewed supplier records/);
 assert.doesNotMatch(supplierToast(h),supplierSuccess);
 const stored=JSON.parse(h.storage.get("agri_pending_supplier_create"));
 assert.deepEqual(stored,{...saved,ackId:304});assert.ok(!("receiptVerified" in stored));
 await h.action("mg-supplier-reviewed");
 assert.ok(!supplierPending(h));assert.ok(!h.storage.has("agri_pending_supplier_create"));
 assert.equal(supplierWrites(h).length,1);
});
test("supplier receipt rejects unknown, mismatched, previously existing and unverified references",async()=>{
 const h=await harness("manager"),saved=await uncertainSupplierAfterReload(h);
 await h.action("mg-supplier-receipt");
 assert.match(h.context.lastMarkup,/No accessible creation receipt was found/);
 assert.match(h.context.lastMarkup,/does not prove the original creation failed/);
 assert.doesNotMatch(h.context.lastMarkup,/I reviewed supplier records/);
 h.fixture.supplierLookupStatus=200;
 for(const ack of [{id:304,request_key:"wrong"},{id:301,request_key:saved.idem},{id:999,request_key:saved.idem},{id:304,request_key:saved.idem,contact:"private"},{id:304}]){
  h.fixture.supplierLookup=ack;await h.action("mg-supplier-receipt");
  assert.match(h.context.lastMarkup,/Creation receipt could not be verified/);
  assert.doesNotMatch(h.context.lastMarkup,/I reviewed supplier records|Original creation receipt verified/);
  assert.equal(supplierPending(h).ackId,undefined);
 }
 h.fixture.supplierLookup={id:304,request_key:saved.idem};
 h.fixture.holdSupplierLookup=true;
 const flight=h.action("mg-supplier-receipt");await new Promise(setImmediate);
 h.fixture.suppliers=[supplier,{...supplierCreated,store_id:2}];h.fixture.releaseSupplierLookup();
 try{await flight;}catch(err){assert.match(err.message,/Supplier data unavailable/);}
 assert.equal(supplierPending(h).ackId,undefined);
 h.fixture.suppliers=[supplier,supplierCreated];await h.render("Suppliers");
 await assert.rejects(h.action("mg-supplier-reviewed"),/Review supplier records first/);
 assert.equal(supplierWrites(h).length,1);
});
test("supplier receipt ignores concurrent duplicate checks and responses from stale navigation or sessions",async()=>{
 const h=await harness("manager"),saved=await uncertainSupplierAfterReload(h);
 h.fixture.supplierLookup={id:304,request_key:saved.idem};h.fixture.supplierLookupStatus=200;
 h.fixture.holdSupplierLookup=true;const flight=h.action("mg-supplier-receipt");await new Promise(setImmediate);
 await assert.rejects(h.action("mg-supplier-receipt"),/Review supplier records first/);
 await assert.rejects(h.action("mg-supplier-reenter"),/Review supplier records first/);
 await h.render("Overview");h.fixture.releaseSupplierLookup();await flight;
 assert.equal(supplierLookupReads(h).length,1);assert.equal(supplierPending(h).ackId,undefined);
 await h.render("Suppliers");h.fixture.holdSupplierLookup=true;
 const old=h.action("mg-supplier-receipt");await new Promise(setImmediate);
 h.run('clearSession();user={...fixtureUser};token="new-session";state={};');h.fixture.releaseSupplierLookup();await old;
 assert.ok(!supplierPending(h));assert.ok(!h.storage.has("agri_pending_supplier_create"));
 assert.equal(supplierWrites(h).length,1);
});

const receiptEvidencePanel=h=>h.run('document.querySelector("#procurementReceiptEvidence").innerHTML');
const receiptEvidenceLedger=h=>h.requests.filter(r=>r.endpoint==="/inventory/101/movements");
const receiptMovement={id:88,listing_id:101,created:date,kind:"Receipt",delta:2,source:"REC-601",actor:"QA receiver",reason:"QA reason"};
test("manager and staff verify exact receipt posting using fresh scoped PO and ledger reads only",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role);
  const markup=await h.action("po:401");
  assert.match(markup,/Verify stock posting for REC-601/);
  assert.equal(receiptEvidenceLedger(h).length,0);
  h.fixture.ledgerMovements=[receiptMovement,{...receiptMovement,id:87,source:"REC-600",delta:2,reason:"Unrelated receipt"}];
  const start=h.requests.length;
  await h.action("po-receipt-evidence:601");
  const evidence=receiptEvidencePanel(h);
  assert.match(evidence,/Verified matching stock movement/);
  assert.match(evidence,/Movement reference<\/dt><dd>#88/);
  assert.match(evidence,/Stock movement<\/dt><dd>\+2/);
  assert.match(evidence,/Accepted units<\/dt><dd>2/);
  assert.match(evidence,/Rejected units<\/dt><dd>1/);
  assert.doesNotMatch(evidence,/REC-600|Unrelated receipt|Unit cost|Ordered cost|lot balance.*verified/);
  const reads=h.requests.slice(start);
  assert.deepEqual(reads.map(r=>[r.endpoint,r.method,r.query]),[["/purchase-orders/401","GET",{}],["/inventory/101/movements","GET",{}]]);
  await h.action("po-receipt-evidence-close");
  assert.equal(receiptEvidencePanel(h),"");
  assert.equal(h.run('document.querySelector("#procurementReceiptEvidence").hidden'),true);
  await assert.rejects(h.action("po-receipt-evidence:600"),/Open a verified recorded receipt/);
  assert.equal(receiptEvidenceLedger(h).length,1);
 }
 for(const role of ["farmer","admin"]){
  const h=await harness(role);
  try{await h.action("po-receipt-evidence:601");}catch{}
  assert.equal(receiptEvidenceLedger(h).length,0);
 }
});
test("posting evidence refuses missing, duplicate, foreign, wrong-kind, wrong-quantity or mismatched receipt data",async()=>{
 const h=await harness("manager");
 await h.action("po:401");
 for(const rows of [[],[{...receiptMovement,delta:3}],[{...receiptMovement,kind:"Adjustment"}],
  [{...receiptMovement,listing_id:102}],[{...receiptMovement,reason:"wrong reason"}],
  [receiptMovement,{...receiptMovement,id:87}],[{...receiptMovement,source:"REC-600"}],
  [{...receiptMovement,created:"invalid"}],null]){
  h.fixture.ledgerMovements=rows;
  await h.action("po-receipt-evidence:601");
  assert.match(receiptEvidencePanel(h),/Stock posting could not be verified/);
  assert.doesNotMatch(receiptEvidencePanel(h),/Verified matching stock movement|#88/);
 }
 h.fixture.ledgerFailure=true;
 await h.action("po-receipt-evidence:601");
 assert.match(receiptEvidencePanel(h),/Stock posting could not be verified/);
 h.fixture.ledgerFailure=false;
 h.fixture.ledgerMovements=[receiptMovement];
 const before=receiptEvidenceLedger(h).length;
 h.fixture.poDetails={401:{...po,receipt_history:[{...po.receipt_history[0],lot:"Changed metadata"}]}};
 await h.action("po-receipt-evidence:601");
 assert.equal(receiptEvidenceLedger(h).length,before);
 assert.match(receiptEvidencePanel(h),/Stock posting could not be verified/);
 h.fixture.poDetails={401:{...po,store_id:2}};
 await h.action("po-receipt-evidence:601");
 assert.equal(receiptEvidenceLedger(h).length,before);
 assert.match(receiptEvidencePanel(h),/Stock posting could not be verified/);
 h.fixture.poDetails={401:po};await h.action("po-receipt-evidence:601");
 assert.match(receiptEvidencePanel(h),/Verified matching stock movement/);
 h.fixture.poDetails={401:{...po,received:1,outstanding:4,history_reconciled:false}};
 assert.doesNotMatch(await h.action("po:401"),/Verify stock posting for REC/);
 await assert.rejects(h.action("po-receipt-evidence:601"),/Open a verified recorded receipt/);
});
test("rejection-only receipt confirms no matching listing movement but does not infer lot balances",async()=>{
 const h=await harness("staff");
 h.fixture.poDetails={401:poDetailFixture("staff",{received:0,outstanding:5,receipt_history:[{...po.receipt_history[0],accepted:0,rejected:1}]})};
 await h.action("po:401");h.fixture.ledgerMovements=[{...receiptMovement,source:"REC-600"}];
 await h.action("po-receipt-evidence:601");
 assert.match(receiptEvidencePanel(h),/Verified no movement with this receipt reference in the current listing ledger/);
 assert.match(receiptEvidencePanel(h),/None \(rejection-only receipt\)/);
 assert.match(receiptEvidencePanel(h),/does not establish a current lot balance/);
 h.fixture.ledgerMovements=[receiptMovement];
 await h.action("po-receipt-evidence:601");
 assert.match(receiptEvidencePanel(h),/Stock posting could not be verified/);
 assert.doesNotMatch(receiptEvidencePanel(h),/Verified no movement/);
});
test("receipt posting check is duplicate-safe and obsolete PO, close and session responses cannot render evidence",async()=>{
 for(const change of [h=>h.action("po-receipt-evidence-close"),h=>h.action("po:402"),h=>h.run('token="replacement-session"')]){
  const h=await harness("manager");await h.action("po:401");h.fixture.ledgerMovements=[receiptMovement];h.fixture.holdLedger=true;
  const flight=h.action("po-receipt-evidence:601");await new Promise(setImmediate);
  await h.action("po-receipt-evidence:601");
  assert.equal(receiptEvidenceLedger(h).length,1);
  await change(h);const markup=receiptEvidencePanel(h);
  h.fixture.releaseLedger();await flight;
  assert.equal(receiptEvidencePanel(h),markup);assert.doesNotMatch(markup,/Verified matching stock movement/);
 }
 const h=await harness("manager");await h.action("po:401");h.fixture.holdPoDetail=true;
 const delayed=h.action("po-receipt-evidence:601");await new Promise(setImmediate);await h.action("po:402");
 h.fixture.releasePoDetail();await delayed;assert.equal(receiptEvidenceLedger(h).length,0);
 const m=await harness("manager"),second={...po.receipt_history[0],id:602,accepted:1,rejected:0,lot:"Other"};
 m.fixture.poDetails={401:{...po,received:3,outstanding:2,receipt_history:[second,...po.receipt_history]}};
 await m.action("po:401");m.fixture.ledgerMovements=[receiptMovement];m.fixture.holdLedger=true;
 const old=m.action("po-receipt-evidence:601");await new Promise(setImmediate);
 m.fixture.ledgerMovements=[{...receiptMovement,id:89,source:"REC-602",delta:1},receiptMovement];
 await m.action("po-receipt-evidence:602");
 const latest=receiptEvidencePanel(m);assert.match(latest,/REC-602/);assert.match(latest,/#89/);
 m.fixture.releaseLedger();await old;assert.equal(receiptEvidencePanel(m),latest);
});

const receiptLotRows=Array.from({length:26},(_,i)=>({id:800+i,po_id:401,store_id:1,listing_id:101,
 accepted:i===25?0:2,rejected:i===25?1:0,lot:i===0?"Old lot":i===24?"Lot <unsafe>":"",expiry:i===25?"":i===24?"2027-02-01":"2027-03-01",created:date}));
const lotReads=h=>h.requests.filter(x=>x.endpoint==="/inventory/101/receipt-lots");
const lotPanel=h=>h.run('document.querySelector("#mg-lot-history").innerHTML');
const lotDate=(h,v)=>h.run('document.querySelector("#mg-lot-expiry").value='+JSON.stringify(v));
test("receipt lot history is explicit, scoped, paged, filtered and escaped for manager and staff",async()=>{
 for(const role of ["manager","staff"]){
  const h=await harness(role);h.fixture.lotRows=receiptLotRows;
  await stockLedgerDirect(h);assert.equal(lotReads(h).length,0);lotDate(h,"");
  await h.action("mg-lot-apply");
  assert.deepEqual(lotReads(h).at(-1).query,{limit:"25"});
  assert.match(lotPanel(h),/REC-825/);assert.match(lotPanel(h),/Lot &lt;unsafe&gt;/);assert.match(lotPanel(h),/Not recorded/);
  assert.doesNotMatch(lotPanel(h),/REC-800|Unit cost|<unsafe>/);
  lotDate(h,"2027-02-01");await h.action("mg-lot-older");
  assert.deepEqual(lotReads(h).at(-1).query,{limit:"25",before_id:"801"});
  assert.match(lotPanel(h),/REC-800/);assert.doesNotMatch(lotPanel(h),/REC-825/);
  await h.action("mg-lot-apply");assert.deepEqual(lotReads(h).at(-1).query,{limit:"25",expiry_through:"2027-02-01"});
  assert.match(lotPanel(h),/REC-824/);assert.doesNotMatch(lotPanel(h),/REC-825|REC-800/);
  assert.match(lotPanel(h),/data-act="po:401"/);
  lotDate(h,"2027-01-01");await h.action("mg-lot-apply");assert.match(lotPanel(h),/No matching recorded receipts/);
  await h.action("mg-lot-reset");assert.match(lotPanel(h),/REC-825/);
  assert.ok(h.requests.every(r=>r.method==="GET"));
 }
});
test("receipt lot history fails closed on invalid rows and envelopes and retries the exact page",async()=>{
 const h=await harness("staff");h.fixture.lotRows=receiptLotRows;await stockLedgerDirect(h);lotDate(h,"");
 for(const mutate of [p=>({...p,store_id:2}),p=>({...p,items:[{...p.items[0],listing_id:999}]}),
  p=>({...p,items:[{...p.items[0],cost:12345}]}),p=>({...p,items:[{...p.items[0],expiry:"2027-02-30"}]}),
  p=>({...p,items:[p.items[0],p.items[0]]}),p=>({...p,next_before_id:999})]){
  h.fixture.modifyLotResponse=mutate;await h.action("mg-lot-apply");assert.match(lotPanel(h),/Receipt lot history unavailable/);
  assert.doesNotMatch(lotPanel(h),/REC-825|12345/);
 }
 h.fixture.modifyLotResponse=null;h.fixture.lotFailure=true;lotDate(h,"2027-02-01");
 await h.action("mg-lot-apply");assert.match(lotPanel(h),/Retry receipt history/);
 assert.doesNotMatch(lotPanel(h),/Sensitive synthetic error/);
 h.fixture.lotFailure=false;lotDate(h,"");await h.action("mg-lot-retry");
 assert.deepEqual(lotReads(h).at(-1).query,{limit:"25",expiry_through:"2027-02-01"});
 assert.match(lotPanel(h),/REC-824/);
});
test("superseded receipt history results cannot overwrite the active filter",async()=>{
 const h=await harness("manager");h.fixture.lotRows=receiptLotRows;await stockLedgerDirect(h);lotDate(h,"");
 h.fixture.holdLot=true;const pending=h.action("mg-lot-apply");await new Promise(setImmediate);
 assert.equal(typeof h.fixture.releaseLot,"function");
 await h.action("mg-lot-apply");assert.equal(lotReads(h).length,1);
 lotDate(h,"2027-02-01");await h.action("mg-lot-apply");assert.match(lotPanel(h),/REC-824/);
 h.fixture.releaseLot();await pending;assert.doesNotMatch(lotPanel(h),/REC-825/);
 assert.match(lotPanel(h),/Recorded expiry on or before 2027-02-01/);
});

const orderDetailFixtureRows=Array.from({length:26},(_,i)=>({id:800+i,store_id:1,status:"Ready",date:"2026-12-17"}));
const orderDetailPanel=h=>h.run('document.querySelector("#biOrderDetail").innerHTML');
const orderDetailReads=h=>h.requests.filter(r=>r.endpoint==="/reports/order-detail");
async function openOrderStatusDetail(h){
 h.fixture.orderDetailRows=orderDetailFixtureRows;
 h.fixture.dashboardReport={orders:[{status:"Ready",count:26}]};
 h.run('state.biTab="orders";state.biRequestedFilters={start:"2026-12-01",end:"2026-12-31",category:"Seeds"}');
 return await h.render("Reports");
}
test("manager order status drill-through preserves applied dates/category and cursor, without private details",async()=>{
 const h=await harness("manager");assert.match(await openOrderStatusDetail(h),/View orders with status Ready/);
 assert.equal(orderDetailReads(h).length,0);
 h.run('document.querySelector("#biReportFilters [name=category]").value="Tools"');
 await h.action("bi-order-detail:Ready");
 const q={start:"2026-12-01",end:"2026-12-31",category:"Seeds",status:"Ready",limit:"25"};
 assert.deepEqual(orderDetailReads(h).at(-1).query,q);
 assert.match(orderDetailPanel(h),/ORD-0825/);assert.doesNotMatch(orderDetailPanel(h),/ORD-0800/);
 assert.match(orderDetailPanel(h),/25 references on this page · 26 current matching orders/);
 assert.match(orderDetailPanel(h),/data-act="order:825"/);assert.match(orderDetailPanel(h),/not a frozen snapshot/);
 await h.action("bi-order-older");assert.deepEqual(orderDetailReads(h).at(-1).query,{...q,before_id:"801"});
 assert.match(orderDetailPanel(h),/ORD-0800/);assert.doesNotMatch(orderDetailPanel(h),/ORD-0825|Older matching orders/);
 await h.action("bi-order-newest");assert.deepEqual(orderDetailReads(h).at(-1).query,q);assert.match(orderDetailPanel(h),/ORD-0825/);
 await h.action("bi-order-close");assert.equal(orderDetailPanel(h),"");
 await assert.rejects(h.action("bi-order-detail:Cancelled"),/Select a status/);
 assert.ok(h.requests.every(x=>x.method==="GET"));
 for(const role of ["admin","staff","farmer"]){
  const x=await harness(role);if(role==="admin")assert.doesNotMatch(await openOrderStatusDetail(x),/bi-order-detail:/);
  await assert.rejects(x.action("bi-order-detail:Ready"),/current verified Orders/);
  assert.equal(orderDetailReads(x).length,0);
 }
});
test("order status drill-through rejects changed count, foreign/malformed rows and cursor and permits exact retry",async()=>{
 const h=await harness("manager");await openOrderStatusDetail(h);
 for(const modify of [p=>({...p,count:27}),p=>({...p,category:"Tools"}),p=>({...p,store_id:2}),p=>({...p,items:[...p.items.slice(0,24),{...p.items[24],contact:"private marker"}]}),
  p=>({...p,items:[...p.items.slice(0,24),{...p.items[24],date:"2026-12-32"}]}),p=>({...p,items:[...p.items.slice(0,24),{...p.items[24],store_id:2}]}),p=>({...p,items:[p.items[0],...p.items.slice(0,24)]}),p=>({...p,next_before_id:null}),p=>({...p,next_before_id:999})]){
  h.fixture.modifyOrderDetail=modify;await h.action("bi-order-detail:Ready");
  assert.match(orderDetailPanel(h),/Order detail unavailable/);assert.doesNotMatch(orderDetailPanel(h),/ORD-0825|private marker|current matching orders/);
 }
 h.fixture.modifyOrderDetail=null;await h.action("bi-order-retry");assert.match(orderDetailPanel(h),/ORD-0825/);
 h.fixture.orderDetailStatus=503;await h.action("bi-order-older");assert.match(orderDetailPanel(h),/Retry order detail/);
 h.fixture.orderDetailStatus=200;await h.action("bi-order-retry");assert.equal(orderDetailReads(h).at(-1).query.before_id,"801");
 assert.match(orderDetailPanel(h),/ORD-0800/);
});
test("order status detail suppresses duplicate and obsolete requests on tab changes, refresh, close and replacement session",async()=>{
 const h=await harness("manager");
 for(const change of [()=>h.action("bi-order-close"),()=>h.action("bi-tab:sales"),()=>h.render("Reports"),()=>h.run('token="another-session"')]){
  h.run('token="test-only"');await openOrderStatusDetail(h);
  h.fixture.holdOrderDetail=true;const n=orderDetailReads(h).length,flight=h.action("bi-order-detail:Ready");
  await new Promise(setImmediate);await h.action("bi-order-detail:Ready");assert.equal(orderDetailReads(h).length,n+1);
  await change();const html=orderDetailPanel(h);h.fixture.releaseOrderDetail();await flight;assert.equal(orderDetailPanel(h),html);assert.doesNotMatch(html,/ORD-0825/);
 }
});

const purchaseDetailFixtureRows=Array.from({length:26},(_,i)=>({id:800+i,store_id:1,status:"Partial",date:"2026-12-17",listing_id:101+i,sku:"SKU-"+i+(i===25?" <unsafe>":""),category:"Seeds",unit:i%2?"kg":"bag",ordered:5,received:2}));
const purchaseDetailPanel=h=>h.run('document.querySelector("#biPurchaseDetail").innerHTML');
const purchaseDetailReads=h=>h.requests.filter(r=>r.endpoint==="/reports/procurement-detail");
async function openPurchaseStatusDetail(h,rows=purchaseDetailFixtureRows){
 h.fixture.purchaseDetailRows=rows;
 h.fixture.dashboardReport={procurement:[{status:"Partial",count:rows.length,ordered:rows.reduce((n,x)=>n+x.ordered,0),received:rows.reduce((n,x)=>n+x.received,0)}]};
 h.run('state.biTab="purchasing";state.biRequestedFilters={start:"2026-12-01",end:"2026-12-31",category:"Seeds"}');
 return await h.render("Reports");
}
test("manager procurement drill-through uses applied filters and cursor, actual quantities and listing units",async()=>{
 const h=await harness("manager");assert.match(await openPurchaseStatusDetail(h),/View purchase orders with status Partial/);
 assert.equal(purchaseDetailReads(h).length,0);
 h.run('document.querySelector("#biReportFilters [name=category]").value="Tools"');
 await h.action("bi-purchase-detail:Partial");
 const q={start:"2026-12-01",end:"2026-12-31",category:"Seeds",status:"Partial",limit:"25"};
 assert.deepEqual(purchaseDetailReads(h).at(-1).query,q);
 assert.match(purchaseDetailPanel(h),/PO-0825/);assert.doesNotMatch(purchaseDetailPanel(h),/PO-0800|<unsafe>/);
 assert.match(purchaseDetailPanel(h),/SKU-25 &lt;unsafe&gt;/);assert.match(purchaseDetailPanel(h),/kg/);
 assert.match(purchaseDetailPanel(h),/25 references on this page · 26 current matching purchase orders/);
 assert.match(purchaseDetailPanel(h),/130 ordered · 52 accepted · 78 outstanding/);
 assert.match(purchaseDetailPanel(h),/data-act="po:825"/);assert.match(purchaseDetailPanel(h),/not a frozen snapshot/);
 await h.action("bi-purchase-older");assert.deepEqual(purchaseDetailReads(h).at(-1).query,{...q,before_id:"801"});
 assert.match(purchaseDetailPanel(h),/PO-0800/);assert.doesNotMatch(purchaseDetailPanel(h),/PO-0825|Older matching purchase orders/);
 await h.action("bi-purchase-newest");assert.deepEqual(purchaseDetailReads(h).at(-1).query,q);assert.match(purchaseDetailPanel(h),/PO-0825/);
 await h.action("bi-purchase-close");assert.equal(purchaseDetailPanel(h),"");
 await assert.rejects(h.action("bi-purchase-detail:Draft"),/Select a status/);
 assert.ok(h.requests.every(x=>x.method==="GET"));
 for(const role of ["admin","staff","farmer"]){
  const x=await harness(role);if(role==="admin")assert.doesNotMatch(await openPurchaseStatusDetail(x),/bi-purchase-detail:/);
  await assert.rejects(x.action("bi-purchase-detail:Partial"),/current verified Purchasing/);
  assert.equal(purchaseDetailReads(x).length,0);
 }
});
test("procurement detail rejects changed totals, fields, invalid quantities and complete-page mismatch; retries exact cursor",async()=>{
 const h=await harness("manager");await openPurchaseStatusDetail(h);
 for(const modify of [p=>({...p,count:27}),p=>({...p,ordered:131}),p=>({...p,received:53}),p=>({...p,store_id:2}),
  p=>({...p,items:[{...p.items[0],cost:987654321},...p.items.slice(1)]}),
  p=>({...p,items:[{...p.items[0],category:"Tools"},...p.items.slice(1)]}),
  p=>({...p,items:[{...p.items[0],received:6},...p.items.slice(1)]}),
  p=>({...p,items:[{...p.items[0],ordered:1000},...p.items.slice(1)]}),
  p=>({...p,items:[{...p.items[0],received:5},...p.items.slice(1)]}),
  p=>({...p,items:[{...p.items[0],store_id:2},...p.items.slice(1)]}),p=>({...p,next_before_id:999})]){
  h.fixture.modifyPurchaseDetail=modify;await h.action("bi-purchase-detail:Partial");
  assert.match(purchaseDetailPanel(h),/Purchase order detail unavailable/);assert.doesNotMatch(purchaseDetailPanel(h),/PO-0825|987654321|130 ordered/);
 }
 h.fixture.modifyPurchaseDetail=null;await h.action("bi-purchase-retry");assert.match(purchaseDetailPanel(h),/PO-0825/);
 h.fixture.purchaseDetailStatus=503;await h.action("bi-purchase-older");assert.match(purchaseDetailPanel(h),/Retry purchase order detail/);
 h.fixture.purchaseDetailStatus=200;await h.action("bi-purchase-retry");assert.equal(purchaseDetailReads(h).at(-1).query.before_id,"801");
 assert.match(purchaseDetailPanel(h),/PO-0800/);
 await openPurchaseStatusDetail(h,[purchaseDetailFixtureRows[0]]);
 h.fixture.modifyPurchaseDetail=p=>({...p,items:[{...p.items[0],ordered:4,received:1}]});
 await h.action("bi-purchase-detail:Partial");assert.match(purchaseDetailPanel(h),/Purchase order detail unavailable/);
 h.fixture.modifyPurchaseDetail=null;await h.action("bi-purchase-retry");assert.match(purchaseDetailPanel(h),/PO-0800/);
});
test("procurement detail suppresses duplicate and obsolete requests on section changes, refresh, close and session change",async()=>{
 const h=await harness("manager");
 for(const change of [()=>h.action("bi-purchase-close"),()=>h.action("bi-tab:orders"),()=>h.render("Reports"),()=>h.run('token="another-session"')]){
  h.run('token="test-only"');await openPurchaseStatusDetail(h);
  h.fixture.holdPurchaseDetail=true;const n=purchaseDetailReads(h).length,flight=h.action("bi-purchase-detail:Partial");
  await new Promise(setImmediate);await h.action("bi-purchase-detail:Partial");assert.equal(purchaseDetailReads(h).length,n+1);
  await change();const html=purchaseDetailPanel(h);h.fixture.releasePurchaseDetail();await flight;assert.equal(purchaseDetailPanel(h),html);assert.doesNotMatch(html,/PO-0825/);
 }
});

const movementDetailFixtureRows=Array.from({length:26},(_,i)=>({id:800+i,store_id:1,listing_id:101+i,sku:"MOVE-SKU-"+i+(i===25?" <unsafe>":""),category:"Seeds",unit:"bag",kind:"Adjustment",date:"2026-12-17",delta:i%2===0?5:-2}));
const movementDetailPanel=h=>h.run('document.querySelector("#biMovementDetail").innerHTML');
const movementDetailReads=h=>h.requests.filter(r=>r.endpoint==="/reports/movement-detail");
async function openMovementDetail(h,rows=movementDetailFixtureRows){
 h.fixture.movementDetailRows=rows;
 const inbound=rows.reduce((n,x)=>n+Math.max(x.delta,0),0),outbound=rows.reduce((n,x)=>n+Math.max(-x.delta,0),0);
 h.fixture.movements=[{category:"Seeds",unit:"bag",kind:"Adjustment",count:rows.length,inbound,outbound,net:inbound-outbound}];
 h.run('state.biTab="movements";state.biRequestedFilters={start:"2026-12-01",end:"2026-12-31",category:"Seeds"}');
 return await h.render("Reports");
}
test("manager movement detail preserves applied group/date filters and pages signed ledger quantities",async()=>{
 const h=await harness("manager");assert.match(await openMovementDetail(h),/bi-movement-detail:0/);
 assert.equal(movementDetailReads(h).length,0);
 h.run('document.querySelector("#biReportFilters [name=category]").value="Tools"');
 await h.action("bi-movement-detail:0");
 const q={start:"2026-12-01",end:"2026-12-31",category:"Seeds",group_category:"Seeds",unit:"bag",kind:"Adjustment",limit:"25"};
 assert.deepEqual(movementDetailReads(h).at(-1).query,q);
 assert.match(movementDetailPanel(h),/MOVE-SKU-25 &lt;unsafe&gt;/);assert.doesNotMatch(movementDetailPanel(h),/MOVE-SKU-0(?:<| )|<unsafe>/);
 assert.match(movementDetailPanel(h),/25 references on this page · 26 current matching movements/);
 assert.match(movementDetailPanel(h),/65 inbound · 26 outbound · 39 net/);
 await h.action("bi-movement-older");assert.deepEqual(movementDetailReads(h).at(-1).query,{...q,before_id:"801"});
 assert.match(movementDetailPanel(h),/MOVE-SKU-0/);assert.doesNotMatch(movementDetailPanel(h),/MOVE-SKU-25/);
 await h.action("bi-movement-newest");assert.deepEqual(movementDetailReads(h).at(-1).query,q);assert.match(movementDetailPanel(h),/MOVE-SKU-25/);
 await h.action("bi-movement-close");assert.equal(movementDetailPanel(h),"");
 assert.ok(h.requests.every(x=>x.method==="GET"));
 for(const role of ["admin","staff","farmer"]){
  const x=await harness(role);if(role==="admin")assert.doesNotMatch(await openMovementDetail(x),/bi-movement-detail:/);
  await assert.rejects(x.action("bi-movement-detail:0"));
  assert.equal(movementDetailReads(x).length,0);
 }
});
test("movement detail rejects changed totals, private fields, wrong scope, invalid deltas and cursor; retries exact page",async()=>{
 const h=await harness("manager");await openMovementDetail(h);
 for(const modify of [p=>({...p,count:27}),p=>({...p,inbound:66,net:40}),p=>({...p,outbound:27,net:38}),p=>({...p,net:40}),p=>({...p,store_id:2}),p=>({...p,group_category:"Tools"}),
  p=>({...p,items:[{...p.items[0],actor:"private marker"},...p.items.slice(1)]}),
  p=>({...p,items:[{...p.items[0],unit:"kg"},...p.items.slice(1)]}),
  p=>({...p,items:[{...p.items[0],store_id:2},...p.items.slice(1)]}),
  p=>({...p,items:[{...p.items[0],delta:0.5},...p.items.slice(1)]}),
  p=>({...p,items:[{...p.items[0],delta:-1000},...p.items.slice(1)]}),
  p=>({...p,items:[p.items[0],...p.items.slice(0,24)]}),
  p=>({...p,next_before_id:999})]){
  h.fixture.modifyMovementDetail=modify;await h.action("bi-movement-detail:0");
  assert.match(movementDetailPanel(h),/unavailable/i);assert.doesNotMatch(movementDetailPanel(h),/MOVE-SKU-25|private marker|65 inbound/);
 }
 h.fixture.modifyMovementDetail=null;await h.action("bi-movement-retry");assert.match(movementDetailPanel(h),/MOVE-SKU-25/);
 h.fixture.movementDetailStatus=503;await h.action("bi-movement-older");assert.match(movementDetailPanel(h),/Retry/i);
 h.fixture.movementDetailStatus=200;await h.action("bi-movement-retry");assert.equal(movementDetailReads(h).at(-1).query.before_id,"801");
 assert.match(movementDetailPanel(h),/MOVE-SKU-0/);
 await openMovementDetail(h,[movementDetailFixtureRows[0]]);
 h.fixture.modifyMovementDetail=p=>({...p,items:[{...p.items[0],delta:4}]});
 await h.action("bi-movement-detail:0");assert.match(movementDetailPanel(h),/unavailable/i);
 h.fixture.modifyMovementDetail=null;await h.action("bi-movement-retry");assert.match(movementDetailPanel(h),/MOVE-SKU-0/);
});
test("movement details suppress duplicate and obsolete responses on close, tab change, refresh and session replacement",async()=>{
 const h=await harness("manager");
 for(const change of [()=>h.action("bi-movement-close"),()=>h.action("bi-tab:orders"),()=>h.render("Reports"),()=>h.run('token="another-session"')]){
  h.run('token="test-only"');await openMovementDetail(h);
  h.fixture.holdMovementDetail=true;const n=movementDetailReads(h).length,flight=h.action("bi-movement-detail:0");
  await new Promise(setImmediate);await h.action("bi-movement-detail:0");assert.equal(movementDetailReads(h).length,n+1);
  await change();const html=movementDetailPanel(h);h.fixture.releaseMovementDetail();await flight;assert.equal(movementDetailPanel(h),html);assert.doesNotMatch(html,/MOVE-SKU-25/);
 }
});
