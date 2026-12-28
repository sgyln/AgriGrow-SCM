"""AgriGrow SCM development MVP. Run uvicorn app:app --reload."""
import os, sqlite3, secrets, hashlib, hmac, json, datetime, csv, io, time, re
from pathlib import Path
from contextlib import contextmanager, asynccontextmanager
from typing import Any
from fastapi import FastAPI, HTTPException, Depends, Header, Request
from fastapi.responses import FileResponse, StreamingResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, Field, ConfigDict
from database import backend, transaction, DatabaseIntegrityError, DatabaseUnavailableError

ROOT=Path(__file__).parent
DB=Path(os.getenv("AGRIGROW_DB",str(ROOT/"agrigrow.db")))
def now(): return datetime.datetime.now(datetime.timezone.utc).isoformat()
def fail(code,msg): raise HTTPException(code,msg)
def password(p,s=None):
    s=s or secrets.token_hex(16)
    return s+"$"+hashlib.pbkdf2_hmac("sha256",p.encode(),bytes.fromhex(s),600000).hex()
@contextmanager
def db(write=False):
    with transaction(DB, write) as c:
        yield c

def insert_id(c, q, args=()):
    return c.execute(q+" RETURNING id",args).fetchone()["id"]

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

def stock_alert_level(row):
    if not row or row["active"]!=1: return 0
    return 2 if row["available"]==0 else 1 if row["available"]<=row["threshold"] else 0

def notify_stock_transition(c,before,after):
    # Only entering a monitored alert band or worsening low -> zero emits an
    # event. Use the committed operation's before/after availability, not an
    # independent stale client read. Call only inside a serialized write.
    level=stock_alert_level(after)
    if level<=stock_alert_level(before): return
    sid=after["store_id"]
    status="Out of stock" if level==2 else "Low stock"
    message=f"Stock alert: {after['name']} ({after['sku']}) — {status}; {after['available']} {after['unit']} available (threshold {after['threshold']})."
    c.execute("""INSERT INTO notifications(user_id,message,created,stock_store_id)
        SELECT u.id,?,?,u.store_id FROM users u JOIN stores s ON s.id=u.store_id
        WHERE u.store_id=? AND u.role IN ('manager','staff') AND u.active=1 AND s.active=1""",
        (message,now(),sid))

