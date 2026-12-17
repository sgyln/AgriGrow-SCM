"""AgriGrow SCM development MVP. Run uvicorn app:app --reload."""
import os, sqlite3, secrets, hashlib, hmac, json, datetime, csv, io
from pathlib import Path
from contextlib import contextmanager, asynccontextmanager
from typing import Any
from fastapi import FastAPI, HTTPException, Depends, Header, Request
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

ROOT=Path(__file__).parent
DB=Path(os.getenv("AGRIGROW_DB",str(ROOT/"agrigrow.db")))
def now(): return datetime.datetime.now(datetime.timezone.utc).isoformat()
def fail(code,msg): raise HTTPException(code,msg)
def password(p,s=None):
    s=s or secrets.token_hex(16)
    return s+"$"+hashlib.pbkdf2_hmac("sha256",p.encode(),bytes.fromhex(s),600000).hex()
@contextmanager
def db(write=False):
    c=sqlite3.connect(DB,timeout=10); c.row_factory=sqlite3.Row; c.execute("PRAGMA foreign_keys=ON")
    try:
        if write: c.execute("BEGIN IMMEDIATE")
        yield c
        c.commit()
    except: c.rollback(); raise
    finally: c.close()
def rows(c,q,args=()): return [dict(r) for r in c.execute(q,args)]
def one(c,q,args=()): 
    r=c.execute(q,args).fetchone()
    if not r: fail(404,"Record not found")
    return dict(r)
def audit(c,u,scope,entity,ref,action,reason=""):
    c.execute("INSERT INTO audit(store_id,actor,entity,ref,action,reason,created) VALUES(?,?,?,?,?,?,?)",(scope,u["name"],entity,ref,action,reason,now()))
def move(c,u,l,delta,kind,source,reason=""):
    c.execute("UPDATE listings SET on_hand=on_hand+? WHERE id=?",(delta,l["id"]))
    c.execute("INSERT INTO movements(listing_id,delta,kind,source,actor,reason,created) VALUES(?,?,?,?,?,?,?)",(l["id"],delta,kind,source,u["name"],reason,now()))
