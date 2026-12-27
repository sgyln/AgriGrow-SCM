"use strict";
// Only known role-specific locations are accepted from the URL. The APIs
// still enforce record access. Deep links use public identifiers, not data.
const routeSlug=p=>p.toLowerCase().replaceAll(" ","-");
const navDefault=()=>user?.role==="farmer"?"Browse":"Overview";
function navParent(){
 if(["Product detail"].includes(page))return "Browse";
 if(["Checkout","Order confirmation"].includes(page))return "Cart";
 if(["Order detail","Order action"].includes(page))return "Orders";
 if(["Purchase order draft","Purchase order detail","Purchase order approval","Purchase order document","Goods receipt","Receipt confirmation"].includes(page))return "Purchase orders";
 if(["Inventory detail","Stock adjustment"].includes(page))return state.management?.origin==="Adjustment review"&&manager()?"Adjustment review":state.management?.origin==="Stock alerts"?"Stock alerts":"Inventory";
 if(["Listing detail","Listing form"].includes(page))return "Catalog";
 if(["Supplier detail","Supplier form"].includes(page))return "Suppliers";
 if(["Store detail","Store form","Store status"].includes(page))return "Stores";
 if(["Account detail","Account form","Account status"].includes(page))return user?.role==="admin"?"Users":"Staff";
 if(page==="Audit detail")return "Audit";
 return page;
}
function routePath(){
 let id=null;
 if(page==="Product detail")id=state.farmer?.productId;
 else if(["Order detail","Order action"].includes(page))id=state.orderWorkspace?.orderId;
 else if(page==="Order confirmation")id=state.farmer?.confirmation?.id;
 else if(["Purchase order detail","Purchase order approval","Purchase order document","Goods receipt","Receipt confirmation"].includes(page))id=state.procurementId;
 else if(["Inventory detail","Stock adjustment","Listing detail","Listing form","Supplier detail","Supplier form","Store detail","Store status","Account detail","Account status","Audit detail"].includes(page))id=state.management?.selected;
 const slug=page==="Inventory detail"&&manager()&&state.management?.origin==="Adjustment review"?"adjustment-ledger":routeSlug(page);
 return "#/"+slug+(Number.isSafeInteger(Number(id))&&Number(id)>0?"/"+Number(id):"");
}
function applyRoute(hash){
 if(!user)return false;
 const parts=String(hash||"").match(/^#\/([a-z-]+)(?:\/(\d+))?$/);
 if(!parts)return false;
 const slug=parts[1], id=Number(parts[2]), valid=Number.isSafeInteger(id)&&id>0;
 const base=navs().flatMap(x=>x[1]).find(x=>routeSlug(x)===slug);
 if(base){page=base;return true}
 if(user.role==="farmer"){
  if(slug==="product-detail"&&valid){farmerState().productId=id;page="Product detail";return true}
  if(slug==="checkout"){page="Checkout";return true}
  if(slug==="order-confirmation"&&valid){orderUIState().orderId=id;page="Order detail";return true}
 }
 if(["farmer","manager","staff"].includes(user.role)&&["order-detail","order-action"].includes(slug)&&valid){const v=orderUIState();v.orderId=id;v.action=null;v.lineId=null;page="Order detail";return true}
 if(["manager","staff"].includes(user.role)){
  if(["purchase-order-detail","purchase-order-approval","goods-receipt","receipt-confirmation"].includes(slug)&&valid){state.procurementId=id;page="Purchase order detail";return true}
  if(slug==="purchase-order-document"&&valid&&manager()){state.procurementId=id;page="Purchase order document";return true}
  if(slug==="purchase-order-draft"&&manager()){page="Purchase order draft";return true}
  if(["inventory-detail","stock-adjustment"].includes(slug)&&valid){const v=managementState();v.selected=id;v.origin="Inventory";page="Inventory detail";return true}
  if(manager()){
   if(slug==="adjustment-ledger"&&valid){const v=managementState();v.selected=id;v.origin="Adjustment review";mgClearMovementFilters();page="Inventory detail";return true}
   if(["listing-detail","listing-form"].includes(slug)){if(valid){managementState().selected=id;page="Listing detail";return true}if(slug==="listing-form"){managementState().selected=null;page="Listing form";return true}}
   if(slug==="supplier-detail"&&valid){managementState().selected=id;page="Supplier detail";return true}
   if(slug==="supplier-form"){managementState().selected=valid?id:null;page=valid?"Supplier detail":"Supplier form";return true}
  }
 }
 if(user.role==="admin"&&slug==="store-form"){page="Stores";return true}
 if(["manager","admin"].includes(user.role)&&slug==="account-form"){page=user.role==="admin"?"Users":"Staff";return true}
 if(user.role==="admin"&&["store-detail","store-status"].includes(slug)&&valid){managementState().selected=id;page="Store detail";return true}
 if(["manager","admin"].includes(user.role)&&["account-detail","account-status","audit-detail"].includes(slug)&&valid){managementState().selected=id;page=slug==="audit-detail"?"Audit detail":"Account detail";return true}
 return false;
}
function syncRoute(replace=false){
 if(!user||typeof window==="undefined"||typeof history==="undefined")return;
 const path=routePath();if(window.location.hash===path)return;
 // The link encodes the view only; a hard reload of a write operation returns to details.
 (replace?history.replaceState:history.pushState).call(history,null,"",path);
}
function clearRoute(){
 if(typeof history!=="undefined"&&typeof window!=="undefined"&&window.location.hash)history.replaceState(null,"",window.location.pathname+window.location.search);
}
function bindRouteNavigation(){
 if(typeof window==="undefined")return;
 window.addEventListener("popstate",()=>{
  if(!user){if(publicView)renderPublicRoute(window.location.hash,true);return;}
  if(dialog.open)dialog.close();
  if(!applyRoute(window.location.hash))page=navDefault();
  syncRoute(true);render(true,true);
 });
 window.addEventListener("hashchange",()=>{if(!user&&publicView)renderPublicRoute(window.location.hash,true);});
}