def init():
    if backend() == "supabase":
        with db() as c:
            c.execute("SELECT id FROM stores LIMIT 1")
            c.execute("SELECT stock_store_id FROM notifications LIMIT 1")
        return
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
        CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY,user_id INTEGER REFERENCES users(id),message TEXT,created TEXT,read INTEGER DEFAULT 0,stock_store_id INTEGER REFERENCES stores(id));
        CREATE TABLE IF NOT EXISTS idempotency(user_id INTEGER,operation TEXT,key TEXT,fingerprint TEXT,response TEXT,PRIMARY KEY(user_id,operation,key));
        CREATE TABLE IF NOT EXISTS auth_attempts(key TEXT PRIMARY KEY,count INTEGER NOT NULL CHECK(count>=0),window_start INTEGER NOT NULL);
        """)
        if not any(col["name"]=="stock_store_id" for col in c.execute("PRAGMA table_info(notifications)")):
            c.execute("ALTER TABLE notifications ADD COLUMN stock_store_id INTEGER REFERENCES stores(id)")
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
app=FastAPI(title="AgriGrow SCM",version="0.2.0",lifespan=lifespan)
@app.exception_handler(RequestValidationError)
async def invalid_request(request, exc):
    # Never reflect passwords, session tokens, or raw user-supplied inputs.
    return JSONResponse(status_code=422,content={"detail":"Invalid request fields."})

@app.middleware("http")
async def secure_headers(request, call_next):
    response=await call_next(request)
    response.headers["X-Content-Type-Options"]="nosniff"
    response.headers["Referrer-Policy"]="no-referrer"
    response.headers["X-Frame-Options"]="DENY"
    if request.url.path not in ("/docs","/redoc","/openapi.json"):
        response.headers["Content-Security-Policy"]="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'; connect-src 'self'"
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"]="no-store"
    if os.environ.get("VERCEL") or os.environ.get("AGRIGROW_ENV")=="production":
        response.headers["Strict-Transport-Security"]="max-age=31536000"
    return response

@app.exception_handler(DatabaseUnavailableError)
async def db_unavailable(request, exc):
    return JSONResponse(status_code=503,content={"detail":"Database temporarily unavailable. Please retry."})
@app.exception_handler(DatabaseIntegrityError)
async def db_integrity(request, exc):
    return JSONResponse(status_code=409,content={"detail":"Operation conflicts with database constraints."})
@app.get("/api/v1/config")
def public_config():
    return {"demo":backend()=="sqlite","database":"Supabase PostgreSQL" if backend()=="supabase" else "Local SQLite"}
@app.get("/api/v1/health")
def health():
    with db() as c:
        c.execute("SELECT 1 AS ok").fetchone()
        c.execute("SELECT id FROM stores LIMIT 1")
    return {"status":"ok","database":backend()}

app.mount("/static",StaticFiles(directory=ROOT/"static"),name="static")
@app.get("/")
def home(): return FileResponse(ROOT/"static/index.html")
def session_user(c,token):
    r=c.execute("SELECT u.id,u.name,u.email,u.role,u.store_id,u.active FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>? AND u.active=1 AND (u.role NOT IN ('manager','staff') OR EXISTS(SELECT 1 FROM stores st WHERE st.id=u.store_id AND st.active=1))",(token,now())).fetchone()
    if not r: fail(401,"Session expired")
    u=dict(r); u["session"]=token; return u

def auth(authorization:str|None=Header(None)):
    if not authorization or not authorization.startswith("Bearer "): fail(401,"Sign in required")
    token=hashlib.sha256(authorization[7:].encode()).hexdigest()
    with db() as c:
        return session_user(c,token)

@contextmanager
def authorized_db(u,write=False):
    # Authentication performs an initial check, but a concurrent revocation can
    # commit before the operation gets its transaction. Recheck inside that
    # transaction, after the write lock is acquired, before reading or mutating
    # private data (including idempotency replays).
    with db(write) as c:
        current=session_user(c,u["session"])
        if any(current[key]!=u[key] for key in ("id","role","store_id")):
            fail(401,"Session permissions changed. Sign in again.")
        u.update(current)
        yield c
def require(u,*roles):
    if u["role"] not in roles: fail(403,"Access denied")
def store(u): 
    require(u,"manager","staff"); return u["store_id"]
def parse_date(value):
    if not isinstance(value,str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}",value): raise ValueError("Date format")
    return datetime.date.fromisoformat(value)
def integer(x,name,minv=0):
    if type(x)!=int or x<minv or x>2_147_483_647: fail(422,f"{name} must be a whole number of at least {minv}")
    return x
def string(x,name):
    if not isinstance(x,str) or not x.strip() or len(x)>500: fail(422,f"{name} is required (maximum 500 characters)")
    return x.strip()
def optional_text(x,name):
    if not isinstance(x,str) or len(x)>500: fail(422,f"{name} must be text (maximum 500 characters)")
    return x.strip()
def listing(c,id,sid): return one(c,"SELECT *,on_hand-reserved AS available FROM listings WHERE id=? AND store_id=?",(integer(id,"Listing ID",1),sid))
def order(c,id,u):
    id=integer(id,"Order ID",1)
    if u["role"]=="farmer": o=one(c,"SELECT * FROM orders WHERE id=? AND farmer_id=?",(id,u["id"]))
    else: o=one(c,"SELECT * FROM orders WHERE id=? AND store_id=?",(id,store(u)))
    o["lines"]=rows(c,"SELECT * FROM order_lines WHERE order_id=?",(id,)); return o
def po(c,id,sid): return one(c,"SELECT p.*,l.name AS product,l.sku,s.name AS supplier FROM pos p JOIN listings l ON l.id=p.listing_id JOIN suppliers s ON s.id=p.supplier_id WHERE p.id=? AND p.store_id=?",(integer(id,"PO ID",1),sid))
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
    email: str = Field(min_length=3,max_length=254)
    password: str = Field(min_length=1,max_length=256)

def valid_email(email):
    email=string(email,"Email").lower()
    if len(email)>254 or not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email):
        fail(422,"Enter a valid email address")
    return email

def new_password(value):
    if not isinstance(value,str) or not 12<=len(value)<=256:
        fail(422,"Password must contain 12 to 256 characters")
    return value

def sign_in(data,request):
    email=data.email.strip().lower()
    address=request.client.host if request.client else "unknown"
    # Use the server-observed peer rather than trusting a caller-provided forwarding header.
    attempt_key=hashlib.sha256(f"{email}:{address}".encode()).hexdigest()
    current=int(time.time())
    invalid=False
    with db(True) as c:
        c.execute("DELETE FROM auth_attempts WHERE window_start<?",(current-600,))
        row=c.execute("SELECT count,window_start FROM auth_attempts WHERE key=?",(attempt_key,)).fetchone()
        if row and row["window_start"]>current-300 and row["count"]>=6:
            fail(429,"Too many sign-in attempts. Please try again later.")
        u=c.execute("SELECT * FROM users WHERE email=? AND active=1 AND (role NOT IN ('manager','staff') OR EXISTS(SELECT 1 FROM stores st WHERE st.id=users.store_id AND st.active=1))",(email,)).fetchone()
        # Equal-cost password derivation for unknown or disabled users.
        salt=u["hash"].split("$")[0] if u else "00000000000000000000000000000000"
        candidate=password(data.password,salt)
        if not u or not hmac.compare_digest(u["hash"],candidate):
            invalid=True
            count=row["count"]+1 if row and row["window_start"]>current-300 else 1
            start=row["window_start"] if count>1 else current
            c.execute("INSERT INTO auth_attempts(key,count,window_start) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET count=excluded.count,window_start=excluded.window_start",(attempt_key,count,start))
        else:
            c.execute("DELETE FROM auth_attempts WHERE key=?",(attempt_key,))
            c.execute("DELETE FROM sessions WHERE expires<=?",(now(),))
            token=secrets.token_urlsafe(32)
            c.execute("INSERT INTO sessions VALUES(?,?,?)",(hashlib.sha256(token.encode()).hexdigest(),u["id"],(datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(hours=8)).isoformat()))
    if invalid: fail(401,"Invalid credentials")
    return {"token":token}

@app.post("/api/v1/auth/sign-in")
def signin(data:Credentials,request:Request):
    return sign_in(data,request)

@app.post("/api/v1/auth/demo-sign-in")
def demo_signin(p:dict,request:Request):
    if backend()!="sqlite": fail(404,"Not found")
    role=p.get("role")
    if role not in ("manager","farmer","staff","admin"): fail(422,"Invalid demo role")
    return sign_in(Credentials(email=role+"@demo.test",password="AgriDemo!2026"),request)

class PasswordChange(BaseModel):
    model_config=ConfigDict(extra="forbid")
    current_password: str = Field(min_length=1,max_length=256,strict=True)
    new_password: str = Field(min_length=12,max_length=256,strict=True)

@app.post("/api/v1/auth/change-password")
def change_password(data:PasswordChange,u=Depends(auth)):
    # An authenticated session alone must never authorize a password change.
    # Use a separate account-scoped throttle: multiple sessions and source IPs
    # cannot bypass it. Only the current actor's account can be changed.
    if not data.new_password.strip() or data.current_password==data.new_password:
        fail(422,"Choose a different password of 12 to 256 characters.")
    attempt_key=hashlib.sha256(f"password-change:{u['id']}".encode()).hexdigest()
    invalid=False
    with authorized_db(u,True) as c:
        current=int(time.time())
        c.execute("DELETE FROM auth_attempts WHERE window_start<?",(current-600,))
        row=c.execute("SELECT count,window_start FROM auth_attempts WHERE key=?",(attempt_key,)).fetchone()
        if row and row["window_start"]>current-300 and row["count"]>=6:
            fail(429,"Too many password change attempts. Please try again later.")
        stored=one(c,"SELECT hash FROM users WHERE id=?",(u["id"],))["hash"]
        if not hmac.compare_digest(stored,password(data.current_password,stored.split("$")[0])):
            invalid=True
            count=row["count"]+1 if row and row["window_start"]>current-300 else 1
            start=row["window_start"] if count>1 else current
            c.execute("INSERT INTO auth_attempts(key,count,window_start) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET count=excluded.count,window_start=excluded.window_start",(attempt_key,count,start))
        else:
            c.execute("UPDATE users SET hash=? WHERE id=?",(password(data.new_password),u["id"]))
            c.execute("DELETE FROM sessions WHERE user_id=?",(u["id"],))
            c.execute("DELETE FROM auth_attempts WHERE key=?",(attempt_key,))
            audit(c,u,u["store_id"],"User",u["id"],"Password changed")
    # Persist a failed attempt before returning its generic rejection.
    if invalid: fail(403,"Current password is incorrect.")
    return {"ok":True}

@app.post("/api/v1/auth/sign-out")
def signout(u=Depends(auth)):
    with authorized_db(u,True) as c: c.execute("DELETE FROM sessions WHERE token=?",(u["session"],))
    return {"ok":True}
@app.get("/api/v1/me")
def me(u=Depends(auth)):
    with authorized_db(u) as c:
        result={k:v for k,v in u.items() if k!="session"}
        if u["store_id"]:
            result["store_name"]=one(c,"SELECT name FROM stores WHERE id=?",(u["store_id"],))["name"]
        return result
@app.get("/api/v1/listings")
def browse(q:str="",category:str="",u=Depends(auth)):
    with authorized_db(u) as c:
        return rows(c,"SELECT l.id,l.store_id,l.sku,l.name,l.category,l.unit,l.price,l.on_hand-l.reserved AS available,s.name AS store_name FROM listings l JOIN stores s ON s.id=l.store_id WHERE l.active=1 AND s.active=1 AND (LOWER(l.name) LIKE LOWER(?) OR LOWER(l.sku) LIKE LOWER(?)) AND (?='' OR l.category=?) ORDER BY l.name",("%"+q+"%","%"+q+"%",category,category))
@app.get("/api/v1/inventory")
def inventory(u=Depends(auth)):
    sid=store(u)
    with authorized_db(u) as c: return rows(c,"SELECT *,on_hand-reserved AS available FROM listings WHERE store_id=? ORDER BY name",(sid,))
@app.get("/api/v1/inventory/{id}/movements")
def ledger(id:int,u=Depends(auth)):
    with authorized_db(u) as c:
        listing(c,id,store(u)); return rows(c,"SELECT * FROM movements WHERE listing_id=? ORDER BY id DESC",(id,))
# Historical receipt metadata only, never a batch balance or allocation.
# The listing and every joined purchase order are scoped to the current store.
@app.get("/api/v1/inventory/{id}/receipt-lots")
def receipt_lots(id:int,request:Request,u=Depends(auth)):
    require(u,"manager","staff")
    params=request.query_params
    if any(k not in ("limit","before_id","expiry_through") or len(params.getlist(k))!=1 for k in params):
        fail(422,"Invalid receipt history filters")
    limit=audit_positive(params.get("limit","25"),"page size",50)
    before=audit_positive(params["before_id"],"cursor") if "before_id" in params else None
    expiry=params.get("expiry_through","")
    if "expiry_through" in params:
        try: parse_date(expiry)
        except ValueError: fail(422,"Invalid expiry date")
    with authorized_db(u) as c:
        sid=store(u)
        listing(c,id,sid)
        terms=["p.store_id=?","p.listing_id=?"]
        values=[sid,id]
        if before is not None:
            terms.append("r.id<?"); values.append(before)
        if expiry:
            terms.append("r.expiry<>'' AND r.expiry<=?"); values.append(expiry)
        matches=rows(c,f"""SELECT r.id,r.po_id,p.store_id,p.listing_id,r.accepted,r.rejected,
            r.lot,r.expiry,r.created FROM receipts r JOIN pos p ON p.id=r.po_id
            WHERE {' AND '.join(terms)} ORDER BY r.id DESC LIMIT ?""",tuple(values)+(limit+1,))
        items=matches[:limit]
        return {"store_id":sid,"listing_id":id,"expiry_through":expiry,"before_id":before,
                "limit":limit,"items":items,"next_before_id":items[-1]["id"] if len(matches)>limit else None}

@app.post("/api/v1/listings")
def create_listing(p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        allowed={"sku","name","category","unit","price","threshold"}
        # Existing unkeyed clients retain their response and input contract.
        if key is not None and set(p)-allowed: fail(422,"Unsupported listing fields")
        v={k:string(p.get(k),label) for k,label in (("sku","SKU"),("name","Name"),("category","Category"),("unit","Unit"))}
        v.update(price=integer(p.get("price"),"Price"),threshold=integer(p.get("threshold"),"Threshold"))
        def run():
            try:
                id=insert_id(c, "INSERT INTO listings(store_id,sku,name,category,unit,price,threshold) VALUES(?,?,?,?,?,?,?)",
                    (sid,v["sku"],v["name"],v["category"],v["unit"],v["price"],v["threshold"]))
            except (sqlite3.IntegrityError, DatabaseIntegrityError): fail(409,"SKU already exists")
            audit(c,u,sid,"Listing",id,"Created")
            after=listing(c,id,sid); notify_stock_transition(c,None,after)
            return after if key is None else {**after,"request_key":key}
        if key is None: return run()
        if not key.strip(): fail(422,"Idempotency-Key required")
        result=once(c,u,"listing-create",key,{"store_id":sid,**v},run)
        # The receipt preserves the original zero-stock creation snapshot,
        # never today's balance. Reauthorize the referenced listing on replay.
        current=listing(c,result["id"],sid)
        if any(current[k]!=result[k] for k in ("store_id","sku","name","category","unit")):
            fail(409,"Original listing identity changed")
        return result
@app.patch("/api/v1/listings/{id}")
def update_listing(id:int,p:dict,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        l=listing(c,id,sid)
        price=integer(p.get("price",l["price"]),"Price"); threshold=integer(p.get("threshold",l["threshold"]),"Threshold")
        active=p.get("active",l["active"])
        if type(active)!=int or active not in (0,1): fail(422,"Invalid active status")
        # Guard browser edits against overwriting a newer editable snapshot.
        # Legacy partial PATCH clients without expected retain their contract.
        if "expected" in p:
            fields={"price","threshold","active"}
            expected=p["expected"]
            if type(expected)!=dict or set(expected)!=fields or set(p)-fields-{"expected"}:
                fail(422,"Invalid expected listing fields")
            integer(expected["price"],"Expected price")
            integer(expected["threshold"],"Expected threshold")
            if type(expected["active"])!=int or expected["active"] not in (0,1):
                fail(422,"Invalid expected active status")
            if any(l[k]!=expected[k] for k in fields):
                fail(409,"Listing changed since you opened the form. Review the current listing before editing again.")
            if (price,threshold,active)==(l["price"],l["threshold"],l["active"]):
                return l
        c.execute("UPDATE listings SET price=?,threshold=?,active=? WHERE id=? AND store_id=?",(price,threshold,active,id,sid))
        audit(c,u,sid,"Listing",id,"Updated")
        after=listing(c,id,sid); notify_stock_transition(c,l,after); return after
@app.post("/api/v1/inventory/{id}/adjust")
def adjustment(id:int,p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        # The idempotency cache is actor-scoped, not membership-scoped.
        # Reauthorize the listing before returning any stored response.
        l=listing(c,id,sid)
        def run():
            delta=p.get("delta")
            if type(delta)!=int or not delta or abs(delta)>2_147_483_647: fail(422,"Enter a nonzero whole quantity")
            reason=string(p.get("reason"),"Reason")
            if l["available"]+delta<0: fail(409,"Adjustment would consume reserved stock")
            move(c,u,l,delta,"Adjustment","Manual",reason); audit(c,u,sid,"Inventory",id,"Adjusted",reason)
            after=listing(c,id,sid); notify_stock_transition(c,l,after); return after
        return once(c,u,f"adjust:{id}",key,p,run)
SUPPLIER_FIELDS=("name","contact","lead_days","active")
def supplier_record(c,id,sid):
    return one(c,"SELECT * FROM suppliers WHERE id=? AND store_id=?",(integer(id,"Supplier ID",1),sid))

def supplier_fields(p,edit=False):
    allowed={"name","contact","lead_days","active","expected"} if edit else {"name","contact","lead_days"}
    if set(p)-allowed: fail(422,"Unsupported supplier fields")
    v={"name":string(p.get("name"),"Name"),
       "contact":optional_text(p.get("contact") if edit else p.get("contact",""),"Contact"),
       "lead_days":integer(p.get("lead_days"),"Lead days")}
    if edit:
        active=p.get("active")
        if type(active)!=int or active not in (0,1): fail(422,"Invalid active status")
        v["active"]=active
    return v

def supplier_expected(p):
    # The complete raw snapshot must match the record read by this editor.
    # Do not trim or coalesce these values: legacy contact may be NULL.
    expected=p.get("expected")
    if not isinstance(expected,dict) or set(expected)!=set(SUPPLIER_FIELDS):
        fail(422,"Supplier snapshot is required")
    if not isinstance(expected["name"],str) or not (expected["contact"] is None or isinstance(expected["contact"],str)):
        fail(422,"Invalid supplier snapshot")
    if len(expected["name"])>500 or (expected["contact"] is not None and len(expected["contact"])>500):
        fail(422,"Invalid supplier snapshot")
    integer(expected["lead_days"],"Previous lead days")
    if type(expected["active"])!=int or expected["active"] not in (0,1):
        fail(422,"Invalid supplier snapshot")
    return expected

@app.get("/api/v1/suppliers")
def suppliers(u=Depends(auth)):
    require(u,"manager")
    with authorized_db(u) as c: return rows(c,"SELECT * FROM suppliers WHERE store_id=? ORDER BY id",(store(u),))
@app.post("/api/v1/suppliers")
def supplier_create(p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        v=supplier_fields(p)
        def run():
            id=insert_id(c,"INSERT INTO suppliers(store_id,name,contact,lead_days) VALUES(?,?,?,?)",(sid,v["name"],v["contact"],v["lead_days"]))
            audit(c,u,sid,"Supplier",id,"Created")
            return {"id":id} if key is None else {"id":id,"request_key":key}
        if key is None:
            return run() # Preserve the existing unkeyed client contract.
        if not key.strip(): fail(422,"Idempotency-Key required")
        result=once(c,u,"supplier-create",key,{"store_id":sid,**v},run)
        # A replay acknowledges the original creation, not current profile
        # values. Revalidate the original supplier in the current store.
        supplier_record(c,result["id"],sid)
        return result

@app.get("/api/v1/suppliers/creation-receipt")
def supplier_creation_receipt(request:Request,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    """Read only the caller's committed creation reference, never its payload."""
    require(u,"manager")
    if request.query_params or len(request.headers.getlist("idempotency-key"))!=1 or not key or not key.strip() or len(key)>150 or "\x00" in key:
        fail(422,"A single Idempotency-Key header is required")
    with authorized_db(u) as c:
        sid=store(u)
        row=c.execute("SELECT response FROM idempotency WHERE user_id=? AND operation=? AND key=?",
                      (u["id"],"supplier-create",key)).fetchone()
        if not row: fail(404,"Creation receipt not found")
        try: result=json.loads(row["response"])
        except (ValueError,TypeError): fail(404,"Creation receipt not found")
        if (not isinstance(result,dict) or set(result)!={"id","request_key"} or
            type(result["id"])!=int or not 0<result["id"]<=2_147_483_647 or result["request_key"]!=key):
            fail(404,"Creation receipt not found")
        if not c.execute("SELECT id FROM suppliers WHERE id=? AND store_id=?",(result["id"],sid)).fetchone():
            fail(404,"Creation receipt not found")
        return {"id":result["id"],"request_key":key}