def notify(c,uid,msg): c.execute("INSERT INTO notifications(user_id,message,created) VALUES(?,?,?)",(uid,msg,now()))
def init():
    DB.parent.mkdir(parents=True,exist_ok=True)
    with db(True) as c:
        c.executescript("""
        CREATE TABLE IF NOT EXISTS stores(id INTEGER PRIMARY KEY,name TEXT NOT NULL,location TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,hash TEXT NOT NULL,role TEXT NOT NULL,store_id INTEGER REFERENCES stores(id),active INTEGER DEFAULT 1);
        CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,user_id INTEGER REFERENCES users(id),expires TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS listings(id INTEGER PRIMARY KEY,store_id INTEGER NOT NULL REFERENCES stores(id),sku TEXT NOT NULL,name TEXT NOT NULL,category TEXT NOT NULL,unit TEXT NOT NULL,price INTEGER CHECK(price>=0),on_hand INTEGER DEFAULT 0 CHECK(on_hand>=0),reserved INTEGER DEFAULT 0 CHECK(reserved>=0 AND reserved<=on_hand),threshold INTEGER DEFAULT 10 CHECK(threshold>=0),active INTEGER DEFAULT 1,UNIQUE(store_id,sku));
        CREATE TABLE IF NOT EXISTS suppliers(id INTEGER PRIMARY KEY,store_id INTEGER REFERENCES stores(id),name TEXT NOT NULL,contact TEXT,lead_days INTEGER CHECK(lead_days>=0),active INTEGER DEFAULT 1);
        CREATE TABLE IF NOT EXISTS pos(id INTEGER PRIMARY KEY,store_id INTEGER REFERENCES stores(id),supplier_id INTEGER REFERENCES suppliers(id),listing_id INTEGER REFERENCES listings(id),qty INTEGER CHECK(qty>0),cost INTEGER CHECK(cost>=0),received INTEGER DEFAULT 0 CHECK(received>=0 AND received<=qty),status TEXT DEFAULT 'Draft',eta TEXT,created TEXT);
        CREATE TABLE IF NOT EXISTS receipts(id INTEGER PRIMARY KEY,po_id INTEGER REFERENCES pos(id),accepted INTEGER CHECK(accepted>=0),rejected INTEGER CHECK(rejected>=0),lot TEXT,expiry TEXT,reason TEXT,created TEXT);
        CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY,store_id INTEGER REFERENCES stores(id),farmer_id INTEGER REFERENCES users(id),status TEXT,fulfillment TEXT,payment_method TEXT,payment_status TEXT DEFAULT 'Unpaid',contact TEXT,address TEXT,total INTEGER,created TEXT,updated TEXT,completed_at TEXT,notes TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS order_lines(id INTEGER PRIMARY KEY,order_id INTEGER REFERENCES orders(id),listing_id INTEGER REFERENCES listings(id),name TEXT,sku TEXT,unit TEXT,qty INTEGER CHECK(qty>0),price INTEGER,returned INTEGER DEFAULT 0 CHECK(returned>=0 AND returned<=qty));
        CREATE TABLE IF NOT EXISTS movements(id INTEGER PRIMARY KEY,listing_id INTEGER REFERENCES listings(id),delta INTEGER,kind TEXT,source TEXT,actor TEXT,reason TEXT,created TEXT);
        CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,store_id INTEGER,actor TEXT,entity TEXT,ref INTEGER,action TEXT,reason TEXT,created TEXT);
        CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY,user_id INTEGER REFERENCES users(id),message TEXT,created TEXT,read INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS idempotency(user_id INTEGER,operation TEXT,key TEXT,fingerprint TEXT,response TEXT,PRIMARY KEY(user_id,operation,key));
        """)
        if c.execute("SELECT COUNT(*) FROM users").fetchone()[0]: return
        c.executemany("INSERT INTO stores(id,name,location) VALUES(?,?,?)",[(1,"AgriGrow Bacolod","Bacolod City"),(2,"Harvest Point","Silay City")])
        for name,email,role,sid in [("Maria Santos","manager@demo.test","manager",1),("Juan Reyes","farmer@demo.test","farmer",None),("Alex Cruz","staff@demo.test","staff",1),("System Admin","admin@demo.test","admin",None),("Lina Flores","manager2@demo.test","manager",2)]:
            c.execute("INSERT INTO users(name,email,hash,role,store_id) VALUES(?,?,?,?,?)",(name,email,password("AgriDemo!2026"),role,sid))
        products=[(1,"SD-001","Hybrid corn seeds","Seeds","bag",75000,120,20),(1,"FT-002","Complete fertilizer 14-14-14","Fertilizers","50 kg bag",185000,45,15),(1,"SD-003","Certified rice seeds","Seeds","20 kg bag",145000,8,15),(1,"TL-004","Garden hand sprayer","Tools","piece",42500,35,10),(1,"FT-005","Organic compost","Fertilizers","25 kg bag",35000,6,10),(1,"IR-006","Drip irrigation kit","Equipment","set",125000,22,5),(2,"SG-001","Vegetable seed mix","Seeds","pack",9500,100,10),(2,"FT-007","Organic fertilizer","Fertilizers","bag",55000,30,10)]
        for p in products:
            cur=c.execute("INSERT INTO listings(store_id,sku,name,category,unit,price,on_hand,threshold) VALUES(?,?,?,?,?,?,?,?)",p)
            c.execute("INSERT INTO movements(listing_id,delta,kind,source,actor,reason,created) VALUES(?,?,?,?,?,?,?)",(cur.lastrowid,p[-2],"Opening","Seed fixture","System","Development data",now()))
        c.executemany("INSERT INTO suppliers(store_id,name,contact,lead_days) VALUES(?,?,?,?)",[(1,"GreenFields Agricultural Supply","Supplier contact pending",5),(1,"Negros Seed Cooperative","Supplier contact pending",7),(2,"Visayas Farm Inputs","Supplier contact pending",4)])
        c.execute("INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,status,eta,created) VALUES(1,1,3,50,110000,'Approved',?,?)",(str(datetime.date.today()+datetime.timedelta(days=5)),now()))
        for i in range(3):
            d=(datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(days=i*2+1)).isoformat()
            o=c.execute("INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,payment_status,total,created,updated,completed_at) VALUES(1,2,'Completed','Pickup','Cash','Paid',?,?,?,?)",(75000*(i+1),d,d,d)).lastrowid
            c.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) VALUES(?,1,'Hybrid corn seeds','SD-001','bag',?,75000)",(o,i+1))
            move(c,{"name":"System"}, {"id":1},-(i+1),"Issue",f"ORD-{o}","Seed fixture")
        o=c.execute("INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,total,created,updated) VALUES(1,2,'Submitted','Pickup','Cash',185000,?,?)",(now(),now())).lastrowid
        c.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) VALUES(?,2,'Complete fertilizer 14-14-14','FT-002','50 kg bag',1,185000)",(o,))
        c.execute("UPDATE listings SET reserved=1 WHERE id=2")
        notify(c,2,"Your demo order has been submitted.")
