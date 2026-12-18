"use strict";

/* Farmer portal: public listings and the authenticated farmer's own order.
 * The API remains authoritative for prices, availability and submission.
 * Only an outstanding attempt's key and public cart metadata survive reload;
 * contact and address are never written to browser storage here. */
function farmerState(){
 const f=state.farmer||(state.farmer={filters:{query:"",category:"",store:"",stock:"all"},draft:{fulfillment:"Pickup",payment_method:"Cash",contact:"",address:""},loadedPending:false});
 if(!f.loadedPending){
  f.loadedPending=true;
  try{
   const p=JSON.parse(sessionStorage.getItem("agri_pending_checkout:"+user.id)||"null");
   if(p&&typeof p.key==="string"&&p.key.length>0&&p.key.length<=150&&Array.isArray(p.items)&&p.items.length>0&&p.items.length<=100&&p.items.every(x=>Number.isInteger(x.id)&&Number.isInteger(x.store_id)&&Number.isInteger(x.qty)&&x.qty>0&&Number.isInteger(x.price)&&x.price>=0&&x.store_id===p.items[0].store_id)){
    f.pending={key:p.key,items:p.items,fulfillment:p.fulfillment==="Delivery"?"Delivery":"Pickup",payment_method:p.payment_method==="Bank transfer"?"Bank transfer":"Cash",restored:true};
    cart=p.items.map(x=>({...x}));
   }
  }catch{/* A malformed or unavailable storage entry is not a valid attempt. */}
 }
 return f;
}
function farmerKeepAttempt(p){
 const f=farmerState();f.pending=p;
 // Persist only necessary metadata for recovery with the same key after reload.
 const items=p.items.map(({id,store_id,sku,name,category,unit,price,available,store_name,qty})=>({id,store_id,sku,name,category,unit,price,available,store_name,qty}));
 try{sessionStorage.setItem("agri_pending_checkout:"+user.id,JSON.stringify({key:p.key,items,fulfillment:p.fulfillment,payment_method:p.payment_method}));f.recoveryPersistenceFailed=false;}catch{f.recoveryPersistenceFailed=true;/* Exact retry remains available for this running session. */}
}
function farmerClearAttempt(){
 farmerState().pending=null;
 try{sessionStorage.removeItem("agri_pending_checkout:"+user.id);}catch{/* Memory state is still cleared. */}
}
const farmerCount=()=>cart.reduce((n,x)=>n+x.qty,0);
const farmerTotal=()=>cart.reduce((n,x)=>n+x.qty*x.price,0);
const farmerSymbol=c=>({"Seeds":"🌱","Fertilizers":"🌿","Tools":"🛠","Equipment":"⚙"})[c]||"🌾";
function farmerVisual(x,large=false){
 return '<div class="farmer-product-visual'+(large?' farmer-product-visual-large':'')+'" aria-hidden="true"><span>'+farmerSymbol(x.category)+'</span></div>';
}
function farmerPendingBanner(){
 const p=farmerState().pending;
 return p?'<div class="farmer-notice farmer-attention" role="status"><div><strong>Previous order submission not yet resolved</strong><p>Retry the same request to avoid placing a duplicate order.</p>'+(farmerState().recoveryPersistenceFailed?'<p>Browser recovery storage is unavailable. Keep this tab open until the request is resolved.</p>':"")+'</div>'+btn("Recover order","checkout","secondary")+'</div>':"";
}
async function farmerLoadListings(){
 const ver=renderId,owner=user.id;const result=await api("/listings");
 if(ver!==renderId||!user||user.id!==owner)return false;
 state.products=result;return true;
}
function farmerListing(id){return (state.products||[]).find(x=>x.id===Number(id));}
function farmerConflicts(){
 return cart.map(x=>{const live=farmerListing(x.id);return {item:x,live,unavailable:!live||live.store_id!==x.store_id,shortage:!!live&&x.qty>live.available,changed:!!live&&x.price!==live.price};});
}
function farmerHasConflicts(){return farmerConflicts().some(x=>x.unavailable||x.shortage||x.changed);}
function farmerProductCards(items){
 const locked=!!farmerState().pending;
 if(!items.length)return '<section class="card farmer-empty"><h2>No matching products</h2><p class="muted">Try another search, category, store or stock filter.</p>'+btn("Clear filters","farmer-clear-filters","secondary")+'</section>';
 return '<div class="farmer-grid">'+items.map(x=>'<article class="card farmer-product">'+farmerVisual(x)+'<div class="farmer-product-meta"><span class="muted">'+e(x.category)+'</span>'+pill(x.available>0?"In stock":"Out of stock")+'</div><h2>'+e(x.name)+'</h2><p class="muted">'+e(x.store_name)+' · '+e(x.unit)+'</p><div class="farmer-price-row"><strong>'+money(x.price)+'</strong><small>'+fmt(x.available)+' available</small></div><div class="farmer-product-actions">'+btn("Details","productdetail:"+x.id,"secondary","Details for "+x.name)+'<button type="button" data-act="add:'+e(x.id)+'" aria-label="Add '+e(x.name)+' to cart" '+(x.available>0&&!locked?"":"disabled")+'>Add to cart</button></div></article>').join("")+'</div>';
}
function farmerFilteredProducts(){
 const f=farmerState().filters,q=f.query.trim().toLowerCase();
 return (state.products||[]).filter(x=>(!q||[x.name,x.sku,x.store_name].some(v=>String(v||"").toLowerCase().includes(q)))&&(!f.category||x.category===f.category)&&(!f.store||String(x.store_id)===f.store)&&(f.stock==="all"||x.available>0));
}
function farmerBrowseView(){
 const f=farmerState().filters, all=state.products||[], result=farmerFilteredProducts(), categories=[...new Set(all.map(x=>x.category))].sort();
 const stores=[...new Map(all.map(x=>[x.store_id,x.store_name])).entries()].sort((x,y)=>String(x[1]).localeCompare(String(y[1])));
 return title("Browse farm supplies","Find products from participating agricultural stores.",btn("View cart ("+farmerCount()+")","nav:Cart"))+farmerPendingBanner()+
 '<div class="farmer-browse card"><div class="farmer-filter-grid" id="farmerFilters">'+
 field("Search products or SKU","farmerQuery","search",f.query,'id="farmerSearch" placeholder="Search products…" autocomplete="off"')+
 select("Category","farmerCategory",[["","All categories"],...categories],f.category)+
 select("Store","farmerStore",[["","All stores"],...stores],f.store)+
 select("Availability","farmerStock",[["all","All stock"],["in","In stock only"]],f.stock)+
 '</div><div class="farmer-results"><span id="farmerCount" role="status">'+fmt(result.length)+' products found</span>'+btn("Clear filters","farmer-clear-filters","secondary")+'</div></div><div id="farmerProducts">'+farmerProductCards(result)+'</div>';
}
function farmerDetailView(){
 const f=farmerState(),x=farmerListing(f.productId);
 if(!x)return title("Product unavailable","This listing is no longer available.",btn("Back to browse","nav:Browse","secondary"))+'<div class="card empty">Choose another product from the catalog.</div>';
 const existing=cart.find(i=>i.id===x.id)?.qty||0,remaining=Math.max(0,x.available-existing),locked=!!f.pending;
 return title(x.name,x.category,btn("Back to browse","nav:Browse","secondary"))+farmerPendingBanner()+
 '<div class="farmer-detail card">'+farmerVisual(x,true)+'<div class="farmer-detail-copy"><div class="farmer-product-meta"><span class="muted">'+e(x.store_name)+'</span>'+pill(x.available>0?"In stock":"Out of stock")+'</div><div class="farmer-detail-price">'+money(x.price)+' <small>/ '+e(x.unit)+'</small></div><dl class="farmer-facts"><div><dt>SKU</dt><dd>'+e(x.sku)+'</dd></div><div><dt>Store</dt><dd>'+e(x.store_name)+'</dd></div><div><dt>Unit / pack</dt><dd>'+e(x.unit)+'</dd></div><div><dt>Available stock</dt><dd>'+fmt(x.available)+'</dd></div></dl>'+(existing?'<p class="muted">'+fmt(existing)+' already in your cart.</p>':"")+
 (remaining&&!locked?'<div class="farmer-detail-buy">'+field("Quantity","farmerQty","number","1",'id="farmerQty" min="1" max="'+remaining+'" step="1" required')+btn("Add to cart","farmer-detail-add:"+x.id)+'</div>':'<p class="farmer-notice">'+(locked?"Resolve the previous order first.":remaining===0&&existing?"Available stock is already in your cart.":"This product is out of stock.")+'</p>')+
 btn("View cart ("+farmerCount()+")","nav:Cart","secondary")+'</div></div>';
}
function farmerSummary(label,action,extra=""){
 return '<aside class="card farmer-summary"><h2>'+e(label)+'</h2><div class="lineitem"><span>Items</span><strong>'+fmt(farmerCount())+'</strong></div><div class="lineitem"><span>Product subtotal</span><strong>'+money(farmerTotal())+'</strong></div><p class="muted">Delivery charges, if applicable, are confirmed by the store. No payment is collected on this site.</p>'+extra+action+'</aside>';
}
function farmerCartView(){
 const f=farmerState(),pending=!!f.pending;
 let html=title("Your cart","Review your items and quantities.",btn("Continue browsing","nav:Browse","secondary"))+farmerPendingBanner();
 if(!cart.length)return html+'<section class="card farmer-empty"><h2>Your cart is empty</h2><p class="muted">Browse agricultural supplies to start an order.</p>'+btn("Browse products","nav:Browse")+'</section>';
 const conflicts=farmerConflicts();
 const hasConflicts=conflicts.some(x=>x.changed||x.shortage||x.unavailable);
 return html+'<div class="farmer-split"><section class="card farmer-rows"><div class="sectionhead"><div><h2>'+e(cart[0].store_name)+'</h2><p>One store per order</p></div><span class="pill">'+fmt(cart.length)+' products</span></div>'+
 conflicts.map(({item:x,live,changed,shortage,unavailable})=>{
  const available=live?.available||0;
  return '<article class="farmer-cart-row">'+farmerVisual(x)+'<div class="farmer-cart-copy"><h3>'+e(x.name)+'</h3><p class="muted">'+e(x.sku)+' · '+e(x.unit)+'</p><strong>'+money(x.price)+'</strong><div class="farmer-row-issues">'+
   (unavailable?'<p class="error">This listing is no longer available. Remove it to continue.</p>':shortage?'<p class="error">Only '+fmt(available)+' currently available. Reduce your quantity.</p>':"")+
   (changed&&!unavailable?'<p class="error">Current price: '+money(live.price)+'.</p>'+(!pending?btn("Accept updated price","farmer-accept-price:"+x.id,"secondary"):""):"")+'</div></div>'+
   '<div class="farmer-cart-controls"><div class="farmer-quantity"><button type="button" class="secondary" data-act="decrement:'+x.id+'" aria-label="Decrease '+e(x.name)+' quantity" '+(pending?"disabled":"")+'>−</button><strong>'+fmt(x.qty)+'</strong><button type="button" class="secondary" data-act="increment:'+x.id+'" aria-label="Increase '+e(x.name)+' quantity" '+(pending||unavailable||x.qty>=available?"disabled":"")+'>+</button></div><strong>'+money(x.qty*x.price)+'</strong><button type="button" class="farmer-text-button" data-act="remove:'+x.id+'" aria-label="Remove '+e(x.name)+'" '+(pending?"disabled":"")+'>Remove</button></div></article>';
 }).join("")+'</section>'+
 farmerSummary("Order summary",pending?btn("Recover order","checkout"):('<button type="button" data-act="checkout" '+(hasConflicts?"disabled":"")+'>Proceed to checkout</button>'),hasConflicts&&!pending?'<p class="error">Resolve price or stock changes before checkout.</p>':"")+'</div>';
}
function farmerCheckoutView(){
 const f=farmerState(),p=f.pending,values=p?.payload||p||f.draft;
 let html=title(p?"Recover your order":"Checkout",p?"Confirm the result of your previous submission.":"Choose fulfillment and payment, then submit your order.",btn("Back to cart","reviewcart","secondary"));
 if(!cart.length)return html+'<section class="card farmer-empty"><h2>Nothing to checkout</h2>'+btn("Browse products","nav:Browse")+'</section>';
 if(!p&&farmerHasConflicts())return html+'<section class="card farmer-empty"><h2>Review changes in your cart</h2><p>Prices or availability changed. Review the latest details before placing the order.</p>'+btn("Review cart","reviewcart")+'</section>';
 if(p)html+='<section class="farmer-notice farmer-attention" role="status"><div><strong>Waiting for order confirmation</strong><p>'+(p.payload?"Retry the original request. Do not place a new order.":"Re-enter the same contact and delivery address originally submitted. The same request key will be reused; a different request will not create another order if the first succeeded.")+'</p>'+(f.recoveryPersistenceFailed?'<p>Browser recovery storage is unavailable. Keep this tab open until the request is resolved.</p>':"")+'</div>'+btn("View my orders","nav:Orders","secondary")+'</section>';
 return html+'<form id="farmerCheckoutForm" class="farmer-split"><div class="farmer-checkout-main"><section class="card farmer-checkout-card"><h2>Fulfillment</h2><div class="farmer-radio-row">'+
 ['Pickup','Delivery'].map(v=>'<label class="farmer-choice"><input type="radio" name="fulfillment" value="'+v+'" '+(values.fulfillment===v?"checked":"")+(p?" disabled":"")+'><span><strong>'+v+'</strong><small>'+(v==="Pickup"?"Collect from the store":"Arrange delivery with the store")+'</small></span></label>').join("")+'</div>'+
 field("Contact details","contact","text",values.contact||"",'required maxlength="500" autocomplete="tel" placeholder="Phone or other contact"'+(p?.payload?" readonly":""))+
 '<label class="field" id="farmerAddressLabel" '+(values.fulfillment==="Delivery"?"":"hidden")+'>Delivery address<input name="address" maxlength="500" autocomplete="street-address" value="'+e(values.address||"")+'" '+(values.fulfillment==="Delivery"?"required":"disabled")+(p?.payload?" readonly":"")+'></label></section>'+
 '<section class="card farmer-checkout-card"><h2>Payment method</h2><p class="muted">Payment is settled separately with the store.</p><div class="farmer-radio-row">'+
 ['Cash','Bank transfer'].map(v=>'<label class="farmer-choice"><input type="radio" name="payment_method" value="'+v+'" '+(values.payment_method===v?"checked":"")+(p?" disabled":"")+'><span><strong>'+v+'</strong><small>'+(v==="Cash"?"Pay in person":"Arrange an offline transfer")+'</small></span></label>').join("")+'</div></section>'+
 '<section class="card farmer-checkout-card"><h2>Your items · '+e(cart[0].store_name)+'</h2>'+cart.map(x=>'<div class="lineitem"><div><strong>'+e(x.name)+'</strong><p>'+fmt(x.qty)+' × '+money(x.price)+' · '+e(x.unit)+'</p></div><strong>'+money(x.qty*x.price)+'</strong></div>').join("")+'</section></div>'+
 farmerSummary("Order summary",'<button type="submit" '+(p?.inFlight?"disabled":"")+'>'+(p?.inFlight?"Submitting…":p?"Retry order submission":"Submit order")+'</button>','<p class="muted">By submitting, you request the store to confirm product availability and fulfillment.</p><div class="error" id="farmerCheckoutError" role="alert">'+e(f.checkoutError||"")+'</div>')+'</form>';
}
function farmerConfirmationView(){
 const o=farmerState().confirmation;
 if(!o)return title("Order confirmation","View the status of your orders.",btn("My orders","nav:Orders","secondary"))+'<section class="card empty">No recent order confirmation in this session.</section>';
 return '<section class="card farmer-confirmation"><span class="farmer-confirm-icon" aria-hidden="true">✓</span><h1>Order submitted</h1><p>Your order was recorded. The store will confirm it before fulfillment.</p><div class="farmer-confirm-ref"><small>Order reference</small><strong>'+e(orderRef(o.id))+'</strong>'+pill(o.status)+'</div><div class="farmer-confirm-facts"><div><small>Fulfillment</small><strong>'+e(o.fulfillment)+'</strong></div><div><small>Payment</small><strong>'+e(o.payment_method)+'</strong>'+pill(o.payment_status)+'</div><div><small>Order total</small><strong>'+money(o.total)+'</strong></div></div><div class="actions">'+btn("View order","order:"+o.id)+btn("Continue browsing","nav:Browse","secondary")+'</div></section>'+
 '<section class="card"><h2>Order items</h2>'+(o.lines||[]).map(x=>'<div class="lineitem"><div><strong>'+e(x.name)+'</strong><p>'+fmt(x.qty)+' × '+money(x.price)+' · '+e(x.unit)+'</p></div><strong>'+money(x.qty*x.price)+'</strong></div>').join("")+'</section>';
}
async function farmerScreen(){
 if(user?.role!=="farmer")return null;
 farmerState();
 if(page==="Checkout"&&farmerState().pending)return farmerCheckoutView();
 if(["Browse","Product detail","Cart","Checkout"].includes(page)){
  if(!await farmerLoadListings())return "";
  return page==="Browse"?farmerBrowseView():page==="Product detail"?farmerDetailView():page==="Cart"?farmerCartView():farmerCheckoutView();
 }
 if(page==="Order confirmation")return farmerConfirmationView();
 return null;
}
async function farmerGo(next){page=next;await render(true);}
function farmerCheckMutable(){
 if(farmerState().pending)throw Error("Resolve your previous submission before editing the cart.");
}
async function farmerAdd(id,qty=1){
 farmerCheckMutable();const x=farmerListing(id);
 if(!x||!Number.isInteger(qty)||qty<=0)throw Error("Choose a valid product and whole quantity.");
 const existing=cart.find(item=>item.id===x.id);
 if(existing&&existing.price!==x.price)throw Error("Price changed. Review your cart before adding more.");
 if((existing?.qty||0)+qty>x.available)throw Error("Available stock limit reached.");
 if(cart.length&&cart[0].store_id!==x.store_id){
  if(!confirm("Your cart contains products from another store. Clear it and switch stores?"))return;
  cart=[];
 }
 if(existing)existing.qty+=qty;else cart.push({...x,qty});
 toast("Added to cart");await render();
}
async function farmerAction(op,val,other){
 if(user?.role!=="farmer")return false;
 const f=farmerState(),id=Number(val);
 if(op==="productdetail"){f.productId=id;await farmerGo("Product detail");return true;}
 if(op==="farmer-clear-filters"){f.filters={query:"",category:"",store:"",stock:"all"};await farmerGo("Browse");return true;}
 if(op==="farmer-detail-add"){
  const input=document.querySelector("#farmerQty");if(!input||!input.reportValidity())return true;
  await farmerAdd(id,Number(input.value));return true;
 }
 if(op==="add"){await farmerAdd(id);return true;}
 if(op==="reviewcart"){await farmerGo("Cart");return true;}
 if(op==="checkout"){
  if(!cart.length)throw Error("Your cart is empty.");
  f.checkoutError="";await farmerGo("Checkout");return true;
 }
 if(["increment","decrement","remove","farmer-accept-price"].includes(op)){
  farmerCheckMutable();const item=cart.find(x=>x.id===id),live=farmerListing(id);
  if(!item)throw Error("Item not found in your cart.");
  if(op==="increment"){
   if(!live||item.qty>=live.available)throw Error("Available stock limit reached.");
   item.qty++;
  }else if(op==="decrement"){
   if(item.qty>1)item.qty--;else cart=cart.filter(x=>x.id!==id);
  }else if(op==="remove")cart=cart.filter(x=>x.id!==id);
  else{
   if(!live)throw Error("This product is unavailable.");
   item.price=live.price;item.available=live.available;toast("Updated price accepted.");
  }
  await render();return true;
 }
 return false;
}
function farmerRememberDraft(form){
 const f=farmerState();if(f.pending)return;
 const v=Object.fromEntries(new FormData(form));
 f.draft={fulfillment:v.fulfillment||"Pickup",payment_method:v.payment_method||"Cash",contact:v.contact||"",address:form.elements.address.value||""};
}
function farmerDefinitiveRejection(err){
 // These errors occur before an order can be written (or in a rolled-back
 // transaction) under the current API. Unknown/server/transport errors are
 // uncertain and retain the exact attempt key instead of inviting duplicates.
 const msg=String(err?.message||"");
 return ["Cart must contain 1–100 lines","Invalid cart line","Duplicate item","Insufficient available stock","Price changed; review cart","Order total exceeds supported range","Choose fulfillment and offline payment","Record not found"].includes(msg)||((err?.status===422||err?.status===400)&&!msg.includes("Idempotency"));
}
async function farmerSubmitCheckout(ev){
 ev.preventDefault();
 const form=ev.currentTarget,f=farmerState(),existing=f.pending;
 if(form.dataset.busy==="true"||existing?.inFlight||!cart.length)return;
 if(!form.reportValidity())return;
 if(!existing&&farmerHasConflicts()){f.checkoutError="Review stock or price changes in your cart.";await render();return;}
 const v=Object.fromEntries(new FormData(form)),fulfillment=existing?.fulfillment||v.fulfillment,payment_method=existing?.payment_method||v.payment_method;
 const payload=existing?.payload||{store_id:cart[0].store_id,lines:cart.map(x=>({listing_id:x.id,quantity:x.qty,expected_unit_price:x.price})),fulfillment,payment_method,contact:String(v.contact||"").trim(),address:fulfillment==="Delivery"?String(v.address||"").trim():""};
 if(!payload.contact||(payload.fulfillment==="Delivery"&&!payload.address)){const area=form.querySelector("#farmerCheckoutError");area.textContent="Enter your contact details and, for delivery, the address.";return;}
 const currentToken=token,owner=user.id;
 const attempt=existing||{key:key(),items:cart.map(x=>({...x})),fulfillment,payment_method};
 attempt.payload=payload;attempt.inFlight=true;
 farmerKeepAttempt(attempt);
 form.dataset.busy="true";const submit=form.querySelector('button[type="submit"]');submit.disabled=true;submit.textContent="Submitting…";
 const controls=[...form.querySelectorAll("input,select,textarea,button")];for(const c of controls)c.disabled=true;
 try{
  const result=await api("/orders","POST",payload,attempt.key);
  if(!result||!Number.isInteger(result.id)||!Array.isArray(result.lines))throw Error("No valid order confirmation was returned.");
  if(!user||user.id!==owner||token!==currentToken)return;
  farmerClearAttempt();cart=[];f.confirmation=result;f.checkoutError="";f.draft={fulfillment:"Pickup",payment_method:"Cash",contact:"",address:""};
  toast(orderRef(result.id)+" submitted successfully");await farmerGo("Order confirmation");
 }catch(err){
  if(!user||user.id!==owner||token!==currentToken)return;
  if(farmerDefinitiveRejection(err)){
   // Preserve editable form data in memory, clear only this rejected attempt.
   f.draft={fulfillment:payload.fulfillment,payment_method:payload.payment_method,contact:payload.contact,address:payload.address};
   farmerClearAttempt();f.checkoutError=err.message;
  }else{
   // A failed response does not prove a failed transaction. Retain the key.
   attempt.inFlight=false;
   if(String(err.message).includes("Idempotency key already used for different data")){
    // Recovery after reload may have used mistyped contact/address. Let the
    // farmer edit these values and retry the original key, never a new one.
    delete attempt.payload;
    f.checkoutError="The details did not match the original request. Enter the original contact and address, or view your orders.";
   }else f.checkoutError="Order confirmation not received. Retry the same request or view your orders. "+String(err.message||"");
  }
  if(page==="Checkout")await render();else toast("Order response needs review. Open your cart to recover the submission.");
 }
}
function farmerBind(){
 if(user?.role!=="farmer")return;
 if(page==="Browse"){
  const filters=document.querySelector("#farmerFilters");
  if(filters){
   const refresh=()=>{
    const f=farmerState().filters;
    f.query=filters.querySelector('[name="farmerQuery"]').value;
    f.category=filters.querySelector('[name="farmerCategory"]').value;
    f.store=filters.querySelector('[name="farmerStore"]').value;
    f.stock=filters.querySelector('[name="farmerStock"]').value;
    const result=farmerFilteredProducts();document.querySelector("#farmerCount").textContent=fmt(result.length)+" products found";
    document.querySelector("#farmerProducts").innerHTML=farmerProductCards(result);
   };
   filters.addEventListener("input",refresh);filters.addEventListener("change",refresh);
  }
 }
 if(page==="Checkout"){
  const form=document.querySelector("#farmerCheckoutForm");if(!form)return;
  form.addEventListener("submit",farmerSubmitCheckout);
  const update=()=>{
   if(farmerState().pending)return;
   const delivery=form.elements.fulfillment.value==="Delivery",address=form.elements.address;
   document.querySelector("#farmerAddressLabel").hidden=!delivery;address.disabled=!delivery;address.required=delivery;
   farmerRememberDraft(form);
  };
  form.addEventListener("input",update);form.addEventListener("change",update);update();
 }
}