@app.patch("/api/v1/suppliers/{id}")
def supplier_update(id:int,p:dict,u=Depends(auth)):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        current=supplier_record(c,id,sid)
        v=supplier_fields(p,edit=True)
        expected=supplier_expected(p)
        if any(current[k]!=expected[k] for k in SUPPLIER_FIELDS):
            fail(409,"Supplier changed since you opened the form. Review the current supplier before editing again.")
        changed=[k for k in SUPPLIER_FIELDS if current[k]!=v[k]]
        if not changed: return current
        # Soft deactivation only: retain the supplier ID and every historical PO.
        # New PO creation already requires an active, same-store supplier.
        c.execute("UPDATE suppliers SET name=?,contact=?,lead_days=?,active=? WHERE id=? AND store_id=?",
                  (v["name"],v["contact"],v["lead_days"],v["active"],id,sid))
        audit(c,u,sid,"Supplier",id,"Updated","Fields: "+", ".join(changed))
        return supplier_record(c,id,sid)
@app.get("/api/v1/purchase-orders")
def pos(u=Depends(auth)):
    sid=store(u)
    with authorized_db(u) as c:
        result=rows(c,"SELECT p.*,l.name AS product,l.sku,s.name AS supplier FROM pos p JOIN listings l ON l.id=p.listing_id JOIN suppliers s ON s.id=p.supplier_id WHERE p.store_id=? ORDER BY p.id DESC",(sid,))
        if u["role"]=="staff":
            for r in result:r.pop("cost")
        return result
@app.get("/api/v1/purchase-orders/{id}")
def po_detail(id:int,u=Depends(auth)):
    sid=store(u)
    with authorized_db(u) as c:
        result=po(c,id,sid)
        history=rows(c,"SELECT id,accepted,rejected,lot,expiry,reason,created FROM receipts WHERE po_id=? ORDER BY id DESC",(id,))
        result["outstanding"]=result["qty"]-result["received"]
        result["rejected_total"]=sum(r["rejected"] for r in history)
        result["history_reconciled"]=sum(r["accepted"] for r in history)==result["received"]
        result["receipt_history"]=history
        if u["role"]=="staff": result.pop("cost",None)
        return result