@asynccontextmanager
async def lifespan(app):
    init(); yield
app=FastAPI(title="AgriGrow SCM",version="0.1.0",lifespan=lifespan)
app.mount("/static",StaticFiles(directory=ROOT/"static"),name="static")
@app.get("/")
def home(): return FileResponse(ROOT/"static/index.html")
def auth(authorization:str|None=Header(None)):
    if not authorization or not authorization.startswith("Bearer "): fail(401,"Sign in required")
    token=hashlib.sha256(authorization[7:].encode()).hexdigest()
    with db() as c:
        r=c.execute("SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>? AND u.active=1",(token,now())).fetchone()
        if not r: fail(401,"Session expired")
        u=dict(r); u.pop("hash"); u["session"]=token; return u
def require(u,*roles):
    if u["role"] not in roles: fail(403,"Access denied")
def store(u): 
    require(u,"manager","staff"); return u["store_id"]
def integer(x,name,minv=0):
    if type(x)!=int or x<minv: fail(422,f"{name} must be a whole number of at least {minv}")
    return x
def string(x,name):
    if not isinstance(x,str) or not x.strip() or len(x)>500: fail(422,f"{name} is required (maximum 500 characters)")
    return x.strip()
def listing(c,id,sid): return one(c,"SELECT *,on_hand-reserved AS available FROM listings WHERE id=? AND store_id=?",(id,sid))
def order(c,id,u):
    if u["role"]=="farmer": o=one(c,"SELECT * FROM orders WHERE id=? AND farmer_id=?",(id,u["id"]))
    else: o=one(c,"SELECT * FROM orders WHERE id=? AND store_id=?",(id,store(u)))
    o["lines"]=rows(c,"SELECT * FROM order_lines WHERE order_id=?",(id,)); return o
def po(c,id,sid): return one(c,"SELECT p.*,l.name AS product,s.name AS supplier FROM pos p JOIN listings l ON l.id=p.listing_id JOIN suppliers s ON s.id=p.supplier_id WHERE p.id=? AND p.store_id=?",(id,sid))
def once(c,u,op,key,payload,fn):
    if not key or len(key)>150: fail(422,"Idempotency-Key required")
    fingerprint=hashlib.sha256(json.dumps(payload,sort_keys=True,separators=(",",":")).encode()).hexdigest()
    prev=c.execute("SELECT * FROM idempotency WHERE user_id=? AND operation=? AND key=?",(u["id"],op,key)).fetchone()
    if prev:
        if prev["fingerprint"]!=fingerprint: fail(409,"Idempotency key already used for different data")
        return json.loads(prev["response"])
    result=fn()
    c.execute("INSERT INTO idempotency VALUES(?,?,?,?,?)",(u["id"],op,key,fingerprint,json.dumps(result)))
    return result
class Credentials(BaseModel):
    email:str
    password:str
@app.post("/api/v1/auth/sign-in")
def signin(data:Credentials):
    with db(True) as c:
        u=c.execute("SELECT * FROM users WHERE email=? AND active=1",(data.email.lower(),)).fetchone()
        if not u or not hmac.compare_digest(u["hash"],password(data.password,u["hash"].split("$")[0])): fail(401,"Invalid credentials")
        token=secrets.token_urlsafe(32)
        c.execute("INSERT INTO sessions VALUES(?,?,?)",(hashlib.sha256(token.encode()).hexdigest(),u["id"],(datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(hours=8)).isoformat()))
        return {"token":token}
@app.post("/api/v1/auth/sign-out")
def signout(u=Depends(auth)):
    with db(True) as c: c.execute("DELETE FROM sessions WHERE token=?",(u["session"],))
    return {"ok":True}
@app.get("/api/v1/me")
def me(u=Depends(auth)):
    u.pop("session")
    if u["store_id"]:
        with db() as c: u["store_name"]=one(c,"SELECT name FROM stores WHERE id=?",(u["store_id"],))["name"]
    return u
@app.get("/api/v1/listings")
def browse(q:str="",category:str="",u=Depends(auth)):
    with db() as c:
        return rows(c,"SELECT l.id,l.store_id,l.sku,l.name,l.category,l.unit,l.price,l.on_hand-l.reserved AS available,s.name AS store_name FROM listings l JOIN stores s ON s.id=l.store_id WHERE l.active=1 AND s.active=1 AND (l.name LIKE ? OR l.sku LIKE ?) AND (?='' OR l.category=?) ORDER BY l.name",("%"+q+"%","%"+q+"%",category,category))
@app.get("/api/v1/inventory")
def inventory(u=Depends(auth)):
    sid=store(u)
    with db() as c: return rows(c,"SELECT *,on_hand-reserved AS available FROM listings WHERE store_id=? ORDER BY name",(sid,))
@app.get("/api/v1/inventory/{id}/movements")
def ledger(id:int,u=Depends(auth)):
    with db() as c:
        listing(c,id,store(u)); return rows(c,"SELECT * FROM movements WHERE listing_id=? ORDER BY id DESC",(id,))