@app.post("/api/v1/purchase-orders")
def create_po(p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        # Normalize the supported draft fields before correlation. Bind the
        # request fingerprint to the actor's current store, not a client store ID.
        supplier_id=integer(p.get("supplier_id"),"Supplier",1)
        listing_id=integer(p.get("listing_id"),"Listing",1)
        qty=integer(p.get("qty"),"Quantity",1)
        cost=integer(p.get("cost"),"Cost")
        eta=string(p.get("eta"),"Expected date")
        try: parse_date(eta)
        except ValueError: fail(422,"Invalid expected date")
        payload={"store_id":sid,"supplier_id":supplier_id,"listing_id":listing_id,"qty":qty,"cost":cost,"eta":eta}
        def run():
            # Recheck active sources only when creating a new record; a
            # successful keyed replay refers to an existing historical PO.
            supplier=c.execute("SELECT id FROM suppliers WHERE id=? AND store_id=? AND active=1",(supplier_id,sid)).fetchone()
            l=c.execute("SELECT id FROM listings WHERE id=? AND store_id=? AND active=1",(listing_id,sid)).fetchone()
            if supplier is None or l is None:
                fail(404,"Active supplier or product unavailable. Refresh draft data.")
            id=insert_id(c, "INSERT INTO pos(store_id,supplier_id,listing_id,qty,cost,eta,created) VALUES(?,?,?,?,?,?,?)",(sid,supplier_id,listing_id,qty,cost,eta,now()))
            audit(c,u,sid,"PO",id,"Drafted"); return po(c,id,sid)
        if key is None:
            return run() # Compatibility for existing unkeyed API clients.
        if not key.strip(): fail(422,"Idempotency-Key required")
        result=once(c,u,"po-create",key,payload,run)
        # Before returning even a cached acknowledgement, require the PO to
        # remain in the actor's currently authorized store. Historical status
        # and names may advance; immutable draft identity must still match.
        current=po(c,result["id"],sid)
        if any(current[k]!=result[k] for k in (*payload,"created")):
            fail(409,"Purchase order identity changed. Review the purchase orders.")
        return result
@app.post("/api/v1/purchase-orders/{id}/approve")
def approve(id:int,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    require(u,"manager"); sid=store(u)
    with authorized_db(u,True) as c:
        # Scope and authorize the current order before looking up any replay.
        # Identity excludes mutable status/receipt counts and display names.
        p=po(c,id,sid)
        payload={k:p[k] for k in ("id","store_id","supplier_id","listing_id","qty","cost","eta","created")}
        def run():
            if p["status"]!="Draft": fail(409,"Only drafts can be approved")
            c.execute("UPDATE pos SET status='Approved' WHERE id=?",(id,)); audit(c,u,sid,"PO",id,"Approved")
            return po(c,id,sid)
        if key is None:
            return run() # Preserve the unkeyed contract for existing clients.
        if not key.strip(): fail(422,"Idempotency-Key required")
        return once(c,u,"po-approve",key,payload,run)
@app.post("/api/v1/purchase-orders/{id}/receipts")
def receive(id:int,p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    sid=store(u)
    with authorized_db(u,True) as c:
        # Scope even cached idempotency responses to the actor's current store.
        o=po(c,id,sid)
        def run():
            if o["status"] not in ("Approved","Partial"): fail(409,"PO is not open for receipt")
            accepted=integer(p.get("accepted"),"Accepted"); rejected=integer(p.get("rejected",0),"Rejected")
            if accepted+rejected==0 or accepted+rejected>o["qty"]-o["received"]: fail(409,"Receipt exceeds outstanding quantity or is empty")
            reason=string(p.get("reason"),"Rejection reason") if rejected else optional_text(p.get("reason",""),"Receipt notes")
            lot=optional_text(p.get("lot",""),"Lot reference")
            expiry=optional_text(p.get("expiry",""),"Expiry date")
            if expiry:
                try: parse_date(expiry)
                except ValueError: fail(422,"Invalid expiry date")
            rid=insert_id(c, "INSERT INTO receipts(po_id,accepted,rejected,lot,expiry,reason,created) VALUES(?,?,?,?,?,?,?)",(id,accepted,rejected,lot,expiry,reason,now()))
            if accepted: move(c,u,listing(c,o["listing_id"],sid),accepted,"Receipt",f"REC-{rid}",reason)
            received=o["received"]+accepted
            c.execute("UPDATE pos SET received=?,status=? WHERE id=?",(received,"Received" if received==o["qty"] else "Partial",id))
            audit(c,u,sid,"PO",id,"Receipt posted",reason); result=po(c,id,sid)
            result["receipt_id"]=rid
            result["outstanding"]=result["qty"]-result["received"]
            if u["role"]=="staff": result.pop("cost",None)
            return result
        result=once(c,u,f"receipt:{id}",key,p,run)
        # Replays may have been recorded while the actor had a different role.
        if u["role"]=="staff": result.pop("cost",None)
        return result
@app.get("/api/v1/orders")
def orders(u=Depends(auth)):
    with authorized_db(u) as c:
        if u["role"]=="farmer": ids=rows(c,"SELECT id FROM orders WHERE farmer_id=? ORDER BY id DESC",(u["id"],))
        else: ids=rows(c,"SELECT id FROM orders WHERE store_id=? ORDER BY id DESC",(store(u),))
        return [order(c,x["id"],u) for x in ids]

ORDER_HISTORY_STATUSES=("Submitted","Confirmed","Ready","Completed","Cancelled")
ORDER_HISTORY_FILTERS=("status","search","start","end","fulfillment","payment")
ORDER_HISTORY_PAGE_SIZE=10

def order_page_filters(request,label):
    params=request.query_params
    if any(k not in (*ORDER_HISTORY_FILTERS,"page") or len(params.getlist(k))!=1 for k in params):
        fail(422,f"Invalid order {label} filters")
    f={k:params.get(k,"All" if k=="status" else "") for k in ORDER_HISTORY_FILTERS}
    if (f["status"] not in ("All",*ORDER_HISTORY_STATUSES) or
        f["fulfillment"] not in ("","Pickup","Delivery") or
        f["payment"] not in ("","Paid","Unpaid")):
        fail(422,f"Invalid order {label} filter")
    if len(f["search"])>200 or any(ord(ch)<32 or ord(ch)==127 for ch in f["search"]):
        fail(422,f"Invalid order {label} search")
    f["search"]=f["search"].strip()
    for key in ("start","end"):
        if f[key]:
            try: parse_date(f[key])
            except ValueError: fail(422,f"Invalid order {label} date")
    if f["start"] and f["end"] and f["start"]>f["end"]:
        fail(422,f"Invalid order {label} date range")
    return f,audit_positive(params.get("page","1"),"page")

def order_page_day(column):
    # Only developer-selected timestamp columns may enter SQL. Dates are
    # stored as ISO-8601 text; both engines compare the Philippine local day.
    assert column in ("o.created","o.completed_at")
    return (f"CAST(CAST({column} AS timestamptz) AT TIME ZONE 'Asia/Manila' AS DATE)"
            if backend()=="supabase" else f"date({column},'+8 hours')")

def order_page_projection(c,u,f,requested,store_queue=False):
    scope="store_id" if store_queue else "farmer_id"
    scope_id=store(u) if store_queue else u["id"]
    label="queue" if store_queue else "history"
    # Global counts and the filtered page share the already-authorized
    # read-only transaction. No client-supplied scope or sort expression.
    counts={s:0 for s in ("All",*ORDER_HISTORY_STATUSES)}
    for row in rows(c,f"SELECT status,COUNT(*) AS count FROM orders WHERE {scope}=? GROUP BY status",(scope_id,)):
        if row["status"] not in ORDER_HISTORY_STATUSES: fail(409,f"Invalid order {label} status")
        counts[row["status"]]=int(row["count"])
    counts["All"]=sum(counts.values())
    terms=[f"o.{scope}=?"]; args=[scope_id]
    for key,col in (("status","status"),("fulfillment","fulfillment"),("payment","payment_status")):
        if f[key] and f[key]!="All": terms.append(f"o.{col}=?"); args.append(f[key])
    bound="CAST(? AS DATE)" if backend()=="supabase" else "?"
    if f["start"] or f["end"]:
        day=order_page_day("o.created")
        for key,op in (("start",">="),("end","<=")):
            if f[key]: terms.append(f"{day}{op}{bound}"); args.append(f[key])
    if f["search"]:
        # Literal field-wise matching only. Store staff already have scoped
        # contact access; farmer history must not search contact or address.
        # Both search historical order-line name/SKU, not current catalog.
        pattern="%"+f["search"].replace("!","!!").replace("%","!%").replace("_","!_")+"%"
        oid="CAST(o.id AS TEXT)"
        ref=f"('ORD-' || CASE WHEN LENGTH({oid})<4 THEN SUBSTR('0000',1,4-LENGTH({oid})) || {oid} ELSE {oid} END)"
        fields=[f"LOWER({ref}) LIKE LOWER(?) ESCAPE '!'",f"{oid} LIKE ? ESCAPE '!'",
                "CAST(o.store_id AS TEXT) LIKE ? ESCAPE '!'"]
        if store_queue:
            fields.extend(("CAST(o.farmer_id AS TEXT) LIKE ? ESCAPE '!'","LOWER(o.contact) LIKE LOWER(?) ESCAPE '!'"))
        field_count=len(fields)+2
        fields.append("""EXISTS(SELECT 1 FROM order_lines ol WHERE ol.order_id=o.id AND
            (LOWER(ol.name) LIKE LOWER(?) ESCAPE '!' OR LOWER(ol.sku) LIKE LOWER(?) ESCAPE '!'))""")
        terms.append("("+ " OR ".join(fields)+")")
        args.extend([pattern]*field_count)
    where=" AND ".join(terms)
    count=int(one(c,f"SELECT COUNT(*) AS count FROM orders o WHERE {where}",tuple(args))["count"])
    page=min(requested,max(1,(count+ORDER_HISTORY_PAGE_SIZE-1)//ORDER_HISTORY_PAGE_SIZE))
    ordering=("CASE o.status WHEN 'Submitted' THEN 1 WHEN 'Confirmed' THEN 2 WHEN 'Ready' THEN 3 "
              "WHEN 'Completed' THEN 4 WHEN 'Cancelled' THEN 5 END, o.id DESC" if store_queue else "o.id DESC")
    ids=rows(c,f"SELECT o.id FROM orders o WHERE {where} ORDER BY {ordering} LIMIT ? OFFSET ?",
        tuple(args)+(ORDER_HISTORY_PAGE_SIZE,(page-1)*ORDER_HISTORY_PAGE_SIZE))
    result={scope:scope_id,"total":counts["All"],"counts":counts,"count":count,"page":page,
            "page_size":ORDER_HISTORY_PAGE_SIZE,"filters":f,"items":[order(c,x["id"],u) for x in ids]}
    if store_queue:
        # One PHT day captured for both the count and the response. This is
        # recorded handover, not dispatch/driver/delivery-confirmation data.
        today=datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).date().isoformat()
        completed=order_page_day("o.completed_at")
        delivery=one(c,f"""SELECT COUNT(CASE WHEN o.status='Ready' THEN 1 END) AS ready,
            COUNT(CASE WHEN o.status='Completed' AND {completed}={bound} THEN 1 END) AS completed_today
            FROM orders o WHERE o.store_id=? AND o.fulfillment='Delivery'""",(today,scope_id))
        result["delivery"]={"ready":int(delivery["ready"]),"completed_today":int(delivery["completed_today"]),"day":today}
    return result

@app.get("/api/v1/orders/history")
def farmer_order_history(request:Request,u=Depends(auth)):
    require(u,"farmer")
    f,requested=order_page_filters(request,"history")
    with authorized_db(u) as c:
        return order_page_projection(c,u,f,requested)

@app.get("/api/v1/orders/queue")
def store_order_queue(request:Request,u=Depends(auth)):
    require(u,"manager","staff")
    f,requested=order_page_filters(request,"queue")
    with authorized_db(u) as c:
        return order_page_projection(c,u,f,requested,store_queue=True)

# Keep both static order-page routes above the selected-record route.
@app.get("/api/v1/orders/{id}")
def order_detail(id:str,request:Request,u=Depends(auth)):
    require(u,"farmer","manager","staff")
    if request.query_params: fail(422,"Invalid order detail query")
    oid=audit_positive(id,"order ID",2_147_483_647)
    with authorized_db(u) as c:
        return order(c,oid,u)

@app.post("/api/v1/orders")
def submit_order(p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    require(u,"farmer")
    with authorized_db(u,True) as c:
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
                if total>9_007_199_254_740_991: fail(422,"Order total exceeds supported range")
            fulfillment=p.get("fulfillment"); payment=p.get("payment_method")
            if fulfillment not in ("Pickup","Delivery") or payment not in ("Cash","Bank transfer"): fail(422,"Choose fulfillment and offline payment")
            contact=string(p.get("contact"),"Contact"); address=string(p.get("address"),"Address") if fulfillment=="Delivery" else ""
            id=insert_id(c, "INSERT INTO orders(store_id,farmer_id,status,fulfillment,payment_method,contact,address,total,created,updated) VALUES(?,?,'Submitted',?,?,?,?,?,?,?)",(sid,u["id"],fulfillment,payment,contact,address,total,now(),now()))
            for l,qty in ls:
                c.execute("INSERT INTO order_lines(order_id,listing_id,name,sku,unit,qty,price) VALUES(?,?,?,?,?,?,?)",(id,l["id"],l["name"],l["sku"],l["unit"],qty,l["price"]))
                c.execute("UPDATE listings SET reserved=reserved+? WHERE id=?",(qty,l["id"]))
                notify_stock_transition(c,l,listing(c,l["id"],sid))
            audit(c,u,sid,"Order",id,"Submitted"); notify(c,u["id"],f"Order ORD-{id:04d} submitted.")
            return order(c,id,u)
        return once(c,u,"submit_order",key,p,run)
@app.post("/api/v1/orders/{id}/{action}")
def transition(id:int,action:str,p:dict,u=Depends(auth),key:str|None=Header(None,alias="Idempotency-Key")):
    with authorized_db(u,True) as c:
        # Check the action permission and order ownership/store in this
        # transaction, before idempotency lookup. Do not repeat the status
        # preconditions on a replay: the original operation may have advanced it.
        if action in ("confirm","prepare","handover","payment"):
            require(u,"manager","staff")
        elif action=="return":
            require(u,"manager")
        elif action=="cancel":
            require(u,"farmer","manager","staff")
        else: fail(404,"Unknown action")
        o=order(c,id,u)
        def run():
            sid=o["store_id"]; status=o["status"]; target=status; reason=""
            if action=="cancel":
                if status not in ("Submitted","Confirmed","Ready"): fail(409,"Order already issued or closed")
                reason=string(p.get("reason"),"Cancellation reason")
                for l in o["lines"]: c.execute("UPDATE listings SET reserved=reserved-? WHERE id=?",(l["qty"],l["listing_id"]))
                target="Cancelled"
            elif action=="confirm":
                if status!="Submitted": fail(409,"Invalid status transition")
                target="Confirmed"
            elif action=="prepare":
                if status!="Confirmed": fail(409,"Invalid status transition")
                target="Ready"
            elif action=="handover":
                if status!="Ready": fail(409,"Order not ready")
                for l in o["lines"]:
                    c.execute("UPDATE listings SET reserved=reserved-? WHERE id=?",(l["qty"],l["listing_id"]))
                    move(c,u,listing(c,l["listing_id"],sid),-l["qty"],"Issue",f"ORD-{id}",str(p.get("notes","")))
                target="Completed"; reason=str(p.get("notes",""))[:500]
                c.execute("UPDATE orders SET completed_at=?,notes=? WHERE id=?",(now(),reason,id))
            elif action=="payment":
                if p.get("payment_status") not in ("Paid","Unpaid"): fail(422,"Invalid payment status")
                c.execute("UPDATE orders SET payment_status=? WHERE id=?",(p["payment_status"],id)); reason=p["payment_status"]
            elif action=="return":
                if status!="Completed": fail(409,"Only completed orders can be returned")
                line_id=integer(p.get("line_id"),"Order line ID",1)
                line=next((l for l in o["lines"] if l["id"]==line_id),None)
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
NOTIFICATION_SCOPE_SQL="user_id=? AND (stock_store_id IS NULL OR stock_store_id=?)"
NOTIFICATION_FIELDS="id,user_id,message,created,read,stock_store_id"

def notification_scope(u):
    # Historical store events are no longer visible/actionable after a
    # recipient changes store or leaves a store role. General notices retain
    # the original recipient-only contract.
    return (u["id"],u["store_id"] if u["role"] in ("manager","staff") else None)

def notification_projection(result):
    for n in result:
        sid=n.pop("stock_store_id")
        if sid is not None: n.update(kind="stock_alert",store_id=sid)
    return result

def notification_counts(c,u):
    summary=one(c,f"""SELECT COUNT(*) AS total,
        COUNT(CASE WHEN read=0 THEN 1 END) AS unread,
        COUNT(CASE WHEN read IN (0,1) THEN 1 END) AS valid
        FROM notifications WHERE {NOTIFICATION_SCOPE_SQL}""",notification_scope(u))
    if summary["valid"]!=summary["total"]: fail(503,"Notification count unavailable")
    return {"user_id":u["id"],"total":summary["total"],"unread":summary["unread"]}

@app.get("/api/v1/notifications")
def notifications(u=Depends(auth)):
    with authorized_db(u) as c:
        return notification_projection(rows(c,f"SELECT {NOTIFICATION_FIELDS} FROM notifications WHERE {NOTIFICATION_SCOPE_SQL} ORDER BY id DESC",notification_scope(u)))

@app.get("/api/v1/notifications/summary")
def notification_summary(request:Request,u=Depends(auth)):
    # Navigation needs counts only, not the entire private message history.
    # The client cannot choose a recipient or store.
    if request.query_params: fail(422,"Unexpected notification summary filter")
    with authorized_db(u) as c:
        return notification_counts(c,u)

@app.get("/api/v1/notifications/page")
def notification_page(request:Request,u=Depends(auth)):
    params=request.query_params
    if any(k not in ("mode","limit","before_id") or len(params.getlist(k))!=1 for k in params):
        fail(422,"Invalid notification filters")
    mode=params.get("mode","all")
    if mode not in ("all","unread","read"): fail(422,"Invalid notification filter")
    limit=audit_positive(params.get("limit","25"),"page size",50)
    before=audit_positive(params["before_id"],"cursor") if "before_id" in params else None
    with authorized_db(u) as c:
        # authorization, exact total/filtered counts, and the selected page
        # share one read-only transaction; a cursor is never an authorization.
        summary=notification_counts(c,u)
        count=summary["unread"] if mode=="unread" else summary["total"]-summary["unread"] if mode=="read" else summary["total"]
        where=NOTIFICATION_SCOPE_SQL
        args=notification_scope(u)
        if mode!="all":
            where+=" AND read=?"; args+=(0 if mode=="unread" else 1,)
        if before is not None:
            where+=" AND id<?"; args+=(before,)
        matches=rows(c,f"""SELECT {NOTIFICATION_FIELDS} FROM notifications
            WHERE {where} ORDER BY id DESC LIMIT ?""",args+(limit+1,))
        items=notification_projection(matches[:limit])
        return {**summary,"count":count,"mode":mode,"limit":limit,"before_id":before,
                "items":items,"next_before_id":items[-1]["id"] if len(matches)>limit else None}

@app.post("/api/v1/notifications/read")
def mark_read(u=Depends(auth)):
    with authorized_db(u,True) as c:
        c.execute(f"UPDATE notifications SET read=1 WHERE {NOTIFICATION_SCOPE_SQL}",notification_scope(u))
    return {"ok":True}
@app.get("/api/v1/audit")
def audits(u=Depends(auth)):
    require(u,"manager","admin")
    with authorized_db(u) as c: return rows(c,"SELECT * FROM audit WHERE store_id=? ORDER BY id DESC LIMIT 300",(store(u),)) if u["role"]=="manager" else rows(c,"SELECT * FROM audit ORDER BY id DESC LIMIT 300")
# Preserve the existing recent-events endpoint for the adjustment review.
# The full audit screen uses a bounded, read-only keyset query against the
# same authorized rows; no new columns, roles, or database grants are needed.
AUDIT_FILTERS=("q","entity","action","store_id","start","end")
AUDIT_COLUMNS="id,store_id,actor,entity,ref,action,reason,created"

def audit_positive(value,name,maximum=9_007_199_254_740_991):
    if not re.fullmatch(r"[1-9][0-9]{0,15}",value) or int(value)>maximum:
        fail(422,f"Invalid {name}")
    return int(value)

def audit_query(request,u):
    params=request.query_params
    # Avoid accepting ambiguous filters or silently broadening the query.
    if any(k not in (*AUDIT_FILTERS,"limit","before_id") or len(params.getlist(k))!=1 for k in params):
        fail(422,"Invalid audit filters")
    if "store_id" in params: require(u,"admin")
    f={k:params.get(k,"") for k in AUDIT_FILTERS}
    for key,max_length in (("q",200),("entity",100),("action",100)):
        if len(f[key])>max_length or any(ord(ch)<32 or ord(ch)==127 for ch in f[key]):
            fail(422,"Invalid audit text filter")
    for key in ("start","end"):
        if f[key]:
            try: parse_date(f[key])
            except ValueError: fail(422,"Invalid audit date")
    if f["start"] and f["end"] and f["start"]>f["end"]: fail(422,"Invalid audit date range")
    selected=audit_positive(f["store_id"],"store ID",2_147_483_647) if f["store_id"] else None
    limit=audit_positive(params.get("limit","50"),"page size",100)
    before=audit_positive(params["before_id"],"cursor") if "before_id" in params else None
    return f,selected,limit,before

def audit_scope(u):
    require(u,"manager","admin")
    return ("store_id=?",(store(u),)) if u["role"]=="manager" else ("1=1",())

@app.get("/api/v1/audit/history")
def audit_history(request:Request,u=Depends(auth)):
    require(u,"manager","admin")
    f,selected,limit,before=audit_query(request,u)
    with authorized_db(u) as c:
        scope,args=audit_scope(u)
        if selected is not None: one(c,"SELECT id FROM stores WHERE id=?",(selected,))
        # Options come from the same authorized rows, not just the current
        # page or filter. Platform-only/null records remain in all-stores view.
        options={
            "entities":[r["entity"] for r in rows(c,f"SELECT DISTINCT entity FROM audit WHERE {scope} ORDER BY entity",args)],
            "actions":[r["action"] for r in rows(c,f"SELECT DISTINCT action FROM audit WHERE {scope} ORDER BY action",args)],
            "stores":[r["store_id"] for r in rows(c,f"SELECT DISTINCT store_id FROM audit WHERE {scope} AND store_id IS NOT NULL ORDER BY store_id",args)] if u["role"]=="admin" else [],
        }
        terms=[scope]; values=list(args)
        if selected is not None: terms.append("store_id=?"); values.append(selected)
        for key in ("entity","action"):
            if f[key]: terms.append(f"{key}=?"); values.append(f[key])
        if f["start"]: terms.append("substr(created,1,10)>=?"); values.append(f["start"])
        if f["end"]: terms.append("substr(created,1,10)<=?"); values.append(f["end"])
        if f["q"]:
            # Escape SQL wildcard characters: search always means a literal
            # substring, not an arbitrary pattern. LOWER works on both DBs.
            pattern="%"+f["q"].replace("!","!!").replace("%","!%").replace("_","!_")+"%"
            terms.append("("+ " OR ".join(f"LOWER(CAST({key} AS TEXT)) LIKE LOWER(?) ESCAPE '!'" for key in ("actor","entity","action","reason","ref")) +")")
            values.extend([pattern]*5)
        if before is not None: terms.append("id<?"); values.append(before)
        matches=rows(c,f"SELECT {AUDIT_COLUMNS} FROM audit WHERE {' AND '.join(terms)} ORDER BY id DESC LIMIT ?",tuple(values)+(limit+1,))
        items=matches[:limit]
        return {"items":items,"next_before_id":items[-1]["id"] if len(matches)>limit else None,"filters":f,"options":options}

@app.get("/api/v1/audit/history/{id}")
def audit_history_detail(id:str,u=Depends(auth)):
    require(u,"manager","admin")
    event=audit_positive(id,"audit event ID")
    with authorized_db(u) as c:
        scope,args=audit_scope(u)
        return one(c,f"SELECT {AUDIT_COLUMNS} FROM audit WHERE {scope} AND id=?",args+(event,))

@app.get("/api/v1/admin/stores")
def admin_stores(u=Depends(auth)):
    require(u,"admin")
    with authorized_db(u) as c: return rows(c,"SELECT * FROM stores")
@app.get("/api/v1/admin/users")
def admin_users(u=Depends(auth)):
    require(u,"admin")
    with authorized_db(u) as c: return rows(c,"SELECT id,name,email,role,store_id,active FROM users")
@app.get("/api/v1/staff")
def staff(u=Depends(auth)):
    require(u,"manager")
    with authorized_db(u) as c: return rows(c,"SELECT id,name,email,role,active FROM users WHERE store_id=?",(store(u),))
def provision_user(c,actor,p,role,sid):
    name=string(p.get("name"),"Name")
    email=valid_email(p.get("email"))
    credential=new_password(p.get("password"))
    if role not in ("manager","staff","farmer","admin"): fail(422,"Invalid role")
    if role in ("manager","staff"):
        sid=integer(sid,"Store",1)
        one(c,"SELECT id FROM stores WHERE id=? AND active=1",(sid,))
    elif sid is not None:
        fail(422,"Farmers and platform admins must not have a store assignment")
    try:
        uid=insert_id(c,"INSERT INTO users(name,email,hash,role,store_id) VALUES(?,?,?,?,?)",(name,email,password(credential),role,sid))
    except (DatabaseIntegrityError,sqlite3.IntegrityError):
        fail(409,"Email already in use")
    audit(c,actor,sid,"User",uid,"Provisioned",role)
    return {"id":uid,"name":name,"email":email,"role":role,"store_id":sid,"active":1}

@app.post("/api/v1/admin/users")
def admin_create_user(p:dict,u=Depends(auth)):
    require(u,"admin")
    with authorized_db(u,True) as c:
        return provision_user(c,u,p,p.get("role"),p.get("store_id"))

@app.post("/api/v1/staff")
def create_staff(p:dict,u=Depends(auth)):
    require(u,"manager")
    with authorized_db(u,True) as c:
        return provision_user(c,u,p,"staff",store(u))

def user_status(c,actor,target,p):
    active=p.get("active")
    if type(active)!=int or active not in (0,1): fail(422,"Invalid account status")
    if target["id"]==actor["id"] and not active: fail(409,"You cannot disable your own account")
    c.execute("UPDATE users SET active=? WHERE id=?",(active,target["id"]))
    if not active: c.execute("DELETE FROM sessions WHERE user_id=?",(target["id"],))
    audit(c,actor,target["store_id"],"User",target["id"],"Enabled" if active else "Disabled")
    return {"id":target["id"],"active":active}

@app.patch("/api/v1/admin/users/{id}")
def admin_account_status(id:int,p:dict,u=Depends(auth)):
    require(u,"admin")
    with authorized_db(u,True) as c:
        target=one(c,"SELECT id,store_id,role FROM users WHERE id=?",(integer(id,"User ID",1),))
        return user_status(c,u,target,p)

@app.patch("/api/v1/staff/{id}")
def staff_account_status(id:int,p:dict,u=Depends(auth)):
    require(u,"manager")
    with authorized_db(u,True) as c:
        target=one(c,"SELECT id,store_id,role FROM users WHERE id=? AND store_id=? AND role='staff'",(integer(id,"User ID",1),store(u)))
        return user_status(c,u,target,p)

@app.patch("/api/v1/admin/stores/{id}")
def store_status(id:int,p:dict,u=Depends(auth)):
    require(u,"admin")
    active=p.get("active")
    if type(active)!=int or active not in (0,1): fail(422,"Invalid store status")
    with authorized_db(u,True) as c:
        one(c,"SELECT id FROM stores WHERE id=?",(integer(id,"Store ID",1),))
        c.execute("UPDATE stores SET active=? WHERE id=?",(active,id))
        if not active: c.execute("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE store_id=?)",(id,))
        audit(c,u,id,"Store",id,"Enabled" if active else "Disabled")
        return {"id":id,"active":active}

@app.post("/api/v1/admin/stores")
def add_store(p:dict,u=Depends(auth)):
    require(u,"admin")
    with authorized_db(u,True) as c:
        id=insert_id(c, "INSERT INTO stores(name,location) VALUES(?,?)",(string(p.get("name"),"Name"),string(p.get("location"),"Location")))
        audit(c,u,id,"Store",id,"Created"); return {"id":id}
def report_store_filter(c,u,request):
    # The platform already has aggregate read access; an explicit store only
    # narrows that scope. Managers cannot override their session's store.
    require(u,"manager","admin")
    values=request.query_params.getlist("store_id")
    if not values: return None
    require(u,"admin")
    if len(values)!=1 or not re.fullmatch(r"[1-9][0-9]{0,9}",values[0]):
        fail(422,"Store filter must be a single positive whole ID")
    sid=integer(int(values[0]),"Store ID",1)
    # Retain historical reporting for inactive stores; unknown IDs are errors,
    # not a misleading empty or aggregate report.
    one(c,"SELECT id FROM stores WHERE id=?",(sid,))
    return sid

def report_window(u,start,end,store_id):
    require(u,"manager","admin")
    try:
        if parse_date(start)>parse_date(end): fail(422,"Invalid report date range")
    except ValueError: fail(422,"Invalid report date")
    return u["store_id"] if u["role"]=="manager" else store_id

# Shared ledger population for aggregate, CSV and manager-only references.
MOVEMENT_REPORT_JOIN="movements m JOIN listings l ON l.id=m.listing_id"
MOVEMENT_REPORT_SCOPE="""(CAST(? AS BIGINT) IS NULL OR l.store_id=?) AND (?='' OR l.category=?)
        AND substr(m.created,1,10)>=? AND substr(m.created,1,10)<=?"""
MOVEMENT_REPORT_KINDS=("Opening","Adjustment","Receipt","Issue","Return")
MOVEMENT_REPORT_TOTALS="""COUNT(*) AS count,
        COALESCE(SUM(CASE WHEN m.delta>0 THEN m.delta ELSE 0 END),0) AS inbound,
        COALESCE(SUM(CASE WHEN m.delta<0 THEN -CAST(m.delta AS NUMERIC) ELSE 0 END),0) AS outbound,
        COALESCE(SUM(m.delta),0) AS net"""
def movement_report(c,sid,start,end,category):
    # Historical ledger entries remain reportable even when their listing is
    # inactive. Group by current recorded unit/category; do not convert units.
    result=rows(c,f"""SELECT l.category,l.unit,m.kind,{MOVEMENT_REPORT_TOTALS}
        FROM {MOVEMENT_REPORT_JOIN} WHERE {MOVEMENT_REPORT_SCOPE}
        GROUP BY l.category,l.unit,m.kind ORDER BY l.category,l.unit,m.kind""",
        (sid,sid,category,category,start,end))
    for row in result:
        for key in ("count","inbound","outbound","net"): row[key]=int(row[key])
    return result

@app.get("/api/v1/reports/movement-detail")
def movement_report_detail(request:Request,start:str,end:str,group_category:str,unit:str,kind:str,category:str="",u=Depends(auth)):
    require(u,"manager")
    params=request.query_params
    if any(k not in ("start","end","category","group_category","unit","kind","limit","before_id") or len(params.getlist(k))!=1 for k in params):
        fail(422,"Invalid movement detail filters")
    if (kind not in MOVEMENT_REPORT_KINDS or not group_category.strip() or not unit.strip()
        or any(len(v)>500 or "\x00" in v for v in (category,group_category,unit))
        or category and category!=group_category):
        fail(422,"Invalid movement group")
    limit=audit_positive(params.get("limit","25"),"page size",50)
    before=audit_positive(params["before_id"],"cursor") if "before_id" in params else None
    with authorized_db(u) as c:
        sid=report_window(u,start,end,None)
        args=(sid,sid,category,category,start,end,group_category,unit,kind)
        where=MOVEMENT_REPORT_SCOPE+" AND l.category=? AND l.unit=? AND m.kind=?"
        totals=one(c,f"SELECT {MOVEMENT_REPORT_TOTALS} FROM {MOVEMENT_REPORT_JOIN} WHERE {where}",args)
        if before is not None:
            where+=" AND m.id<?"; args+=(before,)
        matches=rows(c,f"""SELECT m.id,l.store_id,l.id AS listing_id,l.sku,l.category,l.unit,
            m.kind,substr(m.created,1,10) AS date,m.delta FROM {MOVEMENT_REPORT_JOIN}
            WHERE {where} ORDER BY m.id DESC LIMIT ?""",args+(limit+1,))
        page=matches[:limit]
        return {"start":start,"end":end,"category":category,"group_category":group_category,"unit":unit,
                "kind":kind,"store_id":sid,**{k:int(totals[k]) for k in ("count","inbound","outbound","net")},
                "limit":limit,"before_id":before,"items":page,"next_before_id":page[-1]["id"] if len(matches)>limit else None}

# Shared population for aggregate, CSV and manager-only transaction references.
# Count orders, not matching lines; historical inactive listings still match.
ORDER_REPORT_SCOPE="""(CAST(? AS BIGINT) IS NULL OR o.store_id=?)
        AND substr(o.created,1,10)>=? AND substr(o.created,1,10)<=?
        AND (?='' OR EXISTS(
            SELECT 1 FROM order_lines ol
            JOIN listings l ON l.id=ol.listing_id AND l.store_id=o.store_id
            WHERE ol.order_id=o.id AND l.category=?
        ))"""
ORDER_REPORT_STATUSES=("Submitted","Confirmed","Ready","Completed","Cancelled")
def order_status_report(c,sid,start,end,category):
    result=rows(c,f"""SELECT o.status,COUNT(*) AS count FROM orders o
        WHERE {ORDER_REPORT_SCOPE}
        GROUP BY o.status ORDER BY o.status""",(sid,sid,start,end,category,category))
    for row in result: row["count"]=int(row["count"])
    return result

@app.get("/api/v1/reports/order-detail")
def order_report_detail(request:Request,start:str,end:str,status:str,category:str="",u=Depends(auth)):
    require(u,"manager")
    params=request.query_params
    if any(k not in ("start","end","status","category","limit","before_id") or len(params.getlist(k))!=1 for k in params):
        fail(422,"Invalid order detail filters")
    if status not in ORDER_REPORT_STATUSES or len(category)>500 or "\x00" in category:
        fail(422,"Invalid order detail status or category")
    limit=audit_positive(params.get("limit","25"),"page size",50)
    before=audit_positive(params["before_id"],"cursor") if "before_id" in params else None
    with authorized_db(u) as c:
        sid=report_window(u,start,end,None)
        args=(sid,sid,start,end,category,category,status)
        where=ORDER_REPORT_SCOPE+" AND o.status=?"
        total=int(one(c,f"SELECT COUNT(*) AS count FROM orders o WHERE {where}",args)["count"])
        if before is not None:
            where+=" AND o.id<?"; args+=(before,)
        matches=rows(c,f"""SELECT o.id,o.store_id,o.status,substr(o.created,1,10) AS date
            FROM orders o WHERE {where} ORDER BY o.id DESC LIMIT ?""",args+(limit+1,))
        page=matches[:limit]
        return {"start":start,"end":end,"category":category,"status":status,"store_id":sid,
                "count":total,"limit":limit,"before_id":before,"items":page,
                "next_before_id":page[-1]["id"] if len(matches)>limit else None}

# One population for the procurement report, CSV and scoped detail register.
PROCUREMENT_REPORT_SCOPE="""(CAST(? AS BIGINT) IS NULL OR l.store_id=?) AND (?='' OR l.category=?)
        AND substr(p.created,1,10)>=? AND substr(p.created,1,10)<=?"""
PROCUREMENT_REPORT_JOIN="pos p JOIN listings l ON l.id=p.listing_id AND l.store_id=p.store_id"
def procurement_status_report(c,sid,start,end,category):
    # Keep historical inactive listing, supplier and store records in scope.
    result=rows(c,f"""SELECT p.status,COUNT(*) AS count,SUM(p.qty) AS ordered,SUM(p.received) AS received
        FROM {PROCUREMENT_REPORT_JOIN} WHERE {PROCUREMENT_REPORT_SCOPE}
        GROUP BY p.status ORDER BY p.status""",(sid,sid,category,category,start,end))
    for row in result:
        for key in ("count","ordered","received"): row[key]=int(row[key])
    return result

@app.get("/api/v1/reports/procurement-detail")
def procurement_report_detail(request:Request,start:str,end:str,status:str,category:str="",u=Depends(auth)):
    require(u,"manager")
    params=request.query_params
    if any(k not in ("start","end","status","category","limit","before_id") or len(params.getlist(k))!=1 for k in params):
        fail(422,"Invalid procurement detail filters")
    if status not in ("Draft","Approved","Partial","Received") or len(category)>500 or "\x00" in category:
        fail(422,"Invalid procurement detail status or category")
    limit=audit_positive(params.get("limit","25"),"page size",50)
    before=audit_positive(params["before_id"],"cursor") if "before_id" in params else None
    with authorized_db(u) as c:
        sid=report_window(u,start,end,None)
        args=(sid,sid,category,category,start,end,status)
        where=PROCUREMENT_REPORT_SCOPE+" AND p.status=?"
        totals=one(c,f"""SELECT COUNT(*) AS count,COALESCE(SUM(p.qty),0) AS ordered,
            COALESCE(SUM(p.received),0) AS received FROM {PROCUREMENT_REPORT_JOIN} WHERE {where}""",args)
        if before is not None:
            where+=" AND p.id<?"; args+=(before,)
        matches=rows(c,f"""SELECT p.id,p.store_id,p.status,substr(p.created,1,10) AS date,
            p.listing_id,l.sku,l.unit,l.category,p.qty AS ordered,p.received
            FROM {PROCUREMENT_REPORT_JOIN} WHERE {where} ORDER BY p.id DESC LIMIT ?""",args+(limit+1,))
        page=matches[:limit]
        return {"start":start,"end":end,"category":category,"status":status,"store_id":sid,
                **{k:int(totals[k]) for k in ("count","ordered","received")},"limit":limit,
                "before_id":before,"items":page,"next_before_id":page[-1]["id"] if len(matches)>limit else None}

def inventory_snapshot(c,sid,category):
    # Current active listings, never a historical balance. Keep the canonical
    # manager/administrator report population and export population identical.
    return rows(c,"""SELECT l.id,l.name,l.category,l.on_hand,l.reserved,
        l.on_hand-l.reserved AS available,l.threshold,l.unit FROM listings l
        WHERE (CAST(? AS BIGINT) IS NULL OR l.store_id=?) AND (?='' OR l.category=?)
        AND l.active=1""",(sid,sid,category,category))

# One completed-line population for daily sales, CSV and scoped detail.
SALES_REPORT_JOIN="""orders o JOIN order_lines ol ON ol.order_id=o.id
    JOIN listings l ON l.id=ol.listing_id AND l.store_id=o.store_id"""
SALES_REPORT_SCOPE="""o.status='Completed' AND (CAST(? AS BIGINT) IS NULL OR l.store_id=?)
    AND (?='' OR l.category=?) AND substr(o.completed_at,1,10)>=? AND substr(o.completed_at,1,10)<=?"""
SALES_REPORT_TOTALS="""COALESCE(SUM((ol.qty-ol.returned)*ol.price),0) AS sales,
    COALESCE(SUM(ol.qty-ol.returned),0) AS units"""
SALES_DETAIL_FIELDS="""o.id AS order_id,o.store_id,substr(o.completed_at,1,10) AS date,
    ol.id AS line_id,ol.listing_id,ol.name,ol.sku,ol.unit,l.category,ol.qty,ol.returned,ol.price"""

def report(c,u,start,end,category,store_id=None,include_movements=True):
    sid=report_window(u,start,end,store_id)
    inv=inventory_snapshot(c,sid,category)
    sales=rows(c,f"""SELECT substr(o.completed_at,1,10) AS date,{SALES_REPORT_TOTALS}
        FROM {SALES_REPORT_JOIN} WHERE {SALES_REPORT_SCOPE} GROUP BY date ORDER BY date""",
        (sid,sid,category,category,start,end))
    os=order_status_report(c,sid,start,end,category)
    procurement=procurement_status_report(c,sid,start,end,category)
    for record in sales:
        record["sales"]=int(record["sales"]); record["units"]=int(record["units"])
    result={"sales":sum(r["sales"] for r in sales),"trend":sales,"inventory":inv,"orders":os,"procurement":procurement,"low_stock":sum(r["available"]<=r["threshold"] for r in inv),"refreshed_at":now(),"start":start,"end":end,"category":category,"store_id":store_id}
    if include_movements: result["movements"]=movement_report(c,sid,start,end,category)
    return result
@app.get("/api/v1/reports")
def reports(request:Request,start:str="2000-01-01",end:str="2099-12-31",category:str="",store_id:str|None=None,u=Depends(auth)):
    with authorized_db(u) as c: return report(c,u,start,end,category,report_store_filter(c,u,request))
# Manager-only transaction detail, never an administrator aggregate-to-PII
# escape hatch. Same completed-line population as the daily sales report.
@app.get("/api/v1/reports/sales-detail")
def sales_detail(request:Request,date:str,category:str="",u=Depends(auth)):
    require(u,"manager")
    if any(k not in ("date","category") or len(request.query_params.getlist(k))!=1
           for k in request.query_params):
        fail(422,"Use a single completion date and optional category")
    try: parse_date(date)
    except ValueError: fail(422,"Invalid completion date")
    if len(category)>500 or "\x00" in category: fail(422,"Invalid category")
    with authorized_db(u) as c:
        sid=store(u)
        items=rows(c,f"""SELECT {SALES_DETAIL_FIELDS}
            FROM {SALES_REPORT_JOIN} WHERE {SALES_REPORT_SCOPE}
            ORDER BY o.id,ol.id LIMIT 501""",(sid,sid,category,category,date,date))
        # Never claim partial detail reconciles to a whole-day aggregate.
        if len(items)>500: fail(422,"Completion date exceeds the supported 500-line detail limit")
        return {"date":date,"category":category,"store_id":sid,"items":items}

@app.get("/api/v1/reports/sales-detail-page")
def sales_detail_page(request:Request,date:str,category:str="",u=Depends(auth)):
    require(u,"manager")
    params=request.query_params
    if any(k not in ("date","category","limit","before_id") or len(params.getlist(k))!=1 for k in params):
        fail(422,"Invalid sales detail filters")
    try: parse_date(date)
    except ValueError: fail(422,"Invalid completion date")
    if len(category)>500 or "\x00" in category: fail(422,"Invalid category")
    limit=audit_positive(params.get("limit","25"),"page size",50)
    before=audit_positive(params["before_id"],"cursor") if "before_id" in params else None
    with authorized_db(u) as c:
        sid=store(u)
        args=(sid,sid,category,category,date,date)
        where=SALES_REPORT_SCOPE
        totals=one(c,f"SELECT COUNT(*) AS count,{SALES_REPORT_TOTALS} FROM {SALES_REPORT_JOIN} WHERE {where}",args)
        if before is not None:
            where+=" AND ol.id<?"; args+=(before,)
        matches=rows(c,f"""SELECT {SALES_DETAIL_FIELDS} FROM {SALES_REPORT_JOIN}
            WHERE {where} ORDER BY ol.id DESC LIMIT ?""",args+(limit+1,))
        page=matches[:limit]
        return {"date":date,"category":category,"store_id":sid,
                **{k:int(totals[k]) for k in ("count","sales","units")},"limit":limit,
                "before_id":before,"items":page,"next_before_id":page[-1]["line_id"] if len(matches)>limit else None}

@app.get("/api/v1/reports/export")
def export(request:Request,start:str="2000-01-01",end:str="2099-12-31",category:str="",store_id:str|None=None,u=Depends(auth)):
    with authorized_db(u) as c: r=report(c,u,start,end,category,report_store_filter(c,u,request),include_movements=False)
    stream=io.StringIO(); writer=csv.writer(stream); writer.writerow(["Date","Net sales PHP","Units"])
    for x in r["trend"]:writer.writerow([x["date"],f'{x["sales"]/100:.2f}',x["units"]])
    return StreamingResponse(iter([stream.getvalue()]),media_type="text/csv",headers={"Content-Disposition":"attachment; filename=agrigrow-sales.csv"})


def csv_text(value):
    # Category/unit are store-entered text. Keep normal labels intact, but
    # neutralize formula prefixes (including whitespace/control characters)
    # before spreadsheet software interprets CSV cells.
    if value and (value[0].isspace() or ord(value[0])<32 or value[0] in "=+-@\ufeff＝＋－＠"):
        return "'"+value
    return value

@app.get("/api/v1/reports/export/movements")
def export_movements(request:Request,start:str="2000-01-01",end:str="2099-12-31",category:str="",store_id:str|None=None,u=Depends(auth)):
    with authorized_db(u) as c:
        selected=report_store_filter(c,u,request)
        sid=report_window(u,start,end,selected)
        result=movement_report(c,sid,start,end,category)
    stream=io.StringIO(); writer=csv.writer(stream)
    writer.writerow(["Category","Unit","Movement type","Entries","Inbound units","Outbound units","Net change"])
    for x in result:
        writer.writerow([csv_text(x["category"]),csv_text(x["unit"]),csv_text(x["kind"]),x["count"],x["inbound"],x["outbound"],x["net"]])
    return StreamingResponse(iter([stream.getvalue()]),media_type="text/csv",headers={"Content-Disposition":"attachment; filename=agrigrow-movements.csv"})


@app.get("/api/v1/reports/export/orders")
def export_orders(request:Request,start:str="2000-01-01",end:str="2099-12-31",category:str="",store_id:str|None=None,u=Depends(auth)):
    with authorized_db(u) as c:
        selected=report_store_filter(c,u,request)
        sid=report_window(u,start,end,selected)
        result=order_status_report(c,sid,start,end,category)
    stream=io.StringIO(); writer=csv.writer(stream)
    writer.writerow(["Current status","Orders"])
    for x in result: writer.writerow([csv_text(x["status"]),x["count"]])
    return StreamingResponse(iter([stream.getvalue()]),media_type="text/csv",headers={"Content-Disposition":"attachment; filename=agrigrow-orders.csv"})


@app.get("/api/v1/reports/export/procurement")
def export_procurement(request:Request,start:str="2000-01-01",end:str="2099-12-31",category:str="",store_id:str|None=None,u=Depends(auth)):
    with authorized_db(u) as c:
        selected=report_store_filter(c,u,request)
        sid=report_window(u,start,end,selected)
        result=procurement_status_report(c,sid,start,end,category)
    stream=io.StringIO(); writer=csv.writer(stream)
    writer.writerow(["Current status","Purchase orders","Ordered listing units","Accepted listing units","Outstanding listing units"])
    for x in result:
        writer.writerow([csv_text(x["status"]),x["count"],x["ordered"],x["received"],x["ordered"]-x["received"]])
    return StreamingResponse(iter([stream.getvalue()]),media_type="text/csv",headers={"Content-Disposition":"attachment; filename=agrigrow-procurement.csv"})



@app.get("/api/v1/reports/export/inventory")
def export_inventory(request:Request,start:str="2000-01-01",end:str="2099-12-31",category:str="",store_id:str|None=None,u=Depends(auth)):
    with authorized_db(u) as c:
        selected=report_store_filter(c,u,request)
        # Validate the report window and role/store scope, but do not filter
        # current stock by historical dates.
        sid=report_window(u,start,end,selected)
        result=inventory_snapshot(c,sid,category)
    stream=io.StringIO(); writer=csv.writer(stream)
    if u["role"]=="admin":
        writer.writerow(["Category","Active listings","At/below threshold","Out of stock"])
        grouped={}
        for x in result:
            name=x["category"] or "Uncategorized"
            counts=grouped.setdefault(name,[0,0,0])
            counts[0]+=1
            counts[1]+=int(x["available"]<=x["threshold"])
            counts[2]+=int(x["available"]<=0)
        # Administrator's Inventory section shows counts only. Never export
        # individual listings or combine quantities across recorded units.
        for name,counts in sorted(grouped.items(),key=lambda item:(-item[1][1],item[0].casefold(),item[0])):
            writer.writerow([csv_text(name),*counts])
    else:
        writer.writerow(["Product","Category","Unit","On hand","Reserved","Available","Threshold","Stock status"])
        for x in sorted(result,key=lambda row:(row["available"]>row["threshold"],row["name"].casefold(),row["name"],row["id"])):
            status="Out of stock" if x["available"]<=0 else "Low stock" if x["available"]<=x["threshold"] else "In stock"
            writer.writerow([csv_text(x["name"]),csv_text(x["category"]),csv_text(x["unit"]),x["on_hand"],x["reserved"],x["available"],x["threshold"],status])
    return StreamingResponse(iter([stream.getvalue()]),media_type="text/csv",headers={"Content-Disposition":"attachment; filename=agrigrow-inventory.csv"})