@app.post("/api/v1/listings")
def create_listing(p:dict,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with db(True) as c:
        try:
            id=c.execute("INSERT INTO listings(store_id,sku,name,category,unit,price,threshold) VALUES(?,?,?,?,?,?,?)",(sid,string(p.get("sku"),"SKU"),string(p.get("name"),"Name"),string(p.get("category"),"Category"),string(p.get("unit"),"Unit"),integer(p.get("price"),"Price"),integer(p.get("threshold"),"Threshold"))).lastrowid
        except sqlite3.IntegrityError: fail(409,"SKU already exists")
        audit(c,u,sid,"Listing",id,"Created"); return listing(c,id,sid)
@app.patch("/api/v1/listings/{id}")
def update_listing(id:int,p:dict,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with db(True) as c:
        l=listing(c,id,sid)
        price=integer(p.get("price",l["price"]),"Price"); threshold=integer(p.get("threshold",l["threshold"]),"Threshold")
        active=p.get("active",l["active"])
        if active not in (0,1): fail(422,"Invalid active status")
        c.execute("UPDATE listings SET price=?,threshold=?,active=? WHERE id=?",(price,threshold,active,id))
        audit(c,u,sid,"Listing",id,"Updated"); return listing(c,id,sid)
@app.post("/api/v1/inventory/{id}/adjust")
def adjustment(id:int,p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    require(u,"manager"); sid=store(u)
    with db(True) as c:
        def run():
            l=listing(c,id,sid); delta=p.get("delta")
            if type(delta)!=int or not delta: fail(422,"Enter a nonzero whole quantity")
            reason=string(p.get("reason"),"Reason")
            if l["available"]+delta<0: fail(409,"Adjustment would consume reserved stock")
            move(c,u,l,delta,"Adjustment","Manual",reason); audit(c,u,sid,"Inventory",id,"Adjusted",reason)
            return listing(c,id,sid)
        return once(c,u,f"adjust:{id}",key,p,run)
@app.get("/api/v1/suppliers")
def suppliers(u=Depends(auth)):
    require(u,"manager")
    with db() as c: return rows(c,"SELECT * FROM suppliers WHERE store_id=?",(store(u),))
@app.post("/api/v1/suppliers")
def supplier_create(p:dict,u=Depends(auth)):
    require(u,"manager")
    with db(True) as c:
        id=c.execute("INSERT INTO suppliers(store_id,name,contact,lead_days) VALUES(?,?,?,?)",(store(u),string(p.get("name"),"Name"),str(p.get("contact",""))[:500],integer(p.get("lead_days"),"Lead days"))).lastrowid
        audit(c,u,store(u),"Supplier",id,"Created"); return {"id":id}
@app.get("/api/v1/purchase-orders")
def pos(u=Depends(auth)):
    sid=store(u)
    with db() as c:
        result=rows(c,"SELECT p.*,l.name AS product,l.sku,s.name AS supplier FROM pos p JOIN listings l ON l.id=p.listing_id JOIN suppliers s ON s.id=p.supplier_id WHERE p.store_id=? ORDER BY p.id DESC",(sid,))
        if u["role"]=="staff":
            for r in result:r.pop("cost")
        return result
@app.post("/api/v1/purchase-orders")
def create_po(p:dict,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with db(True) as c:
        supplier=one(c,"SELECT id FROM suppliers WHERE id=? AND store_id=? AND active=1",(p.get("supplier_id"),sid))
        l=listing(c,p.get("listing_id"),sid)
        eta=string(p.get("eta"),"Expected date")
        try: datetime.date.fromisoformat(eta)
        except ValueError: fail(422,"Invalid expected date")
        id=c.execute("INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,eta,created) VALUES(?,?,?,?,?,?,?)",(sid,supplier["id"],l["id"],integer(p.get("qty"),"Quantity",1),integer(p.get("cost"),"Cost"),eta,now())).lastrowid
        audit(c,u,sid,"PO",id,"Drafted"); return po(c,id,sid)
@app.post("/api/v1/purchase-orders/{id}/approve")
def approve(id:int,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with db(True) as c:
        p=po(c,id,sid)
        if p["status"]!="Draft": fail(409,"Only drafts can be approved")
        c.execute("UPDATE pos SET status='Approved' WHERE id=?",(id,)); audit(c,u,sid,"PO",id,"Approved")
        return po(c,id,sid)
@app.post("/api/v1/purchase-orders/{id}/receipts")
def receive(id:int,p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    sid=store(u)
    with db(True) as c:
        def run():
            o=po(c,id,sid)
            if o["status"] not in ("Approved","Partial"): fail(409,"PO is not open for receipt")
            accepted=integer(p.get("accepted"),"Accepted"); rejected=integer(p.get("rejected",0),"Rejected")
            if accepted+rejected==0 or accepted+rejected>o["qty"]-o["received"]: fail(409,"Receipt exceeds outstanding quantity or is empty")
            reason=string(p.get("reason"),"Rejection reason") if rejected else str(p.get("reason",""))
            rid=c.execute("INSERT INTO receipts(po_id,accepted,rejected,lot,expiry,reason,created) VALUES(?,?,?,?,?,?,?)",(id,accepted,rejected,str(p.get("lot","")),str(p.get("expiry","")),reason,now())).lastrowid
            if accepted: move(c,u,listing(c,o["listing_id"],sid),accepted,"Receipt",f"REC-{rid}",reason)
            received=o["received"]+accepted
            c.execute("UPDATE pos SET received=?,status=? WHERE id=?",(received,"Received" if received==o["qty"] else "Partial",id))
            audit(c,u,sid,"PO",id,"Receipt posted",reason); result=po(c,id,sid)
            if u["role"]=="staff": result.pop("cost")
            return result
        return once(c,u,f"receipt:{id}",key,p,run)
@app.get("/api/v1/orders")
def orders(u=Depends(auth)):
    with db() as c:
        if u["role"]=="farmer": ids=rows(c,"SELECT id FROM orders WHERE farmer_id=? ORDER BY id DESC",(u["id"],))
        else: ids=rows(c,"SELECT id FROM orders WHERE store_id=? ORDER BY id DESC",(store(u),))
        return [order(c,x["id"],u) for x in ids]
@app.post("/api/v1/orders")
def submit_order(p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    require(u,"farmer")
    with db(True) as c:
        def run():
            sid=integer(p.get("store_id"),"Store",1)
            one(c,"SELECT id FROM stores WHERE id=? AND active=1",(sid,))
            line_data=p.get("lines")
            if not isinstance(line_data,list) or not line_data or len(line_data)>100: fail(422,"Cart must contain 1–100 lines")
            ls=[]; seen=set(); total=0
            for item in line_data:
                if not isinstance(item,dict): fail(422,"Invalid cart line")
                id=integer(item.get("listing_id"),"Listing",1)
                if id in seen: fail(422,"Duplicate item")
                seen.add(id); l=listing(c,id,sid); qty=integer(item.get("quantity"),"Quantity",1)
                if not l["active"] or l["available"]<qty: fail(409,"Insufficient available stock")
                if l["price"]!=item.get("expected_unit_price"): fail(409,"Price changed; review cart")
                ls.append((l,qty)); total+=l["price"]*qty
            fulfillment=p.get("fulfillment"); payment=p.get("payment_method")
            if fulfillment not in ("Pickup","Delivery") or payment not in ("Cash","Bank transfer"): fail(422,"Choose fulfillment and offline payment")
            contact=string(p.get("contact"),"Contact"); address=string(p.get("address"),"Address") if fulfillment=="Delivery" else ""
            id=c.execute("INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,contact,address,total,created,updated) VALUES(?,?,'Submitted',?,?,?,?,?,?,?)",(sid,u["id"],fulfillment,payment,contact,address,total,now(),now())).lastrowid
            for l,qty in ls:
                c.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) VALUES(?,?,?,?,?,?,?)",(id,l["id"],l["name"],l["sku"],l["unit"],qty,l["price"]))
                c.execute("UPDATE listings SET reserved=reserved+? WHERE id=?",(qty,l["id"]))
            audit(c,u,sid,"Order",id,"Submitted"); notify(c,u["id"],f"Order ORD-{id:04d} submitted.")
            return order(c,id,u)
        return once(c,u,"submit_order",key,p,run)
@app.post("/api/v1/orders/{id}/{action}")
def transition(id:int,action:str,p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    with db(True) as c:
        def run():
            o=order(c,id,u); sid=o["store_id"]; status=o["status"]; target=status; reason=""
            if action=="cancel":
                if status not in ("Submitted","Confirmed","Ready"): fail(409,"Order already issued or closed")
                reason=string(p.get("reason"),"Cancellation reason")
                for l in o["lines"]: c.execute("UPDATE listings SET reserved=reserved-? WHERE id=?",(l["qty"],l["listing_id"]))
                target="Cancelled"
            elif action=="confirm":
                require(u,"manager","staff")
                if status!="Submitted": fail(409,"Invalid status transition")
                target="Confirmed"
            elif action=="prepare":
                require(u,"manager","staff")
                if status!="Confirmed": fail(409,"Invalid status transition")
                target="Ready"
            elif action=="handover":
                require(u,"manager","staff")
                if status!="Ready": fail(409,"Order not ready")
                for l in o["lines"]:
                    c.execute("UPDATE listings SET reserved=reserved-? WHERE id=?",(l["qty"],l["listing_id"]))
                    move(c,u,listing(c,l["listing_id"],sid),-l["qty"],"Issue",f"ORD-{id}",str(p.get("notes","")))
                target="Completed"; reason=str(p.get("notes",""))[:500]
                c.execute("UPDATE orders SET completed_at=?,notes=? WHERE id=?",(now(),reason,id))
            elif action=="payment":
                require(u,"manager","staff")
                if p.get("payment_status") not in ("Paid","Unpaid"): fail(422,"Invalid payment status")
                c.execute("UPDATE orders SET payment_status=? WHERE id=?",(p["payment_status"],id)); reason=p["payment_status"]
            elif action=="return":
                require(u,"manager")
                if status!="Completed": fail(409,"Only completed orders can be returned")
                line=next((l for l in o["lines"] if l["id"]==p.get("line_id")),None)
                if not line: fail(404,"Line not found")
                qty=integer(p.get("qty"),"Accepted quantity",1); reason=string(p.get("reason"),"Return reason")
                if qty>line["qty"]-line["returned"]: fail(409,"Quantity exceeds remaining eligible returns")
                c.execute("UPDATE order_lines SET returned=returned+? WHERE id=?",(qty,line["id"]))
                move(c,u,listing(c,line["listing_id"],sid),qty,"Return",f"ORD-{id}",reason)
            else: fail(404,"Unknown action")
            c.execute("UPDATE orders SET status=?,updated=? WHERE id=?",(target,now(),id))
            audit(c,u,sid,"Order",id,action,reason); notify(c,o["farmer_id"],f"Order ORD-{id:04d}: {action} ({target}).")
            return order(c,id,u)
        return once(c,u,f"order:{id}:{action}",key,p,run)
@app.get("/api/v1/notifications")
def notifications(u=Depends(auth)):
    with db() as c: return rows(c,"SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC",(u["id"],))
@app.post("/api/v1/notifications/read")
def mark_read(u=Depends(auth)):
    with db(True) as c: c.execute("UPDATE notifications SET read=1 WHERE user_id=?",(u["id"],))
    return {"ok":True}
@app.get("/api/v1/audit")
def audits(u=Depends(auth)):
    require(u,"manager","admin")
    with db() as c: return rows(c,"SELECT * FROM audit WHERE store_id=? ORDER BY id DESC LIMIT 300",(store(u),)) if u["role"]=="manager" else rows(c,"SELECT * FROM audit ORDER BY id DESC LIMIT 300")
@app.get("/api/v1/admin/stores")
def admin_stores(u=Depends(auth)):
    require(u,"admin")
    with db() as c: return rows(c,"SELECT * FROM stores")
@app.get("/api/v1/admin/users")
def admin_users(u=Depends(auth)):
    require(u,"admin")
    with db() as c: return rows(c,"SELECT id,name,email,role,store_id,active FROM users")
@app.get("/api/v1/staff")
def staff(u=Depends(auth)):
    require(u,"manager")
    with db() as c: return rows(c,"SELECT id,name,email,role,active FROM users WHERE store_id=?",(store(u),))
@app.post("/api/v1/admin/stores")
def add_store(p:dict,u=Depends(auth)):
    require(u,"admin")
    with db(True) as c:
        id=c.execute("INSERT INTO stores(name,location) VALUES(?,?)",(string(p.get("name"),"Name"),string(p.get("location"),"Location"))).lastrowid
        audit(c,u,id,"Store",id,"Created"); return {"id":id}
def report(c,u,start,end,category):
    require(u,"manager","admin")
    try:
        if datetime.date.fromisoformat(start)>datetime.date.fromisoformat(end): fail(422,"Invalid report date range")
    except ValueError: fail(422,"Invalid report date")
    sid=u["store_id"] if u["role"]=="manager" else None
    w="(? IS NULL OR l.store_id=?) AND (?='' OR l.category=?)"; args=(sid,sid,category,category)
    inv=rows(c,f"SELECT l.id,l.name,l.category,l.on_hand,l.reserved,l.on_hand-l.reserved AS available,l.threshold,l.unit FROM listings l WHERE {w} AND l.active=1",args)
    sales=rows(c,f"""SELECT substr(o.completed_at,1,10) AS date, SUM((ol.qty-ol.returned)*ol.price) AS sales, SUM(ol.qty-ol.returned) AS units FROM orders o JOIN order_lines ol ON ol.order_id=o.id JOIN listings l ON l.id=ol.listing_id WHERE o.status='Completed' AND {w} AND substr(o.completed_at,1,10)>=? AND substr(o.completed_at,1,10)<=? GROUP BY date ORDER BY date""",args+(start,end))
    os=rows(c,"SELECT status,COUNT(*) AS count FROM orders WHERE (? IS NULL OR store_id=?) AND substr(created,1,10)>=? AND substr(created,1,10)<=? AND (?='' OR EXISTS(SELECT 1 FROM order_lines ol JOIN listings l ON l.id=ol.listing_id WHERE ol.order_id=orders.id AND l.category=?)) GROUP BY status",(sid,sid,start,end,category,category))
    procurement=rows(c,f"SELECT p.status,COUNT(*) AS count,SUM(p.qty) AS ordered,SUM(p.received) AS received FROM pos p JOIN listings l ON l.id=p.listing_id WHERE {w} AND substr(p.created,1,10)>=? AND substr(p.created,1,10)<=? GROUP BY p.status",args+(start,end))
    return {"sales":sum(r["sales"] for r in sales),"trend":sales,"inventory":inv,"orders":os,"procurement":procurement,"low_stock":sum(r["available"]<=r["threshold"] for r in inv),"refreshed_at":now(),"start":start,"end":end,"category":category}
@app.get("/api/v1/reports")
def reports(start:str="2000-01-01",end:str="2099-12-31",category:str="",u=Depends(auth)):
    with db() as c: return report(c,u,start,end,category)
@app.get("/api/v1/reports/export")
def export(start:str="2000-01-01",end:str="2099-12-31",category:str="",u=Depends(auth)):
    with db() as c: r=report(c,u,start,end,category)
    stream=io.StringIO(); writer=csv.writer(stream); writer.writerow(["Date","Net sales PHP","Units"])
    for x in r["trend"]:writer.writerow([x["date"],f'{x["sales"]/100:.2f}',x["units"]])
    return StreamingResponse(iter([stream.getvalue()]),media_type="text/csv",headers={"Content-Disposition":"attachment; filename=agrigrow-sales.csv"})
